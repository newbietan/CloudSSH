import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SSHConnectionConfig } from '../../src/types';

const { checkHostResolvedMock, connect } = vi.hoisted(() => ({
  checkHostResolvedMock: vi.fn(),
  connect: vi.fn(),
}));

vi.mock('cloudflare:sockets', () => ({ connect }));

vi.mock('../../src/worker/dns-check', () => ({
  checkHostResolved: checkHostResolvedMock,
}));

import { SSHSessionDO } from '../../src/worker/durable-object';
import { SSHSession } from '../../src/worker/ssh-session';
import { DirectTcpipStream } from '../../src/worker/direct-tcpip-stream';

class MockBrowserWs {
  readyState = 1;
  sentMessages: string[] = [];
  closedWith: { code: number; reason: string } | null = null;

  send(msg: string) {
    this.sentMessages.push(msg);
  }

  close(code: number, reason: string) {
    this.closedWith = { code, reason };
  }
}

class MockTunnelWs {
  readyState = 1;
  binaryType = 'blob';
  accepted = false;

  accept() {
    this.accepted = true;
  }

  addEventListener() {}
  removeEventListener() {}
  send() {}
  close() {}
}

function createSSHSessionDO(env = {}) {
  const mockState = {
    waitUntil: vi.fn(),
  };
  const mockEnv = {
    DEBUG_MODE: 'false',
    ...env,
  };
  return new SSHSessionDO(mockState as any, mockEnv as any);
}

const target = { host: 'ssh.example.com', port: 22, username: 'root', password: 'pwd' };
const jumpHost = {
  ...target, serverId: 1, name: 'jump', host: '1.2.3.4', authMethod: 'password' as const,
  privateKey: '', knownHostIdentity: '1.2.3.4',
};

describe('SSHSessionDO - 拨号生命周期与 Cloudflare 隧道连接', () => {
  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    vi.clearAllMocks();
    checkHostResolvedMock.mockResolvedValue({ blocked: false });
  });

  it('DNS 等待期间关闭时不再拨号', async () => {
    const instance = createSSHSessionDO();
    const ws = new MockBrowserWs();
    const pending = (instance as any).initSSHSession(ws, target);
    await instance.webSocketClose(ws as unknown as WebSocket, 1006, '', false);
    await pending;
    expect(connect).not.toHaveBeenCalled();
    expect(ws.sentMessages).toEqual([]);
  });

  it.each(['2001:db8::1', '[2001:db8::1]'])('TCP 尚未打开时立即关闭并忽略迟到结果：%s', async (host) => {
    const instance = createSSHSessionDO();
    const ws = new MockBrowserWs();
    let opened!: () => void;
    const socket = { opened: new Promise<void>((resolve) => { opened = resolve; }), close: vi.fn() };
    connect.mockReturnValueOnce(socket);
    const pending = (instance as any).initSSHSession(ws, { ...target, host }, 'attach');
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    await instance.webSocketClose(ws as unknown as WebSocket, 1006, '', false);
    const closedBeforeOpen = socket.close.mock.calls.length;
    opened();
    await pending;
    expect(closedBeforeOpen).toBe(1);
    expect(connect).toHaveBeenCalledWith({ hostname: '[2001:db8::1]', port: 22 });
    expect(ws.sentMessages).toEqual([]);
    expect((instance as any).sftpAttachTokens.size).toBe(0);
  });

  it.each(['拨号失败', '关闭后 opened 才拒绝'])('分享%s只通知一次，且不交出会话', async (failure) => {
    const notify = vi.fn(async (_request: Request) => Response.json({ success: true }));
    const get = vi.fn(() => ({ fetch: notify }));
    const instance = createSSHSessionDO({ SSH_SHARE: { idFromName: (ref: string) => ref, get } });
    const ws = new MockBrowserWs();
    const close = () => instance.webSocketClose(ws as unknown as WebSocket, 1006, '', false);
    let rejectOpen!: (error: Error) => void;
    const opened = new Promise<void>((_, reject) => { rejectOpen = reject; });
    const socket = { opened, close: vi.fn() };
    connect.mockReturnValueOnce(socket);
    const pending = (instance as any).initSSHSession(ws, {
      ...target, sessionPolicy: {
        source: 'share', shareId: 'shared', shareRef: 'ref', sessionExpiresAt: Date.now() + 60_000,
      },
    }, 'attach', 'session-1');
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    if (failure === '关闭后 opened 才拒绝') {
      await close();
      await pending;
    }
    rejectOpen(new Error('DO_NOT_LEAK'));
    await pending;
    await close();
    await new Promise(resolve => setTimeout(resolve, 0)); // 让迟到拒绝经过 unhandledRejection 检查。
    expect(socket.close).toHaveBeenCalledOnce();
    expect(ws.sentMessages.join('')).not.toContain('session_created');
    expect(get).toHaveBeenCalledWith('ref');
    expect(notify).toHaveBeenCalledOnce();
    const [request] = notify.mock.calls[0];
    expect(new URL(request.url).pathname).toBe('/internal/session/closed');
    expect(await request.json()).toEqual({ normal: false, sessionName: 'session-1', phase: 'dial' });
  });

  it('跳板转发请求期间撤销分享，关闭已有链路及迟到的转发流，不创建目标会话', async () => {
    const instance = createSSHSessionDO();
    const ws = new MockBrowserWs();
    const socket = { opened: Promise.resolve(), close: vi.fn() };
    connect.mockReturnValueOnce(socket);
    const handshake = vi.spyOn(SSHSession.prototype, 'startHandshake').mockResolvedValue();
    vi.spyOn(SSHSession.prototype, 'waitUntilAuthenticated').mockResolvedValue();
    const stream = new DirectTcpipStream(async () => {}, async () => {}, () => {});
    const closeStream = vi.spyOn(stream, 'close');
    let revoked = false;
    vi.spyOn(SSHSession.prototype, 'openDirectTcpip').mockImplementationOnce(async () => {
      const response = await instance.fetch(new Request('https://internal/internal/revoke-share', {
        method: 'POST', body: JSON.stringify({ shareId: 'shared' }),
      }));
      revoked = (await response.json<{ revoked: boolean }>()).revoked;
      return stream;
    });
    await (instance as any).initSSHSession(ws, {
      ...target, jumpHosts: [jumpHost], sessionPolicy: {
        source: 'share', shareId: 'shared', sessionExpiresAt: Date.now() + 60_000,
      },
    }, 'attach');
    expect(revoked).toBe(true);
    expect(ws.closedWith?.code).toBe(1000);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(closeStream).toHaveBeenCalledOnce();
    expect(handshake).toHaveBeenCalledOnce();
    expect(ws.sentMessages.join('')).not.toContain('session_created');
    expect((instance as any).sessionChains.size).toBe(0);
    expect((instance as any).sftpAttachTokens.size).toBe(0);
  });

  it('隧道升级中断时取消 fetch 并释放迟到的 WebSocket', async () => {
    const instance = createSSHSessionDO();
    const ws = new MockBrowserWs();
    const upstream = new MockTunnelWs();
    const close = vi.spyOn(upstream, 'close');
    let aborted = false;
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_, init) => {
      await instance.webSocketClose(ws as unknown as WebSocket, 1000, '', true);
      aborted = init?.signal?.aborted === true;
      return Object.defineProperty(new Response(null), 'webSocket', { value: upstream });
    });
    await (instance as any).initSSHSession(ws, { ...target, transportType: 'cf_tunnel' });
    expect(aborted).toBe(true);
    expect(close).toHaveBeenCalledOnce();
    expect(ws.sentMessages).toEqual([]);
  });

  it('阻止带有跳板机配置的隧道连接请求', async () => {
    const doInstance = createSSHSessionDO();
    const ws = new MockBrowserWs();

    const config: SSHConnectionConfig = {
      host: 'ssh.example.com',
      port: 22,
      username: 'root',
      password: 'pwd',
      transportType: 'cf_tunnel',
      jumpHosts: [jumpHost],
    };

    // 模拟内部 initSSHSession（私有方法通过 any 调用）
    await (doInstance as any).initSSHSession(ws, config);

    expect(ws.closedWith?.code).toBe(1011);
    const lastMsg = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]);
    expect(lastMsg.message).toContain('Cloudflare 隧道连接不支持跳板机');
  });

  it('隧道域名格式不合法时拒绝连接', async () => {
    const doInstance = createSSHSessionDO();
    const ws = new MockBrowserWs();

    const config: SSHConnectionConfig = {
      host: '192.168.1.1',
      port: 22,
      username: 'root',
      password: 'pwd',
      transportType: 'cf_tunnel',
    };

    await (doInstance as any).initSSHSession(ws, config);

    expect(ws.closedWith?.code).toBe(1011);
    const lastMsg = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]);
    expect(lastMsg.message).toContain('域名格式不正确');
  });

  it('隧道域名解析命中内网/保留地址时触发 SSRF 拦截', async () => {
    const doInstance = createSSHSessionDO();
    const ws = new MockBrowserWs();

    checkHostResolvedMock.mockResolvedValue({
      blocked: true,
      reason: '禁止连接内网或保留地址 (SSRF 防护)',
    });

    const config: SSHConnectionConfig = {
      host: 'internal.tunnel.local',
      port: 22,
      username: 'root',
      password: 'pwd',
      transportType: 'cf_tunnel',
    };

    await (doInstance as any).initSSHSession(ws, config);

    expect(ws.closedWith?.code).toBe(1011);
    const lastMsg = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]);
    expect(lastMsg.message).toContain('SSRF');
  });

  it.each<{
    label: string;
    status: number;
    headers: Record<string, string>;
    extras: Partial<SSHConnectionConfig>;
    expected: string[];
  }>([
    {
      label: '403 无 Service Token',
      status: 403,
      headers: { 'cf-ray': 'ray-123456-LAX' },
      extras: {},
      expected: ['未配置完整的 Service Token 凭据', '[CF-RAY: ray-123456-LAX]'],
    },
    {
      label: '403 已携带 Service Token',
      status: 403,
      headers: { 'cf-ray': 'ray-abcdef-NRT' },
      extras: { cfAccessClientId: 'my-token.access', cfAccessClientSecret: 'my-secret' },
      expected: ['已携带 Service Token (Client ID: my-token.access)', '[CF-RAY: ray-abcdef-NRT]'],
    },
    {
      label: '302 重定向到 Access 认证',
      status: 302,
      headers: { Location: 'https://example.cloudflareaccess.com' },
      extras: {},
      expected: ['重定向到认证页面'],
    },
  ])('Zero Trust 拒绝时给出准确诊断：$label', async ({ status, headers, extras, expected }) => {
    const doInstance = createSSHSessionDO();
    const ws = new MockBrowserWs();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(status === 302 ? null : 'Forbidden', { status, headers })
    );
    try {
      const config: SSHConnectionConfig = {
        host: 'ssh.zero-trust.example.com',
        port: 22,
        username: 'root',
        password: 'pwd',
        transportType: 'cf_tunnel',
        ...extras,
      };
      await (doInstance as any).initSSHSession(ws, config);
      expect(ws.closedWith?.code).toBe(1011);
      const lastMsg = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]);
      for (const fragment of expected) expect(lastMsg.message).toContain(fragment);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it.each<{
    label: string;
    extras: Partial<SSHConnectionConfig>;
    expectedId: string | null;
    expectedSecret: string | null;
  }>([
    {
      label: '完整 Service Token',
      extras: { cfAccessClientId: 'test-id.access', cfAccessClientSecret: 'test-secret-12345' },
      expectedId: 'test-id.access',
      expectedSecret: 'test-secret-12345',
    },
    {
      label: '仅配置 Client ID',
      extras: { cfAccessClientId: 'only-id.access' },
      expectedId: 'only-id.access',
      expectedSecret: null,
    },
  ])('正常出站升级 WebSocket 且独立发送 Access 请求头：$label', async ({ extras, expectedId, expectedSecret }) => {
    const doInstance = createSSHSessionDO();
    const ws = new MockBrowserWs();
    const mockTunnelWs = new MockTunnelWs();
    let capturedHeaders: Headers | undefined;
    let capturedRedirect: RequestInit['redirect'];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedHeaders = new Headers(init?.headers as any);
      capturedRedirect = init?.redirect;
      const res = new Response(null, { status: 200 });
      Object.defineProperty(res, 'webSocket', { value: mockTunnelWs, configurable: true });
      return res;
    });
    try {
      const config: SSHConnectionConfig = {
        host: 'ssh.tunnel.com',
        port: 22,
        username: 'root',
        password: 'pwd',
        transportType: 'cf_tunnel',
        ...extras,
      };
      void (doInstance as any).initSSHSession(ws, config);
      await vi.waitFor(() => expect(mockTunnelWs.accepted).toBe(true));

      expect(capturedHeaders?.get('Upgrade')).toBe('websocket');
      expect(capturedHeaders?.get('Connection')).toBe('Upgrade');
      expect(capturedHeaders?.get('Sec-WebSocket-Version')).toBe('13');
      expect(capturedHeaders?.get('CF-Access-Client-Id')).toBe(expectedId);
      expect(capturedHeaders?.get('CF-Access-Client-Secret')).toBe(expectedSecret);
      expect(capturedRedirect).toBe('manual');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
