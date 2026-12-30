import { expect, test, type Page } from './fixtures';

const FILE_BYTES = '# config\nlisten 80;\n';
const DEFAULT_MTIME = 1712345678;
const SAVE_SHORTCUT = process.platform === 'darwin' ? 'Meta+s' : 'Control+s';

interface MountEditorOptions {
  bytes?: number[];
  path?: string;
  filename?: string;
  nextStat?: { modifiedTime: number; size: number } | null;
}

async function mountEditor(page: Page, options: MountEditorOptions = {}): Promise<void> {
  const bytes = options.bytes ?? [...new TextEncoder().encode(FILE_BYTES)];
  const path = options.path ?? '/home/deploy/nginx.conf';
  const filename = options.filename ?? 'nginx.conf';
  await page.goto('/?lang=zh-CN');
  await page.evaluate(
    async ({ bytes, path, filename, mtime, nextStat }) => {
      const { SFTPPanel } = await (window as any).eval("import('/src/sftp-panel.ts')");
      const panel = new SFTPPanel(() => null);
      const payload = new Uint8Array(bytes);
      const frames: Array<Record<string, unknown>> = [];
      const binaryChunks: Uint8Array[] = [];
      (panel as any).visible = true;
      (panel as any).sftpReady = true;
      (panel as any).sendJSON = (frame: Record<string, unknown>) => {
        frames.push(frame);
        if (frame.type === 'sftp_edit_read') {
          queueMicrotask(() => {
            panel.handleMessage({ type: 'sftp_edit_start', requestId: frame.requestId, path: frame.path, size: payload.length, mtime });
            panel.handleBinaryData(payload);
            panel.handleMessage({ type: 'sftp_edit_done', requestId: frame.requestId, path: frame.path, size: payload.length, mtime });
          });
        } else if (frame.type === 'sftp_stat') {
          const override = (window as any).__sftpEditorTest.nextStat;
          queueMicrotask(() => panel.handleMessage({
            type: 'sftp_stat_result', requestId: frame.requestId, path: frame.path,
            attrs: override ?? { modifiedTime: mtime, size: payload.length },
          }));
        } else if (frame.type === 'sftp_upload_start') {
          queueMicrotask(() => panel.handleMessage(
            frame.overwrite === true
              ? { type: 'sftp_upload_ready', path: frame.path }
              : { type: 'sftp_upload_conflict', path: frame.path, existingSize: payload.length }
          ));
        } else if (frame.type === 'sftp_upload_end') {
          queueMicrotask(() => panel.handleMessage({ type: 'sftp_upload_complete', path: frame.path, size: 0 }));
        } else if (frame.type === 'sftp_list') {
          queueMicrotask(() => panel.handleMessage({ type: 'sftp_list_result', path: frame.path, entries: [] }));
        }
      };
      (panel as any).sendBinary = (data: Uint8Array) => {
        binaryChunks.push(new Uint8Array(data));
        queueMicrotask(() => panel.handleMessage({ type: 'sftp_upload_progress', loaded: data.length, total: data.length }));
      };
      (window as any).__sftpEditorTest = { panel, frames, binaryChunks, nextStat };
      void (panel as any).openEditorForFile(path, filename, payload.length);
    },
    { bytes, path, filename, mtime: DEFAULT_MTIME, nextStat: options.nextStat ?? null }
  );
  await expect(page.locator('dialog.remote-editor')).toBeVisible();
}

const wrapState = (page: Page) =>
  page.evaluate(() => document.querySelector('.cm-content')!.classList.contains('cm-lineWrapping'));

test('保存期间继续输入的内容保持未保存，第二次保存才更新基线', async ({ page }) => {
  await mountEditor(page);
  await page.evaluate(() => {
    const coordinator = (window as any).__sftpEditorTest.panel.editorCoordinator;
    const snapshot = coordinator.getActiveEditor();
    coordinator.statRemote = async () => ({ ok: true, mtime: snapshot.mtime, size: snapshot.size });
    (window as any).__editorSaves = [];
    coordinator.ctx.enqueueUploadTask = async (file: File) => {
      const content = await file.text();
      return new Promise<boolean>((resolve) => {
        (window as any).__finishEditorSave = () => resolve(true);
        (window as any).__editorSaves.push(content);
      });
    };
  });
  const content = page.locator('.cm-content');
  const save = page.locator('.remote-editor__button--save');
  await content.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('first snapshot\n');
  await save.click();
  await expect.poll(() => page.evaluate(() => (window as any).__editorSaves)).toEqual(['first snapshot\n']);
  await content.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('typed while uploading\n');
  await page.evaluate(() => (window as any).__finishEditorSave());

  await expect(save).toBeEnabled();
  await expect.poll(() => page.evaluate(() => (window as any).__sftpEditorTest.panel.activeEditor.handle.isDirty())).toBe(true);
  await save.click();
  await expect.poll(() => page.evaluate(() => (window as any).__editorSaves)).toEqual(['first snapshot\n', 'typed while uploading\n']);
  await page.evaluate(() => (window as any).__finishEditorSave());
  await expect(save).toBeDisabled();
  await expect.poll(() => page.evaluate(() => (window as any).__sftpEditorTest.panel.activeEditor.handle.isDirty())).toBe(false);
});

test('在线编辑器打开保存（无冲突）、桌面换行偏好持久化与未保存关闭确认', async ({ page }) => {
  await mountEditor(page);
  const editor = page.locator('dialog.remote-editor');
  await expect(editor.locator('.remote-editor__title')).toHaveText('nginx.conf');
  await expect(editor.locator('.remote-editor__path')).toHaveText('/home/deploy/nginx.conf');
  await expect(editor.locator('.remote-editor__status')).toContainText('UTF-8');
  await expect(editor.locator('.cm-content')).toContainText('listen 80;');

  // Desktop wrap defaults off and persists when enabled.
  expect(await wrapState(page)).toBe(false);
  await editor.locator('.remote-editor__button--wrap').click();
  expect(await wrapState(page)).toBe(true);
  expect(await page.evaluate(() => localStorage.getItem('cloudssh_editor_wrap'))).toBe('on');

  // Append and save via shortcut.
  await editor.locator('.cm-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('\nserver_name x;');
  await page.keyboard.press(SAVE_SHORTCUT);
  await expect(page.locator('.app-toast')).toContainText('已保存：nginx.conf');

  const saved = await page.evaluate(() => {
    const state = (window as any).__sftpEditorTest;
    return {
      uploadStarts: state.frames.filter((f: Record<string, unknown>) => f.type === 'sftp_upload_start'),
      statCalls: state.frames.filter((f: Record<string, unknown>) => f.type === 'sftp_stat').length,
      content: state.binaryChunks.map((c: Uint8Array) => new TextDecoder().decode(c)).join(''),
      dirty: state.panel.activeEditor.handle.isDirty(),
    };
  });
  expect(saved.uploadStarts).toEqual([{
    type: 'sftp_upload_start', path: '/home/deploy/nginx.conf',
    size: FILE_BYTES.length + '\nserver_name x;'.length, overwrite: true,
  }]);
  expect(saved.statCalls).toBe(2);
  expect(saved.content).toBe('# config\nlisten 80;\n\nserver_name x;');
  expect(saved.dirty).toBe(false);

  // Unsaved edits require discard confirmation; cancelling keeps editor, confirming closes.
  await editor.locator('.cm-content').click();
  await page.keyboard.type('modified');
  await expect(editor.locator('.remote-editor__status')).toContainText('有未保存修改');
  await editor.locator('.remote-editor__close').click();
  const dialog = page.locator('.app-dialog');
  await expect(dialog).toContainText('放弃未保存的修改');
  await dialog.locator('.app-dialog__button--cancel').click();
  await expect(editor).toBeVisible();
  await editor.locator('.remote-editor__close').click();
  await dialog.locator('.app-dialog__button--confirm').click();
  await expect(editor).not.toBeAttached();

  // Reopen remembers persisted wrap preference.
  await mountEditor(page);
  expect(await wrapState(page)).toBe(true);
});

test('远端文件已被修改时保存需显式确认覆盖', async ({ page }) => {
  await mountEditor(page, { nextStat: { modifiedTime: DEFAULT_MTIME + 60, size: FILE_BYTES.length + 3 } });
  const editor = page.locator('dialog.remote-editor');
  await editor.locator('.cm-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('\nserver_name x;');
  await page.keyboard.press(SAVE_SHORTCUT);

  const dialog = page.locator('.app-dialog');
  await expect(dialog).toContainText('文件已在服务器上被修改');
  await expect(dialog).toContainText('覆盖保存');
  expect(await page.evaluate(() => (window as any).__sftpEditorTest.frames.filter((f: any) => f.type === 'sftp_upload_start').length)).toBe(0);

  await dialog.locator('.app-dialog__button--confirm').click();
  await expect(page.locator('.app-toast')).toContainText('已保存：nginx.conf');
  expect(await page.evaluate(() => (window as any).__sftpEditorTest.frames.filter((f: any) => f.type === 'sftp_upload_start')))
    .toEqual([expect.objectContaining({ path: '/home/deploy/nginx.conf', overwrite: true })]);
});

test('保存途中 SFTP 断连在编辑器弹窗内明确提示失败而非静默复原', async ({ page }) => {
  await mountEditor(page);
  await page.evaluate(() => {
    const { panel } = (window as any).__sftpEditorTest;
    const coordinator = panel.editorCoordinator;
    const snapshot = coordinator.getActiveEditor();
    coordinator.statRemote = async () => ({ ok: true, mtime: snapshot.mtime, size: snapshot.size });
    coordinator.ctx.enqueueUploadTask = async () => {
      panel.sftpReady = false;
      coordinator.disconnect();
      return false;
    };
  });
  const editor = page.locator('dialog.remote-editor');
  await editor.locator('.cm-content').click();
  await page.keyboard.type('# changed\n');
  await editor.locator('.remote-editor__button--save').click();
  await expect(page.locator('.app-toast')).toContainText('保存失败');
  await expect(editor).toBeVisible();
});

test('非 UTF-8（GBK）文件以只读模式打开', async ({ page }) => {
  await mountEditor(page, {
    bytes: [0xc5, 0xe4, 0xd6, 0xc3, 0x0d, 0x0a],
    path: '/home/deploy/legacy.conf',
    filename: 'legacy.conf',
  });
  const editor = page.locator('dialog.remote-editor');
  await expect(editor.locator('.remote-editor__notice')).toContainText('GBK/GB18030');
  await expect(editor.locator('.remote-editor__status')).toContainText('GBK/GB18030');
  await expect(editor.locator('.remote-editor__status')).toContainText('CRLF');
  await expect(editor.locator('.remote-editor__button--save')).toBeDisabled();
  await expect(editor.locator('.cm-content')).toHaveAttribute('contenteditable', 'false');
});

test.describe('移动端视口', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('窄视口下编辑器近全屏、16px 防缩放、默认换行可关闭持久化且保留未保存确认', async ({ page }) => {
    await mountEditor(page);
    const editor = page.locator('dialog.remote-editor');

    const layout = await editor.evaluate((dialog) => {
      const box = dialog.getBoundingClientRect();
      const closeBox = dialog.querySelector('.remote-editor__close')?.getBoundingClientRect();
      const cmEditor = dialog.querySelector('.cm-editor');
      return {
        dialogWidth: Math.round(box.width),
        dialogRight: Math.round(box.right),
        dialogHeight: Math.round(box.height),
        documentWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
        closeTouchHeight: closeBox ? Math.round(closeBox.height) : 0,
        cmFontSize: cmEditor ? getComputedStyle(cmEditor).fontSize : null,
      };
    });
    expect(layout.documentWidth).toBe(layout.viewportWidth);
    expect(layout.dialogWidth).toBeLessThanOrEqual(layout.viewportWidth);
    expect(layout.dialogRight).toBeLessThanOrEqual(layout.viewportWidth);
    expect(layout.dialogHeight).toBeLessThanOrEqual(844);
    expect(layout.dialogHeight).toBeGreaterThan(600);
    expect(layout.cmFontSize).toBe('16px');
    expect(layout.closeTouchHeight).toBeGreaterThanOrEqual(40);

    expect(await wrapState(page)).toBe(true);
    await editor.locator('.remote-editor__button--wrap').click();
    expect(await wrapState(page)).toBe(false);
    expect(await page.evaluate(() => localStorage.getItem('cloudssh_editor_wrap'))).toBe('off');

    await editor.locator('.cm-content').click();
    await page.keyboard.type('modified');
    await expect(editor.locator('.remote-editor__status')).toContainText('有未保存修改');
    await editor.locator('.remote-editor__close').click();
    await expect(page.locator('.app-dialog')).toBeVisible();
    await page.locator('.app-dialog__button--cancel').click();
    await expect(editor).toBeVisible();
  });
});
