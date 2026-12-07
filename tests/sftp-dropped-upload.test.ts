import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureSFTPDrop, planSFTPDrop, SFTP_DROP_LIMITS } from '../frontend/src/sftp-dropped-upload';

const file = (name: string) => ({
  name, isFile: true, isDirectory: false,
  file: vi.fn((resolve: (file: File) => void) => resolve(new File(['data'], name))),
} as unknown as FileSystemFileEntry);

function directory(name: string, ...batches: FileSystemEntry[][]) {
  const readEntries = vi.fn((resolve: (entries: FileSystemEntry[]) => void) => resolve(batches.shift() ?? []));
  return { entry: { name, isFile: false, isDirectory: true, createReader: () => ({ readEntries }) } as unknown as FileSystemDirectoryEntry, readEntries };
}

const plan = (entries: FileSystemEntry[], signal = new AbortController().signal, target = '/target') =>
  planSFTPDrop(entries, target, signal);

afterEach(() => vi.useRealTimers());

describe('bounded dropped upload plan', () => {
  it('captures only file-system entries synchronously without trusting directory placeholders', () => {
    const root = directory('root').entry;
    const data = { items: [{ kind: 'string' }, { kind: 'file', webkitGetAsEntry: () => root }], files: [] } as unknown as DataTransfer;
    expect(captureSFTPDrop(data)).toEqual([root]);
    expect(() => captureSFTPDrop({ ...data, items: [], files: [new File([], 'placeholder')] } as unknown as DataTransfer))
      .toThrow(expect.objectContaining({ code: 'unreadable' }));
  });

  it('reads until explicit EOF, including empty folders and files in later batches', async () => {
    const empty = directory('empty');
    const root = directory('root', [empty.entry], [file('inside.txt')]);
    const result = await plan([file('loose.txt'), root.entry]);
    expect(result.map(({ kind, path }) => [kind, path])).toEqual([
      ['file', '/target/loose.txt'], ['directory', '/target/root'], ['directory', '/target/root/empty'],
      ['file', '/target/root/inside.txt'],
    ]);
    expect(root.readEntries).toHaveBeenCalledTimes(3);
    expect(empty.readEntries).toHaveBeenCalledTimes(1);
  });

  it.each(['', '..', '.', 'a/b', 'a\\b', 'a\0b', '\uD800'])('rejects invalid component %j', async (name) => {
    await expect(plan([directory('root', [file(name)]).entry])).rejects.toMatchObject({ code: 'invalid' });
  });

  it('rejects duplicate siblings, excessive depth, excessive item count and long UTF-8 paths', async () => {
    await expect(plan([file('same'), directory('same').entry])).rejects.toMatchObject({ code: 'invalid' });
    let deep: FileSystemEntry = file('leaf');
    for (let depth = 0; depth < SFTP_DROP_LIMITS.depth; depth++) deep = directory(`dir-${depth}`, [deep]).entry;
    await expect(plan([deep])).rejects.toMatchObject({ code: 'limit' });
    const tooMany = Array.from({ length: SFTP_DROP_LIMITS.entries }, (_, i) => file(`file-${i}`));
    await expect(plan([directory('oversize', tooMany).entry])).rejects.toMatchObject({ code: 'limit' });
    await expect(plan([file('字'.repeat(1400))])).rejects.toMatchObject({ code: 'limit' });
    const longRoots = Array.from({ length: 350 }, (_, i) => file(`${i}-${'a'.repeat(3090)}`));
    await expect(plan(longRoots)).rejects.toMatchObject({ code: 'limit' });
  });

  it('bounds stalled reads and ignores callbacks after cancellation', async () => {
    vi.useFakeTimers();
    const item = file('slow');
    let deliver: ((file: File) => void) | undefined;
    vi.mocked(item.file).mockImplementation((resolve) => { deliver = resolve; });
    const timeout = expect(plan([item])).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(SFTP_DROP_LIMITS.scanMs);
    await timeout;
    const controller = new AbortController();
    const next = expect(plan([item, file('unvisited')], controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    deliver?.(new File([], 'slow'));
    await next;
    expect(vi.getTimerCount()).toBe(0);
  });
});
