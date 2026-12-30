import { describe, expect, it, vi } from 'vitest';
import { SSHSessionDO } from '../../src/worker/durable-object';

function createConnection(attachment: { state: string } | null = { state: 'waiting' }) {
  const instance = new SSHSessionDO({} as DurableObjectState, {} as never);
  const init = vi.fn(async () => {});
  (instance as any).initSSHSession = init;
  const ws = {
    send: vi.fn(),
    close: vi.fn(),
    deserializeAttachment: () => attachment,
    serializeAttachment: (next: { state: string }) => { attachment = next; },
  };
  return { instance, init, ws, socket: ws as unknown as WebSocket };
}

const target = { host: 'ssh.example.com', port: 22, username: 'access-token-user' };

describe('Anonymous SSH authentication configuration', () => {
  it('only consumes a waiting socket once, even during async connection setup', async () => {
    const config = JSON.stringify({ ...target, authMethod: 'none' });
    for (const attachment of [null, { state: 'prefilled' }]) {
      const { instance, socket, init, ws } = createConnection(attachment);
      await instance.webSocketMessage(socket, config);
      expect(init).not.toHaveBeenCalled();
      expect(ws.close).toHaveBeenCalledWith(1008, expect.any(String));
    }
    const { instance, socket, init, ws } = createConnection();
    await instance.webSocketMessage(socket, JSON.stringify({ type: 'ping', id: 'initial' }));
    await Promise.all([instance.webSocketMessage(socket, config), instance.webSocketMessage(socket, config)]);
    expect(init).toHaveBeenCalledOnce();
    expect(ws.close).toHaveBeenCalledWith(1008, expect.any(String));
  });

  it('仅显式 none 允许无密码/私钥，并剥离残留凭据及客户端注入策略', async () => {
    const { instance, init, ws, socket } = createConnection();
    await instance.webSocketMessage(socket, JSON.stringify({
      ...target,
      authMethod: 'none',
      password: 'stale-password',
      privateKey: 'stale-key',
      userId: '7',
      githubId: '7',
      userDbRouteKey: 'private',
      serverId: 1,
      os: 'linux',
      adminSessionDigest: 'digest',
      knownHostIdentity: 'fake',
      jumpHosts: [{ host: 'private.example.com' }],
      sessionPolicy: { source: 'share' },
    }));
    expect(init).toHaveBeenCalledWith(socket, { ...target, authMethod: 'none', password: '' }, undefined, undefined);
    expect(ws.close).not.toHaveBeenCalled();
    expect(JSON.stringify(ws.send.mock.calls)).not.toContain(target.username);

    const bare = createConnection();
    await bare.instance.webSocketMessage(bare.socket, JSON.stringify({ ...target, authMethod: 'none' }));
    expect(bare.init).toHaveBeenCalledOnce();
  });

  it.each([undefined, 'password'])('password 允许明确的空字符串（authMethod=%s）', async (authMethod) => {
    const { instance, init, ws, socket } = createConnection();
    await instance.webSocketMessage(socket, JSON.stringify({ ...target, authMethod, password: '' }));
    expect(init).toHaveBeenCalledOnce();
    expect(ws.close).not.toHaveBeenCalled();
  });

  it.each([
    { authMethod: 'password', password: null },
    { authMethod: 'password', password: false },
    { authMethod: 'password', password: 123 },
    { authMethod: 'publickey', password: '', privateKey: '' },
    { authMethod: 'publickey', password: 'not-a-key' },
    { authMethod: 'invalid', password: '' },
    { authMethod: undefined },
    { authMethod: 'password' },
    { authMethod: 'publickey' },
    { authMethod: 'invalid' },
  ])('拒绝错误类型密码、缺失凭据或缺失私钥：%j', async (config) => {
    const { instance, init, ws, socket } = createConnection();
    await instance.webSocketMessage(socket, JSON.stringify({ ...target, ...config }));
    expect(init).not.toHaveBeenCalled();
    expect(ws.close).toHaveBeenCalledWith(1011, 'Invalid credentials');
  });

  it.each([
    ['host', {}], ['host', ' '.repeat(3)], ['host', 'h'.repeat(1025)],
    ['username', ['user']], ['username', 'u'.repeat(1025)],
    ['port', '22'], ['port', 65536], ['port', 1.5], ['port', 0],
    ['transportType', 'other'], ['cfTunnelHost', false], ['cfAccessClientSecret', {}],
    ['cfAccessClientId', 'id\r\nother'], ['certificate', []], ['privateKey', {}],
    ['expectedFingerprint', {}], ['expectedHostKeyType', 'unknown'], ['verifyLegacyRsa', 1],
    ['cols', '80'], ['password', '中'.repeat(90_000)], ['privateKey', 'k'.repeat(256 * 1024 + 1)],
    ['certificate', 'c'.repeat(256 * 1024 + 1)],
  ] as const)('拒绝匿名配置中的非法字段 %s (case %#)', async (field, value) => {
    const { instance, init, ws, socket } = createConnection();
    await instance.webSocketMessage(socket, JSON.stringify({ ...target, password: '', [field]: value }));
    expect(init).not.toHaveBeenCalled();
    expect(ws.close).toHaveBeenCalledWith(1011, 'Invalid credentials');
  });

  it('保留匿名公钥、主机固定信息和终端尺寸，拒绝仅含空白的私钥', async () => {
    const { instance, init, socket } = createConnection();
    const config = {
      ...target, username: 'u'.repeat(1024), authMethod: 'publickey', password: '',
      privateKey: 'k'.repeat(256 * 1024), certificate: 'cert', cols: 80, rows: 24,
      expectedFingerprint: `SHA256:${'a'.repeat(43)}`, expectedHostKeyType: 'ssh-ed25519',
    };
    await instance.webSocketMessage(socket, JSON.stringify(config));
    expect(init).toHaveBeenCalledWith(socket, config, undefined, undefined);
    const bad = createConnection();
    await bad.instance.webSocketMessage(bad.socket, JSON.stringify({ ...config, privateKey: '  ' }));
    expect(bad.init).not.toHaveBeenCalled();
  });

  it.each(['host', 'username'])('none 仍要求 %s', async (field) => {
    const { instance, init, ws, socket } = createConnection();
    await instance.webSocketMessage(socket, JSON.stringify({ ...target, authMethod: 'none', [field]: '' }));
    expect(init).not.toHaveBeenCalled();
    expect(ws.close).toHaveBeenCalledWith(1011, 'Invalid credentials');
  });

  it('极小视口的有效数字 cols/rows 回退默认尺寸而非中断连接', async () => {
    const { instance, init, ws, socket } = createConnection();
    await instance.webSocketMessage(socket, JSON.stringify({ ...target, authMethod: 'none', cols: 6, rows: 3 }));
    expect(init).toHaveBeenCalledWith(socket, { ...target, authMethod: 'none', password: '' }, undefined, undefined);
    expect(ws.close).not.toHaveBeenCalled();
  });
});
