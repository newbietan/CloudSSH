import { describe, expect, it } from 'vitest';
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
import { DETECTED_OS_KEYS } from '../src/worker/os-detect';

const servers: ServerConfig[] = [
  {
    id: 1,
    user_id: 1,
    name: 'Production API',
    host: 'api.example.com',
    port: 22,
    username: 'deploy',
    auth_method: 'publickey',
    tags: ['production', 'api'],
    created_at: '',
    updated_at: '',
  },
  {
    id: 2,
    user_id: 1,
    name: '测试数据库',
    host: '10.0.0.8',
    port: 2222,
    username: 'DBAdmin',
    auth_method: 'password',
    tags: ['staging', 'database'],
    created_at: '',
    updated_at: '',
  },
];

describe('服务器操作系统图标', () => {
  it('后端所有可持久化 OS key 都有可访问名称和图标回退', () => {
    for (const os of DETECTED_OS_KEYS) {
      expect(osDisplayName(os), os).not.toBeNull();
      expect(osIconSvg(os), os).toContain('<svg');
      expect(serverOSIcon(os)).toContain(`title="${osDisplayName(os)}"`);
    }
  });

  it('未知或空值继续使用服务器默认图标', () => {
    expect(osDisplayName('unknown')).toBeNull();
    expect(osIconSvg('unknown')).toBeNull();
    expect(osIconSvg(null)).toBeNull();
    for (const os of [null, 'unknown', '__proto__', 'constructor', 'alpine"><img src=x>']) {
      expect(serverOSIcon(os)).toContain('>dns</span>');
      expect(serverOSIcon(os)).not.toContain('<img');
    }
  });
});

describe('服务器列表搜索', () => {
  it('手机端使用 3 张分页，触屏平板与桌面端使用 6 张分页', () => {
    expect(resolveServerPageSize(390, true)).toBe(3);
    expect(resolveServerPageSize(767, false)).toBe(3);
    expect(resolveServerPageSize(768, true)).toBe(6);
    expect(resolveServerPageSize(1180, true)).toBe(6);
    expect(resolveServerPageSize(1024, false)).toBe(6);
    expect(resolveServerPageSize(1181, true)).toBe(6);
  });

  it('按名称、主机和用户名进行不区分大小写的过滤', () => {
    expect(filterServers(servers, 'production')).toEqual([servers[0]]);
    expect(filterServers(servers, '10.0.0.8')).toEqual([servers[1]]);
    expect(filterServers(servers, 'dbadmin')).toEqual([servers[1]]);
  });

  it('忽略查询两端空白，空查询返回全部服务器', () => {
    expect(filterServers(servers, '  API  ')).toEqual([servers[0]]);
    expect(filterServers(servers, '   ')).toEqual(servers);
  });

  it('没有匹配项时返回空列表', () => {
    expect(filterServers(servers, 'missing')).toEqual([]);
  });

  it('支持标签筛选、标签输入规范化和分页边界修正', () => {
    expect(filterServers(servers, '', 'database')).toEqual([servers[1]]);
    expect(normalizeTagsInput(' Production, production，data   base ')).toEqual([
      'Production',
      'data base',
    ]);
    expect(paginateServers(servers, 99, 1)).toEqual({
      items: [servers[1]],
      currentPage: 2,
      totalPages: 2,
    });
  });
});

describe('服务器列表多维排序', () => {
  const sampleServers: ServerConfig[] = [
    {
      id: 1,
      user_id: 1,
      name: 'Beta Server',
      host: 'beta.com',
      port: 22,
      username: 'root',
      auth_method: 'password',
      tags: [],
      last_connected_at: 1000,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
    },
    {
      id: 2,
      user_id: 1,
      name: 'Alpha Server',
      host: 'alpha.com',
      port: 22,
      username: 'root',
      auth_method: 'password',
      tags: [],
      last_connected_at: 5000,
      created_at: '2026-01-02T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
    {
      id: 3,
      user_id: 1,
      name: 'Gamma Server',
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

  it('recent 模式优先按最近连接时间倒序，未连接者后置', () => {
    const sorted = sortServers(sampleServers, 'recent');
    expect(sorted.map((s) => s.id)).toEqual([2, 1, 3]);
  });

  it('name 模式按服务器名称 A-Z 升序', () => {
    const sorted = sortServers(sampleServers, 'name');
    expect(sorted.map((s) => s.id)).toEqual([2, 1, 3]);
  });

  it('created 模式按创建时间倒序', () => {
    const sorted = sortServers(sampleServers, 'created');
    expect(sorted.map((s) => s.id)).toEqual([3, 2, 1]);
  });

  it('updated 模式按修改时间倒序', () => {
    const sorted = sortServers(sampleServers, 'updated');
    expect(sorted.map((s) => s.id)).toEqual([3, 1, 2]);
  });

  it('在同一时间轴对 SQLite UTC 时间和 Windows 毫秒排序，旧设备空时间不冒充最新', () => {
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

describe('连接表单端口校验', () => {
  it('仅接受 1-65535 范围内的十进制整数端口', () => {
    expect(parsePort('22')).toBe(22);
    expect(parsePort(' 65535 ')).toBe(65535);
    expect(parsePort('0')).toBeNull();
    expect(parsePort('65536')).toBeNull();
    expect(parsePort('22.5')).toBeNull();
    expect(parsePort('22abc')).toBeNull();
    expect(parsePort('1e2')).toBeNull();
    expect(parsePort('')).toBeNull();
  });
});

describe('网络质量三色提示', () => {
  it('分别按 CF 延迟和 WebSocket RTT 阈值返回三种颜色等级', () => {
    expect(getNetworkQuality(100, 'cf')).toBe('good');
    expect(getNetworkQuality(101, 'cf')).toBe('fair');
    expect(getNetworkQuality(250, 'cf')).toBe('fair');
    expect(getNetworkQuality(251, 'cf')).toBe('poor');

    expect(getNetworkQuality(100, 'ws')).toBe('good');
    expect(getNetworkQuality(101, 'ws')).toBe('fair');
    expect(getNetworkQuality(200, 'ws')).toBe('fair');
    expect(getNetworkQuality(201, 'ws')).toBe('poor');
  });
});
