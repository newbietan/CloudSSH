import {
  buildArchiveFilename,
  getSFTPPathLeaf,
  getSFTPPathParent,
  isValidSFTPArchivePath,
  isValidSFTPChildName,
  MAX_SFTP_ARCHIVE_PATH_BYTES,
  sanitizeArchiveFilename,
  utf8ByteLength,
} from '../sftp-download-policy';
import { isSFTPDropDirectoryPath } from '../sftp-drop-policy';
import { getSFTPUploadPolicy } from '../sftp-upload-policy';
import type { ChannelDataChunk, SSHChannel } from '../ssh/channel';
import { estimateSFTPEntryBytes, SFTPClient } from '../ssh/sftp';
import { SFTPArchiveBudget, type SFTPArchiveBudgetPolicy } from './sftp-archive-budget';
import { SFTPDeleteBudget } from './sftp-delete-budget';
import {
  estimateZipArchiveSize,
  estimateZipDirectoryBytes,
  estimateZipFileBytes,
  StreamingZipWriter,
} from './sftp-zip';
import {
  formatFileSize,
  formatPermissions,
  getFileTypeFromPermissions,
  type SFTPFileAttributes,
  type SFTPFileEntry,
  SSH_FX_EOF,
  SSH_FX_FAILURE,
  SSH_FX_NO_SUCH_FILE,
  SSH_FX_OK,
  SSH_FX_PERMISSION_DENIED,
  SSH_FXF_CREAT,
  SSH_FXF_EXCL,
  SSH_FXF_READ,
  SSH_FXF_TRUNC,
  SSH_FXF_WRITE,
  SSH_FXP_ATTRS,
  SSH_FXP_DATA,
  SSH_FXP_HANDLE,
  SSH_FXP_NAME,
  SSH_FXP_STATUS,
  SSH_S_IFDIR,
  SSH_S_IFLNK,
  SSH_S_IFMT,
  SSH_S_IFREG,
} from '../ssh/sftp-types';

const DOWNLOAD_CHUNK_SIZE = 128 * 1024;
const DOWNLOAD_CONCURRENCY = 8;
const DOWNLOAD_PROGRESS_CHUNKS = 8;
const ARCHIVE_SCAN_PROGRESS_INTERVAL_MS = 250;
const ARCHIVE_DOWNLOAD_PROGRESS_INTERVAL_MS = 200;

type PlannedArchiveEntry =
  | {
      kind: 'dir';
      remotePath: string;
      zipPath: string;
      mtime: number;
      permissions?: number;
    }
  | {
      kind: 'file';
      remotePath: string;
      zipPath: string;
      size: number;
      mtime: number;
      permissions?: number;
    };
const MAX_SFTP_FILE_SIZE = 500 * 1024 * 1024; // 500MB limit
const MAX_PENDING_UPLOAD_CHUNKS = 1024; // Bound tiny stream fragments independently of bytes.
const EDITOR_MAX_FILE_SIZE = 2 * 1024 * 1024; // 在线编辑仅限小文本文件
const BINARY_SNIFF_BYTES = 8192; // 与 Git 一致的空字节嗅探窗口

/**
 * 二进制内容嗅探：在前 BINARY_SNIFF_BYTES 字节内出现 NUL 字节即判定为二进制。
 * 文本文件（UTF-8/GBK 等多字节编码）不会出现 NUL；UTF-16 会被判定为二进制而拒绝编辑，
 * 这是与 Git/主流编辑器一致的安全行为。
 */
export function containsBinaryMarker(content: Uint8Array): boolean {
  const limit = Math.min(content.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i++) {
    if (content[i] === 0) return true;
  }
  return false;
}

type SendChannelChunkFn = (chunk: ChannelDataChunk, channel: SSHChannel) => Promise<void>;
type SendJSONFn = (msg: any) => void;
type SendBinaryFn = (data: Uint8Array) => void;
type SendDebugFn = (message: string) => void;
type ComputeChecksumFn = (path: string, signal?: AbortSignal) => Promise<string | null>;
type SFTPOperation =
  | 'init'
  | 'list'
  | 'stat'
  | 'download'
  | 'edit'
  | 'upload'
  | 'delete'
  | 'rename'
  | 'mkdir'
  | 'rmdir';

export class SFTPHandler {
  private channelID: number;
  private channel: SSHChannel;
  private sftp: SFTPClient;
  private sendChannelChunk: SendChannelChunkFn;
  private sendJSON: SendJSONFn;
  private sendBinary: SendBinaryFn;
  private sendDebug: SendDebugFn;
  private debugEnabled: boolean;
  private computeChecksum?: ComputeChecksumFn;
  private readonly abortController = new AbortController();
  private ready: boolean = false;
  private sftpSendQueue: Array<{ data: Uint8Array; offset: number } | undefined> = [];
  private sftpSendQueueHead: number = 0;
  private sftpSendFlushInProgress: boolean = false;
  private downloadCancelled: boolean = false;

  // Upload state
  private uploadHandle: Uint8Array | null = null;
  private uploadOffset: number = 0;
  private uploadBytesWritten: number = 0;
  private uploadBytesSinceProgress: number = 0;
  private uploadTotalSize: number = 0;
  private uploadPath: string = '';
  private uploadAcceptingChunks = false;
  private uploadAborting = false;
  private readonly pendingUploadChunks = new Set<Promise<void>>();
  private readonly uploadWriteWaiters: Array<() => void> = [];
  private uploadError: Error | null = null;

  // SFTP channel data send (wraps SFTP packets in CHANNEL_DATA)
  private channelDataSend = (data: Uint8Array): void => {
    if (this.debugEnabled) this.sendDebug(`[SFTP] channelDataSend: dataLen=${data.length}`);
    this.sftpSendQueue.push({ data, offset: 0 });
    void this.flushSFTPSendQueue();
  };

  private async flushSFTPSendQueue(): Promise<void> {
    if (this.sftpSendFlushInProgress) return;

    this.sftpSendFlushInProgress = true;
    try {
      while (this.sftpSendQueueHead < this.sftpSendQueue.length) {
        const current = this.sftpSendQueue[this.sftpSendQueueHead]!;
        const chunk = this.channel.takeChannelDataChunk(current.data, current.offset);
        if (!chunk) {
          if (this.debugEnabled)
            this.sendDebug(
              `[SFTP] send queue paused: offset=${current.offset}, dataLen=${current.data.length}`
            );
          break;
        }

        await this.sendChannelChunk(chunk, this.channel);
        if (this.sftpSendQueue[this.sftpSendQueueHead] !== current) return; // Disposed while sending.

        current.offset += chunk.bytesConsumed;
        if (current.offset >= current.data.length) {
          this.sftpSendQueue[this.sftpSendQueueHead++] = undefined;
          if (this.sftpSendQueueHead >= 64 && this.sftpSendQueueHead * 2 >= this.sftpSendQueue.length) {
            this.sftpSendQueue = this.sftpSendQueue.slice(this.sftpSendQueueHead);
            this.sftpSendQueueHead = 0;
          }
        }
      }

      if (this.sftpSendQueueHead > 0) {
        this.sftpSendQueue = this.sftpSendQueue.slice(this.sftpSendQueueHead);
        this.sftpSendQueueHead = 0;
      }
    } catch (err) {
      this.sendDebug(`[SFTP] flushSFTPSendQueue FAILED: ${err}`);
    } finally {
      this.sftpSendFlushInProgress = false;
    }
  }

  private readonly isTunnel: boolean;
  private readonly maxInFlightWrites: number;
  private readonly uploadChunkSize: number;
  private readonly uploadWindowBytes: number;
  private readonly progressBytesThreshold: number;

  constructor(
    channelID: number,
    channel: SSHChannel,
    sendChannelChunk: SendChannelChunkFn,
    sendJSON: SendJSONFn,
    sendBinary: SendBinaryFn,
    sendDebug: SendDebugFn,
    debugEnabled: boolean = false,
    computeChecksum?: ComputeChecksumFn,
    isTunnel: boolean = false
  ) {
    this.channelID = channelID;
    this.channel = channel;
    this.sftp = new SFTPClient();
    this.sendChannelChunk = sendChannelChunk;
    this.sendJSON = sendJSON;
    this.sendBinary = sendBinary;
    this.sendDebug = sendDebug;
    this.debugEnabled = debugEnabled;
    this.computeChecksum = computeChecksum;
    this.isTunnel = isTunnel;
    const uploadPolicy = getSFTPUploadPolicy(isTunnel);
    this.maxInFlightWrites = uploadPolicy.maxInFlightWrites;
    this.uploadChunkSize = uploadPolicy.chunkSize;
    this.uploadWindowBytes = uploadPolicy.maxWindowBytes;
    this.progressBytesThreshold = uploadPolicy.progressAckBytes;

    this.sftp.setSendCallback(this.channelDataSend);
    this.sftp.setDebugCallback(sendDebug, debugEnabled);
  }

  getChannelID(): number {
    return this.channelID;
  }

  isReady(): boolean {
    return this.ready;
  }

  dispose(): void {
    this.ready = false;
    this.downloadCancelled = true;
    this.abortController.abort();
    this.resetUploadState();
    this.sftpSendQueue = [];
    this.sftpSendQueueHead = 0;
    this.sftp.dispose();
  }

  private resetUploadState(): void {
    this.uploadAcceptingChunks = false;
    this.uploadAborting = false;
    this.uploadHandle = null;
    this.uploadOffset = 0;
    this.uploadBytesWritten = 0;
    this.uploadBytesSinceProgress = 0;
    this.uploadTotalSize = 0;
    this.uploadPath = '';
    this.uploadError = null;
  }

  private sendError(
    operation: SFTPOperation,
    message: string,
    code?: string,
    requestId?: string
  ): void {
    this.sendJSON({
      type: 'sftp_error',
      operation,
      message,
      ...(code ? { code } : {}),
      ...(requestId ? { requestId } : {}),
    });
  }

  private failUpload(message: string): void {
    if (this.uploadError) return;
    this.uploadError = new Error(message);
    this.sendError('upload', message);
  }

  private async drainUploadWrites(abortQueued: boolean = false): Promise<void> {
    this.uploadAcceptingChunks = false;
    if (abortQueued) {
      this.uploadAborting = true;
    }
    await Promise.allSettled(this.pendingUploadChunks);
  }

  private async closeUploadHandle(): Promise<Error | undefined> {
    const handle = this.uploadHandle;
    this.uploadHandle = null;
    if (!handle) return;
    try {
      await this.sftp.closeHandle(handle);
    } catch (e) {
      return e instanceof Error ? e : new Error(String(e));
    }
  }

  private async removeIncompleteUpload(): Promise<void> {
    const path = this.uploadPath;
    if (!path) return;

    try {
      const resp = await this.sftp.removeFile(path);
      const type = resp[0];
      if (type === SSH_FXP_STATUS) {
        const status = this.sftp.parseStatusResponse(resp);
        if (status.code !== SSH_FX_OK) {
          this.sendDebug(`SFTP incomplete upload cleanup failed: ${status.message}`);
        }
      }
    } catch (e) {
      this.sendDebug(
        'SFTP incomplete upload cleanup failed: ' + (e instanceof Error ? e.message : String(e))
      );
    }
  }

  // Called when CHANNEL_SUCCESS is received for the SFTP subsystem request
  async onSubsystemReady(): Promise<void> {
    const initPacket = this.sftp.buildInit();
    if (this.debugEnabled) this.sendDebug(`[SFTP] onSubsystemReady: initLen=${initPacket.length}`);

    const versionPromise = this.sftp.waitForVersion();

    if (this.debugEnabled) this.sendDebug(`[SFTP] Sending init packet...`);
    this.channelDataSend(initPacket);

    try {
      if (this.debugEnabled) this.sendDebug(`[SFTP] Waiting for version...`);
      await versionPromise;
      if (!this.ready) {
        this.ready = true;
        if (this.debugEnabled) this.sendDebug(`[SFTP] Version OK`);
        this.sendJSON({ type: 'sftp_ready', isTunnel: this.isTunnel });
      }
    } catch (e) {
      this.sendError('init', 'SFTP 版本协商失败: ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  // Called when CHANNEL_DATA is received for the SFTP channel
  onChannelData(data: Uint8Array): void {
    if (this.debugEnabled) this.sendDebug(`[SFTP] onChannelData: len=${data.length}`);
    this.sftp.feed(data);
    this.sftp.processReceivedPackets();
  }

  onChannelEof(): void {
    this.ready = false;
    this.sendJSON({ type: 'sftp_closed', message: 'SFTP 通道已关闭' });
  }

  onChannelClosed(): void {
    this.ready = false;
    this.sendJSON({ type: 'sftp_closed', message: 'SFTP 通道已关闭' });
  }

  onWindowAdjust(): void {
    void this.flushSFTPSendQueue();
  }

  // List directory
  async listDirectory(path: string, requestId?: string): Promise<void> {
    if (!this.ready) {
      this.sendError('list', 'SFTP 未就绪', undefined, requestId);
      return;
    }

    try {
      if (this.debugEnabled) this.sendDebug(`[SFTP] listDirectory: path="${path}"`);

      // Only resolve home/relative paths. REALPATH would replace an absolute
      // symlink path with its target and break logical breadcrumbs/back navigation.
      let resolvedPath = path;
      if (!path.startsWith('/')) {
        const resolvePath = path === '~' || path === '~/' ? '.' : path;
        const realPathResp = await this.sftp.realpath(resolvePath);
        const realPathType = realPathResp[0];
        if (realPathType === SSH_FXP_NAME) {
          const entries = this.sftp.parseNameResponse(realPathResp);
          if (entries.length > 0) {
            resolvedPath = entries[0].filename;
            if (this.debugEnabled) this.sendDebug(`[SFTP] resolved path: "${resolvedPath}"`);
          }
        } else if (realPathType === SSH_FXP_STATUS) {
          const status = this.sftp.parseStatusResponse(realPathResp);
          if (this.debugEnabled)
            this.sendDebug(`[SFTP] realpath failed: code=${status.code}, msg=${status.message}`);
        }
      }

      // Open directory
      const openResp = await this.sftp.openDir(resolvedPath);
      const openType = openResp[0];

      if (openType === SSH_FXP_STATUS) {
        const status = this.sftp.parseStatusResponse(openResp);
        this.sendError('list', status.message, undefined, requestId);
        return;
      }

      if (openType !== SSH_FXP_HANDLE) {
        this.sendError('list', '打开目录失败', undefined, requestId);
        return;
      }

      const handle = this.sftp.parseHandleResponse(openResp);
      let entries: SFTPFileEntry[];
      let isTruncated = false;
      try {
        const result = await this.sftp.listAllEntries(handle, 2000); // 限制最多2000项
        entries = result.entries;
        isTruncated = result.isTruncated;
      } finally {
        await this.sftp.closeHandle(handle).catch(() => {});
      }

      // Format and send results
      const formatted = entries
        .filter((e) => e.filename !== '.' && e.filename !== '..')
        .map((e) => this.formatEntry(e));

      this.sendJSON({
        type: 'sftp_list_result',
        ...(requestId ? { requestId } : {}),
        path: resolvedPath,
        entries: formatted,
        isTruncated,
      });
    } catch (e) {
      this.sendError('list', '列出目录失败: ' + (e instanceof Error ? e.message : String(e)), undefined, requestId);
    }
  }

  // STAT follows symlinks; optional IDs isolate link opening from editor conflict checks.
  async stat(path: string, requestId?: string): Promise<void> {
    if (!this.ready) {
      this.sendError('stat', 'SFTP 未就绪', undefined, requestId);
      return;
    }

    try {
      const resp = await this.sftp.stat(path);
      const type = resp[0];

      if (type === SSH_FXP_STATUS) {
        const status = this.sftp.parseStatusResponse(resp);
        this.sendError('stat', status.message, undefined, requestId);
        return;
      }

      if (type === SSH_FXP_ATTRS) {
        const attrs = this.sftp.parseAttrsResponse(resp);
        this.sendJSON({
          type: 'sftp_stat_result',
          path,
          attrs: this.formatAttrs(attrs),
          ...(requestId ? { requestId } : {}),
        });
      } else {
        this.sendError('stat', '获取文件信息失败', undefined, requestId);
      }
    } catch (e) {
      this.sendError(
        'stat',
        '获取文件信息失败: ' + (e instanceof Error ? e.message : String(e)),
        undefined,
        requestId
      );
    }
  }

  // Download a file
  async downloadFile(path: string): Promise<void> {
    if (!this.ready) {
      this.sendError('download', 'SFTP 未就绪');
      return;
    }

    this.downloadCancelled = false;

    try {
      // Get file size first
      const statResp = await this.sftp.stat(path);
      const statType = statResp[0];
      let fileSize = 0;
      if (statType === SSH_FXP_ATTRS) {
        const attrs = this.sftp.parseAttrsResponse(statResp);
        fileSize = attrs.size || 0;
      }

      if (fileSize > MAX_SFTP_FILE_SIZE) {
        this.sendError(
          'download',
          `文件过大 (${formatFileSize(fileSize)})，最大支持 ${formatFileSize(MAX_SFTP_FILE_SIZE)}`
        );
        return;
      }

      this.throwIfDownloadCancelled();

      // Open file for reading
      const openResp = await this.sftp.openFile(path, SSH_FXF_READ);
      const openType = openResp[0];

      if (openType === SSH_FXP_STATUS) {
        const status = this.sftp.parseStatusResponse(openResp);
        this.sendError('download', status.message);
        return;
      }

      if (openType !== SSH_FXP_HANDLE) {
        this.sendError('download', '打开文件失败');
        return;
      }

      const handle = this.sftp.parseHandleResponse(openResp);
      const filename = path.split('/').pop() || path;
      this.throwIfDownloadCancelled();

      // Notify frontend download started
      this.sendJSON({ type: 'sftp_download_start', filename, size: fileSize });

      let offset = 0;
      try {
        offset =
          fileSize > 0
            ? await this.downloadKnownSize(handle, fileSize)
            : await this.downloadUntilEOF(handle);
      } finally {
        await this.sftp.closeHandle(handle).catch(() => {});
      }

      this.throwIfDownloadCancelled();

      // Notify frontend download complete
      this.sendJSON({ type: 'sftp_download_done', filename, size: offset });
    } catch (e) {
      if (this.downloadCancelled) {
        this.sendJSON({ type: 'sftp_download_cancelled' });
        return;
      }
      this.sendError('download', '下载文件失败: ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      this.downloadCancelled = false;
    }
  }

  private async downloadKnownSize(handle: Uint8Array, fileSize: number): Promise<number> {
    let nextReadOffset = 0;
    let nextSendOffset = 0;
    let loaded = 0;
    let chunksSinceProgress = 0;
    const inFlight = new Map<number, { length: number; promise: Promise<Uint8Array> }>();

    const scheduleReads = (): void => {
      while (
        !this.downloadCancelled &&
        inFlight.size < DOWNLOAD_CONCURRENCY &&
        nextReadOffset < fileSize
      ) {
        const length = Math.min(DOWNLOAD_CHUNK_SIZE, fileSize - nextReadOffset);
        const offset = nextReadOffset;
        inFlight.set(offset, {
          length,
          promise: this.readBlock(handle, offset, length),
        });
        nextReadOffset += length;
      }
    };

    scheduleReads();

    try {
      while (inFlight.size > 0) {
        this.throwIfDownloadCancelled();
        const current = inFlight.get(nextSendOffset);
        if (!current) break;

        const chunkData = await current.promise;
        inFlight.delete(nextSendOffset);
        this.throwIfDownloadCancelled();

        if (chunkData.length > 0) {
          this.sendBinary(chunkData);
          loaded += chunkData.length;
          chunksSinceProgress++;
          if (chunksSinceProgress >= DOWNLOAD_PROGRESS_CHUNKS || loaded >= fileSize) {
            this.sendJSON({ type: 'sftp_download_progress', loaded, total: fileSize });
            chunksSinceProgress = 0;
          }
        }

        if (chunkData.length < current.length) break;

        nextSendOffset += current.length;
        scheduleReads();
      }
    } finally {
      await Promise.allSettled(Array.from(inFlight.values(), ({ promise }) => promise));
    }

    if (chunksSinceProgress > 0) {
      this.sendJSON({ type: 'sftp_download_progress', loaded, total: fileSize });
    }
    return loaded;
  }

  private async downloadUntilEOF(handle: Uint8Array): Promise<number> {
    let offset = 0;
    while (true) {
      this.throwIfDownloadCancelled();
      // Probe at most one byte beyond the limit, so an exactly-full file may
      // still finish successfully at EOF without buffering another whole chunk.
      const length = Math.min(DOWNLOAD_CHUNK_SIZE, MAX_SFTP_FILE_SIZE - offset + 1);
      const chunkData = await this.readBlock(handle, offset, length);
      this.throwIfDownloadCancelled();
      if (chunkData.length === 0) break;
      if (chunkData.length > MAX_SFTP_FILE_SIZE - offset) {
        throw new Error(`文件过大，最大支持 ${formatFileSize(MAX_SFTP_FILE_SIZE)}`);
      }

      this.sendBinary(chunkData);
      offset += chunkData.length;
    }

    return offset;
  }

  cancelDownload(): void {
    this.downloadCancelled = true;
  }

  /**
   * 打包下载选中的文件夹及/或文件（两阶段有界扫描 + 流式 STORE ZIP 输出）。
   * - 仅允许 depth=0 显式选中的顶层软链接解引用一次；子目录中的软链接与特殊文件（FIFO/Socket/设备）一律跳过。
   * - 整棵树共享条目、深度、请求数、总字节数与超时预算，超过上限在开始传输前快速失败。
   * - 文件正文不缓存在 DO 内存中，逐块流式写入浏览器二进制通道。
   */
  async downloadArchive(
    pathsInput: unknown,
    filenameInput?: unknown,
    budgetPolicy?: Partial<SFTPArchiveBudgetPolicy>
  ): Promise<void> {
    if (!this.ready) {
      this.sendError('download', 'SFTP 未就绪');
      return;
    }

    const budget = new SFTPArchiveBudget(budgetPolicy);

    if (!Array.isArray(pathsInput) || pathsInput.length === 0) {
      this.sendError('download', '未选择可打包下载的项目');
      return;
    }
    if (pathsInput.length > budget.policy.maxTopLevelPaths) {
      this.sendError(
        'download',
        `单次最多选择 ${budget.policy.maxTopLevelPaths} 个顶层项目打包下载`
      );
      return;
    }

    const uniquePaths: Array<{ remotePath: string; leaf: string }> = [];
    const seenPaths = new Set<string>();
    const seenTopLevelNames = new Set<string>();
    for (const rawPath of pathsInput) {
      if (!isValidSFTPArchivePath(rawPath)) {
        this.sendError('download', '打包下载包含无效路径');
        return;
      }
      if (seenPaths.has(rawPath)) continue;
      seenPaths.add(rawPath);

      const leaf = getSFTPPathLeaf(rawPath);
      if (!isValidSFTPChildName(leaf)) {
        this.sendError('download', '打包下载包含无效文件名');
        return;
      }
      if (seenTopLevelNames.has(leaf)) {
        this.sendError('download', `打包下载包含重名顶层项目：${leaf}`);
        return;
      }
      seenTopLevelNames.add(leaf);
      uniquePaths.push({ remotePath: rawPath, leaf });
    }

    const fallbackFilename =
      uniquePaths.length === 1
        ? buildArchiveFilename('/', [uniquePaths[0].leaf])
        : buildArchiveFilename(
            getSFTPPathParent(uniquePaths[0].remotePath),
            uniquePaths.map((item) => item.leaf)
          );
    const archiveFilename = sanitizeArchiveFilename(filenameInput, fallbackFilename);

    this.downloadCancelled = false;

    try {
      const plan: PlannedArchiveEntry[] = [];
      let plannedFiles = 0;
      let plannedDirs = 0;
      let plannedFileBytes = 0;
      let skippedCount = 0;
      let lastScanReportAt = 0;

      const emitScanProgress = (force = false): void => {
        const now = Date.now();
        if (!force && now - lastScanReportAt < ARCHIVE_SCAN_PROGRESS_INTERVAL_MS) return;
        lastScanReportAt = now;
        this.sendJSON({
          type: 'sftp_download_scan',
          filename: archiveFilename,
          files: plannedFiles,
          dirs: plannedDirs,
          bytes: plannedFileBytes,
        });
      };

      const scanArchiveDirectory = async (
        dirPath: string,
        zipPrefix: string,
        depth: number,
        dirMtime: number,
        dirPermissions: number | undefined,
        failOnAccessError: boolean
      ): Promise<void> => {
        this.throwIfDownloadCancelled();
        budget.checkDepth(depth);
        budget.takeRequests(2); // Reserve OPENDIR + mandatory cleanup CLOSE.

        const openResp = await this.sftp.openDir(dirPath, { deadline: budget.deadline });
        this.throwIfDownloadCancelled();
        const openType = openResp[0];
        if (openType === SSH_FXP_STATUS) {
          const status = this.sftp.parseStatusResponse(openResp);
          if (
            !failOnAccessError &&
            (status.code === SSH_FX_NO_SUCH_FILE || status.code === SSH_FX_PERMISSION_DENIED)
          ) {
            skippedCount++;
            return;
          }
          throw new Error(status.message);
        }
        if (openType !== SSH_FXP_HANDLE) {
          throw new Error('打开目录失败');
        }

        const handle = this.sftp.parseHandleResponse(openResp);
        let entries: SFTPFileEntry[] = [];
        try {
          const result = await this.sftp.listAllEntries(
            handle,
            budget.policy.maxDirectoryEntries,
            {
              deadline: budget.deadline,
              beforeRequest: () => {
                this.throwIfDownloadCancelled();
                budget.takeRequests();
              },
            }
          );
          if (result.isTruncated) {
            throw new Error('目录条目过多，超出单目录扫描上限');
          }
          entries = result.entries;
          budget.takeListingBytes(
            entries.reduce((bytes, entry) => bytes + estimateSFTPEntryBytes(entry), 0)
          );
        } finally {
          await this.sftp
            .closeHandle(handle, {
              deadline: Math.min(budget.deadline + 5000, Date.now() + 5000),
            })
            .catch(() => {});
        }

        const dirZipPath = `${zipPrefix}/`;
        budget.takeEntries(1);
        budget.takeArchiveBytes(estimateZipDirectoryBytes(dirZipPath));
        plan.push({
          kind: 'dir',
          remotePath: dirPath,
          zipPath: dirZipPath,
          mtime: dirMtime,
          permissions: dirPermissions,
        });
        plannedDirs++;
        emitScanProgress();

        entries.sort((a, b) =>
          a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0
        );

        for (const entry of entries) {
          this.throwIfDownloadCancelled();
          if (entry.filename === '.' || entry.filename === '..') continue;
          if (!isValidSFTPChildName(entry.filename)) {
            throw new Error('Invalid SFTP directory entry name');
          }

          const childPath =
            dirPath === '/' ? `/${entry.filename}` : `${dirPath}/${entry.filename}`;
          if (utf8ByteLength(childPath) > MAX_SFTP_ARCHIVE_PATH_BYTES) {
            throw new Error('打包文件路径超过长度上限');
          }
          const childZipPath = `${zipPrefix}/${entry.filename}`;

          let attrs = entry.attrs;
          if (attrs.permissions === undefined) {
            budget.takeRequests();
            const lstatResp = await this.sftp.lstat(childPath, { deadline: budget.deadline });
            this.throwIfDownloadCancelled();
            if (lstatResp[0] !== SSH_FXP_ATTRS) {
              skippedCount++;
              continue;
            }
            attrs = this.sftp.parseAttrsResponse(lstatResp);
          }

          const mode = attrs.permissions;
          const typeBits = mode !== undefined ? mode & SSH_S_IFMT : 0;
          if (typeBits === SSH_S_IFDIR) {
            await scanArchiveDirectory(
              childPath,
              childZipPath,
              depth + 1,
              attrs.mtime ?? 0,
              mode,
              false
            );
          } else if (typeBits === SSH_S_IFREG) {
            const size = attrs.size ?? 0;
            budget.takeEntries(1);
            budget.takeArchiveBytes(estimateZipFileBytes(childZipPath, size));
            plan.push({
              kind: 'file',
              remotePath: childPath,
              zipPath: childZipPath,
              size,
              mtime: attrs.mtime ?? 0,
              permissions: mode,
            });
            plannedFiles++;
            plannedFileBytes += size;
            emitScanProgress();
          } else {
            // Skip nested symlinks (prevent loops/escapes) and special files (FIFO/socket/device).
            skippedCount++;
          }
        }
      };

      emitScanProgress(true);

      const singleTopLevel = uniquePaths.length === 1;
      for (const { remotePath, leaf } of uniquePaths) {
        this.throwIfDownloadCancelled();
        budget.takeRequests();
        const lstatResp = await this.sftp.lstat(remotePath, { deadline: budget.deadline });
        this.throwIfDownloadCancelled();

        if (lstatResp[0] === SSH_FXP_STATUS) {
          const status = this.sftp.parseStatusResponse(lstatResp);
          if (
            !singleTopLevel &&
            (status.code === SSH_FX_NO_SUCH_FILE || status.code === SSH_FX_PERMISSION_DENIED)
          ) {
            skippedCount++;
            continue;
          }
          throw new Error(status.message);
        }
        if (lstatResp[0] !== SSH_FXP_ATTRS) {
          throw new Error('获取文件信息失败');
        }

        let attrs = this.sftp.parseAttrsResponse(lstatResp);
        let mode = attrs.permissions;
        let typeBits = mode !== undefined ? mode & SSH_S_IFMT : SSH_S_IFREG;

        // Only top-level explicitly selected symlinks may be dereferenced once.
        if (typeBits === SSH_S_IFLNK) {
          budget.takeRequests();
          const statResp = await this.sftp.stat(remotePath, { deadline: budget.deadline });
          this.throwIfDownloadCancelled();
          if (statResp[0] === SSH_FXP_STATUS) {
            const status = this.sftp.parseStatusResponse(statResp);
            if (!singleTopLevel) {
              skippedCount++;
              continue;
            }
            throw new Error(status.message);
          }
          if (statResp[0] !== SSH_FXP_ATTRS) {
            throw new Error('解析符号链接目标失败');
          }
          attrs = this.sftp.parseAttrsResponse(statResp);
          mode = attrs.permissions;
          typeBits = mode !== undefined ? mode & SSH_S_IFMT : SSH_S_IFREG;
        }

        if (typeBits === SSH_S_IFDIR) {
          await scanArchiveDirectory(
            remotePath,
            leaf,
            1,
            attrs.mtime ?? 0,
            mode,
            singleTopLevel
          );
        } else if (mode === undefined || typeBits === SSH_S_IFREG) {
          const size = attrs.size ?? 0;
          budget.takeEntries(1);
          budget.takeArchiveBytes(estimateZipFileBytes(leaf, size));
          plan.push({
            kind: 'file',
            remotePath,
            zipPath: leaf,
            size,
            mtime: attrs.mtime ?? 0,
            permissions: mode,
          });
          plannedFiles++;
          plannedFileBytes += size;
          emitScanProgress();
        } else {
          skippedCount++;
        }
      }

      this.throwIfDownloadCancelled();
      if (plan.length === 0) {
        this.sendError('download', '没有可下载的文件或文件夹');
        return;
      }

      const estimatedArchiveSize = estimateZipArchiveSize(plan);
      if (estimatedArchiveSize > budget.policy.maxTotalBytes) {
        this.sendError(
          'download',
          `打包总大小 (${formatFileSize(estimatedArchiveSize)}) 超过上限，最大支持 ${formatFileSize(budget.policy.maxTotalBytes)}`
        );
        return;
      }

      this.sendJSON({
        type: 'sftp_download_start',
        filename: archiveFilename,
        size: estimatedArchiveSize,
        isArchive: true,
        totalFiles: plannedFiles,
        totalDirs: plannedDirs,
        skippedCount,
      });

      let streamedBytes = 0;
      let completedFiles = 0;
      let bytesSinceProgress = 0;
      let lastProgressAt = 0;

      const emitDownloadProgress = (force = false): void => {
        const now = Date.now();
        if (
          !force &&
          bytesSinceProgress < DOWNLOAD_CHUNK_SIZE * DOWNLOAD_PROGRESS_CHUNKS &&
          now - lastProgressAt < ARCHIVE_DOWNLOAD_PROGRESS_INTERVAL_MS
        ) {
          return;
        }
        bytesSinceProgress = 0;
        lastProgressAt = now;
        this.sendJSON({
          type: 'sftp_download_progress',
          loaded: streamedBytes,
          total: Math.max(estimatedArchiveSize, streamedBytes),
          isArchive: true,
          completedFiles,
          totalFiles: plannedFiles,
        });
      };

      const zip = new StreamingZipWriter({
        maxArchiveBytes: budget.policy.maxTotalBytes,
        emit: (chunk) => {
          this.sendBinary(chunk);
          streamedBytes += chunk.length;
          bytesSinceProgress += chunk.length;
        },
      });

      for (const item of plan) {
        this.throwIfDownloadCancelled();
        budget.checkTime();

        if (item.kind === 'dir') {
          zip.addDirectory(item.zipPath, { mtime: item.mtime, mode: item.permissions });
          emitDownloadProgress();
          continue;
        }

        budget.takeRequests(2); // Reserve OPEN + mandatory cleanup CLOSE.
        const openResp = await this.sftp.openFile(item.remotePath, SSH_FXF_READ, undefined, {
          deadline: budget.deadline,
        });
        this.throwIfDownloadCancelled();

        const openType = openResp[0];
        if (openType === SSH_FXP_STATUS) {
          const status = this.sftp.parseStatusResponse(openResp);
          if (status.code === SSH_FX_NO_SUCH_FILE || status.code === SSH_FX_PERMISSION_DENIED) {
            // File disappeared or became unreadable before emitting Local File Header; skip cleanly.
            skippedCount++;
            continue;
          }
          throw new Error(status.message);
        }
        if (openType !== SSH_FXP_HANDLE) {
          throw new Error('打开文件失败');
        }

        const handle = this.sftp.parseHandleResponse(openResp);
        try {
          this.throwIfDownloadCancelled();
          zip.beginFile(item.zipPath, { mtime: item.mtime, mode: item.permissions });
          if (item.size > 0) {
            await this.streamArchiveFileKnownSize(
              handle,
              item.size,
              zip,
              budget,
              () => emitDownloadProgress()
            );
          } else {
            await this.streamArchiveFileUntilEOF(handle, zip, budget, () => emitDownloadProgress());
          }
          this.throwIfDownloadCancelled();
          zip.endFile();
          completedFiles++;
          emitDownloadProgress();
        } finally {
          await this.sftp
            .closeHandle(handle, {
              deadline: Math.min(budget.deadline + 5000, Date.now() + 5000),
            })
            .catch(() => {});
        }
      }

      this.throwIfDownloadCancelled();
      if (zip.entryCount === 0) {
        this.sendError('download', '没有可下载的文件或文件夹');
        return;
      }

      zip.finish();
      emitDownloadProgress(true);

      this.sendJSON({
        type: 'sftp_download_done',
        filename: archiveFilename,
        size: streamedBytes,
        isArchive: true,
        totalFiles: completedFiles,
        totalDirs: plannedDirs,
        skippedCount,
      });
    } catch (e) {
      if (this.downloadCancelled) {
        this.sendJSON({ type: 'sftp_download_cancelled' });
        return;
      }
      this.sendError('download', '打包下载失败: ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      this.downloadCancelled = false;
    }
  }

  private async streamArchiveFileKnownSize(
    handle: Uint8Array,
    fileSize: number,
    zip: StreamingZipWriter,
    budget: SFTPArchiveBudget,
    onProgress: () => void
  ): Promise<void> {
    let nextReadOffset = 0;
    let nextWriteOffset = 0;
    const inFlight = new Map<number, { length: number; promise: Promise<Uint8Array> }>();
    const readOptions = {
      deadline: budget.deadline,
      onRequest: () => budget.takeRequests(),
    };

    const scheduleReads = (): void => {
      while (
        !this.downloadCancelled &&
        inFlight.size < DOWNLOAD_CONCURRENCY &&
        nextReadOffset < fileSize
      ) {
        const length = Math.min(DOWNLOAD_CHUNK_SIZE, fileSize - nextReadOffset);
        const offset = nextReadOffset;
        inFlight.set(offset, {
          length,
          promise: this.readBlock(handle, offset, length, readOptions),
        });
        nextReadOffset += length;
      }
    };

    scheduleReads();

    try {
      while (inFlight.size > 0) {
        this.throwIfDownloadCancelled();
        budget.checkTime();
        const current = inFlight.get(nextWriteOffset);
        if (!current) break;

        const chunkData = await current.promise;
        inFlight.delete(nextWriteOffset);
        this.throwIfDownloadCancelled();

        if (chunkData.length > 0) {
          zip.writeFileChunk(chunkData);
          onProgress();
        }

        // Hit EOF earlier than scanned size (file shrank on disk).
        if (chunkData.length < current.length) {
          break;
        }

        nextWriteOffset += current.length;
        scheduleReads();
      }
    } finally {
      if (inFlight.size > 0) {
        await Promise.allSettled(Array.from(inFlight.values(), ({ promise }) => promise));
      }
    }
  }

  private async streamArchiveFileUntilEOF(
    handle: Uint8Array,
    zip: StreamingZipWriter,
    budget: SFTPArchiveBudget,
    onProgress: () => void
  ): Promise<void> {
    let offset = 0;
    const readOptions = {
      deadline: budget.deadline,
      onRequest: () => budget.takeRequests(),
    };

    while (true) {
      this.throwIfDownloadCancelled();
      budget.checkTime();
      const chunkData = await this.readBlock(handle, offset, DOWNLOAD_CHUNK_SIZE, readOptions);
      this.throwIfDownloadCancelled();
      if (chunkData.length === 0) break;

      zip.writeFileChunk(chunkData);
      offset += chunkData.length;
      onProgress();
    }
  }

  private throwIfDownloadCancelled(): void {
    if (this.downloadCancelled) {
      throw new Error('Download cancelled');
    }
  }

  /**
   * 读取文件内容供在线编辑：仅限 ≤ EDITOR_MAX_FILE_SIZE 的文本文件。
   * 全文缓冲在 DO 内存中（上限 2MB），通过既有二进制分帧管道发给浏览器：
   * sftp_edit_start（元数据）→ 二进制分块 → sftp_edit_done。
   * 二进制文件在发送前拒绝，不产生半途报文。
   */
  async editReadFile(path: string, requestId?: string): Promise<void> {
    if (!this.ready) {
      this.sendError('edit', 'SFTP 未就绪', undefined, requestId);
      return;
    }

    try {
      const statResp = await this.sftp.stat(path);
      const statType = statResp[0];

      if (statType === SSH_FXP_STATUS) {
        const status = this.sftp.parseStatusResponse(statResp);
        this.sendError('edit', status.message, undefined, requestId);
        return;
      }
      if (statType !== SSH_FXP_ATTRS) {
        this.sendError('edit', '获取文件信息失败', undefined, requestId);
        return;
      }

      const attrs = this.sftp.parseAttrsResponse(statResp);
      const fileType = getFileTypeFromPermissions(attrs.permissions ?? 0);
      if (fileType === 'dir') {
        this.sendError('edit', '目标路径是目录，无法编辑', undefined, requestId);
        return;
      }

      const fileSize = attrs.size || 0;
      if (fileSize > EDITOR_MAX_FILE_SIZE) {
        this.sendError(
          'edit',
          `文件过大 (${formatFileSize(fileSize)})，在线编辑最大支持 ${formatFileSize(EDITOR_MAX_FILE_SIZE)}`,
          'too_large', requestId
        );
        return;
      }

      const openResp = await this.sftp.openFile(path, SSH_FXF_READ);
      const openType = openResp[0];

      if (openType === SSH_FXP_STATUS) {
        const status = this.sftp.parseStatusResponse(openResp);
        this.sendError('edit', status.message, undefined, requestId);
        return;
      }
      if (openType !== SSH_FXP_HANDLE) {
        this.sendError('edit', '打开文件失败', undefined, requestId);
        return;
      }

      const handle = this.sftp.parseHandleResponse(openResp);
      let content: Uint8Array;
      try {
        content = fileSize > 0 ? await this.readBlock(handle, 0, fileSize) : new Uint8Array(0);
      } finally {
        await this.sftp.closeHandle(handle).catch(() => {});
      }

      if (containsBinaryMarker(content)) {
        this.sendError('edit', '文件包含二进制内容，不支持在线编辑', 'binary', requestId);
        return;
      }

      // A shorter read can mean log rotation or a premature EOF. Only expose a
      // confirmed shrink. Retain the original mtime for the save-time conflict check.
      if (content.length !== fileSize) {
        const latest = await this.sftp.stat(path);
        if (latest[0] !== SSH_FXP_ATTRS || this.sftp.parseAttrsResponse(latest).size !== content.length) {
          throw new Error('文件大小已变化，请重新打开');
        }
      }
      const meta = { path, size: content.length, mtime: attrs.mtime ?? 0, ...(requestId ? { requestId } : {}) };
      this.sendJSON({ type: 'sftp_edit_start', ...meta });

      for (let offset = 0; offset < content.length; offset += DOWNLOAD_CHUNK_SIZE) {
        const end = Math.min(offset + DOWNLOAD_CHUNK_SIZE, content.length);
        this.sendBinary(content.subarray(offset, end));
      }

      this.sendJSON({ type: 'sftp_edit_done', ...meta });
    } catch (e) {
      this.sendError('edit', '读取文件失败: ' + (e instanceof Error ? e.message : String(e)), undefined, requestId);
    }
  }

  private async readBlock(
    handle: Uint8Array,
    offset: number,
    length: number,
    options?: { deadline?: number; onRequest?: () => void }
  ): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let loaded = 0;

    while (loaded < length) {
      this.throwIfDownloadCancelled();
      options?.onRequest?.();
      const readResp =
        options?.deadline !== undefined
          ? await this.sftp.readFile(handle, offset + loaded, length - loaded, {
              deadline: options.deadline,
            })
          : await this.sftp.readFile(handle, offset + loaded, length - loaded);
      this.throwIfDownloadCancelled();
      const readType = readResp[0];

      if (readType === SSH_FXP_STATUS) {
        const status = this.sftp.parseStatusResponse(readResp);
        if (status.code === SSH_FX_EOF) break;
        throw new Error(status.message);
      }

      if (readType !== SSH_FXP_DATA) {
        throw new Error('读取文件失败');
      }

      const chunkData = this.sftp.parseDataResponse(readResp);
      if (chunkData.length > length - loaded) throw new Error('读取响应超过请求长度');
      if (chunkData.length === 0) break;

      chunks.push(chunkData);
      loaded += chunkData.length;
    }

    if (chunks.length === 0) return new Uint8Array(0);
    if (chunks.length === 1) return chunks[0];

    const block = new Uint8Array(loaded);
    let writeOffset = 0;
    for (const chunk of chunks) {
      block.set(chunk, writeOffset);
      writeOffset += chunk.length;
    }
    return block;
  }

  // Start file upload
  async uploadStart(
    path: string,
    totalSize: number,
    overwrite: boolean = false,
    resumeOffset: number = 0
  ): Promise<void> {
    if (!this.ready) {
      this.sendError('upload', 'SFTP 未就绪');
      return;
    }

    if (!Number.isSafeInteger(totalSize) || totalSize < 0 ||
        !Number.isSafeInteger(resumeOffset) || resumeOffset < 0 || resumeOffset > totalSize) {
      this.sendError('upload', '上传大小或续传偏移无效');
      return;
    }

    if (totalSize > MAX_SFTP_FILE_SIZE) {
      this.sendError(
        'upload',
        `文件过大 (${formatFileSize(totalSize)})，最大支持 ${formatFileSize(MAX_SFTP_FILE_SIZE)}`
      );
      return;
    }

    try {
      if (this.uploadHandle || this.pendingUploadChunks.size) {
        await this.drainUploadWrites(true);
        await this.closeUploadHandle();
      }
      this.resetUploadState();
      this.uploadPath = path;
      this.uploadTotalSize = totalSize;

      const isResuming = resumeOffset > 0;

      if (!overwrite && !isResuming) {
        const statResp = await this.sftp.stat(path);
        const statType = statResp[0];

        if (statType === SSH_FXP_ATTRS) {
          const attrs = this.sftp.parseAttrsResponse(statResp);
          const fileType = getFileTypeFromPermissions(attrs.permissions ?? 0);
          if (fileType === 'dir') {
            this.sendError('upload', '目标路径是目录，无法覆盖');
            return;
          }
          this.sendJSON({
            type: 'sftp_upload_conflict',
            path,
            existingSize: attrs.size ?? 0,
          });
          return;
        }

        if (statType === SSH_FXP_STATUS) {
          const status = this.sftp.parseStatusResponse(statResp);
          if (status.code !== SSH_FX_NO_SUCH_FILE) {
            this.sendError('upload', '检查目标文件失败: ' + status.message);
            return;
          }
        } else {
          this.sendError('upload', '检查目标文件失败');
          return;
        }
      }

      // 断点续传时使用 WRITE | CREAT（不带 TRUNC，保留已有文件前缀并从 offset 追加）
      const openFlags = isResuming
        ? SSH_FXF_WRITE | SSH_FXF_CREAT
        : overwrite
          ? SSH_FXF_WRITE | SSH_FXF_CREAT | SSH_FXF_TRUNC
          : SSH_FXF_WRITE | SSH_FXF_CREAT | SSH_FXF_EXCL;
      const openResp = await this.sftp.openFile(path, openFlags);
      const openType = openResp[0];

      if (openType === SSH_FXP_STATUS) {
        const status = this.sftp.parseStatusResponse(openResp);
        this.sendError('upload', status.message);
        this.uploadHandle = null;
        return;
      }

      if (openType !== SSH_FXP_HANDLE) {
        this.sendError('upload', '创建文件失败');
        this.uploadHandle = null;
        return;
      }

      this.uploadHandle = this.sftp.parseHandleResponse(openResp);
      this.uploadAcceptingChunks = true;
      if (isResuming) {
        this.uploadOffset = resumeOffset;
        this.uploadBytesWritten = resumeOffset;
      }
      const readyPayload: Record<string, unknown> = {
        type: 'sftp_upload_ready',
        path,
        isTunnel: this.isTunnel,
      };
      if (isResuming) {
        readyPayload.resumed = true;
        readyPayload.resumeOffset = resumeOffset;
      }
      this.sendJSON(readyPayload);
    } catch (e) {
      this.sendError('upload', '创建文件失败: ' + (e instanceof Error ? e.message : String(e)));
      this.uploadHandle = null;
    }
  }

  // Handle upload chunk (binary data from frontend)
  async onUploadChunk(data: Uint8Array): Promise<void> {
    if (!this.uploadHandle) {
      this.sendError('upload', '上传未初始化');
      return;
    }
    if (this.uploadError || this.uploadAborting) return;
    if (!this.uploadAcceptingChunks || !data.length || data.length > this.uploadChunkSize) {
      this.failUpload('无效的上传分片');
      return;
    }
    if (data.length > this.uploadTotalSize - this.uploadOffset) {
      this.failUpload('上传数据超过声明的文件大小');
      return;
    }
    // The browser checks its window before sending a whole chunk, which may straddle the limit.
    if (
      this.uploadOffset - this.uploadBytesWritten >= this.uploadWindowBytes ||
      this.pendingUploadChunks.size >= MAX_PENDING_UPLOAD_CHUNKS
    ) {
      this.failUpload('上传待写入数据超出限制');
      return;
    }

    const handle = this.uploadHandle;
    const writeOffset = this.uploadOffset;
    this.uploadOffset += data.length;
    const write = this.writeUploadChunk(handle, writeOffset, data);
    this.pendingUploadChunks.add(write);
    try {
      await write;
    } finally {
      this.pendingUploadChunks.delete(write);
      this.uploadWriteWaiters.shift()?.();
    }
  }

  private async writeUploadChunk(handle: Uint8Array, writeOffset: number, data: Uint8Array): Promise<void> {
    // Count earlier chunks only. Pass each freed slot to one waiter, without repeatedly
    // attaching Promise.race callbacks to a possibly slow write.
    if (this.pendingUploadChunks.size >= this.maxInFlightWrites) {
      await new Promise<void>(resolve => this.uploadWriteWaiters.push(resolve));
    }
    if (this.uploadHandle !== handle || this.uploadError || this.uploadAborting) return;

    try {
      const resp = await this.sftp.writeFile(handle, writeOffset, data);
      if (this.uploadHandle !== handle || this.uploadError || this.uploadAborting) return;
      const type = resp[0];

      if (type !== SSH_FXP_STATUS) throw new Error('无效的文件写入响应');
      const status = this.sftp.parseStatusResponse(resp);
      if (status.code !== SSH_FX_OK) throw new Error(status.message);

      this.uploadBytesWritten += data.length;
      this.uploadBytesSinceProgress += data.length;

      if (
        this.uploadTotalSize > 0 &&
        (this.uploadBytesSinceProgress >= this.progressBytesThreshold ||
          this.uploadBytesWritten >= this.uploadTotalSize)
      ) {
        this.sendJSON({
          type: 'sftp_upload_progress',
          loaded: this.uploadBytesWritten,
          total: this.uploadTotalSize,
        });
        this.uploadBytesSinceProgress = 0;
      }
    } catch (e) {
      if (this.uploadHandle === handle && !this.uploadAborting) {
        this.failUpload('写入文件失败: ' + (e instanceof Error ? e.message : String(e)));
      }
    }
  }

  // Finish upload
  async uploadEnd(expectedHash?: string): Promise<void> {
    await this.drainUploadWrites();

    const uploadedPath = this.uploadPath;
    const uploadedBytes = this.uploadBytesWritten;
    const complete = this.uploadHandle && !this.uploadAborting && uploadedBytes === this.uploadTotalSize;
    const closeError = await this.closeUploadHandle();
    const error = this.uploadError ?? closeError ?? (complete ? null : new Error('上传数据不完整'));

    if (error) {
      // 出现错误时保留已写入的部分文件，不调用 removeIncompleteUpload，以便断点续传！
      this.sendError('upload', '上传失败: ' + error.message);
    } else {
      if (this.uploadTotalSize > 0 && this.uploadBytesSinceProgress > 0) {
        this.sendJSON({
          type: 'sftp_upload_progress',
          loaded: uploadedBytes,
          total: this.uploadTotalSize,
        });
      }

      let actualHash: string | null = null;
      let hashMatch: boolean | undefined = undefined;

      if (this.computeChecksum && uploadedPath) {
        try {
          actualHash = await this.computeChecksum(uploadedPath, this.abortController.signal);
          if (this.abortController.signal.aborted) {
            this.resetUploadState();
            return;
          }
          if (actualHash && typeof expectedHash === 'string' && expectedHash.trim()) {
            hashMatch = actualHash.toLowerCase() === expectedHash.trim().toLowerCase();
          }
        } catch {
          if (this.abortController.signal.aborted) {
            this.resetUploadState();
            return;
          }
          /* 校验为增强特性，异常时不阻断上传成功结果 */
        }
      }

      const completePayload: Record<string, unknown> = {
        type: 'sftp_upload_complete',
        path: uploadedPath,
        size: uploadedBytes,
      };
      if (actualHash) completePayload.hash = actualHash;
      if (hashMatch !== undefined) completePayload.hashMatch = hashMatch;

      this.sendJSON(completePayload);
    }

    this.resetUploadState();
  }

  // Cancel upload
  async uploadCancel(deletePartial: boolean = false, requestId?: string): Promise<void> {
    try {
      await this.drainUploadWrites(true);
      await this.closeUploadHandle();
      if (deletePartial) {
        await this.removeIncompleteUpload();
      }
    } catch (e) {
      this.sendDebug(
        'SFTP uploadCancel cleanup error: ' + (e instanceof Error ? e.message : String(e))
      );
    }

    this.resetUploadState();

    this.sendJSON({ type: 'sftp_upload_cancelled', ...(requestId ? { requestId } : {}) });
  }

  // Delete file
  async deletePath(path: string): Promise<void> {
    if (!this.ready) {
      this.sendError('delete', 'SFTP 未就绪');
      return;
    }

    try {
      const resp = await this.sftp.removeFile(path);
      const type = resp[0];

      if (type === SSH_FXP_STATUS) {
        const status = this.sftp.parseStatusResponse(resp);
        if (status.code !== SSH_FX_OK) {
          this.sendError('delete', status.message);
          return;
        }
      }

      this.sendJSON({ type: 'sftp_delete_result', path, success: true });
    } catch (e) {
      this.sendError('delete', '删除失败: ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  // Rename
  async renamePath(oldPath: string, newPath: string): Promise<void> {
    if (!this.ready) {
      this.sendError('rename', 'SFTP 未就绪');
      return;
    }

    try {
      const resp = await this.sftp.rename(oldPath, newPath);
      const type = resp[0];

      if (type === SSH_FXP_STATUS) {
        const status = this.sftp.parseStatusResponse(resp);
        if (status.code !== SSH_FX_OK) {
          this.sendError('rename', status.message);
          return;
        }
      }

      this.sendJSON({ type: 'sftp_rename_result', oldPath, newPath, success: true });
    } catch (e) {
      this.sendError('rename', '重命名失败: ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  // Create directory
  async makeDirectory(path: string): Promise<void> {
    if (!this.ready) {
      this.sendError('mkdir', 'SFTP 未就绪');
      return;
    }

    try {
      const resp = await this.sftp.mkdir(path);
      const type = resp[0];

      if (type === SSH_FXP_STATUS) {
        const status = this.sftp.parseStatusResponse(resp);
        if (status.code !== SSH_FX_OK) {
          this.sendError('mkdir', status.message);
          return;
        }
      }

      this.sendJSON({ type: 'sftp_mkdir_result', path, success: true });
    } catch (e) {
      this.sendError('mkdir', '创建目录失败: ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  /** Merge only a real directory at this component. SFTP v3 cannot pin ancestors against remote races. */
  async ensureUploadDirectory(path: unknown, requestId: string): Promise<void> {
    if (!this.ready || !isSFTPDropDirectoryPath(path)) {
      this.sendError('mkdir', 'Upload directory is unavailable', undefined, requestId);
      return;
    }

    const readKind = async () => {
      const response = await this.sftp.lstat(path);
      if (response[0] === SSH_FXP_ATTRS) {
        const { permissions } = this.sftp.parseAttrsResponse(response);
        if (permissions === undefined || (permissions & SSH_S_IFMT) === 0) return 'unknown';
        return getFileTypeFromPermissions(permissions);
      }
      if (response[0] === SSH_FXP_STATUS &&
          this.sftp.parseStatusResponse(response).code === SSH_FX_NO_SUCH_FILE) return 'missing';
      return 'unknown';
    };

    try {
      let kind = await readKind();
      if (kind === 'missing') {
        const response = await this.sftp.mkdir(path);
        // Some servers return a generic failure if another client created it after LSTAT.
        kind = response[0] === SSH_FXP_STATUS && this.sftp.parseStatusResponse(response).code === SSH_FX_OK
          ? 'dir'
          : await readKind();
      }
      if (kind === 'dir') {
        this.sendJSON({ type: 'sftp_mkdir_result', path, success: true, requestId });
        return;
      }
      if (kind === 'file' || kind === 'link') {
        this.sendError('mkdir', 'Upload path is not a regular directory', 'not_directory', requestId);
        return;
      }
    } catch {
      // Return a fixed, correlated error. Do not forward arbitrary server text.
    }
    this.sendError('mkdir', 'Could not prepare upload directory', undefined, requestId);
  }

  /**
   * 递归删除非空目录及其内部所有子目录与文件。
   * 安全防护：
   * 1. 严格跳过 '.' 与 '..'；
   * 2. 遇到符号链接（symlink）直接解除链接（removeFile），不递归深入，防止死循环；
   * 3. 遇到子目录深度优先递归删除；
   * 4. 清空全部条目后调用 rmdir 删除当前空目录；
   * 5. 整棵树共享条目/请求/深度/时间预算；截断时不对该目录执行部分删除。
   */
  private async rmdirRecursive(
    dirPath: string, budget = new SFTPDeleteBudget(), depth = 0
  ): Promise<void> {
    budget.checkDepth(depth);
    // READDIR attributes can be stale. Require a fresh, explicit directory mode at every level.
    budget.takeRequests();
    const attrs = await this.sftp.lstat(dirPath, { deadline: budget.deadline });
    if (attrs[0] !== SSH_FXP_ATTRS ||
        ((this.sftp.parseAttrsResponse(attrs).permissions ?? 0) & SSH_S_IFMT) !== SSH_S_IFDIR) {
      throw new Error('无法确认目录类型，已停止递归删除');
    }
    budget.takeRequests(2); // Reserve OPENDIR + its mandatory cleanup CLOSE.
    const openResp = await this.sftp.openDir(dirPath, { deadline: budget.deadline });
    const openType = openResp[0];
    if (openType === SSH_FXP_STATUS) {
      const status = this.sftp.parseStatusResponse(openResp);
      throw new Error(status.message);
    }
    if (openType !== SSH_FXP_HANDLE) {
      throw new Error('打开目录失败');
    }

    const handle = this.sftp.parseHandleResponse(openResp);
    let entries: SFTPFileEntry[] = [];
    try {
      const result = await this.sftp.listAllEntries(handle, budget.policy.maxDirectoryEntries, {
        deadline: budget.deadline,
        beforeRequest: () => budget.takeRequests(),
      });
      if (result.isTruncated) throw new Error('SFTP recursive delete directory entry limit exceeded');
      entries = result.entries;
      budget.takeEntries(entries.length, entries.reduce((bytes, entry) =>
        bytes + estimateSFTPEntryBytes(entry), 0));
      for (const entry of entries) {
        if (!entry.filename || /[/\\\\\0]/.test(entry.filename)) {
          throw new Error('Invalid SFTP directory entry name');
        }
      }
    } finally {
      // Even an expired budget must allow one bounded handle cleanup attempt.
      await this.sftp.closeHandle(handle, {
        deadline: Math.min(budget.deadline + 5000, Date.now() + 5000),
      }).catch(() => {});
    }

    for (const entry of entries) {
      if (entry.filename === '.' || entry.filename === '..') {
        continue;
      }
      const childPath = dirPath === '/' ? `/${entry.filename}` : `${dirPath}/${entry.filename}`;
      const isDir = getFileTypeFromPermissions(entry.attrs.permissions ?? 0) === 'dir';

      if (isDir) {
        await this.rmdirRecursive(childPath, budget, depth + 1);
      } else {
        budget.takeRequests();
        const rmResp = await this.sftp.removeFile(childPath, { deadline: budget.deadline });
        if (rmResp[0] === SSH_FXP_STATUS) {
          const status = this.sftp.parseStatusResponse(rmResp);
          if (status.code !== SSH_FX_OK) {
            throw new Error(`删除文件 ${entry.filename} 失败: ${status.message}`);
          }
        }
      }
    }

    budget.takeRequests();
    const rmdirResp = await this.sftp.rmdir(dirPath, { deadline: budget.deadline });
    if (rmdirResp[0] === SSH_FXP_STATUS) {
      const status = this.sftp.parseStatusResponse(rmdirResp);
      if (status.code !== SSH_FX_OK) {
        throw new Error(status.message);
      }
    }
  }

  // Remove directory
  async removeDirectory(path: string): Promise<void> {
    if (!this.ready) {
      this.sendError('rmdir', 'SFTP 未就绪');
      return;
    }

    const target = path.replace(/\/+$/, '');
    const leaf = target.slice(target.lastIndexOf('/') + 1);
    if (!target || path.includes('\0') || leaf === '.' || leaf === '..') {
      this.sendError('rmdir', '无效的目录路径');
      return;
    }

    try {
      const budget = new SFTPDeleteBudget();
      budget.takeRequests();
      // 优先尝试标准 rmdir（若为空目录直接高效删除）
      const resp = await this.sftp.rmdir(target, { deadline: budget.deadline });
      const type = resp[0];

      if (type === SSH_FXP_STATUS) {
        const status = this.sftp.parseStatusResponse(resp);
        if (status.code === SSH_FX_OK) {
          this.sendJSON({ type: 'sftp_rmdir_result', path, success: true });
          return;
        }

        // Generic Failure may mean non-empty, but is not proof of ENOTEMPTY.
        // Never use message text to turn an explicit permission failure into recursion.
        if (status.code === SSH_FX_FAILURE) {
          if (this.debugEnabled) {
            this.sendDebug(`[SFTP] rmdir failed with Failure, attempting recursive deletion for: ${path}`);
          }
          await this.rmdirRecursive(target, budget);
          this.sendJSON({ type: 'sftp_rmdir_result', path, success: true });
          return;
        }

        this.sendError('rmdir', status.message);
        return;
      }

      this.sendJSON({ type: 'sftp_rmdir_result', path, success: true });
    } catch (e) {
      this.sendError('rmdir', '删除目录失败: ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  // Format a directory entry for the frontend
  private formatEntry(entry: SFTPFileEntry): any {
    const type =
      entry.attrs.permissions === undefined
        ? 'file'
        : getFileTypeFromPermissions(entry.attrs.permissions);

    return {
      name: entry.filename,
      type,
      size: entry.attrs.size || 0,
      sizeFormatted: formatFileSize(entry.attrs.size || 0),
      permissions:
        entry.attrs.permissions === undefined
          ? '---------'
          : formatPermissions(entry.attrs.permissions),
      permissionsRaw: entry.attrs.permissions || 0,
      modifiedTime: entry.attrs.mtime || 0,
      isDir: type === 'dir',
      isLink: type === 'link',
    };
  }

  private formatAttrs(attrs: SFTPFileAttributes): any {
    const type =
      attrs.permissions === undefined ? 'file' : getFileTypeFromPermissions(attrs.permissions);

    return {
      type,
      size: attrs.size || 0,
      sizeFormatted: formatFileSize(attrs.size || 0),
      permissions:
        attrs.permissions === undefined ? '---------' : formatPermissions(attrs.permissions),
      modifiedTime: attrs.mtime || 0,
    };
  }
}
