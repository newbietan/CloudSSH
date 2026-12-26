/// <reference lib="es2022" />
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/types';
import { LOCAL_AGENT_LEASE_MS } from '../../src/local-protocol';
import { LocalAgentSession } from '../../src/worker/agent/local-agent-session';
import { SSHSession } from '../../src/worker/ssh-session';
import { aiConfig, functionCall, reply, responseObject, sse } from './agent/responses-fixtures';
import { SSHSessionDO } from '../../src/worker/durable-object';
import { withUnboundAdmin } from './fixtures/unbound-admin';
import { installWebSocketUpgradeShim, type MockWebSocket } from './fixtures/ws-upgrade-shim';
import { githubSessionCookie } from './github-session-fixture';

vi.mock('../../src/worker/agent/ssrf', () => ({ validateBaseUrlWithDNS: async () => ({ valid: true }) }));
afterEach(() => vi.restoreAllMocks());

async function loadWorker() {
  const mod = await import('../../src/worker/index');
  return withUnboundAdmin(mod.default);
}

function makeFakeWs() {
  const sent: any[] = [];
  let closedCode: number | null = null;
  const ws = {
    send: vi.fn((data: string) => sent.push(JSON.parse(data))),
    close: vi.fn((code = 1000) => { closedCode = code; }),
  } as unknown as WebSocket;
  return { ws, sent, getClosedCode: () => closedCode };
}

function makeSessionEnv(userDbFetch: (req: Request) => Response | Promise<Response>): Env {
  return {
    IDLE_TIMEOUT: '0',
    USER_DB: {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn(() => ({ fetch: vi.fn(userDbFetch) })),
    } as any,
    SSH_SESSION: {
      idFromName: vi.fn(() => 'do-local-agent'),
      get: vi.fn(() => ({ fetch: vi.fn() })),
    } as any,
  } as unknown as Env;
}

describe('/api/agent/local route security', () => {
  const githubBindings = { GITHUB_CLIENT_ID: 'client', GITHUB_CLIENT_SECRET: 'secret' };
  const cookie = githubSessionCookie(42, githubBindings.GITHUB_CLIENT_SECRET);

  it('keeps the local Agent outside the hibernating SSH dispatcher with idle timeout disabled', async () => {
    installWebSocketUpgradeShim();
    const state = { acceptWebSocket: vi.fn() };
    const instance = new SSHSessionDO(state as unknown as DurableObjectState,
      makeSessionEnv(() => Response.json(aiConfig)));
    const response = await instance.fetch(new Request('https://example.test/api/agent/local', {
      headers: { Upgrade: 'websocket', 'x-agent-user-id': '7', 'x-agent-route-key': '42' },
    }));
    expect(response.status).toBe(101);
    expect(state.acceptWebSocket).not.toHaveBeenCalled();
    const server = (response.webSocket as unknown as MockWebSocket).peer!;
    const close = vi.spyOn(LocalAgentSession.prototype, 'close');
    server.close();
    expect(close).toHaveBeenCalledOnce();
  });

  it('rejects non-websocket, cross-origin, and unauthenticated requests', async () => {
    const worker = await loadWorker();
    const sshSessionFetch = vi.fn(async (req: Request) =>
      Response.json({
        userId: req.headers.get('x-agent-user-id'),
        routeKey: req.headers.get('x-agent-route-key'),
        serverId: req.headers.get('x-agent-server-id'),
        sessionId: req.headers.get('x-agent-session-id'),
        protocol: req.headers.get('Sec-WebSocket-Protocol'),
      })
    );
    const userDbFetch = vi.fn(async (req: Request) => {
      if (req.url.endsWith('/internal/route')) {
        const body = await req.json<{ input: { agentToken: string } }>();
        return body.input.agentToken === 'a'.repeat(43)
          ? Response.json({ serverId: 5, sessionId: '3403716b-be55-4573-9444-dd9e3208a025' })
          : new Response(null, { status: 403 });
      }
      if (req.url.includes('/internal/session')) {
        return Response.json({ id: 7, github_id: 42, username: 'alice', avatar_url: null });
      }
      return new Response('Not found', { status: 404 });
    });
    const env = {
      ...githubBindings,
      SSH_SESSION: { idFromName: vi.fn(() => 'do'), get: () => ({ fetch: sshSessionFetch }) } as any,
      USER_DB: { idFromName: vi.fn(() => 'udb'), get: () => ({ fetch: userDbFetch }) } as any,
    } as unknown as Env;

    const noUpgrade = await worker.fetch(
      new Request('https://app.example/api/agent/local', { headers: { Origin: 'https://app.example' } }),
      env
    );
    expect(noUpgrade.status).toBe(426);

    const crossOrigin = await worker.fetch(
      new Request('https://app.example/api/agent/local', {
        headers: { Upgrade: 'websocket', Origin: 'https://evil.example', Cookie: cookie },
      }),
      env
    );
    expect(crossOrigin.status).toBe(403);

    const unauth = await worker.fetch(
      new Request('https://app.example/api/agent/local', {
        headers: { Upgrade: 'websocket', Origin: 'https://app.example' },
      }),
      env
    );
    expect(unauth.status).toBe(401);

    const allowed = await worker.fetch(
      new Request('https://app.example/api/agent/local', {
        headers: {
          Upgrade: 'websocket',
          Origin: 'https://app.example',
          Cookie: cookie,
          'x-agent-user-id': '999',
          'x-agent-route-key': 'spoofed',
          'x-agent-server-id': '99',
          'x-agent-session-id': 'spoofed',
        },
      }),
      env
    );
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({
      userId: '7', routeKey: '42', serverId: null, sessionId: null, protocol: null,
    });
    const direct = (token: string) => worker.fetch(new Request('https://app.example/api/agent/local', {
      headers: { Upgrade: 'websocket', Origin: 'https://app.example', Cookie: cookie,
        'Sec-WebSocket-Protocol': `cloudssh-agent-v1, route.${token}` },
    }), env);
    expect((await direct('b'.repeat(43))).status).toBe(403);
    expect(await (await direct('a'.repeat(43))).json()).toMatchObject({
      serverId: '5', sessionId: '3403716b-be55-4573-9444-dd9e3208a025', protocol: 'cloudssh-agent-v1',
    });
  });
});

describe('LocalAgentSession delegated idle policy', () => {
  afterEach(() => vi.useRealTimers());

  function localEngine(idleMs = 10_000) {
    const { ws, getClosedCode } = makeFakeWs();
    const ssh = new SSHSession(ws, { close: vi.fn() } as never, {
      host: 'example.test', port: 22, username: 'user', password: '', authMethod: 'password',
    }, false, undefined, undefined, undefined, undefined, { idleTimeoutMs: idleMs });
    (ssh as any).state = 'ready';
    (ssh as any).startIdleWatchdog();
    return { ssh, getClosedCode };
  }

  it('renews during quiet cloud work, then lets both idle budgets expire during confirmation', async () => {
    vi.useFakeTimers();
    const local = localEngine();
    const cloud = makeFakeWs();
    let configure!: (response: Response) => void;
    const env = makeSessionEnv(() => new Promise(resolve => { configure = resolve; }));
    env.IDLE_TIMEOUT = '10s';
    const session = new LocalAgentSession(cloud.ws, env, '7', '42');
    const send = (type: string, fields = {}) => session.handleMessage(JSON.stringify({ type, ...fields }));
    const activities: boolean[] = [];
    vi.mocked(cloud.ws.send).mockImplementation(raw => {
      const frame = JSON.parse(String(raw));
      cloud.sent.push(frame);
      if (frame.type === 'agent_activity') {
        activities.push(frame.active);
        local.ssh.setLocalAgentActive(frame.active);
      }
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => sse([{
      type: 'response.completed', response: responseObject('r1', '', [
        functionCall('c1', 'execute_command', { command: 'rm -rf /tmp/demo', timeout_ms: 5000 }),
      ]),
    }]));
    send('agent_start', { message: 'Inspect the system' });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(activities.length).toBeGreaterThan(1);
    expect(activities.every(Boolean)).toBe(true);
    expect(cloud.getClosedCode()).toBeNull();
    expect(local.getClosedCode()).toBeNull();
    configure(Response.json(aiConfig));
    await vi.advanceTimersByTimeAsync(0);
    const exec = cloud.sent.find(frame => frame.type === 'agent_tool_exec');
    send('agent_tool_result', { execId: exec.execId, stdout: 'OS: Debian 12', exitCode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(cloud.sent.some(frame => frame.subType === 'confirm_required')).toBe(true);
    expect(activities.at(-1)).toBe(false);
    const count = activities.length;
    const waiting = local.ssh.getLastUserActivityAt();
    vi.advanceTimersByTime(7500);
    send('agent_confirm', { confirmationId: 'stale', command: 'rm -rf /tmp/demo', approved: true });
    send('ping');
    send('agent_sync', { syncId: 'sync' });
    await local.ssh.handleWebSocketMessage('{"type":"ping"}');
    await local.ssh.handleWebSocketMessage('{"type":"terminal_output_ack","id":1,"bytes":32}');
    local.ssh.setLocalAgentActive(false);
    expect(local.ssh.getLastUserActivityAt()).toBe(waiting);
    await vi.advanceTimersByTimeAsync(2500);
    expect(activities).toHaveLength(count);
    expect(cloud.getClosedCode()).toBe(1000);
    expect(local.getClosedCode()).toBe(1000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['agent_reset', 'drop'])('stops cloud renewals on %s even with IDLE_TIMEOUT disabled', async action => {
    vi.useFakeTimers();
    const { ws, sent } = makeFakeWs();
    const session = new LocalAgentSession(ws, makeSessionEnv(() => new Promise<Response>(() => {})), '7', '42');
    session.handleMessage('{"type":"agent_start","message":"Inspect"}');
    expect(sent).toContainEqual({ type: 'agent_activity', active: true });
    if (action === 'drop') session.close();
    else session.handleMessage('{"type":"agent_reset"}');
    await vi.advanceTimersByTimeAsync(2 * LOCAL_AGENT_LEASE_MS);
    expect(sent.filter(m => m.type === 'agent_activity' && m.active)).toHaveLength(1);
    if (action === 'agent_reset') expect(sent).toContainEqual({ type: 'agent_activity', active: false });
    expect(vi.getTimerCount()).toBe(0);
    session.close();
  });

  it('expires a lost lease without another frame and respects an explicit idle opt-out', () => {
    vi.useFakeTimers();
    const local = localEngine();
    const disabled = localEngine(0);
    local.ssh.setLocalAgentActive(true);
    vi.advanceTimersByTime(LOCAL_AGENT_LEASE_MS - 1);
    expect(local.getClosedCode()).toBeNull();
    vi.advanceTimersByTime(10_001);
    expect(local.getClosedCode()).toBe(1000);
    expect(disabled.getClosedCode()).toBeNull();
    disabled.ssh.close(true);
  });
});

describe('LocalAgentSession cloud orchestration + local execution', () => {
  it('runs read-only tool exec locally without exposing api_key, and gates mutating commands on confirmation', async () => {
    const { ws, sent } = makeFakeWs();
    const env = makeSessionEnv(async req => {
      if (req.url.includes('/internal/ai-config/decrypt')) {
        return Response.json({ ...aiConfig, api_key: 'sk-server-only-secret' });
      }
      return new Response('Not found', { status: 404 });
    });
    const session = new LocalAgentSession(ws, env, '7', '42');

    let llmCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      llmCalls++;
      if (llmCalls === 1) {
        return sse([{
          type: 'response.completed',
          response: responseObject('r1', '', [
            functionCall('c1', 'execute_command', { command: 'uname -a', timeout_ms: 5000 }),
          ]),
        }]);
      }
      if (llmCalls === 2) {
        return sse([{
          type: 'response.completed',
          response: responseObject('r2', '', [
            functionCall('c2', 'execute_command', { command: 'rm -rf /tmp/demo', timeout_ms: 5000 }),
          ]),
        }]);
      }
      return reply('r3', 'Checked host and respected rejection.');
    });

    session.handleMessage(JSON.stringify({
      type: 'agent_start',
      message: 'Check kernel and restart nginx',
      locale: 'en-US',
      terminalSnapshot: 'user@lan-box:~$ ls\napp.conf',
    }));

    // 1. AgentCore first probes remote environment via detect_environment over local exec.
    await vi.waitFor(() => {
      expect(sent.some(m => m.type === 'agent_tool_exec')).toBe(true);
    });
    const envReq = sent.find(m => m.type === 'agent_tool_exec');
    session.handleMessage(JSON.stringify({
      type: 'agent_tool_result',
      execId: envReq.execId,
      stdout: 'OS: Ubuntu 24.04\nKernel: 6.8.0\n',
      stderr: '',
      exitCode: 0,
    }));

    // 2. Wait for read-only tool dispatch (no confirmation required for uname -a).
    await vi.waitFor(() => {
      expect(sent.some(m => m.type === 'agent_tool_exec' && m.command === 'uname -a')).toBe(true);
    });
    const execReq = sent.find(m => m.type === 'agent_tool_exec' && m.command === 'uname -a');
    session.handleMessage(JSON.stringify({
      type: 'agent_tool_result',
      execId: execReq.execId,
      stdout: 'Linux lan-box 6.8.0\n',
      stderr: '',
      exitCode: 0,
    }));

    // Mutating command MUST request confirmation before emitting agent_tool_exec.
    await vi.waitFor(() => {
      expect(sent.some(m => m.type === 'agent_frame' && m.subType === 'confirm_required')).toBe(true);
    });
    expect(sent.some(m => m.type === 'agent_tool_exec' && m.command === 'rm -rf /tmp/demo')).toBe(false);
    const confirmFrame = sent.find(m => m.type === 'agent_frame' && m.subType === 'confirm_required');
    session.handleMessage(JSON.stringify({
      type: 'agent_confirm',
      confirmationId: confirmFrame.confirmationId,
      command: confirmFrame.command,
      approved: false,
    }));

    await vi.waitFor(() => {
      expect(sent.some(m => m.type === 'agent_frame' && m.subType === 'run_end')).toBe(true);
    });
    expect(sent.some(m => m.type === 'agent_tool_exec' && m.command === 'rm -rf /tmp/demo')).toBe(false);
    expect(sent.some(m => m.type === 'agent_frame' && m.subType === 'confirm_closed')).toBe(true);
    expect(sent.filter(m => m.type === 'agent_activity').map(m => m.active)).toEqual([true, false, true, false]);
    expect(JSON.stringify(sent)).not.toContain('sk-server-only-secret');
    session.close();
  });

  it('stopping a pending terminal read releases the run and permits the next question', async () => {
    const { ws, sent } = makeFakeWs();
    const session = new LocalAgentSession(ws, makeSessionEnv(() => Response.json(aiConfig)), '7', '42');
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(sse([{
        type: 'response.completed',
        response: responseObject('r1', '', [functionCall('c1', 'read_terminal_context', { last_lines: 5 })]),
      }]))
      .mockImplementation(async () => reply('r2', 'next answer'));
    const send = (type: string, fields = {}) => session.handleMessage(JSON.stringify({ type, ...fields }));
    send('agent_start', { message: 'Read terminal' });
    const envReq = await vi.waitUntil(() => sent.find(m => m.type === 'agent_tool_exec'));
    send('agent_tool_result', { execId: envReq.execId, stdout: 'OS: Debian 12', exitCode: 0 });
    const read = await vi.waitUntil(() => sent.find(m => m.type === 'agent_tool_read_terminal'));
    send('agent_stop');
    expect(sent.at(-1)).toEqual({ type: 'agent_activity', active: false });
    send('agent_tool_terminal', { callId: read.callId, snapshot: 'stale reply' });
    await vi.waitUntil(() => sent.some(m => m.subType === 'run_end'));
    send('agent_start', { message: 'Next question' });
    await vi.waitUntil(() => sent.some(m => m.subType === 'run_end' && m.outcome === 'completed'));
    session.close();
  });

  it('fetches terminal snapshot on demand and aborts in-flight local exec on agent_stop', async () => {
    const { ws, sent } = makeFakeWs();
    const env = makeSessionEnv(async () => Response.json(aiConfig));
    const session = new LocalAgentSession(ws, env, '7', '42');

    let llmCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      llmCalls++;
      if (llmCalls === 1) {
        return sse([{
          type: 'response.completed',
          response: responseObject('r1', '', [
            functionCall('c1', 'read_terminal_context', { last_lines: 50 }),
          ]),
        }]);
      }
      return sse([{
        type: 'response.completed',
        response: responseObject('r2', '', [
          functionCall('c2', 'execute_command', { command: 'tail -n 10 /var/log/syslog', timeout_ms: 10000 }),
        ]),
      }]);
    });

    session.handleMessage(JSON.stringify({ type: 'agent_start', message: 'Read terminal then check logs' }));

    // Answer initial detect_environment exec first.
    await vi.waitFor(() => {
      expect(sent.some(m => m.type === 'agent_tool_exec')).toBe(true);
    });
    const envReq = sent.find(m => m.type === 'agent_tool_exec');
    session.handleMessage(JSON.stringify({
      type: 'agent_tool_result',
      execId: envReq.execId,
      stdout: 'OS: Debian 12\n',
      stderr: '',
      exitCode: 0,
    }));

    await vi.waitFor(() => {
      expect(sent.some(m => m.type === 'agent_tool_read_terminal')).toBe(true);
    });
    const readReq = sent.find(m => m.type === 'agent_tool_read_terminal');
    session.handleMessage(JSON.stringify({
      type: 'agent_tool_terminal',
      callId: readReq.callId,
      snapshot: 'fresh local terminal lines',
    }));

    await vi.waitFor(() => {
      expect(sent.some(m => m.type === 'agent_tool_exec' && m.execId !== envReq.execId)).toBe(true);
    });
    const execReq = sent.find(m => m.type === 'agent_tool_exec' && m.execId !== envReq.execId);
    session.handleMessage(JSON.stringify({ type: 'agent_stop' }));

    await vi.waitFor(() => {
      expect(sent.some(m => m.type === 'agent_tool_abort' && m.execId === execReq.execId)).toBe(true);
      expect(sent.some(m => m.type === 'agent_frame' && m.subType === 'run_end')).toBe(true);
    });
    session.close();
  });
});
