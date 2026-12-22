import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeAIBaseUrl } from '../../../src/ai-endpoint';
import { APP_VERSION } from '../../../src/version';
import { distillMemory } from '../../../src/worker/agent/memory';
import { MEMORY_FORMAT } from '../../../src/worker/agent/prompt';
import { ResponsesClient } from '../../../src/worker/agent/responses-client';
import { retryAfterMs } from '../../../src/worker/agent/responses-errors';
import { AGENT_TOOLS, parseToolArguments } from '../../../src/worker/agent/tools';
import { aiConfig, functionCall, responseObject, sse } from './responses-fixtures';

vi.mock('../../../src/worker/agent/ssrf', () => ({ validateBaseUrlWithDNS: async () => ({ valid: true }) }));

const request = { input: [{ role: 'user' as const, content: 'Inspect' }], instructions: 'Stable', stream: true, tools: AGENT_TOOLS, max_output_tokens: 8192 };
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('Responses protocol and execution boundary', () => {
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

describe('Native stateless Responses compatibility & capability fallback', () => {
  const compatReq = { ...request, instructions: 'Stable instructions', prompt_cache_key: 'cache-example' };
  const signal = () => new AbortController().signal;
  const complete = () => sse([{ type: 'response.completed', response: responseObject('resp_done') }]);
  const unsupported = (param: string, message = `Unsupported parameter: ${param}`) =>
    new Response(JSON.stringify({ error: { code: 'unsupported_parameter', param, message } }), { status: 400 });

  it('preserves standard opaque reasoning, content, status and assistant phase without exposing reasoning', async () => {
    const body: any = responseObject('resp_native', 'Visible only');
    body.output[0].phase = 'final_answer';
    body.output.unshift({ type: 'reasoning', id: 'rs_native', summary: [], status: 'completed',
      encrypted_content: 'OPAQUE_REASONING', content: [{ type: 'reasoning_text', text: 'PRIVATE_REASONING' }] });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([{ type: 'response.completed', response: body }]));
    const text = vi.fn();
    const result = await new ResponsesClient(aiConfig).create(compatReq, signal(), text);
    expect(result.output).toEqual(body.output);
    expect(result.text).toBe('Visible only');
    expect(text).not.toHaveBeenCalled();
  });

  it('does not fabricate item IDs, keeps callId alias with completed status, and rejects malformed items', async () => {
    const body: any = responseObject('resp_no_item_ids', 'Done');
    delete body.output[0].id;
    body.output.unshift({ type: 'reasoning', summary: [], encrypted_content: 'opaque' },
      { type: 'function_call', callId: 'actual-call', name: 'list_processes', arguments: '{}' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([{ type: 'response.completed', response: body }]));
    const result = await new ResponsesClient(aiConfig).create(compatReq, signal());
    expect(result.output.every(item => !('id' in item))).toBe(true);
    expect(result.calls[0].call_id).toBe('actual-call');
    expect(result.calls[0].status).toBe('completed');

    for (const item of [
      { ...functionCall(), call_id: undefined },
      { ...functionCall(), status: 'failed' },
      { ...functionCall(), status: 'in_progress' },
      { type: 'reasoning', id: 'rs_bad', summary: [], encrypted_content: { unsafe: true } },
    ]) {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([{ type: 'response.completed',
        response: responseObject('resp_bad', '', [item as any]) }]));
      await expect(new ResponsesClient(aiConfig).create(compatReq, signal())).rejects.toMatchObject({ code: 'responses_invalid' });
    }
  });

  it('permits bounded continuation of opaque reasoning at token limit and accepts JSON/SSE MIME types while rejecting legacy payloads', async () => {
    const body: any = responseObject('resp_limit', '', [functionCall()]);
    body.status = 'incomplete';
    body.incomplete_details = { reason: 'max_output_tokens' };
    body.output.unshift({ type: 'reasoning', id: 'rs_limit', summary: [], encrypted_content: 'opaque' });
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([{ type: 'response.incomplete', response: body }]));
    const partial = await new ResponsesClient(aiConfig).create({ ...compatReq, allowIncomplete: true }, signal());
    expect(partial.status).toBe('incomplete');
    expect(partial.calls).toEqual([]);
    expect(partial.output).toHaveLength(1);

    fetch.mockResolvedValue(new Response(JSON.stringify(responseObject('resp_json')),
      { headers: { 'Content-Type': 'Application/JSON; charset=utf-8' } }));
    expect((await new ResponsesClient(aiConfig).create(compatReq, signal())).text).toBe('Complete.');
    const streamed = complete();
    streamed.headers.set('Content-Type', 'Text/Event-Stream; charset=utf-8');
    fetch.mockResolvedValue(streamed);
    expect((await new ResponsesClient(aiConfig).create(compatReq, signal())).text).toBe('Complete.');

    fetch.mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: 'legacy' } }] }),
      { headers: { 'Content-Type': 'application/json' } }));
    await expect(new ResponsesClient(aiConfig).create(compatReq, signal())).rejects.toThrow();
    fetch.mockResolvedValue(sse([{ choices: [{ delta: { content: 'legacy' } }] }]));
    await expect(new ResponsesClient(aiConfig).create(compatReq, signal())).rejects.toThrow();
  });

  it('returns format error without retrying a rejected leading instruction and ignores unrelated role failures', async () => {
    for (const { status, body } of [
      { status: 400, body: { error: { code: 'unsupported_value', param: 'input[0].role' } } },
      { status: 422, body: { error: { code: 'invalid_value', param: 'input.0.role', message: "Invalid value: 'developer'. Supported values are user and assistant." } } },
      { status: 400, body: { error: { message: 'Unsupported role: developer' } } },
      { status: 400, body: { detail: 'Unsupported role: developer. The gateway does not store prompts.' } },
      { status: 400, body: { error: { type: 'unsupported_value', param: 'input[0].role' } } },
      { status: 400, body: { error: { code: 'missing_required_parameter', param: 'instructions' } } },
      { status: 422, body: { detail: 'Instructions are required.' } },
    ]) {
      const fetch = vi.spyOn(globalThis, 'fetch');
      fetch.mockReset().mockResolvedValue(Response.json(body, { status }));
      await expect(new ResponsesClient(aiConfig).create(compatReq, signal())).rejects.toMatchObject({
        code: 'responses_instruction_format', status,
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      const initial = JSON.parse(fetch.mock.calls[0][1]!.body as string);
      expect(initial.input).toEqual([{ role: 'developer', content: compatReq.instructions }, ...compatReq.input]);
      expect(initial).not.toHaveProperty('instructions');
    }

    for (const { status, ...error } of [
      { status: 400, code: 'unsupported_value', param: 'input[1].role', message: 'Unsupported role: developer' },
      { status: 400, code: 'unsupported_parameter', param: 'instructions', message: 'Unknown parameter: instructions' },
      { status: 400, code: 'context_length_exceeded', param: 'input[0].role', message: 'Unsupported role: developer' },
      { status: 401, code: 'unsupported_value', param: 'input[0].role', message: 'Unsupported role: developer' },
      { status: 400, code: 'invalid_request_error', param: 'input', message: 'example text: Instructions are required.' },
    ]) {
      const fetch = vi.spyOn(globalThis, 'fetch');
      fetch.mockReset().mockResolvedValue(Response.json({ error }, { status }));
      await expect(new ResponsesClient(aiConfig).create(compatReq, signal())).rejects.toMatchObject({ code: 'responses_http', status });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it('does not learn optional parameters from unrelated prose, and omits only explicitly named options', async () => {
    for (const error of [
      { detail: 'Unsupported file type in the vector store.' },
      { message: 'The vector store is not supported.' },
      { message: 'invalid_request_error: The vector store is not supported.' },
      { message: 'json: unknown field "store-metadata"' },
      { message: 'Unknown parameter: store.metadata' },
      { message: 'invalid_request_error: store-metadata is not supported' },
      { type: 'unsupported_parameter', param: 'store' },
      { param: 'input[1].role', message: 'Unsupported role. Do not include extra messages.' },
    ]) {
      const fetch = vi.spyOn(globalThis, 'fetch');
      fetch.mockReset()
        .mockResolvedValueOnce(Response.json(error, { status: 400 }))
        .mockResolvedValueOnce(complete());
      const client = new ResponsesClient(aiConfig);
      await expect(client.create(compatReq, signal())).rejects.toMatchObject({ code: 'responses_http' });
      expect(fetch).toHaveBeenCalledOnce();
      await client.create(compatReq, signal());
      expect(fetch.mock.calls[1][1]?.body).toBe(fetch.mock.calls[0][1]?.body);
    }

    for (const message of [
      "Unknown parameter: 'include'. See instructions for supported parameters.",
      "The parameter 'include' is not supported.",
      "This endpoint does not support the 'include' parameter.",
      'invalid_request_error: invalid_request_error: include is not supported',
      'json: unknown field "include"',
    ]) {
      const fetch = vi.spyOn(globalThis, 'fetch');
      fetch.mockReset()
        .mockResolvedValueOnce(Response.json({ error: { message } }, { status: 422 }))
        .mockResolvedValueOnce(complete());
      await new ResponsesClient(aiConfig).create(compatReq, signal());
      const [original, retry] = fetch.mock.calls.map(([, init]) => JSON.parse(init!.body as string));
      expect(original).toHaveProperty('include');
      delete original.include;
      expect(retry).toEqual(original);
    }
  });

  it('keeps streaming failures unretried, keeps auxiliary prompts distinct, and isolates committed omissions by purpose', async () => {
    const streamFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { type: 'response.output_text.delta', delta: 'Partial' },
      { type: 'error', error: { code: 'unsupported_value', param: 'input[0].role' } },
    ]));
    const onText = vi.fn();
    await expect(new ResponsesClient(aiConfig).create(compatReq, signal(), onText)).rejects.toMatchObject({
      code: 'responses_failed', diagnostics: { stage: 'stream' },
    });
    expect(streamFetch).toHaveBeenCalledTimes(1);
    expect(onText).toHaveBeenCalledExactlyOnceWith('Partial');

    const auxFetch = vi.spyOn(globalThis, 'fetch');
    auxFetch.mockReset()
      .mockResolvedValueOnce(Response.json({ detail: 'Instructions are required' }, { status: 400 }))
      .mockResolvedValueOnce(complete());
    const auxClient = new ResponsesClient(aiConfig);
    await expect(auxClient.create({ ...compatReq, purpose: 'checkpoint', stream: false }, signal()))
      .rejects.toMatchObject({ code: 'responses_http' });
    await auxClient.create(compatReq, signal());
    const [checkpoint, main] = auxFetch.mock.calls.map(([, init]) => JSON.parse(init!.body as string));
    expect(checkpoint.instructions).toBe(compatReq.instructions);
    expect(main.input[0]).toEqual({ role: 'developer', content: compatReq.instructions });

    const bodies: any[] = [];
    let call = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      bodies.push(JSON.parse(init!.body as string));
      call++;
      if (call === 1) return unsupported('prompt_cache_key');
      if (call === 2) return Response.json({ error: { code: 'invalid_request_error', message: 'other failure' } }, { status: 400 });
      if (call === 3) return complete();
      if (call === 4) return unsupported('include');
      if (call === 5) return Response.json(responseObject('resp_cp', 'summary'));
      return complete();
    });
    const client = new ResponsesClient(aiConfig);
    await expect(client.create(compatReq, signal())).rejects.toMatchObject({ code: 'responses_http', status: 400 });
    await client.create(compatReq, signal());
    expect(bodies[0]).toHaveProperty('prompt_cache_key');
    expect(bodies[1]).not.toHaveProperty('prompt_cache_key');
    expect(bodies[2]).toHaveProperty('prompt_cache_key');
    await client.create({ ...compatReq, purpose: 'checkpoint', stream: false, tools: undefined }, signal());
    expect(bodies[3]).toHaveProperty('include');
    expect(bodies[4]).not.toHaveProperty('include');
    await client.create(compatReq, signal());
    expect(bodies[5]).toHaveProperty('include');
  });

  it('learns unsupported options per client with fresh idempotency keys, bounds corrections to 6, and handles schema/store fallbacks', async () => {
    const bodies: any[] = [];
    const keys: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      bodies.push(JSON.parse(init!.body as string));
      keys.push((init!.headers as Record<string, string>)['Idempotency-Key']);
      if (bodies.length === 1) return unsupported('prompt_cache_key');
      if (bodies.length === 2) return unsupported('tools[0].strict');
      return complete();
    });
    const client = new ResponsesClient(aiConfig);
    await client.create(compatReq, signal());
    await client.create(compatReq, signal());
    expect(bodies[0].tools[0].strict).toBe(true);
    expect(bodies[3]).not.toHaveProperty('prompt_cache_key');
    expect(bodies[3].tools.every((tool: any) => !('strict' in tool))).toBe(true);
    expect(new Set(keys.slice(0, 3)).size).toBe(3);
    expect(AGENT_TOOLS.every(tool => tool.strict)).toBe(true);
    await new ResponsesClient(aiConfig).create(compatReq, signal());
    expect(bodies[4]).toHaveProperty('prompt_cache_key');

    // Six distinct unsupported options (incl. store -> omitted, never flipped true)
    const options = ['store', 'prompt_cache_key', 'include', 'parallel_tool_calls', 'tool_choice', 'tools[0].strict'];
    let idx = 0;
    const seqFetch = vi.spyOn(globalThis, 'fetch');
    seqFetch.mockReset().mockImplementation(async () =>
      idx < options.length ? unsupported(options[idx++]) : complete());
    await new ResponsesClient(aiConfig).create(compatReq, signal());
    expect(seqFetch).toHaveBeenCalledTimes(7);
    const final = JSON.parse(seqFetch.mock.calls[6][1]!.body as string);
    expect(final).not.toHaveProperty('store');
    expect(final.tools[0]).not.toHaveProperty('strict');

    // Already-absent option stops after 2 attempts
    const loopFetch = vi.spyOn(globalThis, 'fetch');
    loopFetch.mockReset().mockImplementation(async () => unsupported('prompt_cache_key'));
    await expect(new ResponsesClient(aiConfig).create(compatReq, signal())).rejects.toMatchObject({ status: 400 });
    expect(loopFetch).toHaveBeenCalledTimes(2);

    // Essential fields / unrelated errors never downgrade
    for (const [code, param, message] of [
      ['invalid_request_error', 'model', 'invalid request'],
      ['context_length_exceeded', 'prompt_cache_key', 'unsupported prompt_cache_key'],
      ['unsupported_parameter', 'tools', 'tools not supported'],
      ['invalid_api_key', 'prompt_cache_key', 'unsupported prompt_cache_key'],
      ['unsupported_value', 'max_output_tokens', 'maximum is 4096'],
    ]) {
      const f = vi.spyOn(globalThis, 'fetch');
      f.mockReset().mockResolvedValue(Response.json({ error: { code, param, message } }, { status: 400 }));
      await expect(new ResponsesClient(aiConfig).create(compatReq, signal())).rejects.toMatchObject({ code: 'responses_http', status: 400 });
      expect(f).toHaveBeenCalledTimes(1);
    }

    // JSON schema fallback for auxiliary memory
    const output = JSON.stringify({
      workLog: { mode: 'create', title: 'Inspect Linux', summary: 'Linux inspected' },
      knowledge: [{ action: 'set', category: 'config', key: 'os_name', value: 'Linux' }],
    });
    const memFetch = vi.spyOn(globalThis, 'fetch');
    memFetch.mockReset().mockResolvedValueOnce(unsupported('text.format'))
      .mockImplementation(async () => Response.json(responseObject('memory', output)));
    const memRes = await distillMemory({ ...aiConfig, max_output_tokens: 1024 },
      { taskId: 'task-1', goal: 'Inspect Linux', conversation: 'Linux inspected', locale: 'en-US', timezone: 'UTC' },
      { workLogs: [], knowledge: [], revision: 4 }, signal());
    expect(memRes).toMatchObject({ expectedRevision: 4, knowledge: [{ key: 'os_name', value: 'Linux' }] });
    const retryMem = JSON.parse(memFetch.mock.calls[1][1]!.body as string);
    expect(retryMem).not.toHaveProperty('text');
    expect(retryMem.instructions).toContain(JSON.stringify(MEMORY_FORMAT.schema));
    expect(retryMem.max_output_tokens).toBe(1024);
  });

  it('honors bounded Retry-After, redacts diagnostics, bounds stalled error bodies, and caps max_output_tokens', async () => {
    vi.useFakeTimers();
    const retryFetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 503, headers: { 'Retry-After': '2' } }))
      .mockResolvedValueOnce(complete());
    const pending = new ResponsesClient(aiConfig).create(compatReq, signal());
    await vi.advanceTimersByTimeAsync(1999);
    expect(retryFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    const keys = retryFetch.mock.calls.map(([, init]) => (init!.headers as Record<string, string>)['Idempotency-Key']);
    expect(keys[0]).toBe(keys[1]);
    expect(retryAfterMs('999999')).toBe(30_000);
    expect(retryAfterMs('bad')).toBeUndefined();
    vi.useRealTimers();

    // Redacted HTTP & SSE diagnostics
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ error: {
      code: 'context_length_exceeded', param: 'input', message: 'SECRET_INPUT test-key Bearer SECRET',
      request_id: 'SECRET_REQUEST_ID', extra: '<script>SECRET</script>',
    } }), { status: 400, headers: { 'x-request-id': 'SECRET_PROVIDER_HEADER' } }));
    const httpErr = await new ResponsesClient(aiConfig).create({ ...compatReq, purpose: 'checkpoint' }, signal()).catch(e => e);
    expect(httpErr.diagnostics).toMatchObject({ purpose: 'checkpoint', stage: 'http',
      providerCode: 'context_length_exceeded', parameter: 'input', requestId: expect.any(String) });
    expect(JSON.stringify(httpErr)).not.toMatch(/SECRET|test-key|Bearer/);

    const sseErrFetch = vi.spyOn(globalThis, 'fetch');
    sseErrFetch.mockReset().mockResolvedValue(sse([
      { type: 'response.output_text.delta', delta: 'partial' },
      { type: 'response.failed', response: { error: { code: 'server_error', message: 'SECRET' } } },
    ]));
    const sseErr = await new ResponsesClient(aiConfig).create(compatReq, signal()).catch(e => e);
    expect(sseErr).toMatchObject({ code: 'responses_failed', diagnostics: { stage: 'stream', providerCode: 'server_error' } });
    expect(sseErrFetch).toHaveBeenCalledOnce();
    expect(JSON.stringify(sseErr)).not.toContain('SECRET');

    // Oversized & stalled error body handling + abort
    const errFetch = vi.spyOn(globalThis, 'fetch');
    errFetch.mockReset().mockResolvedValueOnce(new Response('x'.repeat(40_000), { status: 400 }));
    await expect(new ResponsesClient(aiConfig).create(compatReq, signal())).rejects.toMatchObject({ code: 'responses_http' });
    const controller = new AbortController();
    errFetch.mockResolvedValueOnce(new Response(new ReadableStream({ start() {} }), { status: 400 }));
    const aborted = new ResponsesClient(aiConfig).create(compatReq, controller.signal);
    await vi.waitFor(() => expect(errFetch).toHaveBeenCalledTimes(2));
    controller.abort(new Error('stopped'));
    await expect(aborted).rejects.toThrow('stopped');

    const deadline = new AbortController();
    const cancel = vi.fn();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new ReadableStream({ start() {}, cancel }), { status: 400 }));
    const stalled = new ResponsesClient(aiConfig).create(compatReq, signal());
    await vi.waitFor(() => expect(timeout).toHaveBeenCalledWith(2000));
    deadline.abort(new Error('diagnostic_timeout'));
    await expect(stalled).rejects.toMatchObject({ code: 'responses_http', status: 400 });
    expect(cancel).toHaveBeenCalled();

    // Output token caps across purposes
    for (const purpose of ['main', 'checkpoint', 'memory'] as const) {
      const capFetch = vi.spyOn(globalThis, 'fetch');
      capFetch.mockReset().mockResolvedValue(complete());
      await new ResponsesClient({ ...aiConfig, context_window: 32_768, max_output_tokens: 1024 })
        .create({ ...compatReq, purpose }, signal());
      expect(JSON.parse(capFetch.mock.calls[0][1]!.body as string).max_output_tokens).toBe(1024);
    }
  });
});
