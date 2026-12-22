import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  confirmLocalFirstKey,
  loadKnownHost,
  normalizeChangedHostKeyMessage,
  normalizeVerifiedHostKeyMessage,
  saveKnownHost,
} from '../frontend/src/known-hosts';

const OLD_FINGERPRINT = `SHA256:${'A'.repeat(43)}`;
const NEW_FINGERPRINT = `SHA256:${'B'.repeat(43)}`;
const host = 'ssh.example.com';
const key = { host, port: 22, fingerprint: NEW_FINGERPRINT, keyType: 'ssh-ed25519' };
const storedKey = `${host}:22`;

class MemoryStorage {
  private data = new Map<string, string>();

  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

describe('known_hosts 浏览器边界', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', new MemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('本地设备认证前自动确认首个指纹', () => {
    const lan = '192.168.1.77';
    const pin = (fp = NEW_FINGERPRINT) => confirmLocalFirstKey(lan, 22, fp, key.keyType);

    beforeEach(() => {
      vi.stubGlobal('navigator', { locks: { request: (_: string, run: () => Promise<void>) => run() } });
      vi.stubGlobal('fetch', vi.fn());
    });

    it('按地址和端口记录并回读，不向云端同步，不覆盖其他连接先写入的指纹', async () => {
      await pin();
      expect(await loadKnownHost(lan, 22, true)).toEqual({
        fingerprint: NEW_FINGERPRINT, keyType: key.keyType,
      });
      expect(await loadKnownHost(lan, 2222, true)).toBeNull();
      await pin();
      await expect(pin(OLD_FINGERPRINT)).rejects.toThrow('Known host record changed');
      expect((await loadKnownHost(lan, 22, true))?.fingerprint).toBe(NEW_FINGERPRINT);
      expect(fetch).not.toHaveBeenCalled();
    });

    it('首次登记、换钥与类型回填共用一把锁，排队的旧指纹不能覆盖新记录', async () => {
      let tail = Promise.resolve();
      const request = vi.fn((_name: string, run: () => void | Promise<void>) => {
        const result = tail.then(run);
        tail = result.catch(() => {});
        return result;
      });
      vi.stubGlobal('navigator', { locks: { request } });
      const first = pin(OLD_FINGERPRINT);
      const changed = saveKnownHost({ ...key, host: lan }, OLD_FINGERPRINT);
      const stale = saveKnownHost({ ...key, host: lan, fingerprint: OLD_FINGERPRINT }, OLD_FINGERPRINT);
      await Promise.all([
        first, changed, expect(stale).rejects.toThrow('Known host record changed'),
      ]);
      expect(request.mock.calls.map(([name]) => name)).toEqual(Array(3).fill('cloudssh_known_hosts'));
      expect((await loadKnownHost(lan, 22, true))?.fingerprint).toBe(NEW_FINGERPRINT);
      expect(fetch).not.toHaveBeenCalled();
    });

    it('回环站点缺少 Web Locks 时不得绕过锁直接写入', async () => {
      vi.stubGlobal('navigator', {});
      vi.stubGlobal('location', { origin: 'http://127.0.0.1:37629' });
      await expect(saveKnownHost({ ...key, host: lan }, null)).rejects.toThrow('Web Locks unavailable');
      expect(localStorage.getItem('cloudssh_known_hosts')).toBeNull();
    });

    it('拒绝无效目标、损坏的指纹和未落盘的写入', async () => {
      await expect(confirmLocalFirstKey(host, 22, NEW_FINGERPRINT, key.keyType)).rejects.toThrow();
      await expect(pin('invalid')).rejects.toThrow();
      localStorage.setItem('cloudssh_known_hosts', JSON.stringify({ [lan + ':22']: 'broken' }));
      await expect(loadKnownHost(lan, 22, true)).rejects.toThrow('Invalid local host key');
      await expect(pin()).rejects.toThrow('Invalid local host key');
      vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
      await expect(pin()).rejects.toThrow('Local host key not confirmed');
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  it('接受签名验证后的首次指纹和完整跳板路由身份', () => {
    expect(
      normalizeVerifiedHostKeyMessage({
        type: 'host_key_verified',
        fingerprint: NEW_FINGERPRINT,
        keyType: 'ssh-ed25519',
        host: 'jump:1@bastion.example.com:22|10.0.0.2',
        displayHost: '10.0.0.2',
        port: 22,
        firstSeen: true,
      })
    ).toEqual({
      fingerprint: NEW_FINGERPRINT,
      keyType: 'ssh-ed25519',
      host: 'jump:1@bastion.example.com:22|10.0.0.2',
      displayHost: '10.0.0.2',
      port: 22,
      firstSeen: true,
    });
  });

  it('仅接受格式完整的指纹变更消息', () => {
    expect(
      normalizeChangedHostKeyMessage({
        fingerprint: NEW_FINGERPRINT,
        expectedFingerprint: OLD_FINGERPRINT,
        keyType: 'ssh-rsa',
        host: 'ssh.example.com',
        port: 2222,
      })
    ).toMatchObject({
      fingerprint: NEW_FINGERPRINT,
      expectedFingerprint: OLD_FINGERPRINT,
      displayHost: 'ssh.example.com',
    });
    expect(
      normalizeChangedHostKeyMessage({
        fingerprint: 'SHA256:invalid',
        expectedFingerprint: OLD_FINGERPRINT,
        keyType: 'ssh-rsa',
        host: 'ssh.example.com',
        port: 2222,
      })
    ).toBeNull();
    expect(
      normalizeChangedHostKeyMessage({
        fingerprint: NEW_FINGERPRINT,
        expectedFingerprint: OLD_FINGERPRINT,
        keyType: 'ssh-rsa',
        host: 'ssh.example.com',
        port: 70000,
      })
    ).toBeNull();
  });

  it('兼容旧字符串指纹；回填后旧前端仍能读取原 pin，匿名写入不访问云端', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    localStorage.setItem('cloudssh_known_hosts', JSON.stringify({ [storedKey]: OLD_FINGERPRINT }));
    expect(await loadKnownHost(host, 22)).toEqual({ fingerprint: OLD_FINGERPRINT });

    await saveKnownHost({ ...key, fingerprint: OLD_FINGERPRINT, keyType: 'ssh-rsa' }, OLD_FINGERPRINT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const stored = JSON.parse(localStorage.getItem('cloudssh_known_hosts')!);
    expect(stored[storedKey]).toBe(OLD_FINGERPRINT);
    expect(await loadKnownHost(host, 22)).toEqual({ fingerprint: OLD_FINGERPRINT, keyType: 'ssh-rsa' });

    // A legacy frontend can still replace the string pin, but cannot carry over stale metadata.
    localStorage.setItem('cloudssh_known_hosts', JSON.stringify({ ...stored, [storedKey]: NEW_FINGERPRINT }));
    expect(await loadKnownHost(host, 22)).toEqual({ fingerprint: NEW_FINGERPRINT });
    await expect(saveKnownHost({ ...key, fingerprint: OLD_FINGERPRINT }, OLD_FINGERPRINT))
      .rejects.toThrow('Known host record changed');
  });

  it('已保存服务器必须成功写入云端后才更新本地记录', async () => {
    localStorage.setItem(
      'cloudssh_known_hosts',
      JSON.stringify({
        'ssh.example.com:22': OLD_FINGERPRINT,
      })
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 503 }))
    );

    await expect(
      saveKnownHost(key, OLD_FINGERPRINT, true)
    ).rejects.toThrow('Known-host update failed');

    expect(JSON.parse(localStorage.getItem('cloudssh_known_hosts')!)).toEqual({
      'ssh.example.com:22': OLD_FINGERPRINT,
    });
  });

  it('已保存服务器云端更新成功后同步本地缓存', async () => {
    const fetchMock = vi.fn(async () => Response.json({ success: true }));
    vi.stubGlobal('fetch', fetchMock);

    await saveKnownHost(key, OLD_FINGERPRINT, true);

    expect(fetchMock).toHaveBeenCalledWith('/api/known-hosts', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ ...key, previousFingerprint: OLD_FINGERPRINT }),
    }));
    expect(JSON.parse(localStorage.getItem('cloudssh_known_hosts')!)).toEqual({
      [storedKey]: NEW_FINGERPRINT,
      keyTypes: { [storedKey]: { fingerprint: NEW_FINGERPRINT, keyType: key.keyType } },
    });
  });

  it('匿名连接在本地不可写时报告持久化失败', async () => {
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => null),
      setItem: vi.fn(() => {
        throw new Error('blocked');
      }),
    });
    await expect(saveKnownHost(key, null)).rejects.toThrow('blocked');
  });
});
