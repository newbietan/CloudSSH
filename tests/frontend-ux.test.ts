import { describe, expect, it, vi } from 'vitest';
import { copyTextToClipboard } from '../frontend/src/clipboard';
import { maskIPAddress } from '../frontend/src/host-display';
import { getNetworkQuality } from '../frontend/src/network-quality';
import { osDisplayName, osIconSvg, serverOSIcon } from '../frontend/src/os-icons';
import { parsePort } from '../frontend/src/port';
import {
  filterServers,
  normalizeTagsInput,
  paginateServers,
  resolveServerPageSize,
  sortServers,
  type ServerConfig,
} from '../frontend/src/server-list';
import { parseShareToken } from '../frontend/src/share-session';
import { DETECTED_OS_KEYS } from '../src/worker/os-detect';

const servers: ServerConfig[] = [
  {
    id: 1,
    user_id: 1,
    name: 'Beta API',
    host: 'api.example.com',
    port: 22,
    username: 'deploy',
    auth_method: 'publickey',
    tags: ['production', 'api'],
    last_connected_at: 1000,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-02T00:00:00Z',
  },
  {
    id: 2,
    user_id: 1,
    name: 'Alpha 数据库',
    host: '10.0.0.8',
    port: 2222,
    username: 'DBAdmin',
    auth_method: 'password',
    tags: ['staging', 'database'],
    last_connected_at: 5000,
    created_at: '2026-01-02T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
  {
    id: 3,
    user_id: 1,
    name: 'Gamma Node',
    host: 'gamma.com',
    port: 22,
    username: 'root',
    auth_method: 'password',
    tags: [],
    last_connected_at: null,
    created_at: '2026-01-03T00:00:00Z',
    updated_at: '2026-01-03T00:00:00Z',
  },
];

describe('服务器操作系统图标', () => {
  it('后端所有可持久化 OS key 都有可访问名称和图标，未知/注入值回退默认图标', () => {
    for (const os of DETECTED_OS_KEYS) {
      expect(osDisplayName(os), os).not.toBeNull();
      expect(osIconSvg(os), os).toContain('<svg');
      expect(serverOSIcon(os)).toContain(`title="${osDisplayName(os)}"`);
    }
    expect(osDisplayName('unknown')).toBeNull();
    expect(osIconSvg(null)).toBeNull();
    for (const os of [null, 'unknown', '__proto__', 'constructor', 'alpine"><img src=x>']) {
      expect(serverOSIcon(os)).toContain('>dns</span>');
      expect(serverOSIcon(os)).not.toContain('<img');
    }
  });
});

describe('服务器列表筛选、分页与多维排序', () => {
  it('按设备宽度选择分页大小，支持关键词/标签筛选、标签规范化与分页边界修正', () => {
    expect(resolveServerPageSize(390, true)).toBe(3);
    expect(resolveServerPageSize(767, false)).toBe(3);
    expect(resolveServerPageSize(768, true)).toBe(6);
    expect(resolveServerPageSize(1024, false)).toBe(6);

    expect(filterServers(servers, 'beta')).toEqual([servers[0]]);
    expect(filterServers(servers, '10.0.0.8')).toEqual([servers[1]]);
    expect(filterServers(servers, 'dbadmin')).toEqual([servers[1]]);
    expect(filterServers(servers, '  API  ')).toEqual([servers[0]]);
    expect(filterServers(servers, '   ')).toEqual(servers);
    expect(filterServers(servers, 'missing')).toEqual([]);
    expect(filterServers(servers, '', 'database')).toEqual([servers[1]]);
    expect(normalizeTagsInput(' Production, production，data   base ')).toEqual([
      'Production',
      'data base',
    ]);
    expect(paginateServers(servers.slice(0, 2), 99, 1)).toEqual({
      items: [servers[1]],
      currentPage: 2,
      totalPages: 2,
    });
  });

  it('支持 recent/name/created/updated 排序并统一 SQLite UTC 与 Windows 毫秒时间轴', () => {
    expect(sortServers(servers, 'recent').map((s) => s.id)).toEqual([2, 1, 3]);
    expect(sortServers(servers, 'name').map((s) => s.id)).toEqual([2, 1, 3]);
    expect(sortServers(servers, 'created').map((s) => s.id)).toEqual([3, 2, 1]);
    expect(sortServers(servers, 'updated').map((s) => s.id)).toEqual([3, 1, 2]);

    const epoch = Date.parse('2026-11-23T12:00:00Z');
    const rows = [
      { name: 'SSH', updated_at: '2026-11-23 12:00:00', created_at: '2026-11-23 12:00:00', last_connected_at: epoch },
      { name: 'Windows', updated_at: epoch - 100, created_at: epoch + 100, last_connected_at: epoch + 200 },
      { name: 'Old Windows', updated_at: null, created_at: null, last_connected_at: null },
    ];
    for (const [mode, first] of [['updated', 'SSH'], ['recent', 'Windows'], ['created', 'Windows']] as const) {
      const sorted = sortServers(rows, mode);
      expect(sorted[0].name).toBe(first);
      expect(sorted[2].name).toBe('Old Windows');
    }
  });
});

describe('端口、网络质量、IP 脱敏、分享链接与剪贴板', () => {
  it('校验端口范围与网络质量三色阈值', () => {
    expect(parsePort('22')).toBe(22);
    expect(parsePort(' 65535 ')).toBe(65535);
    for (const bad of ['0', '65536', '22.5', '22abc', '1e2', '']) {
      expect(parsePort(bad)).toBeNull();
    }

    expect(getNetworkQuality(100, 'cf')).toBe('good');
    expect(getNetworkQuality(101, 'cf')).toBe('fair');
    expect(getNetworkQuality(250, 'cf')).toBe('fair');
    expect(getNetworkQuality(251, 'cf')).toBe('poor');
    expect(getNetworkQuality(100, 'ws')).toBe('good');
    expect(getNetworkQuality(200, 'ws')).toBe('fair');
    expect(getNetworkQuality(201, 'ws')).toBe('poor');
  });

  it('脱敏合法 IPv4/IPv6 字面量且不误伤域名或畸形地址', () => {
    expect(maskIPAddress('192.168.1.25')).toBe('192.168.*.*');
    expect(maskIPAddress('255.0.255.0')).toBe('255.0.*.*');
    expect(maskIPAddress('2001:0db8:85a3:0000:0000:8a2e:0370:7334')).toBe('2001:db8:…');
    expect(maskIPAddress('[2001:db8::1]')).toBe('2001:db8:…');
    expect(maskIPAddress('fe80::1%en0')).toBe('fe80:0:…');
    expect(maskIPAddress('::ffff:192.0.2.128')).toBe('0:0:…');

    for (const nonIp of ['999.168.1.25', '1.2.3', 'server.example.com', '2001:db8:::1', '2001:db8:1:2:3:4:5:6:7']) {
      expect(maskIPAddress(nonIp)).toBeNull();
    }
  });

  it('parseShareToken 只接受固定路由和高强度 URL-safe 凭证', () => {
    const token = 'Abc_123-'.repeat(6);
    expect(parseShareToken(`#/share/${token}`)).toBe(token);
    expect(parseShareToken(`#share/${token}`)).toBeNull();
    expect(parseShareToken('#/share/short')).toBeNull();
    expect(parseShareToken(`#/share/${token}?host=secret.example.com`)).toBeNull();
    expect(parseShareToken(`#/share/${'a'.repeat(129)}`)).toBeNull();
  });

  it('copyTextToClipboard 优先 Clipboard API，拒绝时回退，空文本或异常返回 false', async () => {
    const okClipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
    const legacy = vi.fn(() => true);
    await expect(copyTextToClipboard('hello', okClipboard, legacy)).resolves.toBe(true);
    expect(legacy).not.toHaveBeenCalled();

    const denied = { writeText: vi.fn().mockRejectedValue(new Error('denied')) };
    await expect(copyTextToClipboard('hello', denied, legacy)).resolves.toBe(true);
    legacy.mockReturnValue(false);
    await expect(copyTextToClipboard('hello', denied, legacy)).resolves.toBe(false);

    await expect(copyTextToClipboard('', okClipboard, legacy)).resolves.toBe(false);
    await expect(
      copyTextToClipboard('hello', null, () => {
        throw new Error('unsupported');
      })
    ).resolves.toBe(false);
  });
});
