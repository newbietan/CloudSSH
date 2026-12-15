import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeAIBaseUrl } from '../../../src/ai-endpoint';
import { APP_VERSION } from '../../../src/version';
import { getAIRequestHeaders } from '../../../src/worker/agent/ai-request-headers';
import { ResponsesClient } from '../../../src/worker/agent/responses-client';
import { AGENT_TOOLS, parseToolArguments } from '../../../src/worker/agent/tools';
import { aiConfig, functionCall, responseObject, sse } from './responses-fixtures';

vi.mock('../../../src/worker/agent/ssrf', () => ({ validateBaseUrlWithDNS: async () => ({ valid: true }) }));

const request = { input: [{ role: 'user' as const, content: 'Inspect' }], instructions: 'Stable', stream: true, tools: AGENT_TOOLS, max_output_tokens: 8192 };
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('Responses protocol and execution boundary', () => {
  it('returns fresh default AI request headers with the current app version', () => {
    const first = getAIRequestHeaders();
    const second = getAIRequestHeaders();
    expect(first).toEqual({ 'User-Agent': `CloudSSH/${APP_VERSION}` });
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });

  it.each(['checkpoint', 'memory'] as const)('identifies CloudSSH on %s requests', async purpose => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(responseObject('ok')));
    await new ResponsesClient(aiConfig).create(
      { ...request, purpose, stream: false, tools: undefined }, new AbortController().signal,
    );
    const headers = new Headers(fetch.mock.calls[0][1]?.headers);
    expect(headers.get('User-Agent')).toBe(`CloudSSH/${APP_VERSION}`);
    expect(headers.has('x-opencode-session')).toBe(false);
  });

  it('preserves safe incomplete metadata even when a checkpoint rejects the response before text parsing', async () => {
    const body = { ...responseObject('limited', 'SECRET_PARTIAL'), status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens', secret: 'SECRET_REASON' },
      usage: { output_tokens: 2000, output_tokens_details: { reasoning_tokens: 1800 } } };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body)));
    const client = new ResponsesClient({ ...aiConfig, max_output_tokens: 2048 });
    const error = await client.create({ ...request, purpose: 'checkpoint', stream: false, tools: undefined }, new AbortController().signal).catch(error => error);
    expect(error).toMatchObject({ code: 'responses_incomplete', diagnostics: { purpose: 'checkpoint', stage: 'parse',
      parameter: 'max_output_tokens', incompleteReason: 'max_output_tokens', requestedOutputTokens: 2048,
      outputTokens: 2000, reasoningTokens: 1800, requestId: expect.any(String) } });
    expect(JSON.stringify(error)).not.toContain('SECRET');
  });

  it.each(['content_filter', 'SECRET_UNKNOWN'])('does not auto-stitch a non-token incomplete main response (%s)', async reason => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      ...responseObject('limited', 'partial'), status: 'incomplete', incomplete_details: { reason },
    }), { headers: { 'Content-Type': 'application/json' } }));
    const error = await new ResponsesClient(aiConfig).create({ ...request, allowIncomplete: true }, new AbortController().signal).catch(error => error);
    expect(error).toMatchObject({ code: 'responses_incomplete', diagnostics: { incompleteReason: reason === 'content_filter' ? reason : 'unknown' } });
    expect(JSON.stringify(error)).not.toContain('SECRET');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['reasoning', 'reasoning.effort'])('omits only an explicitly unsupported reasoning hint (%s)', async parameter => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      error: { code: 'unsupported_parameter', param: parameter },
    }), { status: 400 })).mockImplementation(async () => new Response(JSON.stringify(responseObject('done'))));
    const client = new ResponsesClient(aiConfig);
    const auxiliary = { ...request, purpose: 'checkpoint' as const, stream: false, tools: undefined, reasoning: { effort: 'low' as const } };
    await client.create(auxiliary, new AbortController().signal);
    await client.create(auxiliary, new AbortController().signal);
    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(init!.body as string));
    expect(bodies[0].reasoning).toEqual({ effort: 'low' });
    expect(bodies[1]).not.toHaveProperty('reasoning');
    expect(bodies[2]).not.toHaveProperty('reasoning');
    expect(bodies.every(body => body.store === false && body.input[0].content === 'Inspect')).toBe(true);
    expect((fetch.mock.calls[0][1]!.headers as any)['Idempotency-Key']).not.toBe((fetch.mock.calls[1][1]!.headers as any)['Idempotency-Key']);
  });

  it('does not reinterpret an incomplete store:true response as recoverable token exhaustion', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      ...responseObject('limited', '', [], { store: true }), status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
    })));
    await expect(new ResponsesClient(aiConfig).create({ ...request, purpose: 'checkpoint', stream: false }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'responses_storage' });
  });

  it('preflights the exact serialized payload including output reserve without sending a request', async () => {
    const client = new ResponsesClient({ ...aiConfig, context_window: 64_000 });
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([{ type: 'response.completed', response: responseObject('done') }]));
    expect(client.canFit(request)).toBe(true);
    const oversized = { ...request, instructions: '界'.repeat(60_000) };
    expect(client.canFit(oversized)).toBe(false);
    await expect(client.create(oversized, new AbortController().signal)).rejects.toMatchObject({ code: 'responses_budget' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('normalizes only HTTPS roots/responses, preserving credential-bound path case', () => {
    expect(normalizeAIBaseUrl('https://API.EXAMPLE.COM/V1/responses/')).toBe('https://api.example.com/V1');
    for (const address of ['http://example.com/v1', 'https://user:secret@example.com/v1', 'https://example.com/v1?key=secret',
      'https://example.com/v1#fragment', 'https://example.com/v1/chat/completions', 'https://example.com/v1/models', 'garbage']) {
      expect(() => normalizeAIBaseUrl(address)).toThrow();
    }
  });

  it('handles UTF-8/chunk boundaries and CRLF, using completed output and call_id', async () => {
    const call = functionCall();
    const onText = vi.fn();
    const mock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { type: 'response.output_item.added', item: { ...call, arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: call.id, delta: '{' },
      { type: 'response.reasoning_text.delta', delta: 'PRIVATE REASONING' },
      { type: 'response.output_text.delta', delta: '检查服务器' },
      { type: 'response.completed', response: responseObject('resp_1', '检查服务器', [call]) },
    ], 3, true));
    const result = await new ResponsesClient({ ...aiConfig, base_url: aiConfig.base_url + '/responses' }).create(request, new AbortController().signal, onText);
    expect(result.calls[0].call_id).toBe('call_1');
    expect(onText).toHaveBeenCalledExactlyOnceWith('检查服务器');
    expect(result.usage?.input_tokens_details?.cached_tokens).toBe(80);
    expect(mock).toHaveBeenCalledWith(aiConfig.base_url + '/responses', expect.objectContaining({ redirect: 'manual' }));
  });

  it.each([
    { details: { cached_tokens: 0 }, expected: 0 },
    { details: { cached_tokens: 80 }, expected: 80 },
    { details: undefined, expected: undefined },
    { details: 'malformed', expected: undefined },
    { details: { cached_tokens: -1 }, expected: undefined },
    { details: { cached_tokens: 0.5 }, expected: undefined },
    { details: { cached_tokens: 101 }, expected: undefined },
    { details: { cached_tokens: '0' }, expected: undefined },
  ])('reports cache tokens only for valid counters ($details)', async ({ details, expected }) => {
    const fixture = responseObject('resp_usage');
    const response = { ...fixture, usage: { ...fixture.usage, input_tokens_details: details } };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([{ type: 'response.completed', response }]));
    const result = await new ResponsesClient(aiConfig).create(request, new AbortController().signal);
    expect(result.usage?.input_tokens).toBe(100);
    expect(result.usage?.input_tokens_details?.cached_tokens).toBe(expected);
  });

  it.each([
    { input: undefined, cached: 80, budget: 0 },
    { input: undefined, cached: 0, budget: 0 },
    { input: '100', cached: 80, budget: 0 },
    { input: -1, cached: 0, budget: 0 },
    { input: 10.5, cached: 11, budget: 11 },
    { input: 100.1, cached: 0, budget: 100 },
    { input: 10_000_001, cached: 80, budget: 0 },
  ])('excludes invalid cache denominators without losing general usage: %j', async ({ input, cached, budget }) => {
    const fixture = responseObject('resp_usage');
    const usage = { ...fixture.usage, input_tokens: input, input_tokens_details: { cached_tokens: cached } };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ...fixture, usage }));
    const result = await new ResponsesClient(aiConfig).create(request, new AbortController().signal);
    expect(result.usage?.input_tokens_details).toBeUndefined();
    expect(result.usage?.input_tokens).toBe(budget);
    expect(result.usage?.output_tokens).toBe(20);
  });

  it.each(['response.incomplete', 'response.failed', 'error'])('does not accept %s as successful output', async type => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([{ type, response: { status: 'incomplete' } }]));
    await expect(new ResponsesClient(aiConfig).create(request, new AbortController().signal)).rejects.toThrow();
  });

  it('rejects EOF without completed and never retries a started stream', async () => {
    const mock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([{ type: 'response.output_text.delta', delta: 'partial' }]));
    await expect(new ResponsesClient(aiConfig).create(request, new AbortController().signal)).rejects.toMatchObject({ code: 'responses_stream' });
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it.each([false, undefined])('accepts stateless responses without a storage echo (%s)', async store => {
    const response = { ...responseObject('resp_1'), store };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([{ type: 'response.completed', response }]));
    expect((await new ResponsesClient(aiConfig).create(request, new AbortController().signal)).text).toBe('Complete.');
  });

  it('rejects explicit storage and duplicate call IDs', async () => {
    const mock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([{ type: 'response.completed',
      response: { ...responseObject('resp_2'), store: true } }]));
    await expect(new ResponsesClient(aiConfig).create(request, new AbortController().signal)).rejects.toMatchObject({ code: 'responses_storage' });
    mock.mockResolvedValue(sse([{ type: 'response.completed', response: responseObject('resp_3', '', [functionCall(), functionCall()]) }]));
    await expect(new ResponsesClient(aiConfig).create(request, new AbortController().signal)).rejects.toMatchObject({ code: 'responses_invalid' });
  });

  it('rejects incomplete function items and legacy payloads', async () => {
    const mock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([{ type: 'response.completed', response: responseObject('resp_1', '', [{ ...functionCall(), status: 'in_progress' } as any]) }]));
    await expect(new ResponsesClient(aiConfig).create(request, new AbortController().signal)).rejects.toThrow();
    mock.mockResolvedValue(sse([{ choices: [{ delta: { content: 'old format' } }] }]));
    await expect(new ResponsesClient(aiConfig).create(request, new AbortController().signal)).rejects.toThrow();
  });

  it('blocks redirects and never exposes upstream error bodies/keys', async () => {
    const mock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(aiConfig.api_key, { status: 302 }));
    await expect(new ResponsesClient(aiConfig).create(request, new AbortController().signal)).rejects.toMatchObject({ code: 'responses_redirect' });
    mock.mockResolvedValue(new Response(aiConfig.api_key, { status: 401 }));
    await expect(new ResponsesClient(aiConfig).create(request, new AbortController().signal)).rejects.toMatchObject({ message: 'responses_http', status: 401 });
  });

  it('aborts a blocked body read promptly', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new ReadableStream({ start() {} }), { headers: { 'Content-Type': 'text/event-stream' } }));
    const controller = new AbortController();
    const pending = new ResponsesClient(aiConfig).create(request, controller.signal);
    controller.abort(new Error('stopped'));
    await expect(pending).rejects.toThrow('stopped');
  });

  it('reads auxiliary structured output without tools, storage, or a response chain', async () => {
    const body = responseObject('resp_aux', '{"workLog":null,"knowledge":[]}', [], { store: false });
    const mock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body)));
    const result = await new ResponsesClient(aiConfig).create({ ...request, tools: undefined, stream: false }, new AbortController().signal);
    expect(JSON.parse(result.text).workLog).toBeNull();
    const sent = JSON.parse(mock.mock.calls[0][1]?.body as string);
    expect(sent).not.toHaveProperty('messages');
    expect(sent).not.toHaveProperty('previous_response_id');
  });

  it('bounds malformed event buffering', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('data: ' + 'x'.repeat(1_000_001), { headers: { 'Content-Type': 'text/event-stream' } }));
    await expect(new ResponsesClient(aiConfig).create(request, new AbortController().signal)).rejects.toMatchObject({ code: 'responses_invalid' });
  });

  it('never sends storage/chaining overrides supplied at runtime', async () => {
    const mock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([{ type: 'response.completed', response: responseObject('resp_1') }]));
    await new ResponsesClient(aiConfig).create({ ...request, store: true, truncation: 'auto', previous_response_id: 'ignored' } as any, new AbortController().signal);
    const sent = JSON.parse(mock.mock.calls[0][1]?.body as string);
    expect(sent.store).toBe(false);
    expect(sent).not.toHaveProperty('truncation');
    expect(sent).not.toHaveProperty('previous_response_id');
  });

  it('treats HTTP failures uniformly without exposing provider bodies', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('SECRET_PROVIDER_BODY', { status: 400 }));
    await expect(new ResponsesClient(aiConfig).create(request, new AbortController().signal)).rejects.toMatchObject({ code: 'responses_http', message: 'responses_http' });
  });

  it('preserves complete native reasoning and messages for replay without exposing reasoning as text', async () => {
    const body = responseObject('resp_1', 'Visible', [functionCall()]);
    (body.output as any[]).unshift({ type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'PRIVATE' }] });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([{ type: 'response.completed', response: body }]));
    const onText = vi.fn();
    const result = await new ResponsesClient(aiConfig).create(request, new AbortController().signal, onText);
    expect(result.output).toEqual(body.output);
    expect(result.text).toBe('Visible');
    expect(onText).not.toHaveBeenCalled();
  });

  it('accepts reasoning items with empty or optional summary from compatible providers without breaking tool flow', async () => {
    const body = responseObject('resp_1', 'Ready', [functionCall()]);
    (body.output as any[]).unshift({ type: 'reasoning', id: 'rs_openrouter', summary: [] });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([{ type: 'response.completed', response: body }]));
    const result = await new ResponsesClient(aiConfig).create(request, new AbortController().signal);
    expect(result.calls).toHaveLength(1);
    expect(result.output.some(item => item.type === 'reasoning')).toBe(true);
  });

  it('handles terminal data: [DONE] frame and unknown proxy SSE events gracefully', async () => {
    const body = responseObject('resp_1', '服务器硬件正常。');
    // 模拟网关在 completed 之后甚至粘包发来 data: [DONE]
    const customStream = new Response(new ReadableStream({
      async start(controller) {
        const text = 'event: ping\ndata: {"type":"ping"}\n\n' +
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"服务器硬件正常。"}\n\n' +
          `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: body })}\n\n` +
          'data: [DONE]\n\n';
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(customStream);
    const onText = vi.fn();
    const result = await new ResponsesClient(aiConfig).create(request, new AbortController().signal, onText);
    expect(result.text).toBe('服务器硬件正常。');
    expect(onText).toHaveBeenCalledWith('服务器硬件正常。');
  });

  it('normalizes tool call identifier across call_id, callId, and id formats and accepts omitted item status', async () => {
    const body = {
      id: 'resp_call_id',
      status: 'completed',
      output: [
        {
          type: 'function_call',
          callId: 'call_camel_case',
          name: 'execute_command',
          arguments: '{"command":"df -h","timeout_ms":null}',
          // 故意不传 item.status，模拟 OpenRouter / 第三方服务商常见返回
        },
      ],
      usage: { input_tokens: 100.5, output_tokens: 20.2, total_tokens: 120.7,
        output_tokens_details: { reasoning_tokens: 30 } }, // 浮点数与倒挂元数据容错
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([{ type: 'response.completed', response: body }]));
    const result = await new ResponsesClient(aiConfig).create(request, new AbortController().signal);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0].call_id).toBe('call_camel_case');
    expect(result.calls[0].status).toBe('completed');
    expect(result.usage?.input_tokens).toBe(101);
  });

  it('does not execute calls alongside a model refusal', async () => {
    const body = responseObject('resp_1', '', [functionCall()]);
    (body.output as any[]).push({ type: 'message', id: 'msg_refusal', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'Declined' }] });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([{ type: 'response.completed', response: body }]));
    await expect(new ResponsesClient(aiConfig).create(request, new AbortController().signal)).rejects.toMatchObject({ code: 'responses_invalid' });
  });

  it('retries only bounded transient HTTP failures with one idempotency key', async () => {
    vi.useFakeTimers();
    const mock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('retry', { status: 429 }))
      .mockResolvedValueOnce(new Response('retry', { status: 503 }))
      .mockResolvedValueOnce(sse([{ type: 'response.completed', response: responseObject('resp_1') }]));
    const pending = new ResponsesClient(aiConfig).create(request, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(3000);
    expect((await pending).id).toBe('resp_1');
    const keys = mock.mock.calls.map(([, init]) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('User-Agent')).toBe(`CloudSSH/${APP_VERSION}`);
      return headers.get('Idempotency-Key');
    });
    expect(keys).toHaveLength(3); expect(new Set(keys).size).toBe(1);
  });

  it('uses strict schemas while providing resilient coercion for smaller/varying models', () => {
    for (const tool of AGENT_TOOLS) {
      expect(tool).not.toHaveProperty('function');
      expect(tool.parameters.required).toEqual(Object.keys(tool.parameters.properties));
      expect(tool.parameters.additionalProperties).toBe(false);
    }
    // 标准完整参数
    expect(parseToolArguments('execute_command', '{"command":"df -h","timeout_ms":null}')).toEqual({ command: 'df -h', timeout_ms: null });
    // 弱模型常见容错：漏传可选为null的字段，回退默认 null
    expect(parseToolArguments('execute_command', '{"command":"df -h"}')).toEqual({ command: 'df -h', timeout_ms: null });
    // 弱模型常见容错：数字以字符串传参，自动类型软转换
    expect(parseToolArguments('execute_command', '{"command":"df -h","timeout_ms":"15000"}')).toEqual({ command: 'df -h', timeout_ms: 15000 });
    // 弱模型常见容错：多余幻觉字段静默忽略
    expect(parseToolArguments('execute_command', '{"command":"df -h","timeout_ms":null,"extra":"noise"}')).toEqual({ command: 'df -h', timeout_ms: null });
    // 弱模型常见容错：参数外层包裹 markdown ```json 标记
    expect(parseToolArguments('execute_command', '```json\n{"command":"df -h"}\n```')).toEqual({ command: 'df -h', timeout_ms: null });
    // 弱模型常见容错：空字符串在允许为 null 字段上安全归一为 null
    expect(parseToolArguments('docker_manage', '{"action":"ps","target":"","options":""}')).toEqual({ action: 'ps', target: null, options: null });

    // 真正非法的参数依然严格抛错
    for (const args of ['not JSON', '[]', '{"command":5,"timeout_ms":null}', '{"command":"   "}', '{"command":"df","timeout_ms":999999}']) {
      expect(() => parseToolArguments('execute_command', args)).toThrow();
    }
    expect(() => parseToolArguments('unknown', '{}')).toThrow();
    expect(() => parseToolArguments('docker_manage', '{"action":"logs","target":null,"options":null}')).toThrow();
  });
});
