import { expect, test } from './fixtures';

test('SFTP 下载：目录/混选/软链接打包 ZIP，纯文件直下，取消与失败释放分片内存', async ({ page }) => {
  await page.goto('/?lang=zh-CN');

  const result = await page.evaluate(async () => {
    const module = await (window as any).eval("import('/src/sftp-panel.ts')");
    const panel = new module.SFTPPanel(() => null);
    const sent: any[] = [];
    const createdBlobs: Array<{ type: string; size: number }> = [];
    const anchorDownloads: string[] = [];

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origClick = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = (blob: Blob | MediaSource) => {
      if (blob instanceof Blob) createdBlobs.push({ type: blob.type, size: blob.size });
      return 'blob:mock-download';
    };
    URL.revokeObjectURL = () => {};
    HTMLAnchorElement.prototype.click = function () { if (this.download) anchorDownloads.push(this.download); };

    try {
      panel.bindEvents();
      panel.visible = true;
      panel.sftpReady = true;
      panel.sendJSON = (msg: any) => {
        sent.push(msg);
        if (msg.type === 'sftp_stat' && msg.path === '/work/logs_link') {
          queueMicrotask(() => panel.handleMessage({
            type: 'sftp_stat_result', path: msg.path, requestId: msg.requestId, attrs: { type: 'dir', size: 0 },
          }));
        }
      };

      // 0. 下载失败时释放已收到的分片
      const failedDl = panel.downloadFile('/home/user/file', 'file');
      panel.handleBinaryData(new Uint8Array([1, 2, 3]));
      const bufferedBeforeError = panel.downloadChunks.length;
      panel.handleMessage({ type: 'sftp_error', operation: 'download', message: 'download limit' });
      await failedDl;
      const bufferedAfterError = panel.downloadChunks.length;
      const filenameAfterError = panel.downloadFilename;

      const entries = [
        { name: 'docs', type: 'dir', size: 0, sizeFormatted: '0 B', permissions: 'rwxr-xr-x', permissionsRaw: 0o040755, modifiedTime: 1735689600, isDir: true, isLink: false },
        { name: 'logs_link', type: 'link', size: 0, sizeFormatted: '0 B', permissions: 'rwxrwxrwx', permissionsRaw: 0o120777, modifiedTime: 1735689600, isDir: false, isLink: true },
        { name: 'README.md', type: 'file', size: 120, sizeFormatted: '120 B', permissions: 'rw-r--r--', permissionsRaw: 0o100644, modifiedTime: 1735689600, isDir: false, isLink: false },
        { name: 'notes.txt', type: 'file', size: 50, sizeFormatted: '50 B', permissions: 'rw-r--r--', permissionsRaw: 0o100644, modifiedTime: 1735689600, isDir: false, isLink: false },
      ];
      panel.handleMessage({ type: 'sftp_list_result', path: '/work', entries, isTruncated: false });

      const downloadBtn = panel.container.querySelector('[data-sftp-download-btn]') as HTMLButtonElement;
      const disabledWhenEmpty = downloadBtn.disabled;

      // 1. 仅选中文件夹 → 打包为 docs.zip
      const docsRow = panel.container.querySelector('.sftp-entry[data-name="docs"]') as HTMLElement;
      docsRow.click();
      const disabledWhenFolderSelected = downloadBtn.disabled;
      docsRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 80 }));
      const contextMenuHasDownload = (document.querySelector('[data-sftp-context-menu]')?.textContent ?? '').includes('下载');
      panel.hideContextMenu();

      downloadBtn.click();
      await Promise.resolve();
      const folderMsg = sent[sent.length - 1];
      panel.handleMessage({ type: 'sftp_download_scan', filename: 'docs.zip', files: 2, dirs: 1, bytes: 512 });
      const scanProgressText = panel.container.querySelector('[data-sftp-progress-text]')?.textContent ?? '';
      panel.handleMessage({ type: 'sftp_download_start', filename: 'docs.zip', size: 600, isArchive: true, totalFiles: 2, totalDirs: 1, skippedCount: 0 });
      panel.handleBinaryData(new Uint8Array([0x50, 0x4b, 0x05, 0x06]));
      panel.handleMessage({ type: 'sftp_download_progress', loaded: 300, total: 600, isArchive: true, completedFiles: 1, totalFiles: 2 });
      const archiveProgressText = panel.container.querySelector('[data-sftp-progress-text]')?.textContent ?? '';
      panel.handleMessage({ type: 'sftp_download_done', filename: 'docs.zip', size: 4, isArchive: true, totalFiles: 2, totalDirs: 1, skippedCount: 1 });
      await panel.downloadQueueTail;
      const hasSkippedToast = (document.body.textContent ?? '').includes('跳过了 1 个');

      // 2. 混选文件夹 + 文件 → work.zip
      const readmeRow = panel.container.querySelector('.sftp-entry[data-name="README.md"]') as HTMLElement;
      readmeRow.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
      downloadBtn.click();
      await Promise.resolve();
      const mixedMsg = sent[sent.length - 1];
      panel.handleMessage({ type: 'sftp_download_start', filename: 'work.zip', size: 100, isArchive: true, totalFiles: 3, totalDirs: 1, skippedCount: 0 });
      panel.handleBinaryData(new Uint8Array([1, 2, 3, 4]));
      panel.handleMessage({ type: 'sftp_download_done', filename: 'work.zip', size: 4, isArchive: true, totalFiles: 3, totalDirs: 1, skippedCount: 0 });
      await panel.downloadQueueTail;

      // 3. 纯文件多选 → 逐个单文件下载
      sent.length = 0;
      readmeRow.click();
      const notesRow = panel.container.querySelector('.sftp-entry[data-name="notes.txt"]') as HTMLElement;
      notesRow.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
      downloadBtn.click();
      await Promise.resolve();
      const firstPlainMsg = sent[0];
      panel.handleMessage({ type: 'sftp_download_start', filename: 'README.md', size: 1 });
      panel.handleBinaryData(new Uint8Array([97]));
      panel.handleMessage({ type: 'sftp_download_done', filename: 'README.md', size: 1 });
      await new Promise((r) => setTimeout(r, 0));
      const secondPlainMsg = sent[1];
      panel.handleMessage({ type: 'sftp_download_start', filename: 'notes.txt', size: 1 });
      panel.handleBinaryData(new Uint8Array([98]));
      panel.handleMessage({ type: 'sftp_download_done', filename: 'notes.txt', size: 1 });
      await panel.downloadQueueTail;

      // 4. 目录软链接 + 文件混选 → 自动 STAT 并走打包下载，取消清空分片
      sent.length = 0;
      const linkRow = panel.container.querySelector('.sftp-entry[data-name="logs_link"]') as HTMLElement;
      linkRow.click();
      readmeRow.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
      downloadBtn.click();
      await new Promise((r) => setTimeout(r, 20));
      const linkArchiveMsg = sent.find((m) => m.type === 'sftp_download_archive');
      panel.handleMessage({ type: 'sftp_download_start', filename: 'work.zip', size: 100, isArchive: true, totalFiles: 2, totalDirs: 1, skippedCount: 0 });
      panel.handleBinaryData(new Uint8Array([1, 2, 3]));
      const chunksBeforeCancel = panel.downloadChunks.length;
      panel.cancelCurrentTransfer();
      panel.handleBinaryData(new Uint8Array([4, 5, 6]));
      const chunksAfterCancel = panel.downloadChunks.length;
      const cancelMsg = sent[sent.length - 1];
      panel.handleMessage({ type: 'sftp_download_cancelled' });
      await panel.downloadQueueTail;

      return {
        bufferedBeforeError, bufferedAfterError, filenameAfterError,
        disabledWhenEmpty, disabledWhenFolderSelected, contextMenuHasDownload,
        folderMsg, scanProgressText, archiveProgressText, hasSkippedToast,
        mixedMsg, firstPlainMsg, secondPlainMsg, createdBlobs, anchorDownloads,
        linkArchiveMsg, chunksBeforeCancel, chunksAfterCancel, cancelMsg,
      };
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      HTMLAnchorElement.prototype.click = origClick;
      panel.dispose();
    }
  });

  expect(result.bufferedBeforeError).toBe(1);
  expect(result.bufferedAfterError).toBe(0);
  expect(result.filenameAfterError).toBe('');
  expect(result.disabledWhenEmpty).toBe(true);
  expect(result.disabledWhenFolderSelected).toBe(false);
  expect(result.contextMenuHasDownload).toBe(true);
  expect(result.folderMsg).toEqual({ type: 'sftp_download_archive', paths: ['/work/docs'], filename: 'docs.zip' });
  expect(result.scanProgressText).toContain('2 个文件');
  expect(result.archiveProgressText).toContain('1/2 个文件');
  expect(result.hasSkippedToast).toBe(true);
  expect(result.mixedMsg).toEqual({ type: 'sftp_download_archive', paths: ['/work/docs', '/work/README.md'], filename: 'work.zip' });
  expect(result.firstPlainMsg).toEqual({ type: 'sftp_download', path: '/work/README.md' });
  expect(result.secondPlainMsg).toEqual({ type: 'sftp_download', path: '/work/notes.txt' });
  expect(result.createdBlobs.slice(0, 3)).toEqual([
    { type: 'application/zip', size: 4 }, { type: 'application/zip', size: 4 }, { type: 'application/octet-stream', size: 1 },
  ]);
  expect(result.anchorDownloads).toEqual(['docs.zip', 'work.zip', 'README.md', 'notes.txt']);
  expect(result.linkArchiveMsg).toEqual({ type: 'sftp_download_archive', paths: ['/work/logs_link', '/work/README.md'], filename: 'work.zip' });
  expect(result.chunksBeforeCancel).toBe(1);
  expect(result.chunksAfterCancel).toBe(0);
  expect(result.cancelMsg).toEqual({ type: 'sftp_download_cancel' });
});

test('SFTP 上传保护：同名覆盖确认、取消跳过与断点续传（仅传剩余分片）', async ({ page }) => {
  await page.goto('/?lang=zh-CN');

  await page.evaluate(async () => {
    const { SFTPPanel } = await (window as any).eval("import('/src/sftp-panel.ts')");
    const panel = new SFTPPanel(() => null);
    const frames: Array<Record<string, unknown>> = [];
    const binaryChunks: number[] = [];
    let currentPath = '';
    let currentOffset = 0;
    let currentTotal = 0;
    (panel as any).visible = true;
    (panel as any).sftpReady = true;
    (panel as any).sendJSON = (frame: Record<string, unknown>) => {
      frames.push(frame);
      if (frame.type === 'sftp_upload_start') {
        currentPath = String(frame.path || '');
        currentOffset = Number(frame.resumeOffset || 0);
        currentTotal = Number(frame.size || 0);
        if (!frame.overwrite && !frame.resumeOffset) {
          const existingSize = currentPath.endsWith('partial.bin') ? 200 : 2048;
          queueMicrotask(() => panel.handleMessage({ type: 'sftp_upload_conflict', path: currentPath, existingSize }));
        } else {
          queueMicrotask(() => panel.handleMessage({ type: 'sftp_upload_ready', path: currentPath }));
        }
      } else if (frame.type === 'sftp_upload_end') {
        queueMicrotask(() => panel.handleMessage({
          type: 'sftp_upload_complete', path: currentPath, size: currentTotal,
          ...(frame.expectedHash ? { hash: frame.expectedHash, hashMatch: true } : {}),
        }));
      }
    };
    (panel as any).sendBinary = (data: Uint8Array) => {
      binaryChunks.push(data.length);
      queueMicrotask(() => panel.handleMessage({
        type: 'sftp_upload_progress',
        loaded: currentOffset + binaryChunks.reduce((a, b) => a + b, 0),
        total: currentTotal,
      }));
    };
    (window as any).__sftpUploadTest = {
      panel, frames, binaryChunks,
      uploadPromise: (panel as any).uploadSingleFile(new File(['new'], 'config.yml', { type: 'text/yaml' }), '/home/deploy'),
    };
  });

  // 1. Overwrite conflict -> explicit confirmation required before any binary chunk is sent.
  const dialog = page.locator('.app-dialog');
  await expect(dialog).toContainText('覆盖同名文件');
  await expect(dialog).toContainText('config.yml');
  await expect(dialog).toContainText('2.0 KB');
  await expect(dialog.locator('.app-dialog__button--cancel')).toBeFocused();
  expect(await page.evaluate(() => (window as any).__sftpUploadTest.binaryChunks)).toEqual([]);
  await dialog.locator('.app-dialog__button--confirm').click();
  await page.evaluate(() => (window as any).__sftpUploadTest.uploadPromise);
  expect(await page.evaluate(() => (window as any).__sftpUploadTest.binaryChunks)).toEqual([3]);

  // 2. Cancelling overwrite skips file without sending bytes.
  await page.evaluate(() => {
    const s = (window as any).__sftpUploadTest;
    s.cancelPromise = s.panel.uploadSingleFile(new File(['skip'], 'cancelled.yml'), '/home/deploy');
  });
  await expect(dialog).toContainText('cancelled.yml');
  await dialog.locator('.app-dialog__button--cancel').click();
  await page.evaluate(() => (window as any).__sftpUploadTest.cancelPromise);
  expect(await page.evaluate(() => document.querySelector('[data-sftp-status-text]')?.textContent)).toBe('已取消覆盖，跳过该文件');

  // 3. Partial remote file offers resume (40%) and sends only the remaining 300 bytes.
  await page.evaluate(() => {
    const s = (window as any).__sftpUploadTest;
    s.frames.length = 0;
    s.binaryChunks.length = 0;
    s.resumePromise = s.panel.uploadSingleFile(new File([new Uint8Array(500).fill(65)], 'partial.bin'), '/home/deploy');
  });
  await expect(dialog).toContainText('发现未完成的文件');
  await expect(dialog).toContainText('40%');
  await dialog.locator('.app-dialog__button--confirm').click();
  await page.evaluate(() => (window as any).__sftpUploadTest.resumePromise);
  const resumeResult = await page.evaluate(() => {
    const s = (window as any).__sftpUploadTest;
    const out = {
      starts: s.frames.filter((f: any) => f.type === 'sftp_upload_start'),
      bytes: s.binaryChunks.reduce((a: number, b: number) => a + b, 0),
    };
    s.panel.dispose();
    return out;
  });
  expect(resumeResult.starts).toEqual([
    { type: 'sftp_upload_start', path: '/home/deploy/partial.bin', size: 500, overwrite: false },
    { type: 'sftp_upload_start', path: '/home/deploy/partial.bin', size: 500, overwrite: false, resumeOffset: 200 },
  ]);
  expect(resumeResult.bytes).toBe(300);
});
