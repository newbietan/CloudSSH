/**
 * SFTP 在线编辑会话协调器（issue #116 / #117）。
 *
 * 负责在线编辑全生命周期：
 * - 读取流控制与二进制互斥
 * - 编码识别（UTF-8 可写 / GB18030 只读）与回退下载决策
 * - CodeMirror 实例挂载与视图销毁
 * - 保存前 mtime + size 远端 stat 冲突比对
 * - 通过既有上传队列覆盖写回
 */
import { openRemoteEditor, type RemoteEditorHandle } from './code-editor';
import {
  decodeEditorContent,
  encodeEditorContent,
  EDITOR_MAX_FILE_SIZE,
  isEditorSizeAllowed,
  type SupportedEncoding,
} from './editor-content';
import { formatSize } from './sftp-helpers';
import { Deferred } from './sftp-transfer';
import { t } from './i18n';
import { confirmAction, notify } from './ui-feedback';

const EDIT_READ_TIMEOUT_MS = 30000;
const STAT_TIMEOUT_MS = 15000;

export type EditReadErrorCode = 'binary' | 'too_large';

export function shouldFallbackToDownload(
  editErrorCode: EditReadErrorCode | undefined,
  decodeReason: 'binary' | 'encoding' | null
): boolean {
  return decodeReason !== null || editErrorCode !== undefined;
}

export interface EditorReadResult {
  ok: boolean;
  path: string;
  bytes: Uint8Array;
  mtime: number;
  size: number;
  errorMessage?: string;
  errorCode?: EditReadErrorCode;
}

export interface RemoteStatResult {
  ok: boolean;
  mtime: number;
  size: number;
}

export interface ActiveEditorSession {
  path: string;
  filename: string;
  encoding: SupportedEncoding;
  bom: boolean;
  eol: '\n' | '\r\n';
  mtime: number;
  size: number;
  handle: RemoteEditorHandle;
}

export interface SFTPEditorContext {
  isSftpReady: () => boolean;
  isVisible: () => boolean;
  sendJSON: (data: Record<string, unknown>) => void;
  enqueueUploadTask: (
    file: File,
    targetPath: string,
    options: { overwriteFirst: boolean; reportError: boolean }
  ) => Promise<boolean>;
  queueDownloadFile: (path: string, filename: string) => void;
  refresh: () => void;
  setStatus: (status: string) => void;
  setIdleStatus: (status: string) => void;
  getItemsStatus: () => string;
  isLocal: () => boolean;
}

export class SFTPEditorCoordinator {
  private activeEditor: ActiveEditorSession | null = null;
  private requestSequence = 0;
  private connectionGeneration = 0;
  private editRead: {
    requestId: string;
    path: string;
    waiter: Deferred<EditorReadResult>;
    timeout: ReturnType<typeof setTimeout> | null;
  } | null = null;
  private editStream: {
    requestId: unknown;
    bytes: Uint8Array | null;
    offset: number;
    mtime: number;
  } | null = null;
  // 旧版本地组件不回显编辑 ID，但按请求顺序返回一个 done 或 error。
  private expiredLocalReads = 0;
  private statWaiter: {
    requestId: string;
    path: string;
    waiter: Deferred<RemoteStatResult>;
    timeout: ReturnType<typeof setTimeout>;
  } | null = null;

  constructor(private readonly ctx: SFTPEditorContext) {}

  hasActiveEditor(): boolean {
    return this.activeEditor !== null;
  }

  getActiveEditor(): ActiveEditorSession | null {
    return this.activeEditor;
  }

  private matchesRead(requestId: unknown): boolean {
    if (!this.editRead) return false;
    if (requestId === undefined && this.ctx.isLocal()) return this.expiredLocalReads === 0;
    return requestId === this.editRead.requestId;
  }

  handleBinaryData(data: Uint8Array): boolean {
    const stream = this.editStream;
    if (!stream) return false;
    // 二进制帧没有 ID。只在 start 与终态之间接收，过期流也要排空，不能混入下载。
    if (stream.bytes) {
      if (stream.offset + data.length > stream.bytes.length) {
        stream.bytes = null;
      } else {
        stream.bytes.set(data, stream.offset);
        stream.offset += data.length;
      }
    }
    return true;
  }

  onEditStart(path: string, size: number, mtime: number, requestId: unknown): void {
    const valid = this.matchesRead(requestId) && this.editRead?.path === path &&
      Number.isSafeInteger(size) && isEditorSizeAllowed(size) && Number.isFinite(mtime);
    this.editStream = { requestId, bytes: valid ? new Uint8Array(size) : null, offset: 0, mtime };
  }

  private finishStream(requestId: unknown): boolean {
    if (this.editStream?.requestId === requestId) this.editStream = null;
    if (this.matchesRead(requestId)) return true;
    if (this.expiredLocalReads > 0) this.expiredLocalReads--;
    return false;
  }

  onEditDone(path: string, size: number, mtime: number, requestId: unknown): void {
    const stream = this.editStream;
    if (!this.finishStream(requestId)) return;
    if (!stream?.bytes || stream.requestId !== requestId || this.editRead?.path !== path ||
        stream.mtime !== mtime || stream.bytes.length !== size || stream.offset !== size) {
      this.rejectEditRead(t('sftp.invalidResponse'));
      return;
    }
    this.resolveEditRead({ ok: true, path, bytes: stream.bytes, mtime, size });
  }

  onEditError(message: string, code: EditReadErrorCode | undefined, requestId: unknown): void {
    if (this.finishStream(requestId)) this.rejectEditRead(message, code);
  }

  handleStatMessage(msg: Record<string, unknown>): boolean {
    const pending = this.statWaiter;
    if (!pending || msg.requestId !== pending.requestId) return false;
    if (msg.type === 'sftp_error' && msg.operation === 'stat') {
      this.resolveStatWaiter(null);
      return true;
    }
    if (msg.type !== 'sftp_stat_result') return false;
    if (msg.path === pending.path) this.resolveStatWaiter(msg.attrs);
    return true;
  }

  async openEditorForFile(
    path: string,
    filename: string,
    knownSize: number,
    options: { fallbackToDownload?: boolean } = {}
  ): Promise<void> {
    const fallbackToDownload = options.fallbackToDownload === true;
    if (this.activeEditor) {
      this.activeEditor.handle.focus();
      notify(t('sftp.editorAlreadyOpen'), { variant: 'warning' });
      return;
    }
    if (this.editRead) {
      notify(t('sftp.editorLoadingOther'), { variant: 'info' });
      return;
    }
    if (!isEditorSizeAllowed(knownSize)) {
      if (fallbackToDownload) {
        this.ctx.queueDownloadFile(path, filename);
        return;
      }
      notify(
        t('sftp.editorTooLarge', {
          name: filename,
          size: formatSize(knownSize),
          max: formatSize(EDITOR_MAX_FILE_SIZE),
        }),
        { variant: 'danger' }
      );
      return;
    }

    const requestId = `edit-${++this.requestSequence}`;
    const waiter = new Deferred<EditorReadResult>();
    const timeout = setTimeout(() => {
      if (this.editRead?.waiter !== waiter) return;
      if (this.ctx.isLocal()) this.expiredLocalReads++;
      this.rejectEditRead(t('sftp.editorLoadTimeout'));
    }, EDIT_READ_TIMEOUT_MS);
    this.editRead = { requestId, path, waiter, timeout };
    this.ctx.setStatus(t('sftp.editorLoading', { name: filename }));

    try {
      this.ctx.sendJSON({ type: 'sftp_edit_read', path, requestId });
      const result = await waiter.promise;
      if (this.editRead?.waiter !== waiter || !this.ctx.isVisible() || !this.ctx.isSftpReady()) return;

      if (!result.ok) {
        if (result.errorMessage) {
          if (fallbackToDownload && shouldFallbackToDownload(result.errorCode, null)) {
            this.ctx.queueDownloadFile(path, filename);
            return;
          }
          notify(result.errorMessage, { variant: 'danger' });
        }
        return;
      }

      const decoded = decodeEditorContent(result.bytes);
      if (!decoded.ok) {
        if (fallbackToDownload && shouldFallbackToDownload(undefined, decoded.reason)) {
          this.ctx.queueDownloadFile(path, filename);
          return;
        }
        notify(
          decoded.reason === 'binary'
            ? t('sftp.editorBinary')
            : t('sftp.editorEncodingUnsupported'),
          { variant: 'warning' }
        );
        return;
      }

      const readOnly = decoded.content.encoding !== 'utf-8';
      const encodingLabel =
        decoded.content.encoding === 'gb18030'
          ? t('sftp.editorEncodingGb18030')
          : t('sftp.editorEncodingUtf8');
      const handle = openRemoteEditor({
        filename,
        path,
        content: decoded.content,
        readOnly,
        notice: readOnly ? t('sftp.editorReadOnlyNotice', { encoding: encodingLabel }) : undefined,
        onSave: () => this.saveActiveEditor(),
        onClose: () => {
          if (this.activeEditor?.handle !== handle) return;
          this.activeEditor = null;
          if (this.ctx.isVisible() && this.ctx.isSftpReady()) {
            this.ctx.refresh();
          }
        },
      });

      this.activeEditor = {
        path,
        filename,
        encoding: decoded.content.encoding,
        bom: decoded.content.bom,
        eol: decoded.content.eol,
        mtime: result.mtime,
        size: result.size,
        handle,
      };
    } catch (e) {
      notify(
        t('sftp.editorLoadFailed', { message: e instanceof Error ? e.message : String(e) }),
        { variant: 'danger' }
      );
    } finally {
      clearTimeout(timeout);
      if (this.editRead?.waiter === waiter) {
        this.editRead = null;
        this.ctx.setIdleStatus(this.ctx.getItemsStatus());
      }
    }
  }

  async saveActiveEditor(): Promise<boolean> {
    const session = this.activeEditor;
    if (!session) return false;
    if (!this.ctx.isSftpReady()) {
      notify(t('sftp.editorSaveFailed', { message: t('sftp.disconnected') }), {
        variant: 'danger',
      });
      return false;
    }
    const generation = this.connectionGeneration;
    const current = () => this.activeEditor === session && generation === this.connectionGeneration &&
      this.ctx.isVisible() && this.ctx.isSftpReady();
    const notifyDisconnectedIfOpen = () => {
      if (this.activeEditor === session) {
        notify(t('sftp.editorSaveFailed', { message: t('sftp.disconnected') }), {
          variant: 'danger',
        });
      }
    };
    const content = session.handle.getContent();

    const remote = await this.statRemote(session.path);
    if (!current()) {
      notifyDisconnectedIfOpen();
      return false;
    }
    if (remote.ok) {
      if (remote.mtime !== session.mtime || remote.size !== session.size) {
        const overwrite = await confirmAction({
          title: t('sftp.editorRemoteChangedTitle'),
          message: t('sftp.editorRemoteChangedMessage', { name: session.filename }),
          confirmText: t('sftp.editorOverwrite'),
          cancelText: t('common.cancel'),
          variant: 'danger',
        });
        if (!overwrite) return false;
      }
    } else {
      const proceed = await confirmAction({
        title: t('sftp.editorUnverifiableTitle'),
        message: t('sftp.editorUnverifiableMessage', { name: session.filename }),
        confirmText: t('sftp.editorOverwrite'),
        cancelText: t('common.cancel'),
        variant: 'danger',
      });
      if (!proceed) return false;
    }

    if (!current()) {
      notifyDisconnectedIfOpen();
      return false;
    }
    const bytes = encodeEditorContent(content, { bom: session.bom, eol: session.eol });
    const file = new File([bytes], session.filename);
    const dirPath = session.path.slice(0, session.path.lastIndexOf('/')) || '/';
    let uploaded: boolean;
    try {
      uploaded = await this.ctx.enqueueUploadTask(file, dirPath, {
        overwriteFirst: true,
        reportError: false,
      });
    } catch (e) {
      if (!current()) {
        notifyDisconnectedIfOpen();
        return false;
      }
      notify(
        t('sftp.editorSaveFailed', { message: e instanceof Error ? e.message : String(e) }),
        { variant: 'danger' }
      );
      return false;
    }
    if (!current()) {
      notifyDisconnectedIfOpen();
      return false;
    }
    if (!uploaded) {
      notify(t('sftp.editorSaveFailed', { message: t('sftp.uploadCancelled') }), {
        variant: 'danger',
      });
      return false;
    }

    const after = await this.statRemote(session.path);
    if (this.activeEditor !== session) return false;
    if (current() && after.ok) {
      session.mtime = after.mtime;
      session.size = after.size;
    } else {
      session.mtime = -1;
      session.size = -1;
    }
    session.handle.markSaved(content);
    notify(t('sftp.editorSaved', { name: session.filename }), { variant: 'success' });
    return true;
  }

  statRemote(path: string): Promise<RemoteStatResult> {
    if (this.statWaiter) {
      return Promise.resolve({ ok: false, mtime: 0, size: 0 });
    }
    const requestId = `stat-${++this.requestSequence}`;
    const waiter = new Deferred<RemoteStatResult>();
    const timeout = setTimeout(() => {
      if (this.statWaiter?.waiter === waiter) this.resolveStatWaiter(null);
    }, STAT_TIMEOUT_MS);
    this.statWaiter = { requestId, path, waiter, timeout };
    this.ctx.sendJSON({ type: 'sftp_stat', path, requestId });
    return waiter.promise;
  }

  private resolveStatWaiter(attrs: unknown): void {
    const pending = this.statWaiter;
    if (!pending) return;
    this.statWaiter = null;
    clearTimeout(pending.timeout);
    const data = attrs as Record<string, unknown> | null;
    const mtime = data?.modifiedTime;
    const size = data?.size;
    if (typeof mtime === 'number' && Number.isFinite(mtime) &&
        typeof size === 'number' && Number.isSafeInteger(size) && size >= 0) {
      pending.waiter.resolve({ ok: true, mtime, size });
    } else {
      pending.waiter.resolve({ ok: false, mtime: 0, size: 0 });
    }
  }

  private resolveEditRead(result: EditorReadResult): void {
    const read = this.editRead;
    if (!read || read.timeout === null) return;
    clearTimeout(read.timeout);
    read.timeout = null;
    read.waiter.resolve(result);
  }

  private rejectEditRead(message: string, errorCode?: EditReadErrorCode): void {
    this.resolveEditRead({
      ok: false,
      path: this.editRead?.path ?? '',
      bytes: new Uint8Array(0),
      mtime: 0,
      size: 0,
      errorMessage: message,
      errorCode,
    });
  }

  cancelEditRead(): void {
    if (!this.editRead) return;
    if (this.editRead.timeout !== null && this.ctx.isLocal()) this.expiredLocalReads++;
    this.rejectEditRead('');
    this.editRead = null;
    if (this.editStream) this.editStream.bytes = null;
  }

  disconnect(): void {
    this.connectionGeneration++;
    this.cancelEditRead();
    this.expiredLocalReads = 0;
    this.editStream = null;
    this.resolveStatWaiter(null);
  }

  resetEditState(): void {
    this.disconnect();
    const session = this.activeEditor;
    this.activeEditor = null;
    session?.handle.close();
  }

  dispose(): void {
    this.resetEditState();
  }
}
