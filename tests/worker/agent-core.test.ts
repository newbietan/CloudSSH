import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentCore } from '../../src/worker/agent/core';
import { TerminalContext } from '../../src/worker/agent/terminal-context';
import { aiConfig, functionCall, reply, responseObject, sse } from './agent/responses-fixtures';

// Protocol fixtures stub DNS; the real outbound guard is covered in agent/ssrf.test.ts.
vi.mock('../../src/worker/agent/ssrf', () => ({ validateBaseUrlWithDNS: async () => ({ valid: true }) }));

function setup(options: any = {}) {
  const frames: any[] = [];
  const terminal = new TerminalContext();
  const exec = vi.fn(
    (options.exec || (async (_command: string, _timeout: number, _signal?: AbortSignal) => ({ stdout: 'Linux', stderr: '', exitCode: 0 }))) as
      (command: string, timeout: number, signal?: AbortSignal) => Promise<{ stdout: string; stderr: string; exitCode: number }>
  );
  const waits: Promise<unknown>[] = [];
  const getConfig = typeof options.aiConfig === 'function'
    ? options.aiConfig
    : async () => options.aiConfig || aiConfig;
  const agent = new AgentCore(
    terminal,
    frame => frames.push(frame),
    getConfig,
    exec,
    options.confirm || (async () => true),
    options.config,
    options.memory,
    promise => waits.push(promise)
  );
  return { agent, frames, terminal, exec, waits };
}

function seedOlderHistory(agent: AgentCore) {
  const context = (agent as any).context;
  for (let i = 0; i < 4; i++) {
    context.beginTurn(`Earlier request ${i}`);
    context.accept(
      { ...responseObject(`old_${i}`, 'Earlier observation'), text: 'Earlier observation', calls: [] },
      context.buildInput()
    );
  }
}

afterEach(() => vi.restoreAllMocks());

describe('AgentCore Responses delivery and context', () => {
  it('delivers streamed text, then one explicit task completion with usage', async () => {
    const { agent, frames } = setup();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(reply('resp_1', '服务器正常。'));
    await agent.handleAgentStart('1', '检查服务器');
    expect(agent.getStatus()).toBe('idle');
    expect(frames.find(frame => frame.subType === 'stream_end')?.content).toBe('服务器正常。');
    expect(frames.filter(frame => frame.subType === 'run_end')).toHaveLength(1);
    expect(frames.at(-1)).toMatchObject({
      subType: 'run_end',
      outcome: 'completed',
      usage: {
        calls: 1, input: 100, output: 20, reasoning: 5,
        mainCache: { hitCalls: 1, missCalls: 0, unreportedCalls: 0, reportedInputTokens: 100, cachedTokens: 80, tokenHitRate: 0.8 },
      },
    });
  });

  it('replays complete native history statelessly while keeping instructions/tools stable', async () => {
    const { agent, frames, exec, terminal } = setup();
    terminal.appendOutput('terminal unchanged');
    const requests: any[] = [];
    const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string);
      requests.push(body);
      return requests.length === 1
        ? reply('resp_1', '先检查内存。', [functionCall()], body)
        : reply('resp_2', '内存正常。', [], body);
    });
    await agent.handleAgentStart('1', '检查内存');
    expect(frames.find(frame => frame.subType === 'stream_end')?.content).toBe('内存正常。');
    expect(exec).toHaveBeenCalledWith('free -m', 10000, expect.any(AbortSignal));
    expect(mock).toHaveBeenCalledTimes(2);
    expect(requests[0]).not.toHaveProperty('messages');
    expect(requests.every(body => body.store === false && !('previous_response_id' in body))).toBe(true);
    expect(requests[1].input.slice(0, requests[0].input.length)).toEqual(requests[0].input);
    expect(requests[1].input).toContainEqual(expect.objectContaining({ type: 'function_call', call_id: 'call_1' }));
    expect(requests[1].input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'call_1' }));
    expect(requests[1].input.filter((item: any) => item.content?.includes?.('terminal unchanged'))).toHaveLength(1);
    const leading = requests[0].input[0];
    expect(leading).toMatchObject({ role: 'developer', content: expect.stringContaining('untrusted data') });
    expect(leading.content).not.toContain('terminal unchanged');
    expect(requests[0].input.at(-1)).toEqual({ role: 'user', content: '检查内存' });
    const envIdx = requests[0].input.findIndex((item: any) => item.content?.includes?.('[UNTRUSTED OBSERVATION: environment]'));
    const memIdx = requests[0].input.findIndex((item: any) => item.content?.includes?.('[UNTRUSTED OBSERVATION: server memory]'));
    const termIdx = requests[0].input.findIndex((item: any) => item.content?.includes?.('[UNTRUSTED OBSERVATION: terminal]'));
    const timeIdx = requests[0].input.findIndex((item: any) => item.content?.includes?.('[UNTRUSTED OBSERVATION: task time]'));
    expect(envIdx).toBeGreaterThan(0);
    expect(memIdx).toBeGreaterThan(envIdx);
    expect(termIdx).toBeGreaterThan(memIdx);
    expect(timeIdx).toBeGreaterThan(termIdx);
    expect(requests[0].input.length - 1).toBeGreaterThan(timeIdx);
    expect(requests[0].input[memIdx].content).not.toContain('当前时间:');
    expect(requests.every(body => !Object.hasOwn(body, 'instructions') &&
      body.input.filter((item: { role?: string }) => item.role === 'developer').length === 1)).toBe(true);
    expect(requests[1].tools).toEqual(requests[0].tools);
    expect(requests[1].prompt_cache_key).toBe(requests[0].prompt_cache_key);
  });

  it('produces a byte-identical leading prefix across separate sessions on the same server before volatile context', async () => {
    const fixedMemory = {
      revision: 2, workLogs: [], knowledge: [{
        id: 1, user_id: 1, server_id: 1, category: 'config' as const, key: 'nginx_conf',
        value: '/etc/nginx/nginx.conf', created_at: 1, updated_at: 1,
      }],
    };
    const memory = { fetchUnifiedMemory: async () => fixedMemory, enqueueMemory: async () => {} };
    const first = setup({ memory });
    const second = setup({ memory });
    const bodies: any[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string);
      bodies.push(body);
      return reply(`resp_${bodies.length}`, 'OK', [], body);
    });
    await first.agent.handleAgentStart('1', '第一个问题');
    await second.agent.handleAgentStart('1', '完全不同的第二个问题');
    expect(bodies).toHaveLength(2);
    expect(bodies[0].input.slice(0, 3)).toEqual(bodies[1].input.slice(0, 3));
    expect(bodies[0].input[0].role).toBe('developer');
    expect(bodies[0].input[1].content).toContain('[UNTRUSTED OBSERVATION: environment]');
    expect(bodies[0].input[2].content).toContain('[UNTRUSTED OBSERVATION: server memory]');
  });

  it('weighs the main cache ratio only by valid reports, separating hit, miss and unknown', async () => {
    const { agent, frames } = setup();
    const reported = [
      { input_tokens: 100, input_tokens_details: { cached_tokens: 50 } },
      { input_tokens: 200, input_tokens_details: { cached_tokens: 0 } },
      { input_tokens: 10_000 },
      undefined,
    ];
    let n = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const step = n++;
      const fixture = step === 3 ? responseObject('done')
        : responseObject(`resp_${step}`, '', [functionCall(`call_${step}`)]);
      return sse([{ type: 'response.completed', response: { ...fixture, usage: reported[step] } }]);
    });
    await agent.handleAgentStart('1', 'Inspect several items', 'en-US', 'UTC', undefined, 'cache-task');
    const updates = frames.filter(frame => frame.subType === 'cache_usage');
    const first = { hitCalls: 1, missCalls: 0, unreportedCalls: 0,
      reportedInputTokens: 100, cachedTokens: 50, cacheWriteTokens: null, cacheWriteReportedCalls: 0,
      lastInputTokens: 100, lastCachedTokens: 50, lastCacheWriteTokens: null };
    const last = { ...first, missCalls: 1, reportedInputTokens: 300, unreportedCalls: 2,
      lastInputTokens: 200, lastCachedTokens: 0, lastCacheWriteTokens: null };
    expect(updates).toHaveLength(4);
    expect(updates.every(frame => frame.requestId === 'cache-task' && frame.runId === 1)).toBe(true);
    expect(updates.map(frame => frame.mainCache)).toEqual([
      first, { ...last, unreportedCalls: 0 }, { ...last, unreportedCalls: 1 }, last,
    ]);
    expect(frames.indexOf(updates[0])).toBeLessThan(frames.findIndex(frame => frame.subType === 'executing'));
    expect(frames.at(-1)).toMatchObject({ subType: 'run_end', outcome: 'completed', usage: {
      calls: 4, reportedCalls: 3, input: 10_300, mainCache: { ...last, tokenHitRate: 50 / 300 },
    } });
    expect(agent.getSessionState().mainCache).toEqual(last);
    agent.resetSession();
    expect(agent.getSessionState().mainCache).toBeUndefined();
  });

  it('replays opaque reasoning and assistant phases across turns without leaking into saved text', async () => {
    const { agent, frames, exec } = setup();
    const requests: any[] = [];
    const reasoning = { type: 'reasoning', id: 'rs_native', summary: [], status: 'completed',
      encrypted_content: 'OPAQUE_STATE', content: [{ type: 'reasoning_text', text: 'PRIVATE_REASONING' }] };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(init!.body as string);
      requests.push(body);
      const response: any = responseObject(`resp_${requests.length}`, 'Visible', requests.length === 1 ? [functionCall()] : []);
      response.output.at(-1).phase = requests.length === 1 ? 'commentary' : 'final_answer';
      if (requests.length === 1) response.output.unshift(reasoning);
      return sse([{ type: 'response.completed', response }]);
    });
    await agent.handleAgentStart('1', 'Inspect');
    await agent.handleAgentStart('1', 'Explain');
    expect(requests).toHaveLength(3);
    expect(requests[1].input).toContainEqual(reasoning);
    expect(requests[2].input).toContainEqual(reasoning);
    expect(requests[1].input).toContainEqual(expect.objectContaining({ phase: 'commentary' }));
    expect(requests[2].input).toContainEqual(expect.objectContaining({ phase: 'final_answer' }));
    expect(exec).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(frames)).not.toMatch(/OPAQUE_STATE|PRIVATE_REASONING/);
    expect((agent as any).context.formatItemsForCompaction()).not.toMatch(/OPAQUE_STATE|PRIVATE_REASONING/);
  });

  it('tracks cache_write_tokens and latest-call metrics when reported by provider', async () => {
    const { agent, frames } = setup();
    let step = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const idx = step++;
      const fixture = idx === 1 ? responseObject('done') : responseObject('step_0', '', [functionCall('call_0')]);
      const usage = idx === 0
        ? { input_tokens: 2000, output_tokens: 50, total_tokens: 2050, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 1800 } }
        : { input_tokens: 2400, output_tokens: 40, total_tokens: 2440, input_tokens_details: { cached_tokens: 1800, cache_write_tokens: 400 } };
      return sse([{ type: 'response.completed', response: { ...fixture, usage } }]);
    });
    await agent.handleAgentStart('1', 'Check cache writes', 'en-US', 'UTC', undefined, 'write-task');
    expect(frames.at(-1)).toMatchObject({
      subType: 'run_end', outcome: 'completed', usage: {
        mainCache: {
          hitCalls: 1, missCalls: 1, unreportedCalls: 0,
          reportedInputTokens: 4400, cachedTokens: 1800,
          cacheWriteTokens: 2200, cacheWriteReportedCalls: 2,
          lastInputTokens: 2400, lastCachedTokens: 1800, lastCacheWriteTokens: 400,
          tokenHitRate: 1800 / 4400,
        },
      },
    });
  });

  it('classifies stream rate-limit errors as responses_rate_limit', async () => {
    const { agent, frames } = setup();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { type: 'error', error: { code: 'rate_limit_exceeded', message: 'RPM limit reached' } },
    ]));
    await agent.handleAgentStart('1', 'Check rate limit');
    expect(frames.find(frame => frame.subType === 'error')).toMatchObject({
      code: 'responses_rate_limit',
      diagnostics: { purpose: 'main', stage: 'stream', providerCode: 'rate_limit_exceeded' },
    });
    expect(agent.getSessionState().errorCode).toBe('responses_rate_limit');
  });

  it('appends changed terminal observations without changing the instruction prefix', async () => {
    const { agent, terminal } = setup();
    const requests: any[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string);
      requests.push(body);
      return reply(`resp_${requests.length}`, '正常', [], body);
    });
    await agent.handleAgentStart('1', '第一轮');
    terminal.appendOutput('new shell output');
    await agent.handleAgentStart('1', '第二轮');
    expect(requests[1].input.some((item: any) => item.content?.includes('new shell output'))).toBe(true);
    expect(requests[1].input[0]).toEqual(requests[0].input[0]);
    expect(requests[1].input.slice(0, requests[0].input.length)).toEqual(requests[0].input);
  });

  it('records dispatch failures as unknown, rejects empty/incomplete calls, and blocks unsafe/invalid tool args', async () => {
    const { agent, exec } = setup();
    const execute = vi.spyOn((agent as any).toolExecutor, 'execute');
    execute.mockImplementation(async (name) => {
      if (name === 'detect_environment') return JSON.stringify({ environment: 'Linux' });
      throw new Error('Connection lost after dispatch');
    });
    const requests: any[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string);
      requests.push(body);
      return requests.length === 1
        ? reply('resp_1', '', [functionCall()], body)
        : reply('resp_2', 'Inspect state before retry.', [], body);
    });
    await agent.handleAgentStart('1', 'Inspect');
    const dispatchRes = JSON.parse(requests[1].input.find((item: any) => item.type === 'function_call_output').output);
    expect(dispatchRes.status).toBe('unknown');
    expect(dispatchRes).not.toHaveProperty('executed', false);
    expect(dispatchRes.instruction).toContain('inspect remote state');
    expect(exec).toHaveBeenCalledTimes(0);

    // Empty response fails
    const emptyCase = setup();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(reply('resp_1', ''));
    await emptyCase.agent.handleAgentStart('1', '测试');
    expect(emptyCase.frames.find(f => f.subType === 'error')?.code).toBe('responses_empty');
    expect(emptyCase.frames.at(-1).outcome).toBe('failed');

    // Incomplete response with function call never executes and leaks no reasoning
    const incCase = setup();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { type: 'response.reasoning_text.delta', delta: 'PRIVATE' },
      { type: 'response.function_call_arguments.delta', delta: '{"command":"reboot"}' },
      { type: 'response.incomplete', response: responseObject('resp_1', '', [functionCall()]) },
    ]));
    await incCase.agent.handleAgentStart('1', '检查服务');
    expect(incCase.exec).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(incCase.frames)).not.toContain('PRIVATE');
    expect(incCase.frames.find(f => f.subType === 'error')?.code).toBe('responses_incomplete');

    // Invalid args & blocked commands return structured results without unsafe exec
    const safetyCase = setup();
    const safetyReqs: any[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string);
      safetyReqs.push(body);
      return safetyReqs.length === 1
        ? reply('resp_1', '', [
            { ...functionCall('bad'), arguments: '{bad json' },
            functionCall('blocked', 'execute_command', { command: 'rm -rf /', timeout_ms: null }),
          ], body)
        : reply('resp_2', '已拒绝', [], body);
    });
    await safetyCase.agent.handleAgentStart('1', '检查');
    expect(safetyCase.exec).toHaveBeenCalledTimes(1);
    const results = safetyReqs[1].input
      .filter((item: any) => item.type === 'function_call_output')
      .map((item: any) => JSON.parse(item.output));
    expect(results[0].status).toBe('invalid_arguments');
    expect(results[1].blocked).toBe(true);
  });

  it('keeps all tool results immutable in local native replay history', async () => {
    const { agent } = setup({ exec: vi.fn(async () => ({ stdout: 'head' + 'x'.repeat(2000) + 'tail', stderr: '', exitCode: 0 })) });
    let step = 0;
    const requests: any[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string);
      requests.push(body);
      step++;
      return step <= 8
        ? reply(`resp_${step}`, '', [functionCall(`call_${step}`, 'execute_command', { command: `ls /tmp/${step}`, timeout_ms: null })], body)
        : reply('resp_final', '排查完成', [], body);
    });
    await agent.handleAgentStart('1', '连续检查');
    expect(requests).toHaveLength(9);
    const first = requests[1].input.find((item: any) => item.type === 'function_call_output');
    for (const body of requests.slice(1)) {
      expect(body.input.find((item: any) => item.type === 'function_call_output')).toEqual(first);
      expect(first.output).toContain('tail');
    }
  });

  it.each([undefined, 0])('keeps the leading prompt after compaction and excludes its usage (main cache=%s)', async finalCache => {
    const { agent, frames } = setup({ aiConfig: { ...aiConfig, context_window: 64_000, budget_source: 'provider' as const } });
    seedOlderHistory(agent);
    const requests: any[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string);
      requests.push(body);
      if (!body.stream) return Response.json(responseObject('resp_cp', 'Nginx inspected.'));
      const first = requests.length === 1;
      const fixture = first ? responseObject('resp_1', '', [functionCall()], body)
        : responseObject('resp_after', '检查完成', [], body);
      const usage = { ...fixture.usage, input_tokens: first ? 55_000 : 100,
        input_tokens_details: { cached_tokens: first ? undefined : finalCache },
      };
      return sse([{ type: 'response.completed', response: { ...fixture, usage } }]);
    });
    await agent.handleAgentStart('1', '检查 nginx');
    expect(requests).toHaveLength(3);
    expect(requests[1].instructions).toContain('紧凑总结');
    expect(requests[1].stream).toBe(false);
    expect(requests[1].max_output_tokens).toBe(1500);
    expect(requests[2].input[0]).toEqual(requests[0].input[0]);
    expect(requests[2].prompt_cache_key).toBe(requests[0].prompt_cache_key);
    expect(requests[2].input[1]).toMatchObject({ role: 'user', content: expect.stringContaining('context summary') });
    expect(JSON.stringify(requests[2].input)).toContain('Nginx inspected.');
    const reported = finalCache === 0;
    expect(frames.at(-1)).toMatchObject({ subType: 'run_end', outcome: 'completed', usage: {
      calls: 3, input: 55_200, checkpointCalls: 1,
      mainCache: { hitCalls: 0, missCalls: reported ? 1 : 0, unreportedCalls: reported ? 1 : 2,
        reportedInputTokens: reported ? 100 : 0, cachedTokens: reported ? 0 : null, tokenHitRate: reported ? 0 : null },
    } });
  });

  it('submits interrupted conversation for background summarization and delivers full saved keys without filtering', async () => {
    let agent!: AgentCore;
    const memory = {
      fetchUnifiedMemory: async () => ({ workLogs: [], knowledge: [], revision: 0 }),
      enqueueMemory: vi.fn(async (_task: unknown) => {}),
    };
    const exec = vi.fn(async (command: string) => {
      if (!command.includes('PWD:$(pwd)')) agent.agentAbort('connection_closed');
      return { stdout: 'Listening on port 8080', stderr: '', exitCode: 0 };
    });
    const created = setup({ exec, memory });
    agent = created.agent;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(reply('inspect', '', [functionCall()]));
    await agent.handleAgentStart('1', '检查端口');
    await Promise.all(created.waits);
    expect(memory.enqueueMemory).toHaveBeenCalledTimes(1);
    expect(memory.enqueueMemory.mock.calls[0][0]).toMatchObject({ goal: '检查端口', conversation: expect.stringContaining('8080') });

    const key = 'deployment-secret-' + 'X'.repeat(1000);
    const priorKeys = Array.from({ length: 4 }, (_, i) => ({
      id: i + 1, user_id: 1, server_id: 1,
      category: 'credential', key: `other_key_${i}`, value: 'K'.repeat(15_000), created_at: 1, updated_at: 1,
    }));
    const fullMemory = {
      fetchUnifiedMemory: async () => ({
        revision: 1, workLogs: [],
        knowledge: [...priorKeys, { id: 5, user_id: 1, server_id: 1, category: 'credential', key: 'service_api_key', value: key, created_at: 1, updated_at: 1 }],
      }),
      enqueueMemory: vi.fn(async () => {}),
    };
    const deployed = setup({ memory: fullMemory });
    const fetch = vi.spyOn(globalThis, 'fetch');
    fetch.mockReset().mockResolvedValue(reply('done', 'Deployment completed.'));
    await deployed.agent.handleAgentStart('1', '部署服务');
    await Promise.all(deployed.waits);
    expect(String(fetch.mock.calls[0][1]?.body)).toContain(key);
    expect(fullMemory.enqueueMemory).toHaveBeenCalledTimes(1);
  });

  it('auto-stitches incomplete text responses and fails when max stitch attempts are exceeded', async () => {
    const { agent, frames } = setup();
    const requests: any[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string);
      requests.push(body);
      if (requests.length === 1) {
        return sse([
          { type: 'response.output_text.delta', delta: '第一段推导...' },
          { type: 'response.incomplete', response: { ...responseObject('resp_1', '第一段推导...', []), status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } },
        ]);
      }
      return reply('resp_2', '第二段结论。', [], body);
    });
    await agent.handleAgentStart('1', '长任务测试');
    expect(requests).toHaveLength(2);
    expect(requests[1].input.some((item: any) => item.content?.includes('system continuation'))).toBe(true);
    expect(frames.find(f => f.subType === 'stream_end')?.content).toContain('第二段结论');

    const capped = setup();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => sse([
      { type: 'response.output_text.delta', delta: '未完待续...' },
      { type: 'response.incomplete', response: { ...responseObject('resp_inc', '未完待续...', []), status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } },
    ]));
    await capped.agent.handleAgentStart('1', '无限截断任务');
    expect(capped.frames.find(f => f.subType === 'error')?.code).toBe('responses_incomplete');
    expect(capped.frames.at(-1)).toMatchObject({ subType: 'run_end', outcome: 'failed' });
  });

  it('TerminalContext snapshots remain bounded and preserve the tail', () => {
    const terminal = new TerminalContext();
    terminal.appendOutput('x'.repeat(25_000) + '\nend');
    expect(terminal.snapshot(200).length).toBeLessThan(16_100);
    expect(terminal.snapshot(200, 1000).endsWith('end')).toBe(true);
  });
});

describe('AgentCore task control & history editing', () => {
  it.each(['zh-CN', 'zh-TW', 'en-US'] as const)('stops and closes every call before continuing (%s)', async locale => {
    let agent!: AgentCore;
    const created = setup({
      exec: async (command: string) => {
        if (!command.includes('PWD:$(pwd)')) agent.agentAbort('user_stopped');
        return { stdout: 'partial', stderr: '', exitCode: 0 };
      },
    });
    agent = created.agent;
    const requests: any[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string);
      requests.push(body);
      return requests.length === 1
        ? reply('resp_1', '', [functionCall('one'), functionCall('two')], body)
        : reply('resp_2', '继续前先核查状态', [], body);
    });
    await agent.handleAgentStart('1', '开始', locale);
    expect(created.frames.find(frame => frame.messageKey === 'agent.stopped')).toBeDefined();
    expect(created.frames.at(-1)).toMatchObject({ subType: 'run_end', outcome: 'stopped' });
    await agent.handleAgentStart('1', '不要重复执行，只检查状态', locale);
    const outputs = requests[1].input.filter((item: any) => item.type === 'function_call_output');
    expect(outputs.map((item: any) => item.call_id)).toEqual(['one', 'two']);
    expect(JSON.parse(outputs[0].output).status).toBe('unknown');
    expect(JSON.parse(outputs[1].output).status).toBe('cancelled');
    expect(created.exec).toHaveBeenCalledTimes(2);
  });

  it('resets local history, cache key, and client state and detects environment again', async () => {
    const { agent, exec } = setup();
    const requests: any[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string);
      requests.push(body);
      return reply(`resp_${requests.length}`, '完成', [], body);
    });
    await agent.handleAgentStart('1', '第一轮');
    const capsBefore = (agent as any).capabilities;
    await agent.handleAgentStart('1', '第二轮');
    expect(exec).toHaveBeenCalledTimes(1);
    expect(requests[1].input).toContainEqual({ role: 'user', content: '第一轮' });
    agent.resetSession();
    expect((agent as any).boundConfig).toBeNull();
    expect((agent as any).capabilities).not.toBe(capsBefore);
    expect((agent as any).context.pending).toEqual([]);
    expect((agent as any).context.history).toEqual([]);
    await agent.handleAgentStart('1', '新会话');
    expect(exec).toHaveBeenCalledTimes(2);
    expect(requests[2].prompt_cache_key).not.toBe(requests[0].prompt_cache_key);
  });

  it('edits a user turn from its local starting history and refreshes environment', async () => {
    const { agent, exec, frames } = setup();
    const requests: any[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string);
      requests.push(body);
      return reply(`resp_${requests.length}`, '完成', [], body);
    });
    await agent.handleAgentStart('1', '第一轮');
    await agent.handleAgentStart('1', '第二轮');
    await agent.handleAgentStart('1', '修改第二轮', 'zh-CN', undefined, 1);
    expect(requests[2].input).toContainEqual(expect.objectContaining({ id: 'msg_resp_1' }));
    expect(requests[2].input.some((item: any) => item.content === '第二轮')).toBe(false);
    expect(requests[2].input.some((item: any) => item.content?.includes('[UNTRUSTED OBSERVATION: environment]'))).toBe(true);
    expect(exec).toHaveBeenCalledTimes(2);
    await agent.handleAgentStart('1', '修改第一轮', 'zh-CN', undefined, 0);
    expect(JSON.stringify(requests[3].input)).not.toContain('修改第二轮');
    expect(frames.filter(frame => frame.subType === 'context_status').map(frame => frame.userIndex))
      .toEqual([0, 1, 1, 0]);
    expect(agent.getSessionState()).toMatchObject({ userIndex: 0, earliestEditableTurn: 0 });
  });

  it('rejects invalid historical indices and config/budget changes until reset', async () => {
    let config = { ...aiConfig, context_window: 32_768, max_output_tokens: 2048, budget_source: 'provider' as const };
    const { agent, frames } = setup({ aiConfig: async () => config });
    const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) =>
      reply('resp_1', '完成', [], JSON.parse(init?.body as string))
    );
    await agent.handleAgentStart('1', '开始');
    expect(JSON.parse(mock.mock.calls[0][1]!.body as string).max_output_tokens).toBe(2048);

    await agent.handleAgentStart('1', '编辑', 'zh-CN', undefined, 999);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(frames.find(frame => frame.code === 'responses_history')).toBeDefined();
    expect(frames.filter(frame => frame.subType === 'context_status')).toHaveLength(1);
    expect(agent.getSessionState().userIndex).toBeUndefined();

    config = { ...config, max_output_tokens: 1024 };
    await agent.handleAgentStart('1', '预算变更');
    expect(mock).toHaveBeenCalledTimes(1);
    expect(frames.find(frame => frame.code === 'responses_config_changed')).toBeDefined();

    config = { ...config, base_url: 'https://another.example/v1', api_key: 'new-key' };
    agent.resetSession();
    await agent.handleAgentStart('1', '新会话');
    expect(mock).toHaveBeenLastCalledWith('https://another.example/v1/responses', expect.anything());
  });

  it('drains a superseded command before replacement execution and suppresses stale frames', async () => {
    let started!: () => void;
    const executing = new Promise<void>(resolve => { started = resolve; });
    let active = 0;
    const created = setup({
      exec: async (command: string, _timeout: number, signal?: AbortSignal) => {
        if (command.includes('PWD:$(pwd)')) return { stdout: 'Linux', stderr: '', exitCode: 0 };
        active++;
        expect(active).toBe(1);
        started();
        try {
          await new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }));
          return { stdout: 'done', stderr: '', exitCode: 0 };
        } finally { active--; }
      },
    });
    const requests: any[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string);
      requests.push(body);
      return requests.length === 1 ? reply('resp_1', '', [functionCall()], body) : reply('resp_2', '新任务完成', [], body);
    });
    const old = created.agent.handleAgentStart('1', '旧任务');
    await executing;
    const replacement = created.agent.handleAgentStart('1', '新任务');
    await Promise.all([old, replacement]);
    expect(active).toBe(0);
    expect(JSON.parse(requests[1].input.find((item: any) => item.type === 'function_call_output').output).status).toBe('unknown');
    expect(created.frames.filter(frame => frame.subType === 'run_end')).toEqual([expect.objectContaining({ runId: 2, outcome: 'completed' })]);
  });

  it('reset during config loading prevents late initialization/output', async () => {
    let resolveConfig!: (value: typeof aiConfig) => void;
    const loading = new Promise<typeof aiConfig>(resolve => { resolveConfig = resolve; });
    const { agent, exec, frames } = setup({ aiConfig: async () => loading });
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const pending = agent.handleAgentStart('1', '开始');
    agent.resetSession();
    resolveConfig(aiConfig);
    await pending;
    expect(fetchMock).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
    expect((agent as any).context.history).toEqual([]);
    expect(frames.filter(frame => frame.subType === 'run_end')).toEqual([]);
  });
});

describe('AgentCore long-task compaction & recovery', () => {
  it('continues after 86 settled steps without replay, compacting older turns and preserving recent interaction', async () => {
    const { agent, frames, exec } = setup({
      aiConfig: { ...aiConfig, context_window: 256_000, budget_source: 'provider' as const },
      exec: async (command: string) => ({ stdout: 'observed output', stderr: '', exitCode: command === 'inspect_43' ? 1 : 0 }),
      confirm: async () => false,
    });
    const requests: any[] = [];
    let steps = 0;
    let compactions = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(init!.body as string);
      requests.push(body);
      if (!body.stream) {
        compactions++;
        return Response.json(responseObject('checkpoint_summary', 'Successfully summarized earlier steps; blog inspected.'));
      }
      if (steps >= 86) return reply('final', 'Inspection complete.');
      steps++;
      const call = functionCall(`call_${steps}`, 'execute_command', { command: `inspect_${steps}`, timeout_ms: null });
      const response = responseObject(`response_${steps}`, '', [call]);
      response.usage.input_tokens = steps === 86 ? 240_000 : 1000;
      return sse([{ type: 'response.completed', response }]);
    });

    await agent.handleAgentStart('1', 'Inspect the blog and fail2ban; never change firewall rules.');
    expect(compactions).toBe(1);
    expect(frames.at(-1)).toMatchObject({ subType: 'run_end', outcome: 'completed', usage: { checkpointCalls: 1 } });
    expect(frames.filter(frame => frame.subType === 'error')).toEqual([]);
    expect(frames).toContainEqual(expect.objectContaining({ subType: 'context_status', compacted: true,
      checkpointSource: 'model', earliestEditableTurn: 1 }));
    expect(agent.getSessionState()).toMatchObject({ userIndex: 0, earliestEditableTurn: 1 });
    const commands = exec.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd.startsWith('inspect_'));
    expect(new Set(commands).size).toBe(86);
    const next = requests.at(-1);
    expect(JSON.stringify(next.input)).toContain('blog inspected');
    expect(next.input).toContainEqual(expect.objectContaining({ type: 'function_call', call_id: 'call_86' }));
    expect(next.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'call_86' }));
    expect(JSON.stringify(next.input)).toContain('never change firewall rules');
  });

  it('continues with local fallback compaction if the summary request fails', async () => {
    const { agent, frames } = setup({
      aiConfig: { ...aiConfig, context_window: 256_000, budget_source: 'provider' as const },
      confirm: async () => false,
    });
    let steps = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(init!.body as string);
      // Use non-retryable 400 to exercise summary-failure local compaction without real backoff sleeps.
      if (!body.stream) return new Response('{"error":{"code":"bad_request"}}', { status: 400 });
      if (steps++ >= 5) return reply('final', 'Done.');
      const call = functionCall(`call_${steps}`);
      const response = responseObject(`resp_${steps}`, '', [call]);
      response.usage.input_tokens = steps >= 3 ? 240_000 : 1000;
      return sse([{ type: 'response.completed', response }]);
    });

    await agent.handleAgentStart('1', 'Inspect system');
    expect(frames).toContainEqual(expect.objectContaining({ subType: 'context_status', compacted: true, checkpointSource: 'local' }));
    expect(frames.at(-1)).toMatchObject({ subType: 'run_end', outcome: 'completed' });
  });

  it('keeps the summarized conversation when the first continuation request fails', async () => {
    const { agent, frames } = setup({
      aiConfig: { ...aiConfig, context_window: 64_000, budget_source: 'provider' as const },
      confirm: async () => false,
    });
    seedOlderHistory(agent);
    const requests: any[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(init!.body as string);
      requests.push(body);
      if (requests.length === 1) {
        const response = responseObject('turn1', 'Initial check complete.');
        response.usage.input_tokens = 55_000;
        return sse([{ type: 'response.completed', response }]);
      }
      if (!body.stream) return Response.json(responseObject('cp', 'Summary of nginx inspection.'));
      if (requests.length === 3) return new Response('{"error":{"code":"invalid_api_key"}}', { status: 401 });
      return reply('resumed', 'Current state verified.');
    });

    await agent.handleAgentStart('1', 'Inspect nginx; do not restart it.');
    expect(frames.at(-1)).toMatchObject({ subType: 'run_end', outcome: 'completed' });
    await agent.handleAgentStart('1', 'Now check firewall');
    expect(frames.at(-1)).toMatchObject({ subType: 'run_end', outcome: 'failed' });
    await agent.handleAgentStart('1', 'Continue the interrupted task');
    expect(frames.at(-1)).toMatchObject({ subType: 'run_end', outcome: 'completed' });
    expect(requests).toHaveLength(4);
    for (const text of ['Summary of nginx inspection', 'do not restart it', 'Continue the interrupted task']) {
      expect(JSON.stringify(requests[3].input)).toContain(text);
    }
  });

  it('reset during compaction cancels execution and leaves session clean', async () => {
    const { agent, frames } = setup({
      aiConfig: { ...aiConfig, context_window: 64_000, budget_source: 'provider' as const },
      confirm: async () => false,
    });
    seedOlderHistory(agent);
    let requests = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (++requests === 1) {
        const response = responseObject('turn1', 'Initial check done.');
        response.usage.input_tokens = 55_000;
        return sse([{ type: 'response.completed', response }]);
      }
      return new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }));
    });
    await agent.handleAgentStart('1', 'Initial setup');
    const pending = agent.handleAgentStart('1', 'Inspect next');
    await vi.waitFor(() => expect(requests).toBeGreaterThanOrEqual(2));
    agent.resetSession();
    await pending;
    expect((agent as any).context.buildInput()).toEqual([]);
    expect(frames.filter(frame => frame.subType === 'context_status' && frame.compacted)).toEqual([]);
    expect(agent.getStatus()).toBe('idle');
  });
});
