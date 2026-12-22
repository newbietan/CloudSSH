import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SSHConnectionConfig } from '../../src/types';

const { checkHostResolvedMock } = vi.hoisted(() => ({
  checkHostResolvedMock: vi.fn(),
}));

vi.mock('../../src/worker/dns-check', () => ({
  checkHostResolved: checkHostResolvedMock,
}));

import { SSHSessionDO } from '../../src/worker/durable-object';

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

function createSSHSessionDO() {
  const mockState = {
    waitUntil: vi.fn(),
  };
  const mockEnv = {
    DEBUG_MODE: 'false',
  };
  return new SSHSessionDO(mockState as any, mockEnv as any);
}

describe('SSHSessionDO - Cloudflare 隧道连接', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    checkHostResolvedMock.mockResolvedValue({ blocked: false });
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
      jumpHosts: [
        {
          serverId: 1,
          name: 'jump',
          host: '1.2.3.4',
          port: 22,
          username: 'jump',
          password: 'pwd',
          authMethod: 'password',
          privateKey: '',
          knownHostIdentity: '1.2.3.4',
        },
      ],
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
