import { expect, test } from './fixtures';
import { mockAnonymousSession } from './helpers';

test('下载失败后释放已收到的分片，避免队列空闲时保留大文件内存', async ({ page }) => {
  await mockAnonymousSession(page);
  await page.goto('/?lang=zh-CN');
  const state = await page.evaluate(async () => {
    const module = await (window as any).eval("import('/src/sftp-panel.ts')");
    const panel = new module.SFTPPanel(() => null);
    panel.visible = true;
    panel.sftpReady = true;
    panel.sendJSON = () => {};
    const download = panel.downloadFile('/home/user/file', 'file');
    panel.handleBinaryData(new Uint8Array([1, 2, 3]));
    const bufferedBeforeError = panel.downloadChunks.length;
    panel.handleMessage({ type: 'sftp_error', operation: 'download', message: 'download limit' });
    await download;
    const result = {
      bufferedBeforeError,
      bufferedAfterError: panel.downloadChunks.length,
      filenameAfterError: panel.downloadFilename,
    };
    panel.dispose();
    return result;
  });
  expect(state.bufferedBeforeError).toBe(1);
  expect(state.bufferedAfterError).toBe(0);
  expect(state.filenameAfterError).toBe('');
});

test('选中单个文件夹或文件夹与文件混选时启用下载并打包为单个 ZIP，纯文件保持直接下载', async ({
  page,
}) => {
  await mockAnonymousSession(page);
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
      if (blob instanceof Blob) {
        createdBlobs.push({ type: blob.type, size: blob.size });
      }
      return 'blob:mock-download';
    };
    URL.revokeObjectURL = () => {};
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) anchorDownloads.push(this.download);
    };

    try {
      panel.bindEvents();
      panel.visible = true;
      panel.sftpReady = true;
      panel.sendJSON = (msg: any) => sent.push(msg);

      const entries = [
        {
          name: 'docs',
          type: 'dir',
          size: 0,
          sizeFormatted: '0 B',
          permissions: 'rwxr-xr-x',
          permissionsRaw: 0o040755,
          modifiedTime: 1735689600,
          isDir: true,
          isLink: false,
        },
        {
          name: 'README.md',
          type: 'file',
          size: 120,
          sizeFormatted: '120 B',
          permissions: 'rw-r--r--',
          permissionsRaw: 0o100644,
          modifiedTime: 1735689600,
          isDir: false,
          isLink: false,
        },
        {
          name: 'notes.txt',
          type: 'file',
          size: 50,
          sizeFormatted: '50 B',
          permissions: 'rw-r--r--',
          permissionsRaw: 0o100644,
          modifiedTime: 1735689600,
          isDir: false,
          isLink: false,
        },
      ];
      panel.handleMessage({ type: 'sftp_list_result', path: '/work', entries, isTruncated: false });

      const downloadBtn = panel.container.querySelector('[data-sftp-download-btn]') as HTMLButtonElement;
      const disabledWhenEmpty = downloadBtn.disabled;

      // 1. 仅选中文件夹：工具栏下载按钮可用、右键菜单包含“下载”，点击后发送打包下载
      const docsRow = panel.container.querySelector('.sftp-entry[data-name="docs"]') as HTMLElement;
      docsRow.click();
      const disabledWhenFolderSelected = downloadBtn.disabled;

      docsRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 80 }));
      const contextMenuText =
        document.querySelector('[data-sftp-context-menu]')?.textContent?.trim() ?? '';
      panel.hideContextMenu();

      downloadBtn.click();
      await Promise.resolve();
      const folderMsg = sent[sent.length - 1];
      panel.handleMessage({
        type: 'sftp_download_scan',
        filename: 'docs.zip',
        files: 2,
        dirs: 1,
        bytes: 512,
      });
      const scanProgressText =
        panel.container.querySelector('[data-sftp-progress-text]')?.textContent ?? '';
      panel.handleMessage({
        type: 'sftp_download_start',
        filename: 'docs.zip',
        size: 600,
        isArchive: true,
        totalFiles: 2,
        totalDirs: 1,
        skippedCount: 0,
      });
      panel.handleBinaryData(new Uint8Array([0x50, 0x4b, 0x05, 0x06]));
      panel.handleMessage({
        type: 'sftp_download_progress',
        loaded: 300,
        total: 600,
        isArchive: true,
        completedFiles: 1,
        totalFiles: 2,
      });
      const archiveProgressText =
        panel.container.querySelector('[data-sftp-progress-text]')?.textContent ?? '';
      panel.handleMessage({
        type: 'sftp_download_done',
        filename: 'docs.zip',
        size: 4,
        isArchive: true,
        totalFiles: 2,
        totalDirs: 1,
        skippedCount: 1,
      });
      await panel.downloadQueueTail;
      const toastText = document.body.textContent ?? '';

      // 2. 混选文件夹 + 文件（Ctrl/Cmd 多选）：打包为单个 work.zip，同时包含文件夹与文件
      const readmeRow = panel.container.querySelector(
        '.sftp-entry[data-name="README.md"]'
      ) as HTMLElement;
      readmeRow.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
      const selectedCountMixed = panel.selectedEntries.size;
      downloadBtn.click();
      await Promise.resolve();
      const mixedMsg = sent[sent.length - 1];
      panel.handleMessage({
        type: 'sftp_download_start',
        filename: 'work.zip',
        size: 100,
        isArchive: true,
        totalFiles: 3,
        totalDirs: 1,
        skippedCount: 0,
      });
      panel.handleBinaryData(new Uint8Array([1, 2, 3, 4]));
      panel.handleMessage({
        type: 'sftp_download_done',
        filename: 'work.zip',
        size: 4,
        isArchive: true,
        totalFiles: 3,
        totalDirs: 1,
        skippedCount: 0,
      });
      await panel.downloadQueueTail;

      // 3. 仅选中两个普通文件：保持原有顺序直接单文件下载（不打包为 ZIP）
      sent.length = 0;
      readmeRow.click();
      const notesRow = panel.container.querySelector(
        '.sftp-entry[data-name="notes.txt"]'
      ) as HTMLElement;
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

      return {
        disabledWhenEmpty,
        disabledWhenFolderSelected,
        contextMenuHasDownload: contextMenuText.includes('下载'),
        folderMsg,
        scanProgressText,
        archiveProgressText,
        hasSkippedToast: toastText.includes('跳过了 1 个'),
        selectedCountMixed,
        mixedMsg,
        firstPlainMsg,
        secondPlainMsg,
        createdBlobs,
        anchorDownloads,
      };
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      HTMLAnchorElement.prototype.click = origClick;
      panel.dispose();
    }
  });

  expect(result.disabledWhenEmpty).toBe(true);
  expect(result.disabledWhenFolderSelected).toBe(false);
  expect(result.contextMenuHasDownload).toBe(true);
  expect(result.folderMsg).toEqual({
    type: 'sftp_download_archive',
    paths: ['/work/docs'],
    filename: 'docs.zip',
  });
  expect(result.scanProgressText).toContain('2 个文件');
  expect(result.scanProgressText).toContain('1 个目录');
  expect(result.archiveProgressText).toContain('1/2 个文件');
  expect(result.hasSkippedToast).toBe(true);
  expect(result.selectedCountMixed).toBe(2);
  expect(result.mixedMsg).toEqual({
    type: 'sftp_download_archive',
    paths: ['/work/docs', '/work/README.md'],
    filename: 'work.zip',
  });
  expect(result.firstPlainMsg).toEqual({ type: 'sftp_download', path: '/work/README.md' });
  expect(result.secondPlainMsg).toEqual({ type: 'sftp_download', path: '/work/notes.txt' });
  expect(result.createdBlobs[0]).toEqual({ type: 'application/zip', size: 4 });
  expect(result.createdBlobs[1]).toEqual({ type: 'application/zip', size: 4 });
  expect(result.createdBlobs[2]).toEqual({ type: 'application/octet-stream', size: 1 });
  expect(result.anchorDownloads).toEqual(['docs.zip', 'work.zip', 'README.md', 'notes.txt']);
});

test('选中指向目录的软链接与普通文件混选时自动解析并走打包下载，取消时清空分片', async ({
  page,
}) => {
  await mockAnonymousSession(page);
  await page.goto('/?lang=zh-CN');

  const result = await page.evaluate(async () => {
    const module = await (window as any).eval("import('/src/sftp-panel.ts')");
    const panel = new module.SFTPPanel(() => null);
    const sent: any[] = [];
    panel.bindEvents();
    panel.visible = true;
    panel.sftpReady = true;
    panel.sendJSON = (msg: any) => {
      sent.push(msg);
      if (msg.type === 'sftp_stat' && msg.path === '/work/logs_link') {
        queueMicrotask(() => {
          panel.handleMessage({
            type: 'sftp_stat_result',
            path: msg.path,
            requestId: msg.requestId,
            attrs: { type: 'dir', size: 0 },
          });
        });
      }
    };

    const entries = [
      {
        name: 'logs_link',
        type: 'link',
        size: 0,
        sizeFormatted: '0 B',
        permissions: 'rwxrwxrwx',
        permissionsRaw: 0o120777,
        modifiedTime: 1735689600,
        isDir: false,
        isLink: true,
      },
      {
        name: 'README.md',
        type: 'file',
        size: 10,
        sizeFormatted: '10 B',
        permissions: 'rw-r--r--',
        permissionsRaw: 0o100644,
        modifiedTime: 1735689600,
        isDir: false,
        isLink: false,
      },
    ];
    panel.handleMessage({ type: 'sftp_list_result', path: '/work', entries, isTruncated: false });

    const linkRow = panel.container.querySelector('.sftp-entry[data-name="logs_link"]') as HTMLElement;
    const readmeRow = panel.container.querySelector('.sftp-entry[data-name="README.md"]') as HTMLElement;
    linkRow.click();
    readmeRow.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    (panel.container.querySelector('[data-sftp-download-btn]') as HTMLButtonElement).click();

    await new Promise((r) => setTimeout(r, 20));
    const archiveMsg = sent.find((m) => m.type === 'sftp_download_archive');

    panel.handleMessage({
      type: 'sftp_download_start',
      filename: 'work.zip',
      size: 100,
      isArchive: true,
      totalFiles: 2,
      totalDirs: 1,
      skippedCount: 0,
    });
    panel.handleBinaryData(new Uint8Array([1, 2, 3]));
    const chunksBeforeCancel = panel.downloadChunks.length;
    panel.cancelCurrentTransfer();
    panel.handleBinaryData(new Uint8Array([4, 5, 6]));
    const chunksAfterCancel = panel.downloadChunks.length;
    const cancelMsg = sent[sent.length - 1];
    panel.handleMessage({ type: 'sftp_download_cancelled' });
    await panel.downloadQueueTail;

    panel.dispose();
    return { archiveMsg, chunksBeforeCancel, chunksAfterCancel, cancelMsg };
  });

  expect(result.archiveMsg).toEqual({
    type: 'sftp_download_archive',
    paths: ['/work/logs_link', '/work/README.md'],
    filename: 'work.zip',
  });
  expect(result.chunksBeforeCancel).toBe(1);
  expect(result.chunksAfterCancel).toBe(0);
  expect(result.cancelMsg).toEqual({ type: 'sftp_download_cancel' });
});
