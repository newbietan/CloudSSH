import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CATEGORY_ALL,
  CATEGORY_UNCATEGORIZED,
  filterSnippets,
} from '../frontend/src/snippet-manager';
import { type CommandSnippet, LocalSnippetStore } from '../frontend/src/snippet-store';
import {
  extractSnippetVariables,
  resolveSnippetVariables,
} from '../frontend/src/snippet-variables';
import { normalizeSnippetInput } from '../src/snippet-schema';

class MemoryStorage implements Pick<Storage, 'getItem' | 'setItem'> {
  private data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

describe('snippet-schema', () => {
  it('trims valid input and rejects missing, non-string, or oversized fields (by Unicode codepoints)', () => {
    expect(normalizeSnippetInput('  查看磁盘  ', '  df -h  ')).toEqual({
      ok: true,
      value: { name: '查看磁盘', command: 'df -h', category: '' },
    });
    expect(normalizeSnippetInput('  查看磁盘  ', '  df -h  ', '  运维/系统  ')).toEqual({
      ok: true,
      value: { name: '查看磁盘', command: 'df -h', category: '运维/系统' },
    });

    expect(normalizeSnippetInput('  ', 'df -h')).toEqual({ ok: false, error: 'nameRequired' });
    expect(normalizeSnippetInput(null as unknown as string, 'df -h')).toEqual({
      ok: false,
      error: 'nameRequired',
    });
    expect(normalizeSnippetInput('ok', '  ')).toEqual({ ok: false, error: 'commandRequired' });
    expect(normalizeSnippetInput('ok', null as unknown as string)).toEqual({
      ok: false,
      error: 'commandRequired',
    });
    expect(normalizeSnippetInput('a'.repeat(51), 'df -h')).toEqual({
      ok: false,
      error: 'nameTooLong',
    });
    expect(normalizeSnippetInput('ok', 'a'.repeat(2001))).toEqual({
      ok: false,
      error: 'commandTooLong',
    });
    expect(normalizeSnippetInput('ok', 'df -h', 'a'.repeat(31))).toEqual({
      ok: false,
      error: 'categoryTooLong',
    });
    expect(normalizeSnippetInput('ok', 'df -h', 123 as unknown as string)).toEqual({
      ok: false,
      error: 'categoryTooLong',
    });

    // Unicode codepoint counting (surrogate pairs count as 1)
    expect(normalizeSnippetInput('😀'.repeat(50), 'echo hi', '🚀'.repeat(30))).toEqual({
      ok: true,
      value: { name: '😀'.repeat(50), command: 'echo hi', category: '🚀'.repeat(30) },
    });
    expect(normalizeSnippetInput('😀'.repeat(51), 'echo hi')).toEqual({
      ok: false,
      error: 'nameTooLong',
    });
    expect(normalizeSnippetInput('ok', 'echo hi', '🚀'.repeat(31))).toEqual({
      ok: false,
      error: 'categoryTooLong',
    });
  });
});

describe('snippet filtering & variables', () => {
  const mockSnippets: CommandSnippet[] = [
    { id: '1', name: '查看磁盘空间', command: 'df -h', category: '运维/监控', createdAt: '', updatedAt: '' },
    { id: '2', name: 'Docker 容器状态', command: 'docker ps -a', category: 'Docker', createdAt: '', updatedAt: '' },
    { id: '3', name: '重启 Nginx', command: 'systemctl restart nginx', category: 'Web服务', createdAt: '', updatedAt: '' },
    { id: '4', name: 'Nginx 错误日志', command: 'tail -f /var/log/nginx/error.log', category: '', createdAt: '', updatedAt: '' },
  ];

  it('filters snippets by keyword (name/command case-insensitively), category, uncategorized, and intersection', () => {
    expect(filterSnippets(mockSnippets, '', CATEGORY_ALL)).toEqual(mockSnippets);
    expect(filterSnippets(mockSnippets, '   ', '')).toEqual(mockSnippets);
    expect(filterSnippets(mockSnippets, 'nginx').map((s) => s.id)).toEqual(['3', '4']);
    expect(filterSnippets(mockSnippets, 'docker ps').map((s) => s.id)).toEqual(['2']);
    expect(filterSnippets(mockSnippets, '', 'Docker').map((s) => s.id)).toEqual(['2']);
    expect(filterSnippets(mockSnippets, '', CATEGORY_UNCATEGORIZED).map((s) => s.id)).toEqual(['4']);
    expect(filterSnippets(mockSnippets, 'nginx', 'Web服务').map((s) => s.id)).toEqual(['3']);
    expect(filterSnippets(mockSnippets, 'nginx', 'Docker')).toEqual([]);
    expect(filterSnippets(mockSnippets, 'kubernetes')).toEqual([]);
  });

  it('preserves incomplete, empty and missing placeholders without rescanning replacements', () => {
    const unfinished = '{{' + ' '.repeat(1970) + 'x';
    const command = '{{ a }}{{ }}{{b}}' + unfinished;
    expect(extractSnippetVariables(command)).toEqual(['a', 'b']);
    expect(resolveSnippetVariables(command, { a: '{{b}}' })).toBe('{{b}}{{ }}{{b}}' + unfinished);
    expect(extractSnippetVariables('{{bad} {{ good }}')).toEqual(['good']);
    expect(extractSnippetVariables('{{'.repeat(1000))).toEqual([]);
  });

  it('extracts and resolves {{var}} placeholders preserving order, dedup, Unicode, and missing values', () => {
    expect(extractSnippetVariables('df -h && echo "{not_a_var}"')).toEqual([]);
    expect(
      extractSnippetVariables('curl -u {{username}}:{{password}} {{ log_file }} {{username}} {{服务名称}}')
    ).toEqual(['username', 'password', 'log_file', '服务名称']);

    expect(
      resolveSnippetVariables('echo {{target}} && scp {{file}} {{user}}@{{target}}', {
        target: '1.1.1.1',
        file: 'app.tar.gz',
      })
    ).toBe('echo 1.1.1.1 && scp app.tar.gz {{user}}@1.1.1.1');
  });
});

describe('LocalSnippetStore anonymous fallback', () => {
  let storage: MemoryStorage;
  beforeEach(() => {
    storage = new MemoryStorage();
    vi.stubGlobal('localStorage', storage);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('supports CRUD, recovers from corrupt JSON, and enforces the 100-item cap', async () => {
    const store = new LocalSnippetStore(storage);
    expect(await store.list()).toEqual([]);

    const a = await store.create('查看磁盘', 'df -h');
    const b = await store.create('查内存', 'free -m');
    expect(await store.list()).toHaveLength(2);
    expect((await store.update(a.id, '看磁盘', 'df -hT')).name).toBe('看磁盘');
    await store.remove(b.id);
    expect(await store.list()).toHaveLength(1);

    storage.setItem('cloudssh_snippets', 'not-json');
    expect(await store.list()).toEqual([]);

    for (let i = 0; i < 100; i++) await store.create('n' + i, 'echo ' + i);
    await expect(store.create('overflow', 'echo hi')).rejects.toThrow();
  });
});
