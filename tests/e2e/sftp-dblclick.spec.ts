import { expect, test, type Page } from './fixtures';

/**
 * 双击智能“打开”回归：
 * 文本文件 → 在线编辑器；二进制 → 自动转下载；超大 → 直接下载；目录/软链接 → 按需 STAT 导航或打开。
 */

const TEXT_BYTES = 'echo hello\n';

function fileEntry(name: string, size: number): Record<string, unknown> {
  return {
    name, type: 'file', size, sizeFormatted: `${size} B`,
    permissions: '-rw-r--r--', permissionsRaw: 0o100644,
    modifiedTime: 1712345678, isDir: false, isLink: false,
  };
}

function dirEntry(name: string): Record<string, unknown> {
  return {
    name, type: 'dir', size: 0, sizeFormatted: '-',
    permissions: 'drwxr-xr-x', permissionsRaw: 0o040755,
    modifiedTime: 1712345678, isDir: true, isLink: false,
  };
}

function linkEntry(name: string): Record<string, unknown> {
  return {
    ...fileEntry(name, 9), type: 'link', isLink: true,
    permissions: 'lrwxrwxrwx', permissionsRaw: 0o120777,
  };
}

async function mountDirectory(page: Page, initialPath: string, entries: Array<Record<string, unknown>>) {
  await page.goto('/?lang=zh-CN');
  await page.evaluate(
    async ({ initialPath, entries, text }) => {
      const sftpModule = await (window as any).eval("import('/src/sftp-panel.ts')");
      const panel = new sftpModule.SFTPPanel(() => null);
      (panel as any).visible = true;
      (panel as any).sftpReady = true;
      (panel as any).container.style.transform = 'translateX(0)';
      panel.bindEvents();
      const frames: Array<Record<string, unknown>> = [];
      (window as any).__sftpPanel = panel;
      (window as any).__sftpFrames = frames;
      (panel as any).sendJSON = (frame: Record<string, unknown>) => {
        frames.push(frame);
        if (frame.type === 'sftp_list') {
          queueMicrotask(() =>
            panel.handleMessage({
              type: 'sftp_list_result',
              path: frame.path === '~' ? initialPath : frame.path,
              entries: frame.path === '~' || frame.path === initialPath ? entries : [],
            })
          );
        } else if (frame.type === 'sftp_stat') {
          const path = String(frame.path);
          queueMicrotask(() => {
            if (path.endsWith('/broken')) {
              panel.handleMessage({ type: 'sftp_error', operation: 'stat', requestId: frame.requestId, message: 'No such file' });
            } else if (path.endsWith('/to_dir')) {
              panel.handleMessage({ type: 'sftp_stat_result', path, requestId: frame.requestId, attrs: { type: 'dir', size: 4096 } });
            } else if (path.endsWith('/big-link')) {
              panel.handleMessage({ type: 'sftp_stat_result', path, requestId: frame.requestId, attrs: { type: 'file', size: 3 * 1024 * 1024 } });
            } else if (path.endsWith('/binary-link')) {
              panel.handleMessage({ type: 'sftp_stat_result', path, requestId: frame.requestId, attrs: { type: 'file', size: 100 } });
            } else {
              panel.handleMessage({ type: 'sftp_stat_result', path, requestId: frame.requestId, attrs: { type: 'file', size: text.length } });
            }
          });
        } else if (frame.type === 'sftp_edit_read') {
          const path = String(frame.path);
          if (path.endsWith('.bin') || path.endsWith('/binary-link')) {
            queueMicrotask(() =>
              panel.handleMessage({ type: 'sftp_error', requestId: frame.requestId, operation: 'edit', message: '文件包含二进制内容，不支持在线编辑', code: 'binary' })
            );
          } else {
            const bytes = new TextEncoder().encode(text);
            queueMicrotask(() => {
              panel.handleMessage({ type: 'sftp_edit_start', requestId: frame.requestId, path, size: bytes.length, mtime: 1712345678 });
              panel.handleBinaryData(bytes);
              panel.handleMessage({ type: 'sftp_edit_done', requestId: frame.requestId, path, size: bytes.length, mtime: 1712345678 });
            });
          }
        } else if (frame.type === 'sftp_download') {
          queueMicrotask(() => {
            panel.handleMessage({ type: 'sftp_download_start', filename: String(frame.path).split('/').pop(), size: 1 });
            panel.handleMessage({ type: 'sftp_download_done', filename: String(frame.path).split('/').pop(), size: 1 });
          });
        }
      };
      (panel as any).sendBinary = () => {};
      panel.handleMessage({ type: 'sftp_ready' });
    },
    { initialPath, entries, text: TEXT_BYTES }
  );
  await page.waitForSelector('[data-sftp-entries] .sftp-entry');
}

async function trigger(page: Page, name: string, eventType: 'dblclick' | 'contextmenu' = 'dblclick') {
  await page.evaluate(({ name, eventType }) => {
    const entry = Array.from(document.querySelectorAll<HTMLElement>('[data-sftp-entries] .sftp-entry'))
      .find((node) => node.dataset['name'] === name);
    entry?.dispatchEvent(new MouseEvent(eventType, { bubbles: true }));
  }, { name, eventType });
  if (eventType === 'contextmenu') await page.locator('[data-sftp-context-menu] > button').first().click();
}

const getFrames = (page: Page) => page.evaluate(() => (window as any).__sftpFrames as Array<Record<string, unknown>>);
const clearFrames = (page: Page) => page.evaluate(() => { (window as any).__sftpFrames.length = 0; });

test('双击普通文本、二进制、超大文件与目录按类型进入编辑、下载或导航', async ({ page }) => {
  await mountDirectory(page, '/home', [
    fileEntry('script.sh', TEXT_BYTES.length),
    fileEntry('app.bin', 1234),
    fileEntry('big.zip', 3 * 1024 * 1024),
    dirEntry('logs'),
  ]);

  // 1. 文本文件 → 打开在线编辑器
  await clearFrames(page);
  await trigger(page, 'script.sh');
  const editor = page.locator('dialog.remote-editor');
  await expect(editor).toBeVisible();
  await editor.locator('.remote-editor__close').click();
  await expect(editor).toHaveCount(0);

  // 2. 二进制文件 → 编辑探测失败后自动转下载
  await clearFrames(page);
  await trigger(page, 'app.bin');
  await expect.poll(async () => (await getFrames(page)).some(f => f.type === 'sftp_download')).toBe(true);
  expect((await getFrames(page)).find(f => f.type === 'sftp_download')).toMatchObject({ path: '/home/app.bin' });
  await expect(editor).toHaveCount(0);

  // 3. 超大文件 → 直接下载且不发起编辑读取
  await clearFrames(page);
  await trigger(page, 'big.zip');
  await expect.poll(async () => (await getFrames(page)).some(f => f.type === 'sftp_download')).toBe(true);
  const bigFrames = await getFrames(page);
  expect(bigFrames.some(f => f.type === 'sftp_edit_read')).toBe(false);
  expect(bigFrames.find(f => f.type === 'sftp_download')).toMatchObject({ path: '/home/big.zip' });

  // 4. 目录 → 导航进入
  await clearFrames(page);
  await trigger(page, 'logs');
  await expect.poll(async () => (await getFrames(page)).some(f => f.type === 'sftp_list' && f.path === '/home/logs')).toBe(true);
  const dirFrames = await getFrames(page);
  expect(dirFrames.some(f => f.type === 'sftp_edit_read' || f.type === 'sftp_download')).toBe(false);
});

test('软链接按需 STAT 区分目录/文本/大文件/二进制/失效，右键打开一致，且删除绝不递归目标', async ({ page }) => {
  await mountDirectory(page, '/root', [
    linkEntry('to_dir'),
    linkEntry('config-link'),
    linkEntry('big-link'),
    linkEntry('binary-link'),
    linkEntry('broken'),
  ]);

  // 1. 文本软链接 → 以链接路径打开编辑器
  await clearFrames(page);
  await trigger(page, 'config-link');
  const editor = page.locator('dialog.remote-editor');
  await expect(editor).toBeVisible();
  expect((await getFrames(page)).find(f => f.type === 'sftp_edit_read')).toMatchObject({ path: '/root/config-link' });
  await editor.locator('.remote-editor__close').click();
  await expect(editor).toHaveCount(0);

  // 2. 大文件软链接 → 使用目标大小直接下载
  await clearFrames(page);
  await trigger(page, 'big-link');
  await expect.poll(async () => (await getFrames(page)).some(f => f.type === 'sftp_download')).toBe(true);
  const bigFrames = await getFrames(page);
  expect(bigFrames.some(f => f.type === 'sftp_edit_read')).toBe(false);
  expect(bigFrames.find(f => f.type === 'sftp_download')).toMatchObject({ path: '/root/big-link' });

  // 3. 二进制软链接 → 编辑回退下载
  await clearFrames(page);
  await trigger(page, 'binary-link');
  await expect.poll(async () => (await getFrames(page)).some(f => f.type === 'sftp_download')).toBe(true);
  const binFrames = await getFrames(page);
  expect(binFrames.find(f => f.type === 'sftp_edit_read')).toMatchObject({ path: '/root/binary-link' });
  expect(binFrames.find(f => f.type === 'sftp_download')).toMatchObject({ path: '/root/binary-link' });

  // 4. 失效软链接 → 提示错误且不误操作
  await clearFrames(page);
  await trigger(page, 'broken');
  await expect(page.locator('[data-sftp-panel]')).toContainText('无法访问软链接目标');
  expect((await getFrames(page)).some(f => f.type === 'sftp_edit_read' || f.type === 'sftp_download')).toBe(false);
  await expect(page.locator('[data-sftp-path-input]')).toHaveValue('/root');

  // 5. 右键打开目录软链接并保留逻辑路径；返回后删除仍按链接删除（sftp_delete，绝非 sftp_rmdir）
  await clearFrames(page);
  await trigger(page, 'to_dir', 'contextmenu');
  await expect(page.locator('[data-sftp-path-input]')).toHaveValue('/root/to_dir');
  expect((await getFrames(page)).filter(f => f.type === 'sftp_stat')).toEqual([
    expect.objectContaining({ path: '/root/to_dir', requestId: expect.any(String) }),
  ]);
  await page.locator('[data-sftp-back-btn]').click();
  await expect(page.locator('[data-sftp-path-input]')).toHaveValue('/root');

  await clearFrames(page);
  await page.locator('.sftp-entry[data-name="to_dir"]').click();
  await page.locator('[data-sftp-delete-btn]').click();
  await page.locator('dialog').getByRole('button', { name: '删除', exact: true }).click();
  const delFrames = await getFrames(page);
  expect(delFrames.find(f => f.type === 'sftp_delete')).toMatchObject({ path: '/root/to_dir' });
  expect(delFrames.some(f => f.type === 'sftp_rmdir')).toBe(false);
  expect(await page.evaluate(() => (window as any).__sftpPanel.entries[0])).toMatchObject({
    type: 'link', isLink: true, isDir: false,
  });
});
