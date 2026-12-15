import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_VERSION } from '../../../src/version';
import { AgentCore } from '../../../src/worker/agent/core';
import { distillMemory } from '../../../src/worker/agent/memory';
import { ResponsesClient, type ResponseRequest } from '../../../src/worker/agent/responses-client';
import { validateBaseUrlWithDNS } from '../../../src/worker/agent/ssrf';
import { TerminalContext } from '../../../src/worker/agent/terminal-context';
import { aiConfig, functionCall, reply, responseObject } from './responses-fixtures';

vi.mock('../../../src/worker/agent/ssrf', () => ({
  validateBaseUrlWithDNS: vi.fn(async () => ({ valid: true })),
}));

afterEach(() => vi.restoreAllMocks());

const GO_ROOT = 'https://opencode.ai/inference/go/openai/v1';
const SESSION_HEADER = 'x-opencode-session';
const goConfig = { ...aiConfig, base_url: GO_ROOT };
const request: ResponseRequest = {
  input: [{ role: 'user', content: 'Inspect' }],
  instructions: 'CloudSSH test instructions',
  stream: true,
  max_output_tokens: 2048,
  prompt_cache_key: 'unchanged-cache-key',
};

function sessionHeader(init?: RequestInit): string | null {
  return new Headers(init?.headers).get(SESSION_HEADER);
}

function requestBody(init?: RequestInit) {
  return JSON.parse(String(init?.body));
}

describe('Responses provider presets', () => {
  it('uses a conversation-scoped Go header across native tool calls and new turns, but not after reset or across agents', async () => {
    const exec = vi.fn(async (_command: string) => ({ stdout: 'fake output', stderr: '', exitCode: 0 }));
    const newAgent = () => new AgentCore(new TerminalContext(), () => {}, async () => goConfig, exec, async () => false);
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(reply('tool_response', '', [functionCall()]))
      .mockImplementation(async () => reply('done'));
    const agent = newAgent();

    await agent.handleAgentStart('1', 'Inspect memory');
    await agent.handleAgentStart('1', 'Explain the result');
    agent.resetSession();
    await agent.handleAgentStart('1', 'Start over');
    await newAgent().handleAgentStart('1', 'Separate SSH session');

    expect(fetch).toHaveBeenCalledTimes(5);
    const sessions = fetch.mock.calls.map(([, init]) => sessionHeader(init));
    expect(sessions[0]).toMatch(/^[a-f\d-]{36}$/);
    expect(sessions.slice(0, 3)).toEqual(Array(3).fill(sessions[0]));
    expect(sessions.every(Boolean)).toBe(true);
    expect(new Set(sessions).size).toBe(3);
    expect(exec.mock.calls.filter(([command]) => command === 'free -m')).toHaveLength(1);
    expect(requestBody(fetch.mock.calls[1][1])).toMatchObject({
      input: expect.arrayContaining([
        expect.objectContaining({ type: 'function_call_output', call_id: 'call_1' }),
      ]),
    });
    for (const [url, init] of fetch.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(url).toBe(`${GO_ROOT}/responses`);
      expect(init?.redirect).toBe('manual');
      expect(headers.get('User-Agent')).toBe(`CloudSSH/${APP_VERSION}`);
      expect(headers.get('Authorization')).toBe(`Bearer ${goConfig.api_key}`);
      expect(headers.get('Idempotency-Key')).not.toBe(sessionHeader(init));
      expect(requestBody(init)).toMatchObject({ store: false, stream: true });
      expect(requestBody(init)).not.toHaveProperty(SESSION_HEADER);
    }
  });

  it.each([
    '/inference/go/openai/v1',
    '/inference/go/v1',
    '/inference/go/openai/v2',
  ])('preserves routing and the configured URL across both HTTP and compatibility retries for %s', async path => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '0' } }))
      .mockResolvedValueOnce(Response.json({ error: { code: 'unsupported_parameter', param: 'prompt_cache_key' } }, {
        status: 400,
      }))
      .mockImplementation(async () => reply('done'));
    const base_url = ` https://OPENCODE.ai${path}/responses/ `;
    const client = new ResponsesClient({ ...goConfig, base_url }, 'test-conversation');
    const onText = vi.fn();

    await expect(client.create(request, new AbortController().signal, onText)).resolves.toMatchObject({ text: 'Complete.' });
    expect(onText).toHaveBeenCalledExactlyOnceWith('Complete.');
    expect(fetch).toHaveBeenCalledTimes(3);
    const [rateLimited, retried, compatible] = fetch.mock.calls.map(([url, init]) => {
      expect(url).toBe(`https://opencode.ai${path}/responses`);
      expect(sessionHeader(init)).toBe('test-conversation');
      expect(new Headers(init?.headers).get('User-Agent')).toBe(`CloudSSH/${APP_VERSION}`);
      return { body: requestBody(init), id: new Headers(init?.headers).get('Idempotency-Key') };
    });
    expect(retried).toEqual(rateLimited);
    expect(compatible.id).not.toBe(retried.id);
    expect(compatible.body).not.toHaveProperty('prompt_cache_key');
    expect(compatible.body).not.toHaveProperty('instructions');
    expect(compatible.body).toMatchObject({ store: false,
      input: [{ role: 'developer', content: request.instructions }, ...request.input],
    });
  });

  it('gives checkpoint summaries and background memory separate routing sessions, stable within each request', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '0' } }))
      .mockResolvedValueOnce(Response.json(responseObject('checkpoint')))
      .mockResolvedValueOnce(Response.json(responseObject('memory', '{"workLog":null,"knowledge":[]}')))
      .mockResolvedValueOnce(Response.json(responseObject('other_memory', '{"workLog":null,"knowledge":[]}')));
    const signal = new AbortController().signal;
    const client = new ResponsesClient(goConfig, 'chat-id');
    await client.create({ ...request, purpose: 'checkpoint', stream: false }, signal);
    const task = { taskId: 'task-1', goal: 'Inspect', conversation: 'Test conversation', locale: 'en-US', timezone: 'UTC' } as const;
    const memory = { revision: 1, workLogs: [], knowledge: [] };
    for (let i = 0; i < 2; i++) {
      await expect(distillMemory(goConfig, task, memory, signal)).resolves.toEqual({
        expectedRevision: 1, workLog: null, knowledge: [],
      });
    }
    const sessions = fetch.mock.calls.map(([, init]) => sessionHeader(init));
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(sessions.every(id => id && id !== 'chat-id')).toBe(true);
    expect(sessions[0]).toBe(sessions[1]);
    expect(new Set(sessions).size).toBe(3);
  });

  it.each([
    aiConfig.base_url,
    'https://proxy.example.com/inference/go/openai/v1',
    'https://opencode.ai.example.com/inference/go/openai/v1',
    'https://www.opencode.ai/inference/go/openai/v1',
    'https://opencode.ai:8443/inference/go/openai/v1',
    'https://opencode.ai/inference/go/openai/V1',
    'https://opencode.ai/inference/go',
    'https://opencode.ai/inference/go/anthropic/v1',
    'https://opencode.ai/inference/go/v1/child',
    'https://opencode.ai/inference/go-other/v1',
    'https://opencode.ai/inference/openai/v1',
  ])('sends the default User-Agent without the Go session header for %s', async base_url => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => reply('done'));
    await new ResponsesClient({ ...aiConfig, base_url }, 'not-a-header-for-this-provider')
      .create(request, new AbortController().signal);
    const [url, init] = fetch.mock.calls[0];
    const headers = new Headers(init?.headers);
    expect(url).toBe(`${base_url}/responses`);
    expect(headers.has(SESSION_HEADER)).toBe(false);
    expect(headers.get('User-Agent')).toBe(`CloudSSH/${APP_VERSION}`);
    expect(requestBody(init).prompt_cache_key).toBe(request.prompt_cache_key);
  });

  it('still validates the official address and never forwards Go headers or credentials on redirect', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, {
      status: 307, headers: { Location: 'https://proxy.example.com/responses' },
    }));
    const client = new ResponsesClient(goConfig, 'test-conversation');
    const signal = new AbortController().signal;
    vi.mocked(validateBaseUrlWithDNS).mockResolvedValueOnce({ valid: false });
    await expect(client.create(request, signal)).rejects.toMatchObject({ code: 'responses_address' });
    expect(fetch).not.toHaveBeenCalled();

    await expect(client.create(request, signal)).rejects.toMatchObject({ code: 'responses_redirect' });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${GO_ROOT}/responses`, expect.objectContaining({ redirect: 'manual' }));
  });
});
