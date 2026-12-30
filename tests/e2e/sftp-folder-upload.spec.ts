import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type Page } from './fixtures';

type Frame = { type: string; path?: string; requestId?: string; overwrite?: boolean; size?: number };

async function mount(page: Page, mode = 'normal') {
  await page.goto('/?lang=en-US');
  await page.evaluate(async (initialMode) => {
    const { SFTPPanel } = await (window as any).eval("import('/src/sftp-panel.ts')");
    const panel = new SFTPPanel(() => null);
    const state = { panel, mode: initialMode, frames: [] as Frame[], binary: [] as number[], path: '', size: 0, loaded: 0 };
    (window as any).__folderUpload = state;
    panel.bindEvents();
    panel.visible = true;
    panel.sftpReady = true;
    panel.container.style.transform = 'translateX(0)';
    panel.handleMessage({ type: 'sftp_list_result', path: '/target', entries: [] });
    const reply = (frame: object) => queueMicrotask(() => panel.handleMessage(frame));
    panel.sendJSON = (frame: Frame) => {
      state.frames.push(frame);
      switch (frame.type) {
        case 'sftp_mkdir':
          if (state.mode === 'blocked' && frame.path === '/target/folder') {
            reply({ type: 'sftp_error', operation: 'mkdir', code: 'not_directory', requestId: frame.requestId });
          } else if (state.mode === 'pending-mkdir') {
            reply({ type: 'sftp_mkdir_result', path: frame.path, requestId: 'stale-id', success: true });
            reply({ type: 'sftp_mkdir_result', path: '/wrong-path', requestId: frame.requestId, success: true });
          } else {
            reply({ type: 'sftp_mkdir_result', path: frame.path, requestId: frame.requestId, success: true });
          }
          break;
        case 'sftp_upload_start':
          state.path = frame.path!;
          state.size = frame.size!;
          state.loaded = 0;
          reply({ type: 'sftp_upload_ready', path: frame.path });
          break;
        case 'sftp_upload_end':
          reply({ type: 'sftp_upload_complete', path: state.path });
          break;
        case 'sftp_upload_cancel':
          if (state.mode !== 'pending-file') reply({ type: 'sftp_upload_cancelled', requestId: frame.requestId });
          break;
      }
    };
    panel.sendBinary = (data: Uint8Array) => {
      state.binary.push(...data);
      state.loaded += data.length;
      if (state.mode !== 'pending-file' || state.path === '/other/later.txt') {
        reply({ type: 'sftp_upload_progress', loaded: state.loaded, total: state.size });
      }
    };
  }, mode);
}

for (const reason of ['cancel', 'write error']) {
  test(`single upload ${reason} waits for its own cleanup before the next file`, async ({ page }) => {
    await mount(page, 'pending-file');
    await page.evaluate(() => {
      const { panel } = (window as any).__folderUpload;
      panel.queueUploadFiles([new File(['first'], 'a'), new File(['next'], 'b')]);
    });
    await expect.poll(() => page.evaluate(() => (window as any).__folderUpload.binary.length)).toBe(5);
    await page.evaluate(reason => {
      const { panel } = (window as any).__folderUpload;
      if (reason === 'cancel') panel.cancelCurrentTransfer();
      else panel.handleMessage({ type: 'sftp_error', operation: 'upload', message: 'write failed' });
    }, reason);
    const cancels = async () => (await frames(page)).filter(frame => frame.type === 'sftp_upload_cancel');
    await expect.poll(cancels).toHaveLength(1);
    const id = (await cancels())[0].requestId;
    expect(id).toBeTruthy();
    await page.evaluate(() => {
      const { panel } = (window as any).__folderUpload;
      panel.handleMessage({ type: 'sftp_upload_cancelled', requestId: 'stale' });
    });
    expect((await frames(page)).filter(frame => frame.type === 'sftp_upload_start')).toHaveLength(1);
    await page.evaluate(requestId => {
      const state = (window as any).__folderUpload;
      state.mode = 'normal';
      state.panel.handleMessage({ type: 'sftp_upload_cancelled', requestId });
    }, id);
    await expect.poll(async () => (await frames(page)).filter(frame => frame.type === 'sftp_upload_end')).toHaveLength(1);
    expect((await frames(page)).filter(frame => frame.type === 'sftp_upload_start').map(f => f.path))
      .toEqual(['/target/a', '/target/b']);
  });
}

async function dropFixture(page: Page, fixture: 'mixed' | 'invalid' | 'unreadable' = 'mixed') {
  await page.evaluate((fixture) => {
    const file = (name: string, text: string) => ({
      name, isFile: true, isDirectory: false,
      file: (callback: (file: File) => void) => queueMicrotask(() => callback(new File([text], name))),
    });
    const dir = (name: string, ...batches: unknown[][]) => ({
      name, isFile: false, isDirectory: true,
      createReader() {
        const queue = [...batches];
        return { readEntries: (callback: (entries: unknown[]) => void) => queueMicrotask(() => callback(queue.shift() ?? [])) };
      },
    });
    const entries = [dir('folder', [dir('nested', [file('inside.txt', 'in')])], [dir('empty')]), file('loose.txt', 'out')];
    if (fixture === 'invalid') entries.push(dir('bad', [file('../escape', 'no')]));
    const dataTransfer = new DataTransfer();
    Object.defineProperty(dataTransfer, 'types', { value: ['Files'] });
    Object.defineProperty(dataTransfer, 'items', {
      value: entries.map((entry) => ({
        kind: 'file', webkitGetAsEntry: () => fixture === 'unreadable' ? null : entry,
      })),
    });
    document.querySelector('[data-sftp-file-list]')!.dispatchEvent(new DragEvent('drop', {
      bubbles: true, cancelable: true, dataTransfer,
    }));
  }, fixture);
}

const frames = (page: Page): Promise<Frame[]> => page.evaluate(() => (window as any).__folderUpload.frames);
const mutations = (list: Frame[]) => list.filter((f) => ['sftp_mkdir', 'sftp_upload_start'].includes(f.type));

async function dropOSFiles(page: Page, files: string[]) {
  const session = await page.context().newCDPSession(page);
  try {
    const area = await page.locator('[data-sftp-file-list]').boundingBox();
    if (!area) throw new Error('SFTP drop area is not visible');
    const payload = { x: area.x + 30, y: area.y + 30, data: { items: [], files, dragOperationsMask: 1 } };
    for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
      await session.send('Input.dispatchDragEvent', { type, ...payload });
    }
  } finally {
    await session.detach();
  }
}

test('folder drop preserves empty dirs/order, rejects invalid/unreadable/in-flight nav, and isolates blocked dirs', async ({ page }) => {
  await mount(page);

  // 1. Invalid & unreadable preflight fail without remote writes.
  await dropFixture(page, 'invalid');
  await expect(page.getByText(/invalid name or duplicate path/)).toBeVisible();
  await dropFixture(page, 'unreadable');
  await expect(page.getByText(/browser could not read/)).toBeVisible();
  expect(mutations(await frames(page))).toEqual([]);

  // 2. Mixed valid drop preserves empty folder, parent order, overwrite:false, and exact bytes.
  await dropFixture(page);
  await expect(page.getByText('Uploaded files: 2; ready folders: 3; items not completed: 0.')).toBeVisible();
  const sent = await frames(page);
  expect(mutations(sent).map(({ type, path }) => [type, path])).toEqual([
    ['sftp_mkdir', '/target/folder'], ['sftp_mkdir', '/target/folder/nested'],
    ['sftp_upload_start', '/target/folder/nested/inside.txt'], ['sftp_mkdir', '/target/folder/empty'],
    ['sftp_upload_start', '/target/loose.txt'],
  ]);
  expect(sent.filter(({ type }) => type === 'sftp_upload_start').every(({ overwrite }) => overwrite === false)).toBe(true);
  expect(await page.evaluate(() => (window as any).__folderUpload.binary)).toEqual([...Buffer.from('inout')]);

  // 3. Blocked directory skips descendants while keeping independent loose files.
  await page.evaluate(() => {
    const s = (window as any).__folderUpload;
    s.panel.handleMessage({ type: 'sftp_list_result', path: '/target', entries: [] });
    s.frames.length = 0;
    s.mode = 'blocked';
  });
  await dropFixture(page);
  await expect(page.getByText(/A file or symlink blocks the folder \/target\/folder/)).toContainText('items not completed: 4');
  expect(mutations(await frames(page)).map(({ path }) => path)).toEqual(['/target/folder', '/target/loose.txt']);

  // 4. Drop during pending navigation does not upload to previous directory.
  await page.evaluate(() => {
    const s = (window as any).__folderUpload;
    s.frames.length = 0; s.mode = 'normal';
    s.panel.navigate('/next'); s.panel.navigate('/final');
    s.panel.handleMessage({ type: 'sftp_list_result', path: '/next', entries: [] });
  });
  await dropFixture(page);
  await expect(page.getByText(/Wait for the destination folder to load/)).toBeVisible();
  expect(mutations(await frames(page))).toEqual([]);
  await page.evaluate(() => (window as any).__folderUpload.panel.handleMessage({ type: 'sftp_list_result', path: '/final', entries: [] }));
  await dropFixture(page);
  await expect(page.getByText('Uploaded files: 2; ready folders: 3; items not completed: 0.')).toBeVisible();
  expect(mutations(await frames(page)).every(({ path }) => path?.startsWith('/final/'))).toBe(true);
});

test('Chromium reads real OS paths from one drop instead of uploading directory placeholders', async ({ page, browserName }, info) => {
  test.skip(browserName !== 'chromium', 'CDP file drag is Chromium-only');
  await mount(page);
  const root = info.outputPath('local-inputs');
  const folder = join(root, 'photos');
  const file = join(root, 'loose.txt');
  await mkdir(join(folder, 'empty'), { recursive: true });
  await writeFile(join(folder, 'nested.txt'), 'nested');
  await writeFile(file, 'loose');
  await dropOSFiles(page, [file, folder]);
  await expect(page.getByText('Uploaded files: 2; ready folders: 2; items not completed: 0.')).toBeVisible();
  expect(mutations(await frames(page)).map(({ path }) => path)).toEqual(expect.arrayContaining([
    '/target/loose.txt', '/target/photos', '/target/photos/empty', '/target/photos/nested.txt',
  ]));
});

test('cancelling mkdir ignores stale/late replies; file cancellation waits for its own ACK before queued uploads', async ({ page }) => {
  await mount(page, 'pending-mkdir');
  await dropFixture(page);
  await expect.poll(async () => mutations(await frames(page))).toHaveLength(1);
  await expect(page.locator('[data-sftp-progress-text]')).toHaveText('Preparing folder: /target/folder');
  await page.locator('[data-sftp-transfer-cancel-btn]').click();
  await expect(page.getByText(/Batch cancelled/)).toBeVisible();
  await page.evaluate(() => {
    const { panel, frames } = (window as any).__folderUpload;
    const sent = frames.find((frame: Frame) => frame.type === 'sftp_mkdir');
    panel.handleMessage({ type: 'sftp_mkdir_result', success: true, path: sent.path, requestId: sent.requestId });
  });
  expect(mutations(await frames(page))).toHaveLength(1);

  // Switch to pending-file: navigation does not retarget batch; cancel waits for matching ACK.
  await page.evaluate(() => {
    const s = (window as any).__folderUpload;
    s.frames.length = 0; s.mode = 'pending-file';
    s.panel.handleMessage({ type: 'sftp_list_result', path: '/target', entries: [] });
  });
  await dropFixture(page);
  await expect.poll(async () => (await frames(page)).filter(({ type }) => type === 'sftp_upload_start')).toHaveLength(1);
  await page.evaluate(() => {
    const { panel } = (window as any).__folderUpload;
    panel.navigate('/other');
    panel.handleMessage({ type: 'sftp_list_result', path: '/other', entries: [] });
    panel.queueUploadFiles([new File(['later'], 'later.txt')]);
  });
  await page.locator('[data-sftp-transfer-cancel-btn]').click();
  await expect.poll(async () => (await frames(page)).filter(({ type }) => type === 'sftp_upload_cancel')).toHaveLength(1);
  await page.evaluate(() => (window as any).__folderUpload.panel.handleMessage({ type: 'sftp_upload_cancelled', requestId: 'wrong-id' }));
  expect((await frames(page)).filter(({ type }) => type === 'sftp_upload_start')).toHaveLength(1);
  await page.evaluate(() => {
    const { panel, frames } = (window as any).__folderUpload;
    const requestId = frames.find((frame: Frame) => frame.type === 'sftp_upload_cancel').requestId;
    panel.handleMessage({ type: 'sftp_upload_cancelled', requestId });
  });
  await expect.poll(async () => (await frames(page)).filter(({ type }) => type === 'sftp_upload_end')).toHaveLength(1);
  expect(mutations(await frames(page)).map(({ path }) => path)).toEqual([
    '/target/folder', '/target/folder/nested', '/target/folder/nested/inside.txt', '/other/later.txt',
  ]);
});

test('upload attempted before sftpReady does not tear down the SFTP WebSocket', async ({ page }) => {
  await mount(page);
  const closed = await page.evaluate(async () => {
    const { panel, frames } = (window as any).__folderUpload;
    let wsClosed = false;
    panel.closeWebSocket = () => { wsClosed = true; };
    panel.sftpReady = false;
    frames.length = 0;
    panel.queueUploadFiles([new File(['hello'], 'early.txt')]);
    await new Promise(resolve => setTimeout(resolve, 20));
    return { wsClosed, sent: frames.length };
  });
  expect(closed).toEqual({ wsClosed: false, sent: 0 });
  await expect(page.locator('[data-sftp-error-text]')).not.toContainText('cleanup');
});
