import { buildArchiveFilename, SFTP_ARCHIVE_POLICY } from '../../src/sftp-download-policy';
import { getSFTPUploadPolicy } from '../../src/sftp-upload-policy';
import type { SessionSocket } from './local-session';
import {
  type ActiveEditorSession,
  type EditReadErrorCode,
  SFTPEditorCoordinator,
  shouldFallbackToDownload,
} from './sftp-editor-session';
import { onLocaleChange, t, translateDocument } from './i18n';
import { captureSFTPDrop, type DropSource, planSFTPDrop, SFTPDropError } from './sftp-dropped-upload';
import {
  escapeHtml,
  formatSize,
  formatTimestamp,
  getFileIcon,
  parsePathBreadcrumbs,
  sortSFTPEntries,
  type SFTPSortField,
  type SFTPSortOptions,
} from './sftp-helpers';
import { updateSelection } from './sftp-selection';
import { Deferred, UploadWaiter } from './sftp-transfer';
import { SFTPLinkResolver } from './sftp-link-resolver';
import { attachDrawerSwipeToClose } from './drawer-swipe';
import {
  confirmDeleteItems,
  promptMkdirName,
  promptNewFileName,
  promptRename,
} from './sftp-dialogs';
import { confirmAction, notify } from './ui-feedback';
import { StreamingSHA256 } from './sha256-stream';

export interface SFTPFileEntry {
  name: string;
  type: 'dir' | 'link' | 'file';
  size: number;
  sizeFormatted: string;
  permissions: string;
  permissionsRaw: number;
  modifiedTime: number;
  isDir: boolean;
  isLink: boolean;
}

export type GetSFTPWebSocketUrlFn = () => string | (() => SessionSocket) | null;

const DOWNLOAD_URL_REVOKE_DELAY_MS = 1000;
const SFTP_HEARTBEAT_INTERVAL_MS = 30000;
const DROP_STEP_TIMEOUT_MS = 45_000;

type DropStepResult = 'ok' | 'conflict' | 'failed' | 'timeout' | 'aborted';
type DropBatch = {
  controller: AbortController;
  target: string;
  navigation: number;
  running: boolean;
  inFile: boolean;
};
type DropStep = {
  id: string;
  operation: 'mkdir' | 'upload';
  path?: string;
  finish: (result: DropStepResult) => void;
};

export { shouldFallbackToDownload, type EditReadErrorCode };

export function formatSFTPErrorMessage(message: string): string {
  if (message.includes('Failure')) {
    return t('sftp.error.failureHint');
  }
  return message;
}

export class SFTPPanel {
  private container: HTMLElement;
  private currentPath: string = '/';
  private navigationGeneration = 0;
  private listReady = false;
  private pendingLists = 0;
  private droppedUpload: DropBatch | null = null;
  private dropStep: DropStep | null = null;
  private entries: SFTPFileEntry[] = [];
  private renderedEntries: SFTPFileEntry[] = [];
  private sortOptions: SFTPSortOptions = { field: 'name', direction: 'asc' };
  private selectedEntries: Map<string, SFTPFileEntry> = new Map();
  private entryRows = new Map<string, HTMLElement>();
  private highlightedNames = new Set<string>();
  private selectionAnchorIndex: number | null = null;
  private multiSelect = false;
  private leaveConfirmationPending = false;
  private readonly mobileLayout = window.matchMedia('(max-width: 767px), (max-width: 1180px) and (pointer: coarse)');
  private readonly layoutChanged = () => { if (!this.mobileLayout.matches) this.setMultiSelect(false); };
  private pendingDeleteCount = 0;
  private getWebSocketUrl: GetSFTPWebSocketUrlFn;
  private ws: SessionSocket | null = null;
  private connectingPromise: Promise<void> | null = null;
  private sftpWsRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSends: (string | ArrayBuffer | Uint8Array)[] = [];
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private visible: boolean = false;
  private initializing: boolean = false;
  private sftpReady: boolean = false;
  private downloadChunks: Uint8Array[] = [];
  private downloadFilename: string = '';
  private downloadIsArchive: boolean = false;
  private downloadResolveGeneration: number = 0;
  private uploadCancelRequested: boolean = false;
  private uploadCancelConfirmed: boolean = false;
  private uploadCancelWaiter: Deferred<void> | null = null;
  private uploadWaiter = new UploadWaiter();
  private uploadQueueTail: Promise<void> = Promise.resolve();
  private uploadQueuePending: number = 0;
  private uploadQueuedFiles: number = 0;
  private uploadActive: boolean = false;
  private isTunnel: boolean = false;
  private uploadQueueGeneration: number = 0;
  private downloadWaiter: Deferred<void> | null = null;
  private downloadQueueTail: Promise<void> = Promise.resolve();
  private downloadQueuePending: number = 0;
  private downloadQueuedFiles: number = 0;
  private downloadActive: boolean = false;
  private downloadCancelRequested: boolean = false;
  private downloadQueueGeneration: number = 0;
  private readonly editorCoordinator: SFTPEditorCoordinator;
  private readonly linkResolver = new SFTPLinkResolver(
    (message) => this.sendJSON(message),
    (reason) =>
      this.showError(t(reason === 'timeout' ? 'sftp.linkResolveTimeout' : 'sftp.linkResolveFailed'))
  );

  get activeEditor(): ActiveEditorSession | null {
    return this.editorCoordinator.getActiveEditor();
  }
  private localeCleanup: (() => void) | null = null;
  private contextMenu: HTMLElement | null = null;
  private contextMenuEvents: AbortController | null = null;
  private progressTitle = '';
  private downloadStartedAt = 0;
  private readonly keydownHandler = (e: KeyboardEvent): void => {
    if (!this.visible || document.querySelector('dialog[open]')) return;
    const target = e.target as HTMLElement | null;
    const isEditable = target?.matches('input:not([type="checkbox"]), textarea, select, [contenteditable="true"]');
    if ((e.ctrlKey || e.metaKey) && e.key.toLocaleLowerCase() === 'a' && !isEditable) {
      e.preventDefault();
      this.selectAllEntries();
    } else if (e.key === 'Escape' && this.selectedEntries.size > 0) {
      e.preventDefault();
      this.clearSelection();
    } else if (e.key === 'Escape' && this.multiSelect) {
      e.preventDefault();
      this.setMultiSelect(false);
    } else if (e.key === 'Escape') {
      this.requestHide();
    }
  };

  constructor(
    getWebSocketUrl: GetSFTPWebSocketUrlFn,
    private readonly recordTransfer?: (bytes: number, ms: number, direction: 'upload' | 'download') => void
  ) {
    this.getWebSocketUrl = getWebSocketUrl;
    this.container = this.createPanel();
    document.body.appendChild(this.container);
    attachDrawerSwipeToClose(this.container, {
      headerSelector: '.sftp-panel-header',
      onClose: () => this.requestHide(),
    });

    this.editorCoordinator = new SFTPEditorCoordinator({
      isSftpReady: () => this.sftpReady,
      isVisible: () => this.visible,
      sendJSON: (data) => this.sendJSON(data),
      // 编辑器保存路径显式声明 options.overwriteFirst: true（由 SFTPEditorCoordinator 执行）
      enqueueUploadTask: (file, path, opts) => this.enqueueUploadTask(file, path, opts),
      queueDownloadFile: (path, filename) => this.queueDownloadFile(path, filename),
      refresh: () => this.refresh(),
      setStatus: (s) => this.setStatus(s),
      setIdleStatus: (s) => this.setIdleStatus(s),
      getItemsStatus: () => this.getItemsStatus(),
      showError: (msg) => this.showError(msg),
    });

    this.localeCleanup = onLocaleChange(() => {
      translateDocument(this.container);
      this.hideContextMenu();
    });
    this.bindEntryEvents();
    this.bindKeyboard();
    this.mobileLayout.addEventListener('change', this.layoutChanged);
  }

  private createPanel(): HTMLElement {
    const panel = document.createElement('div');
    panel.setAttribute('data-sftp-panel', '');
    panel.className =
      'fixed top-0 right-0 h-full z-[90] flex transition-transform duration-300 ease-in-out';
    panel.style.transform = 'translateX(100%)';

    panel.innerHTML = `
      <div class="flex flex-col w-full h-full bg-surface border-l border-outline-variant text-on-surface">
        <!-- Header -->
        <div class="sftp-panel-header flex items-center justify-between px-4 h-12 border-b border-outline-variant bg-elevated shrink-0">
          <div class="flex items-center gap-2">
            <span class="material-symbols-outlined text-primary-container" style="font-size: 18px; font-variation-settings: 'FILL' 1;">folder_open</span>
            <span class="text-xs font-bold tracking-[0.1em] text-primary-container" data-i18n="sftp.title">SFTP 文件管理器</span>
          </div>
          <button data-sftp-close-btn class="panel-close-btn" data-i18n-title="sftp.close" title="关闭 SFTP 面板">
            <span class="material-symbols-outlined">close</span>
          </button>
        </div>

        <!-- Toolbar -->
        <div class="sftp-panel-toolbar flex items-center gap-2 px-3 py-2 border-b border-outline-variant bg-surface shrink-0">
          <button data-sftp-back-btn class="p-1 hover:bg-surface-variant rounded transition-colors cursor-pointer shrink-0" data-i18n-title="sftp.back" title="返回上一级">
            <span class="material-symbols-outlined" style="font-size: 18px;">arrow_back</span>
          </button>
          <button data-sftp-home-btn class="p-1 hover:bg-surface-variant rounded transition-colors cursor-pointer shrink-0" data-i18n-title="sftp.home" title="主目录">
            <span class="material-symbols-outlined" style="font-size: 18px;">home</span>
          </button>
          <button data-sftp-refresh-btn class="p-1 hover:bg-surface-variant rounded transition-colors cursor-pointer shrink-0" data-i18n-title="sftp.refresh" title="刷新">
            <span class="material-symbols-outlined" style="font-size: 18px;">refresh</span>
          </button>
          <div data-sftp-path-bar class="flex-1 relative flex items-center min-w-0 h-[28px] rounded border border-outline-variant bg-surface-variant/20 focus-within:border-primary-container overflow-hidden">
            <div data-sftp-breadcrumbs class="flex items-center gap-0.5 px-2 text-[12px] overflow-x-auto no-scrollbar w-full h-full select-none cursor-text"></div>
            <input data-sftp-path-input class="hidden w-full h-full bg-transparent px-2 text-[12px] font-code outline-none terminal-input border-0" type="text" value="/" />
          </div>
          <button data-sftp-go-btn class="p-1 hover:bg-surface-variant rounded transition-colors cursor-pointer text-primary-container shrink-0" data-i18n-title="sftp.go" title="前往">
            <span class="material-symbols-outlined" style="font-size: 18px;">arrow_forward</span>
          </button>
        </div>

        <!-- Actions Bar -->
        <div class="sftp-panel-actions flex items-center gap-1 px-3 py-1 border-b border-outline-variant bg-surface shrink-0 overflow-hidden">
          <div class="sftp-touch-actions mobile-only">
            <button data-sftp-open-btn type="button" disabled data-i18n="sftp.contextOpen">Open</button>
            <button data-sftp-multi-btn type="button" aria-pressed="false" data-i18n="sftp.multiSelect">Select</button>
          </div>
          <div class="sftp-actions-scroll flex min-w-0 flex-1 items-center gap-1 overflow-x-auto no-scrollbar p-0.5">
            <button data-sftp-upload-btn class="flex items-center gap-1 px-2 py-1 text-[11px] font-bold tracking-wider hover:bg-surface-variant rounded transition-colors cursor-pointer text-primary-container" data-i18n-title="sftp.upload" title="上传文件">
              <span class="material-symbols-outlined" style="font-size: 14px;">upload_file</span>
              <span data-i18n="sftp.uploadAction">上传文件</span>
            </button>
            <button data-sftp-new-file-btn class="flex items-center gap-1 px-2 py-1 text-[11px] font-bold tracking-wider hover:bg-surface-variant rounded transition-colors cursor-pointer text-primary-container" data-i18n-title="sftp.newFile" title="新建文件">
              <span class="material-symbols-outlined" style="font-size: 14px;">note_add</span>
              <span data-i18n="sftp.newFileAction">新建文件</span>
            </button>
            <button data-sftp-mkdir-btn class="flex items-center gap-1 px-2 py-1 text-[11px] font-bold tracking-wider hover:bg-surface-variant rounded transition-colors cursor-pointer text-secondary-container" data-i18n-title="sftp.newFolder" title="新建文件夹">
              <span class="material-symbols-outlined" style="font-size: 14px;">create_new_folder</span>
              <span data-i18n="sftp.mkdirAction">新建文件夹</span>
            </button>
            <button data-sftp-download-btn class="flex items-center gap-1 px-2 py-1 text-[11px] font-bold tracking-wider hover:bg-surface-variant rounded transition-colors cursor-pointer text-on-surface-variant disabled:opacity-30" data-i18n-title="sftp.download" title="下载" disabled>
              <span class="material-symbols-outlined" style="font-size: 14px;">download</span>
              <span data-i18n="sftp.downloadAction">下载</span>
            </button>
            <button data-sftp-edit-btn class="flex items-center gap-1 px-2 py-1 text-[11px] font-bold tracking-wider hover:bg-surface-variant rounded transition-colors cursor-pointer text-on-surface-variant disabled:opacity-30" data-i18n-title="sftp.edit" title="在线编辑" disabled>
              <span class="material-symbols-outlined" style="font-size: 14px;">edit_note</span>
              <span data-i18n="sftp.editAction">编辑</span>
            </button>
            <button data-sftp-delete-btn class="flex items-center gap-1 px-2 py-1 text-[11px] font-bold tracking-wider hover:bg-error-container rounded transition-colors cursor-pointer text-error disabled:opacity-30" data-i18n-title="common.delete" title="删除" disabled>
              <span class="material-symbols-outlined" style="font-size: 14px;">delete</span>
              <span data-i18n="sftp.deleteAction">删除</span>
            </button>
            <button data-sftp-rename-btn class="flex items-center gap-1 px-2 py-1 text-[11px] font-bold tracking-wider hover:bg-surface-variant rounded transition-colors cursor-pointer text-on-surface-variant disabled:opacity-30" data-i18n-title="sftp.rename" title="重命名" disabled>
              <span class="material-symbols-outlined" style="font-size: 14px;">drive_file_rename_outline</span>
              <span data-i18n="sftp.renameAction">重命名</span>
            </button>
          </div>
          <input type="file" data-sftp-file-input class="hidden" multiple />
        </div>

        <!-- Progress Bar -->
        <div data-sftp-progress-container class="hidden px-3 py-1.5 border-b border-outline-variant bg-surface shrink-0">
          <div class="flex items-center justify-between text-[11px] mb-1">
            <span data-sftp-progress-text class="text-on-surface-variant truncate"></span>
            <div class="flex items-center gap-2 shrink-0">
              <span data-sftp-progress-percent class="text-primary-container font-bold"></span>
              <button data-sftp-transfer-cancel-btn class="text-error hover:opacity-80 cursor-pointer flex items-center justify-center" data-i18n-title="sftp.cancelTransfer" title="取消传输">
                <span class="material-symbols-outlined" style="font-size: 14px;">close</span>
              </button>
            </div>
          </div>
          <div class="w-full h-1.5 bg-surface-variant rounded-full overflow-hidden">
            <div data-sftp-progress-bar class="h-full bg-primary-container rounded-full transition-all duration-200" style="width: 0%"></div>
          </div>
        </div>

        <!-- Table Header (Sortable) -->
        <div data-sftp-table-header class="flex items-center gap-2 px-3 py-1.5 border-b border-outline-variant bg-surface-variant/20 text-[11px] font-medium text-on-surface-variant select-none shrink-0">
          <button data-sftp-sort-name type="button" class="flex-1 flex items-center gap-1 hover:text-primary-container cursor-pointer transition-colors text-left" data-i18n-title="sftp.sortByName" title="按名称排序">
            <span data-i18n="sftp.name">名称</span>
            <span class="sftp-sort-icon material-symbols-outlined text-[14px]">arrow_upward</span>
          </button>
          <button data-sftp-sort-size type="button" class="w-16 flex items-center justify-end gap-1 hover:text-primary-container cursor-pointer transition-colors text-right shrink-0" data-i18n-title="sftp.sortBySize" title="按大小排序">
            <span data-i18n="sftp.size">大小</span>
            <span class="sftp-sort-icon material-symbols-outlined text-[14px] hidden"></span>
          </button>
          <span class="w-20 text-right shrink-0 hidden md:block" data-i18n="sftp.permissions">权限</span>
          <button data-sftp-sort-mtime type="button" class="w-24 flex items-center justify-end gap-1 hover:text-primary-container cursor-pointer transition-colors text-right shrink-0 hidden lg:flex" data-i18n-title="sftp.sortByModified" title="按修改时间排序">
            <span data-i18n="sftp.modified">修改时间</span>
            <span class="sftp-sort-icon material-symbols-outlined text-[14px] hidden"></span>
          </button>
        </div>

        <!-- File List -->
        <div data-sftp-file-list class="flex-1 overflow-y-auto custom-scrollbar">
          <!-- Loading -->
          <div data-sftp-loading class="hidden flex-col gap-2 px-3 py-3" aria-hidden="true">
            <div class="flex items-center gap-2 py-0.5">
              <div class="skeleton-line shrink-0" style="width: 16px; height: 16px"></div>
              <div class="skeleton-line" style="width: 55%"></div>
            </div>
            <div class="flex items-center gap-2 py-0.5">
              <div class="skeleton-line shrink-0" style="width: 16px; height: 16px"></div>
              <div class="skeleton-line" style="width: 72%"></div>
            </div>
            <div class="flex items-center gap-2 py-0.5">
              <div class="skeleton-line shrink-0" style="width: 16px; height: 16px"></div>
              <div class="skeleton-line" style="width: 44%"></div>
            </div>
            <div class="flex items-center gap-2 py-0.5">
              <div class="skeleton-line shrink-0" style="width: 16px; height: 16px"></div>
              <div class="skeleton-line" style="width: 63%"></div>
            </div>
            <div class="flex items-center gap-2 py-0.5">
              <div class="skeleton-line shrink-0" style="width: 16px; height: 16px"></div>
              <div class="skeleton-line" style="width: 38%"></div>
            </div>
            <div class="flex items-center gap-2 py-0.5">
              <div class="skeleton-line shrink-0" style="width: 16px; height: 16px"></div>
              <div class="skeleton-line" style="width: 58%"></div>
            </div>
          </div>
          <!-- Empty state -->
          <div data-sftp-empty class="hidden flex-col items-center justify-center py-12 text-on-surface-variant">
            <div class="empty-state-badge mb-3" style="width: 60px; height: 60px" aria-hidden="true">
              <span class="material-symbols-outlined" style="font-size: 28px; font-variation-settings: 'FILL' 0;">folder_off</span>
            </div>
            <span class="text-xs tracking-wider" data-i18n="sftp.empty">此目录为空</span>
            <span class="text-[10px] text-dim mt-1.5 tracking-wider" data-i18n="sftp.emptyHint">拖拽文件到此面板即可上传</span>
          </div>
          <!-- Error state -->
          <div data-sftp-error class="hidden flex flex-col items-center justify-center py-8 px-4 text-error">
            <span class="material-symbols-outlined mb-2" style="font-size: 28px;">error</span>
            <span data-sftp-error-text class="text-xs text-center"></span>
          </div>
          <!-- Truncated warning -->
          <div data-sftp-truncated-warning class="hidden flex items-center justify-center py-2 px-3 bg-tertiary-container text-on-tertiary-container text-xs mb-2 rounded mx-2 mt-2">
            <span class="material-symbols-outlined mr-2" style="font-size: 16px;">warning</span>
            <span data-i18n="sftp.truncated">该目录文件过多，为保证性能，仅显示前 2000 项。</span>
          </div>
          <!-- Entries will be rendered here -->
          <div data-sftp-selection-tools class="sftp-selection-tools hidden">
            <button data-sftp-select-all-btn type="button" data-i18n="sftp.selectAll">Select all</button>
            <button data-sftp-clear-selection-btn type="button" data-i18n="sftp.clearSelection">Clear selection</button>
          </div>
          <div data-sftp-entries role="listbox" aria-multiselectable="true"></div>
        </div>

        <!-- Status Bar -->
        <div class="flex items-center justify-between px-3 py-1.5 border-t border-outline-variant bg-elevated text-[10px] text-on-surface-variant shrink-0">
          <span data-sftp-status-text data-i18n="sftp.ready">就绪</span>
          <span data-sftp-item-count></span>
        </div>
      </div>
    `;

    translateDocument(panel);

    return panel;
  }

  /** One listener set per panel; refreshed/sorted rows use the current rendered index. */
  private bindEntryEvents(): void {
    const entriesContainer = this.container.querySelector<HTMLElement>('[data-sftp-entries]')!;
    const entryIndex = (event: Event): number | null => {
      let target = event.target;
      if (target instanceof Node && !(target instanceof Element)) target = target.parentElement;
      if (!(target instanceof Element)) return null;
      const row = target.closest<HTMLElement>('.sftp-entry');
      if (!row || row.parentElement !== entriesContainer) return null;
      const index = Number(row.dataset.idx);
      return Number.isInteger(index) && index >= 0 && index < this.renderedEntries.length
        ? index
        : null;
    };
    // Native text selection starts on mousedown, before the delegated click selects the rows.
    entriesContainer.addEventListener('mousedown', (event) => {
      if (event.button !== 0 || !event.shiftKey || entryIndex(event) === null) return;
      const target = event.target;
      if (target instanceof Element && target.closest('input, button, [contenteditable]')) return;
      event.preventDefault();
    });
    entriesContainer.addEventListener('click', (event) => {
      const index = entryIndex(event);
      if (index === null) return;
      this.selectEntry(index, {
        additive: this.multiSelect || event.ctrlKey || event.metaKey,
        range: event.shiftKey,
      });
    });
    entriesContainer.addEventListener('dblclick', (event) => {
      if (this.multiSelect) return;
      const index = entryIndex(event);
      if (index !== null) void this.openEntry(this.renderedEntries[index]);
    });
    entriesContainer.addEventListener('contextmenu', (event) => {
      const index = entryIndex(event);
      if (index === null) return;
      event.preventDefault();
      if (this.multiSelect) return;
      const entry = this.renderedEntries[index];
      if (!this.selectedEntries.has(entry.name)) {
        this.selectEntry(index, { additive: false, range: false });
      }
      this.showContextMenu(event.clientX, event.clientY, entry);
    });
    entriesContainer.addEventListener('keydown', (event) => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      const index = entryIndex(event);
      if (index === null || this.multiSelect) return;
      const entry = this.renderedEntries[index];
      const row = this.entryRows.get(entry.name);
      if (!row) return;
      event.preventDefault();
      if (!this.selectedEntries.has(entry.name)) {
        this.selectEntry(index, { additive: false, range: false });
      }
      const bounds = row.getBoundingClientRect();
      this.showContextMenu(bounds.left, bounds.bottom, entry);
    });
  }

  private bindKeyboard(): void {
    document.addEventListener('keydown', this.keydownHandler);
  }

  bindEvents(): void {
    const closeBtn = this.container.querySelector('[data-sftp-close-btn]')!;
    const backBtn = this.container.querySelector('[data-sftp-back-btn]')!;
    const homeBtn = this.container.querySelector('[data-sftp-home-btn]')!;
    const refreshBtn = this.container.querySelector('[data-sftp-refresh-btn]')!;
    const goBtn = this.container.querySelector('[data-sftp-go-btn]')!;
    const uploadBtn = this.container.querySelector('[data-sftp-upload-btn]')!;
    const newFileBtn = this.container.querySelector('[data-sftp-new-file-btn]')!;
    const mkdirBtn = this.container.querySelector('[data-sftp-mkdir-btn]')!;
    const downloadBtn = this.container.querySelector('[data-sftp-download-btn]')!;
    const editBtn = this.container.querySelector('[data-sftp-edit-btn]')!;
    const deleteBtn = this.container.querySelector('[data-sftp-delete-btn]')!;
    const renameBtn = this.container.querySelector('[data-sftp-rename-btn]')!;
    const cancelTransferBtn = this.container.querySelector('[data-sftp-transfer-cancel-btn]')!;
    const fileInput = this.container.querySelector('[data-sftp-file-input]') as HTMLInputElement;
    const pathInput = this.container.querySelector('[data-sftp-path-input]') as HTMLInputElement;
    const pathBar = this.container.querySelector('[data-sftp-path-bar]');

    closeBtn.addEventListener('click', () => this.requestHide());
    this.container.querySelector('[data-sftp-multi-btn]')?.addEventListener('click', () => this.setMultiSelect(!this.multiSelect));
    this.container.querySelector('[data-sftp-select-all-btn]')?.addEventListener('click', () => this.selectAllEntries());
    this.container.querySelector('[data-sftp-clear-selection-btn]')?.addEventListener('click', () => this.clearSelection());
    this.container.querySelector('[data-sftp-open-btn]')?.addEventListener('click', () => {
      const selected = [...this.selectedEntries.values()];
      if (selected.length === 1) void this.openEntry(selected[0]);
    });
    backBtn.addEventListener('click', () => this.goBack());
    homeBtn.addEventListener('click', () => this.navigate('~'));
    refreshBtn.addEventListener('click', () => this.refresh());
    goBtn.addEventListener('click', () => {
      this.navigate(pathInput.value);
      this.showBreadcrumbs();
    });
    pathBar?.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.sftp-crumb-item')) return;
      this.showPathInput();
    });
    pathInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        this.navigate(pathInput.value);
        this.showBreadcrumbs();
      } else if (e.key === 'Escape') {
        this.showBreadcrumbs();
      }
    });
    pathInput.addEventListener('blur', () => {
      this.showBreadcrumbs();
    });

    uploadBtn.addEventListener('click', () => fileInput.click());
    newFileBtn.addEventListener('click', () => this.showNewFileDialog());
    mkdirBtn.addEventListener('click', () => this.showMkdirDialog());
    downloadBtn.addEventListener('click', () => this.downloadSelected());
    editBtn.addEventListener('click', () => this.editSelected());
    deleteBtn.addEventListener('click', () => this.deleteSelected());
    renameBtn.addEventListener('click', () => this.showRenameDialog());
    cancelTransferBtn.addEventListener('click', () => this.cancelCurrentTransfer());

    const sortNameBtn = this.container.querySelector('[data-sftp-sort-name]');
    const sortSizeBtn = this.container.querySelector('[data-sftp-sort-size]');
    const sortMtimeBtn = this.container.querySelector('[data-sftp-sort-mtime]');
    sortNameBtn?.addEventListener('click', () => this.toggleSort('name'));
    sortSizeBtn?.addEventListener('click', () => this.toggleSort('size'));
    sortMtimeBtn?.addEventListener('click', () => this.toggleSort('mtime'));

    this.renderBreadcrumbs(this.currentPath);

    fileInput.addEventListener('change', (e) => {
      const files = (e.target as HTMLInputElement).files;
      if (files && files.length > 0) {
        this.queueUploadFiles(Array.from(files));
      }
      fileInput.value = '';
    });

    // Drag-and-drop on the file list
    const fileList = this.container.querySelector('[data-sftp-file-list]')!;
    fileList.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      fileList.classList.add('bg-surface-variant');
    });
    fileList.addEventListener('dragleave', (e) => {
      e.preventDefault();
      fileList.classList.remove('bg-surface-variant');
    });
    fileList.addEventListener('drop', (e: Event) => {
      const de = e as DragEvent;
      de.preventDefault();
      de.stopPropagation();
      fileList.classList.remove('bg-surface-variant');
      if (de.dataTransfer) this.queueDroppedUpload(de.dataTransfer);
    });
  }

  show(): void {
    if (this.visible) return;
    this.visible = true;
    this.container.style.transform = 'translateX(0)';

    if (!this.sftpReady && !this.initializing) {
      this.initializing = true;
      this.sendJSON({ type: 'sftp_init' });
      this.showLoading();
    }
  }

  hasPendingTransfer(): boolean {
    return this.uploadActive || this.downloadActive || this.uploadQueuePending > 0 || this.downloadQueuePending > 0;
  }

  /** User intent only. hide/dispose and connection teardown remain synchronous and unconditional. */
  runAfterTransferConfirmation(action: () => void, isCurrent: () => boolean = () => true, cancelled: () => void = () => {}): void {
    if (this.leaveConfirmationPending) { cancelled(); return; }
    if (!this.hasPendingTransfer()) { if (isCurrent()) action(); else cancelled(); return; }
    this.leaveConfirmationPending = true;
    const uploadGeneration = this.uploadQueueGeneration;
    const downloadGeneration = this.downloadQueueGeneration;
    void confirmAction({
      title: t('sftp.leaveTransferTitle'),
      message: t('sftp.leaveTransferMessage'),
      confirmText: t('sftp.leaveTransferConfirm'),
      cancelText: t('common.cancel'),
      variant: 'warning',
    }).then(approved => {
      this.leaveConfirmationPending = false;
      if (approved && this.container.isConnected && isCurrent() &&
          uploadGeneration === this.uploadQueueGeneration && downloadGeneration === this.downloadQueueGeneration) action();
      else cancelled();
    });
  }

  requestHide(): void {
    // A swipe has already translated the panel. Restore it while the user decides.
    if (this.hasPendingTransfer()) this.container.style.transform = 'translateX(0)';
    this.runAfterTransferConfirmation(() => this.hide());
  }

  hide(): void {
    this.hideContextMenu();
    this.setMultiSelect(false);
    this.closeActiveEditor();
    this.resetEditState();
    this.resetUploadQueue();
    this.resetDownloadQueue();
    this.visible = false;
    this.container.style.transform = 'translateX(100%)';
    this.sendJSON({ type: 'sftp_close' });
    this.closeWebSocket(1000, 'SFTP panel hidden');
    this.initializing = false;
    this.sftpReady = false;
  }

  toggle(): void {
    if (this.visible) {
      this.requestHide();
    } else {
      this.show();
    }
  }

  isVisible(): boolean {
    return this.visible;
  }

  handleSSHReady(): void {
    this.closeWebSocket(1000, 'SSH session refreshed');
    this.closeActiveEditor();
    this.resetEditState();
    this.resetUploadQueue();
    this.resetDownloadQueue();
    this.uploadWaiter.reset();
    this.sftpReady = false;
    this.downloadChunks = [];
    this.downloadFilename = '';
    this.hideProgress();
    this.hideError();

    if (!this.visible) {
      this.initializing = false;
      return;
    }

    this.initializing = true;
    this.showLoading();
    this.setStatus(t('sftp.reconnecting'));
    this.sendJSON({ type: 'sftp_init' });
  }

  private sendJSON(msg: any): void {
    this.sendRaw(JSON.stringify(msg));
  }

  private sendBinary(data: ArrayBuffer | Uint8Array): void {
    this.sendRaw(data);
  }

  private sendRaw(data: string | ArrayBuffer | Uint8Array): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(data);
      return;
    }

    this.pendingSends.push(data);
    void this.ensureWebSocket();
  }

  private async ensureWebSocket(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.flushPendingSends();
      return;
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    const wsUrl = this.getWebSocketUrl();
    if (!wsUrl) {
      this.setStatus(t('sftp.waitingWebSocket'));
      if (!this.sftpWsRetryTimer) {
        this.sftpWsRetryTimer = setTimeout(() => {
          this.sftpWsRetryTimer = null;
          void this.ensureWebSocket();
        }, 200);
      }
      return;
    }

    this.connectingPromise = new Promise((resolve, reject) => {
      const ws = typeof wsUrl === 'function' ? wsUrl() : new WebSocket(wsUrl);
      this.ws = ws;
      ws.binaryType = 'arraybuffer';

      ws.onopen = () => {
        this.connectingPromise = null;
        this.startHeartbeat();
        this.flushPendingSends();
        resolve();
      };

      ws.onmessage = (event) => {
        if (this.ws !== ws) return;
        if (typeof event.data === 'string') {
          try {
            this.handleMessage(JSON.parse(event.data));
          } catch {
            this.showError(t('sftp.invalidResponse'));
          }
          return;
        }

        if (event.data instanceof ArrayBuffer) {
          this.handleBinaryData(new Uint8Array(event.data));
        }
      };

      ws.onerror = () => {
        if (this.ws !== ws) return;
        this.clearDropOnDisconnect();
        this.linkResolver.cancel();
        const message = t('sftp.websocketError');
        this.stopHeartbeat();
        this.connectingPromise = null;
        this.initializing = false;
        this.sftpReady = false;
        this.pendingSends = [];
        this.rejectUploadWaiter(message);
        this.rejectDownloadWaiter(message);
        this.showError(message);
        reject(new Error(message));
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.stopHeartbeat();
        this.ws = null;
        this.connectingPromise = null;

        this.clearDropOnDisconnect();
        this.linkResolver.cancel();
        const message = t('sftp.connectionClosed');
        this.initializing = false;
        this.sftpReady = false;
        this.pendingSends = [];
        this.rejectUploadWaiter(message);
        this.rejectDownloadWaiter(message);
        if (this.visible) this.showError(message);
      };
    });

    try {
      await this.connectingPromise;
    } catch {
      // The error is already reflected in the panel UI.
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatInterval = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, SFTP_HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  private flushPendingSends(): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;

    const pending = this.pendingSends;
    this.pendingSends = [];
    for (const item of pending) {
      this.ws.send(item);
    }
  }

  private closeWebSocket(code?: number, reason?: string): void {
    this.linkResolver.cancel();
    this.stopHeartbeat();
    if (this.sftpWsRetryTimer) {
      clearTimeout(this.sftpWsRetryTimer);
      this.sftpWsRetryTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    this.connectingPromise = null;
    this.pendingSends = [];
    this.sftpReady = false;

    if (ws && ws.readyState !== WebSocket.CLOSED && ws.readyState !== WebSocket.CLOSING) {
      try {
        ws.close(code, reason);
      } catch {
        /* 连接可能已关闭，close 抛出可忽略（幂等操作） */
      }
    }
  }

  // Handle messages from the backend
  handleMessage(msg: any): void {
    if (this.handleDropReply(msg) || this.linkResolver.handleMessage(msg)) return;
    switch (msg.type) {
      case 'sftp_ready':
        this.initializing = false;
        this.sftpReady = true;
        this.listReady = false;
        this.pendingLists = 0;
        this.isTunnel = msg.isTunnel === true;
        this.navigate('~');
        break;
      case 'sftp_list_result':
        this.onListResult(msg.path, msg.entries, msg.isTruncated);
        break;
      case 'sftp_stat_result':
        this.editorCoordinator.onStatAttrs(msg.attrs);
        break;
      case 'pong':
        break;
      case 'sftp_download_scan':
        this.onDownloadScan(msg.filename, msg.files, msg.dirs, msg.bytes);
        break;
      case 'sftp_download_start':
        this.onDownloadStart(msg.filename, msg.isArchive === true);
        break;
      case 'sftp_edit_start':
        this.editorCoordinator.onEditStart(
          typeof msg.path === 'string' ? msg.path : '',
          Number(msg.size) || 0,
          Number(msg.mtime) || 0
        );
        break;
      case 'sftp_edit_done':
        this.editorCoordinator.onEditDone(
          typeof msg.path === 'string' ? msg.path : '',
          Number(msg.size) || 0,
          Number(msg.mtime) || 0
        );
        break;
      case 'sftp_download_progress':
        this.onDownloadProgress(
          msg.loaded,
          msg.total,
          msg.isArchive === true,
          msg.completedFiles,
          msg.totalFiles
        );
        break;
      case 'sftp_download_done':
        this.onDownloadDone(msg.filename, {
          isArchive: msg.isArchive === true,
          skippedCount: typeof msg.skippedCount === 'number' ? msg.skippedCount : 0,
        });
        break;
      case 'sftp_download_cancelled':
        this.onDownloadCancelled();
        break;
      case 'sftp_upload_ready':
        if (msg.isTunnel !== undefined) {
          this.isTunnel = msg.isTunnel === true;
        }
        this.onUploadReady();
        break;
      case 'sftp_upload_conflict':
        this.uploadWaiter.resolveConflict({
          path: msg.path,
          existingSize: Number.isFinite(msg.existingSize) ? msg.existingSize : 0,
        });
        break;
      case 'sftp_upload_progress':
        this.onUploadProgress(msg.loaded, msg.total);
        break;
      case 'sftp_upload_complete':
        this.onUploadComplete(msg.path, msg.hash, msg.hashMatch);
        break;
      case 'sftp_upload_cancelled':
        this.onUploadCancelled();
        break;
      case 'sftp_delete_result':
        this.onDeleteResult(msg.path);
        break;
      case 'sftp_rename_result':
        this.onRenameResult();
        break;
      case 'sftp_mkdir_result':
        this.onMkdirResult(msg.path);
        break;
      case 'sftp_rmdir_result':
        this.onDeleteResult(msg.path);
        break;
      case 'sftp_closed': {
        this.clearDropOnDisconnect();
        this.linkResolver.cancel();
        const message = t('sftp.connectionClosed');
        this.initializing = false;
        this.sftpReady = false;
        this.rejectUploadWaiter(message);
        this.rejectDownloadWaiter(message);
        if (this.visible) {
          this.showError(message);
        }
        break;
      }
      case 'sftp_error':
        this.handleSFTPError(msg);
        break;
    }
  }

  private handleSFTPError(msg: any): void {
    const operation = typeof msg.operation === 'string' ? msg.operation : '';

    // 编辑器打开失败：由 openEditorForFile 统一 notify，避免双重报错；
    // 无待决请求时才落到面板错误横幅
    if (operation === 'edit') {
      const hadPending = this.editorCoordinator.hasPendingEditRead();
      const message = typeof msg.message === 'string' ? msg.message : '';
      const code = msg.code === 'binary' || msg.code === 'too_large' ? msg.code : undefined;
      this.editorCoordinator.onEditError(message, code, hadPending);
      return;
    }

    if (operation === 'stat') {
      this.editorCoordinator.onStatError();
    }
    if (operation === 'list') {
      this.pendingLists = Math.max(0, this.pendingLists - 1);
      this.listReady = false;
    }

    if (operation === 'init' || !this.sftpReady) {
      this.initializing = false;
      if (operation === 'init') {
        this.sftpReady = false;
      }
    }

    if (operation === 'upload') {
      this.rejectUploadWaiter(msg.message);
      if (this.droppedUpload?.inFile) return;
    }

    if (operation === 'download') {
      this.rejectDownloadWaiter(msg.message);
    }
    if ((operation === 'delete' || operation === 'rmdir') && this.pendingDeleteCount > 0) {
      this.pendingDeleteCount--;
      if (this.pendingDeleteCount === 0) {
        this.clearSelection();
        this.refresh();
      }
    }

    this.showError(msg.message);

    if (operation === 'upload' || operation === 'download' || operation === 'init') {
      this.hideProgress();
    }
  }

  // Handle binary data (download chunks)
  handleBinaryData(data: Uint8Array): void {
    // 在线编辑读取与下载互斥使用同一条二进制流：编辑读取优先路由
    if (this.editorCoordinator.handleBinaryData(data)) {
      return;
    }
    if (this.downloadFilename && !this.downloadCancelRequested) {
      this.downloadChunks.push(data);
    }
  }

  // Navigation
  private navigate(path: string, refresh = false): void {
    if (!refresh) {
      this.navigationGeneration++;
      this.listReady = false;
    }
    this.setMultiSelect(false);
    this.linkResolver.cancel();
    this.showLoading();
    this.clearSelection();
    this.pendingLists++;
    this.sendJSON({ type: 'sftp_list', path });
  }

  private refresh(): void {
    if (!this.sftpReady) {
      if (this.initializing) return;
      this.initializing = true;
      this.sendJSON({ type: 'sftp_init' });
      this.showLoading();
      return;
    }

    this.navigate(this.currentPath, true);
  }

  private goBack(): void {
    const parts = this.currentPath.split('/').filter(Boolean);
    if (parts.length === 0) return;
    parts.pop();
    this.navigate('/' + parts.join('/') || '/');
  }

  // Directory listing results
  private onListResult(path: string, entries: SFTPFileEntry[], isTruncated?: boolean): void {
    this.linkResolver.cancel();
    this.currentPath = path;
    this.pendingLists = Math.max(0, this.pendingLists - 1);
    this.listReady = this.pendingLists === 0;
    this.entries = entries;

    const pathInput = this.container.querySelector('[data-sftp-path-input]') as HTMLInputElement;
    if (pathInput) pathInput.value = path;
    this.renderBreadcrumbs(path);

    const warningEl = this.container.querySelector('[data-sftp-truncated-warning]');
    if (warningEl) {
      if (isTruncated) {
        warningEl.classList.remove('hidden');
      } else {
        warningEl.classList.add('hidden');
      }
    }

    this.renderEntries();
    this.hideLoading();
    this.hideError();
    this.setIdleStatus(this.getItemsStatus());
    this.updateItemCount(entries.length);
  }

  // Render file entries
  private renderEntries(): void {
    const entriesContainer = this.container.querySelector('[data-sftp-entries]')!;
    const emptyState = this.container.querySelector('[data-sftp-empty]')!;
    this.entryRows.clear();
    this.highlightedNames.clear();
    this.renderedEntries = [];

    if (this.entries.length === 0) {
      entriesContainer.innerHTML = '';
      emptyState.classList.remove('hidden');
      emptyState.classList.add('flex');
      return;
    }

    emptyState.classList.add('hidden');
    emptyState.classList.remove('flex');

    // Sort: directories first, then by chosen sortOptions
    const sorted = sortSFTPEntries(this.entries, this.sortOptions);
    this.renderedEntries = sorted;

    // 行级交错入场仅限中小目录；接近 2000 条上限的大目录批量动画会拖累渲染
    const animateRows = sorted.length <= 150;

    entriesContainer.innerHTML = sorted
      .map(
        (entry, idx) => `
      <div class="sftp-entry${animateRows ? ' sftp-entry--enter' : ''} flex items-center gap-2 px-3 py-1.5 hover:bg-surface-variant cursor-pointer transition-colors border-b border-outline-variant/30 text-[12px]"
           data-idx="${idx}" data-name="${this.escapeHtml(entry.name)}" data-type="${entry.type}"
           ${animateRows ? `style="--stagger-index: ${Math.min(idx, 24)}"` : ''}
           role="option" aria-selected="${this.selectedEntries.has(entry.name)}" tabindex="-1">
        <input class="sftp-entry-checkbox" type="checkbox" aria-label="${this.escapeHtml(entry.name)}" ${this.selectedEntries.has(entry.name) ? 'checked' : ''} />
        <span class="material-symbols-outlined shrink-0 ${entry.isDir ? 'text-primary-container' : entry.isLink ? 'text-secondary-container' : 'text-on-surface-variant'}"
              style="font-size: 16px; font-variation-settings: 'FILL' ${entry.isDir ? '1' : '0'};">
          ${entry.isDir ? 'folder' : entry.isLink ? 'link' : this.getFileIcon(entry.name)}
        </span>
        <span class="flex-1 truncate ${entry.isDir ? 'text-primary-container font-bold' : 'text-on-surface'}" title="${this.escapeHtml(entry.name)}">
          ${this.escapeHtml(entry.name)}
        </span>
        <span class="text-on-surface-variant text-[11px] w-16 text-right shrink-0">${entry.isDir ? '-' : entry.sizeFormatted}</span>
        <span class="text-on-surface-variant text-[10px] w-20 text-right shrink-0 hidden md:block">${entry.permissions}</span>
        <span class="text-on-surface-variant text-[10px] w-24 text-right shrink-0 hidden lg:block">${this.formatTimestamp(entry.modifiedTime)}</span>
      </div>
    `
      )
      .join('');

    // Rebuild only the row lookup; delegated listeners stay on the stable parent.
    for (const element of entriesContainer.children) {
      const row = element as HTMLElement;
      this.entryRows.set(row.dataset.name || '', row);
    }
    this.syncSelectionUI();
  }

  private selectEntry(index: number, options: { additive: boolean; range: boolean }): void {
    const selectedIndices = new Set<number>();
    this.renderedEntries.forEach((entry, entryIndex) => {
      if (this.selectedEntries.has(entry.name)) selectedIndices.add(entryIndex);
    });
    const result = updateSelection(
      selectedIndices,
      index,
      this.selectionAnchorIndex,
      this.renderedEntries.length,
      options
    );
    this.selectionAnchorIndex = result.anchor;
    this.selectedEntries.clear();
    result.selected.forEach((selectedIndex) => {
      const entry = this.renderedEntries[selectedIndex];
      if (entry) this.selectedEntries.set(entry.name, entry);
    });
    this.syncSelectionUI();
    this.updateActionButtons();
  }

  private setMultiSelect(enabled: boolean): void {
    this.multiSelect = enabled;
    this.container.classList.toggle('sftp-multi-select', enabled);
    this.container.querySelector('[data-sftp-multi-btn]')?.setAttribute('aria-pressed', String(enabled));
    this.container.querySelector('[data-sftp-selection-tools]')?.classList.toggle('hidden', !enabled);
  }

  private clearSelection(): void {
    this.selectedEntries.clear();
    this.selectionAnchorIndex = null;
    this.syncSelectionUI();
    this.updateActionButtons();
  }

  private selectAllEntries(): void {
    this.selectedEntries = new Map(this.renderedEntries.map((entry) => [entry.name, entry]));
    this.selectionAnchorIndex =
      this.renderedEntries.length > 0 ? this.renderedEntries.length - 1 : null;
    this.syncSelectionUI();
    this.updateActionButtons();
  }

  private syncSelectionUI(): void {
    const selectedNames = new Set(this.selectedEntries.keys());
    for (const name of this.highlightedNames) {
      if (selectedNames.has(name)) continue;
      const row = this.entryRows.get(name);
      row?.classList.remove('bg-surface-variant');
      row?.setAttribute('aria-selected', 'false');
      const checkbox = row?.querySelector<HTMLInputElement>('.sftp-entry-checkbox');
      if (checkbox) checkbox.checked = false;
    }
    for (const name of selectedNames) {
      if (this.highlightedNames.has(name)) continue;
      const row = this.entryRows.get(name);
      row?.classList.add('bg-surface-variant');
      row?.setAttribute('aria-selected', 'true');
      const checkbox = row?.querySelector<HTMLInputElement>('.sftp-entry-checkbox');
      if (checkbox) checkbox.checked = true;
    }
    this.highlightedNames = selectedNames;
  }

  private updateActionButtons(): void {
    const downloadBtn = this.container.querySelector('[data-sftp-download-btn]') as HTMLButtonElement;
    const editBtn = this.container.querySelector('[data-sftp-edit-btn]') as HTMLButtonElement;
    const deleteBtn = this.container.querySelector('[data-sftp-delete-btn]') as HTMLButtonElement;
    const renameBtn = this.container.querySelector('[data-sftp-rename-btn]') as HTMLButtonElement;

    const selected = [...this.selectedEntries.values()];
    const hasSelection = selected.length > 0;
    downloadBtn.disabled = !hasSelection;
    editBtn.disabled = !(selected.length === 1 && !selected[0].isDir);
    deleteBtn.disabled = !hasSelection;
    renameBtn.disabled = selected.length !== 1;
    const openBtn = this.container.querySelector<HTMLButtonElement>('[data-sftp-open-btn]');
    if (openBtn) openBtn.disabled = selected.length !== 1;
    this.setIdleStatus(
      hasSelection ? t('sftp.selectedCount', { count: selected.length }) : this.getItemsStatus()
    );
  }

  private showContextMenu(x: number, y: number, entry: SFTPFileEntry): void {
    this.hideContextMenu();

    const menu = document.createElement('div');
    menu.setAttribute('data-sftp-context-menu', '');
    menu.setAttribute('role', 'menu');
    menu.className =
      'fixed z-[200] bg-elevated border border-outline-variant shadow-lg py-1 text-[12px]';
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
    this.contextMenu = menu;
    this.contextMenuEvents = new AbortController();
    const { signal } = this.contextMenuEvents;

    const selected = [...this.selectedEntries.values()];
    const items: Array<{ label: string; icon: string; action: () => void; className?: string }> =
      [];
    if (selected.length === 1) {
      items.push({
        label: t('sftp.contextOpen'),
        icon: 'open_in_new',
        action: () => {
          void this.openEntry(entry, 'download');
        },
      });
      if (!entry.isDir) {
        items.push({
          label: t('sftp.contextEdit'),
          icon: 'edit_note',
          action: () => {
            void this.openEntry(entry, 'edit');
          },
        });
      }
    }
    if (selected.length > 0) {
      items.push({
        label: t('sftp.contextDownload'),
        icon: 'download',
        action: () => this.downloadSelected(),
      });
    }
    if (selected.length === 1) {
      items.push({
        label: t('sftp.contextRename'),
        icon: 'drive_file_rename_outline',
        action: () => {
          void this.showRenameDialog();
        },
      });
    }
    items.push({
      label: t('sftp.contextDelete'),
      icon: 'delete',
      action: () => {
        void this.deleteSelected();
      },
      className: 'text-error',
    });

    menu.innerHTML = items
      .map(
        (item) => `
      <button type="button" role="menuitem" tabindex="-1" class="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-surface-variant focus-visible:bg-surface-variant cursor-pointer ${item.className || ''}">
        <span class="material-symbols-outlined" style="font-size: 14px;" aria-hidden="true">${item.icon}</span>
        ${item.label}
      </button>
    `
      )
      .join('');

    // Bind actions
    const menuItems = [...menu.querySelectorAll('button')];
    const returnFocus = () => this.entryRows.get(entry.name)?.focus();
    menuItems.forEach((el, idx) => {
      el.addEventListener('click', () => {
        this.hideContextMenu();
        returnFocus();
        items[idx].action();
      });
    });

    document.body.appendChild(menu);
    menuItems[0]?.focus();

    // Viewport boundary check: adjust position if menu overflows
    const menuRect = menu.getBoundingClientRect();
    if (menuRect.right > window.innerWidth) {
      menu.style.left = Math.max(0, window.innerWidth - menuRect.width - 4) + 'px';
    }
    if (menuRect.bottom > window.innerHeight) {
      menu.style.top = Math.max(0, window.innerHeight - menuRect.height - 4) + 'px';
    }

    menu.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
        }
        this.hideContextMenu();
        returnFocus();
        return;
      }
      const index = menuItems.indexOf(document.activeElement as HTMLButtonElement);
      const last = menuItems.length - 1;
      switch (event.key) {
        case 'ArrowDown': menuItems[index === last ? 0 : index + 1].focus(); break;
        case 'ArrowUp': menuItems[index <= 0 ? last : index - 1].focus(); break;
        case 'Home': menuItems[0].focus(); break;
        case 'End': menuItems[last].focus(); break;
        default: return;
      }
      event.preventDefault();
    });
    document.addEventListener('pointerdown', (event) => {
      if (!menu.contains(event.target as Node)) this.hideContextMenu();
    }, { signal });
  }

  private hideContextMenu(): void {
    this.contextMenuEvents?.abort();
    this.contextMenuEvents = null;
    this.contextMenu?.remove();
    this.contextMenu = null;
  }

  private queueDroppedUpload(data: DataTransfer): void {
    if (!this.visible || (!data.files.length && !Array.from(data.types).includes('Files'))) return;
    if (!this.sftpReady || !this.listReady || this.pendingLists > 0) {
      notify(t('sftp.dropLocationPending'), { variant: 'warning' });
      return;
    }
    if (this.droppedUpload) {
      notify(t('sftp.dropBusy'), { variant: 'warning' });
      return;
    }
    let sources: DropSource[];
    try {
      sources = captureSFTPDrop(data);
    } catch (error) {
      this.reportDropScanError(error);
      return;
    }
    if (!sources.length) return;

    const batch: DropBatch = {
      controller: new AbortController(), target: this.currentPath, navigation: this.navigationGeneration,
      running: false, inFile: false,
    };
    this.droppedUpload = batch;
    void this.enqueueUploadWork(() => this.runDroppedUpload(sources, batch));
  }

  private reportDropScanError(error: unknown): void {
    const code = error instanceof SFTPDropError ? error.code : 'unreadable';
    const key = {
      limit: 'sftp.dropLimit', invalid: 'sftp.dropInvalid', unreadable: 'sftp.dropUnreadable',
      timeout: 'sftp.dropScanTimeout',
    } as const;
    notify(t(key[code]), { variant: 'warning', duration: 6000 });
  }

  private async runDroppedUpload(sources: DropSource[], batch: DropBatch): Promise<boolean> {
    const { signal } = batch.controller;
    batch.running = true;
    let touched = false;
    let files = 0;
    let dirs = 0;
    let skipped = 0;
    let firstIssue = '';
    let blockedPrefix = '';
    try {
      if (!this.downloadActive) this.showProgress(t('sftp.dropScanning'), 0);
      const tasks = await planSFTPDrop(sources, batch.target, signal);
      for (const [index, task] of tasks.entries()) {
        if (signal.aborted) break;
        if (blockedPrefix && task.path.startsWith(blockedPrefix)) {
          skipped++;
          continue;
        }
        blockedPrefix = '';
        touched = true;
        if (task.kind === 'directory') {
          if (!this.downloadActive) {
            this.showProgress(t('sftp.dropPreparing', { path: task.path }), index / tasks.length * 100);
          }
          const result = await this.requestDropStep('mkdir', task.path, signal);
          if (signal.aborted) break;
          if (result === 'ok') {
            dirs++;
            continue;
          }
          if (result === 'timeout') {
            firstIssue = t('sftp.dropDirectoryTimeout', { path: task.path });
            skipped += tasks.length - index;
            break;
          }
          blockedPrefix = `${task.path}/`;
          firstIssue ||= t(result === 'conflict' ? 'sftp.dropPathConflict' : 'sftp.dropDirectoryFailed', { path: task.path });
          skipped++;
          continue;
        }
        batch.inFile = true;
        try {
          if (await this.uploadSingleFile(task.file, task.parent, false, batch)) files++;
          else if (!signal.aborted) skipped++;
        } catch {
          if (!signal.aborted) {
            firstIssue ||= t('sftp.dropFileFailed', { path: task.path });
            skipped++;
          }
        } finally {
          batch.inFile = false;
        }
      }
      if (!signal.aborted) {
        const summary = t('sftp.dropSummary', { files, dirs, skipped });
        notify(firstIssue ? `${summary} ${firstIssue}` : summary, {
          variant: skipped ? 'warning' : 'success', duration: skipped ? 7000 : 3000,
        });
      }
      return !signal.aborted && skipped === 0;
    } catch (error) {
      if (!signal.aborted) this.reportDropScanError(error);
      return false;
    } finally {
      // Teardown clears this identity before outstanding file/directory callbacks can run.
      if (this.droppedUpload === batch) {
        this.droppedUpload = null;
        if (!this.downloadActive) this.hideProgress();
        if (signal.aborted) {
          notify(t('sftp.dropCancelled'), { variant: 'info' });
          this.setIdleStatus(t('sftp.uploadCancelled'));
        } else {
          this.setIdleStatus(this.getItemsStatus());
        }
        if (touched && this.visible && this.sftpReady && this.currentPath === batch.target &&
            this.navigationGeneration === batch.navigation) this.refresh();
      }
    }
  }

  private requestDropStep(operation: DropStep['operation'], path?: string, signal?: AbortSignal): Promise<DropStepResult> {
    if (signal?.aborted || !this.visible || !this.sftpReady) return Promise.resolve('aborted');
    if (this.dropStep) return Promise.resolve('failed');
    return new Promise((resolve) => {
      const id = crypto.randomUUID();
      const abort = () => finish('aborted');
      const timer = setTimeout(() => finish('timeout'), DROP_STEP_TIMEOUT_MS);
      const finish = (result: DropStepResult) => {
        if (this.dropStep?.id !== id) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.dropStep = null;
        resolve(result);
      };
      this.dropStep = { id, operation, path, finish };
      signal?.addEventListener('abort', abort, { once: true });
      try {
        this.sendJSON(operation === 'mkdir'
          ? { type: 'sftp_mkdir', requestId: id, path, ensureDirectory: true }
          : { type: 'sftp_upload_cancel', requestId: id });
      } catch {
        finish('failed');
      }
    });
  }

  private handleDropReply(msg: any): boolean {
    if (typeof msg?.requestId !== 'string') return false;
    const operation = msg.type === 'sftp_mkdir_result' ? 'mkdir'
      : msg.type === 'sftp_upload_cancelled' ? 'upload'
      : msg.type === 'sftp_error' ? msg.operation : undefined;
    if (operation !== 'mkdir' && operation !== 'upload') return false;
    const step = this.dropStep;
    if (step && step.id === msg.requestId && step.operation === operation) {
      if (msg.type === 'sftp_error') {
        step.finish(operation === 'mkdir' && msg.code === 'not_directory' ? 'conflict' : 'failed');
      } else if (msg.type === 'sftp_upload_cancelled' || (msg.path === step.path && msg.success === true)) {
        step.finish('ok');
      }
    }
    return true; // Never deliver stale tagged replies to manual mkdir or the file upload waiter.
  }

  // File upload
  private queueUploadFiles(files: File[]): void {
    const batch = files.slice();
    if (batch.length === 0) return;

    const targetPath = this.currentPath;
    for (const file of batch) {
      void this.enqueueUploadTask(file, targetPath);
    }
  }

  /**
   * 入队一个上传任务（编辑器保存也走此通道，与普通上传串行复用单一上传状态机）。
   * 返回是否真正完成上传（面板隐藏/队列重置时静默跳过返回 false）。
   * reportError=false 表示由调用方自行报告错误（编辑器保存路径用 notify 呈现）。
   */
  private enqueueUploadTask(
    file: File,
    targetPath: string,
    options: { overwriteFirst?: boolean; reportError?: boolean } = {}
  ): Promise<boolean> {
    return this.enqueueUploadWork(
      () => this.uploadSingleFile(file, targetPath, options.overwriteFirst === true),
      options.reportError !== false
    );
  }

  private enqueueUploadWork(work: () => Promise<boolean>, reportError = true): Promise<boolean> {
    const generation = this.uploadQueueGeneration;
    const queuedBehindExistingWork = this.uploadQueuePending > 0;
    this.uploadQueuePending++;

    if (queuedBehindExistingWork) {
      this.uploadQueuedFiles++;
      this.setQueueStatus();
    }

    const run = this.uploadQueueTail.then(async () => {
      if (generation !== this.uploadQueueGeneration || !this.visible) return false;
      if (queuedBehindExistingWork) {
        this.uploadQueuedFiles = Math.max(0, this.uploadQueuedFiles - 1);
        this.setQueueStatus();
      }
      return work();
    });

    const tail: Promise<void> = run.then(
      () => undefined,
      (e) => {
        if (reportError && generation === this.uploadQueueGeneration) {
          this.showError(
            t('sftp.uploadFailed', { message: e instanceof Error ? e.message : String(e) })
          );
        }
      }
    );

    this.uploadQueueTail = tail.finally(() => {
      if (generation === this.uploadQueueGeneration) {
        this.uploadQueuePending = Math.max(0, this.uploadQueuePending - 1);
      }
    });

    void this.uploadQueueTail;
    return run;
  }

  private clearDropOnDisconnect(): void {
    if (!this.droppedUpload) return;
    this.resetUploadQueue();
    this.hideProgress();
  }

  private resetUploadQueue(): void {
    this.droppedUpload?.controller.abort();
    this.droppedUpload = null;
    this.dropStep?.finish('aborted');
    const cancelActiveUpload = this.uploadActive;
    this.uploadQueueGeneration++;
    this.uploadQueuePending = 0;
    this.uploadQueuedFiles = 0;
    this.uploadActive = false;
    this.uploadCancelRequested = cancelActiveUpload;
    this.uploadCancelConfirmed = true;
    this.uploadWaiter.reject(t('sftp.uploadCancelled'));
    this.resolveUploadCancelWaiter();
    this.uploadQueueTail = Promise.resolve();
  }

  private async uploadSingleFile(
    file: File,
    targetPath: string,
    overwriteFirst: boolean = false,
    batch?: DropBatch
  ): Promise<boolean> {
    const path = targetPath === '/' ? `/${file.name}` : `${targetPath}/${file.name}`;
    const generation = this.uploadQueueGeneration;
    const checkBatch = () => {
      if (generation !== this.uploadQueueGeneration) throw new Error(t('sftp.uploadCancelled'));
      batch?.controller.signal.throwIfAborted();
    };

    let sendOffset = 0;
    let acknowledged = 0;
    let resumeOffset = 0;
    const hasher = new StreamingSHA256();

    // Carrier framing is independent; keep the browser/Worker pipeline policy aligned.
    const uploadPolicy = getSFTPUploadPolicy(this.isTunnel);
    const chunkSize = uploadPolicy.chunkSize;
    let currentWindowBytes = uploadPolicy.initialWindowBytes;
    const MIN_WINDOW_BYTES = uploadPolicy.minWindowBytes;
    const MAX_WINDOW_BYTES = uploadPolicy.maxWindowBytes;
    const windowStepBytes = uploadPolicy.windowStepBytes;
    let lastAckTime = performance.now();
    let lastAckBytes = 0;
    let smoothedSpeed = 0;

    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let pendingChunk: Uint8Array | null = null;
    let pendingChunkOffset = 0;

    this.uploadActive = true;
    this.uploadCancelRequested = false;
    this.uploadCancelConfirmed = false;
    this.uploadCancelWaiter = null;
    this.setQueueStatus();

    try {
      const readyPromise = this.uploadWaiter.waitReady();
      this.sendJSON({ type: 'sftp_upload_start', path, size: file.size, overwrite: overwriteFirst });
      let startResult = await readyPromise;
      checkBatch();

      if (startResult.status === 'conflict') {
        const existingSize = startResult.conflict.existingSize;
        const canResume = existingSize > 0 && existingSize < file.size;

        if (canResume) {
          const wantResume = await confirmAction({
            title: t('sftp.resumeTitle'),
            message: t('sftp.resumeMessage', {
              name: file.name,
              existingSize: this.formatSize(existingSize),
              totalSize: this.formatSize(file.size),
              percent: Math.round((existingSize / file.size) * 100),
            }),
            confirmText: t('sftp.resumeAction'),
            cancelText: t('sftp.otherOptions'),
            variant: 'info',
          });

          checkBatch();
          if (this.uploadCancelRequested || !this.visible) {
            this.uploadActive = false;
            this.setIdleStatus(t('sftp.uploadSkipped'));
            return false;
          }

          if (wantResume) {
            resumeOffset = existingSize;
            const resumeReadyPromise = this.uploadWaiter.waitReady();
            this.sendJSON({
              type: 'sftp_upload_start',
              path,
              size: file.size,
              overwrite: false,
              resumeOffset,
            });
            startResult = await resumeReadyPromise;
          }
        }

        if (resumeOffset === 0) {
          const confirmed = await confirmAction({
            title: t('sftp.overwriteTitle'),
            message: t('sftp.overwriteMessage', {
              name: file.name,
              existingSize: this.formatSize(existingSize),
              newSize: this.formatSize(file.size),
            }),
            confirmText: t('sftp.overwrite'),
            cancelText: t('common.cancel'),
            variant: 'danger',
          });
          checkBatch();
          if (!confirmed || this.uploadCancelRequested || !this.visible) {
            this.uploadActive = false;
            this.setIdleStatus(t('sftp.uploadSkipped'));
            return false;
          }

          const overwriteReadyPromise = this.uploadWaiter.waitReady();
          this.sendJSON({ type: 'sftp_upload_start', path, size: file.size, overwrite: true });
          startResult = await overwriteReadyPromise;
        }
      }

      checkBatch();
      if (startResult.status !== 'ready') {
        throw new Error(t('sftp.uploadConflictUnresolved'));
      }

      if (resumeOffset > 0) {
        // 对已有远端数据前缀进行流式哈希累加
        const prefixBlob = file.slice(0, resumeOffset);
        const prefixReader = prefixBlob.stream().getReader();
        try {
          while (true) {
            const { done, value } = await prefixReader.read();
            checkBatch();
            if (done) break;
            if (value) hasher.update(value);
          }
        } finally {
          prefixReader.releaseLock();
        }

        reader = file.slice(resumeOffset).stream().getReader();
        sendOffset = resumeOffset;
        acknowledged = resumeOffset;
        lastAckBytes = resumeOffset;
      } else {
        reader = file.stream().getReader();
        sendOffset = 0;
        acknowledged = 0;
        lastAckBytes = 0;
      }

      const transferStartedAt = performance.now();
      const initialPercent = file.size > 0 ? (acknowledged / file.size) * 100 : 0;
      this.showProgress(t('sftp.uploading', { name: file.name }), initialPercent);
      if (this.uploadCancelRequested) {
        await this.waitForUploadCancel();
        return false;
      }

      const readNextChunk = async (): Promise<Uint8Array | null> => {
        while (!pendingChunk || pendingChunkOffset >= pendingChunk.length) {
          const { done, value } = await reader!.read();
          checkBatch();
          if (done) return null;
          pendingChunk = value;
          pendingChunkOffset = 0;
        }

        const end = Math.min(pendingChunkOffset + chunkSize, pendingChunk.length);
        const chunk = pendingChunk.subarray(pendingChunkOffset, end);
        pendingChunkOffset = end;
        hasher.update(chunk);
        return chunk;
      };

      const sendNextChunk = async (): Promise<boolean> => {
        checkBatch();
        if (this.uploadCancelRequested) {
          throw new Error(t('sftp.uploadCancelled'));
        }
        const value = await readNextChunk();
        checkBatch();
        if (!value) return false;
        this.sendBinary(value);
        sendOffset += value.length;
        return true;
      };

      while (sendOffset < file.size || acknowledged < file.size) {
        checkBatch();
        if (this.uploadCancelRequested) {
          await this.waitForUploadCancel();
          return false;
        }

        // 1. 发送在途数据，直到填满当前动态窗口或已达文件末尾
        while (sendOffset < file.size && sendOffset - acknowledged < currentWindowBytes) {
          if (this.uploadCancelRequested) {
            await this.waitForUploadCancel();
            return false;
          }
          if (!(await sendNextChunk())) {
            throw new Error(t('sftp.uploadStreamEnded'));
          }
        }

        // 如果全部数据已发送并已得到全部确认，提前跳出
        if (acknowledged >= file.size) break;

        // 2. 等待服务端进度 ACK（带超时竞速保护，高延迟网络防死锁）
        let progressAck: number | null = null;
        let progressTimeoutId: ReturnType<typeof setTimeout> | undefined;

        try {
          progressAck = await Promise.race([
            this.uploadWaiter.waitProgress(),
            new Promise<null>((resolve) => {
              progressTimeoutId = setTimeout(() => resolve(null), 4000);
            }),
          ]);
        } finally {
          if (progressTimeoutId) clearTimeout(progressTimeoutId);
        }

        if (this.uploadCancelRequested) {
          await this.waitForUploadCancel();
          return false;
        }

        if (progressAck !== null) {
          acknowledged = progressAck;
          const now = performance.now();
          const durationSec = (now - lastAckTime) / 1000;
          const deltaBytes = acknowledged - lastAckBytes;

          if (durationSec > 0.05 && deltaBytes > 0) {
            const instantSpeed = deltaBytes / durationSec;
            // 针对高延迟抖动网络的指数平滑（EMA）
            smoothedSpeed = smoothedSpeed === 0 ? instantSpeed : 0.8 * smoothedSpeed + 0.2 * instantSpeed;

            // 针对高延迟 BDP（带宽时延积）网络的动态自适应窗口（慢启动与拥塞平滑）：
            // 收到确认顺畅且延迟良好时（<1.5s），平滑累加扩容窗口；
            // 延迟过大或抖动（>3.0s）时，适当按 0.85 比例平滑收缩，但绝不低于安全底线！
            if (durationSec < 1.5) {
              currentWindowBytes = Math.min(MAX_WINDOW_BYTES, currentWindowBytes + windowStepBytes);
            } else if (durationSec > 3.0) {
              currentWindowBytes = Math.max(MIN_WINDOW_BYTES, Math.floor(currentWindowBytes * 0.85));
            }

            lastAckTime = now;
            lastAckBytes = acknowledged;
            this.updateProgressWithSpeed(acknowledged, file.size, smoothedSpeed);
          }
        } else {
          // 超时保护被触发（4秒内未收到 ACK）：温和提升窗口以打破潜在死锁
          currentWindowBytes = Math.min(MAX_WINDOW_BYTES, currentWindowBytes + windowStepBytes);
        }
      }

      checkBatch();
      const expectedHash = hasher.digest();
      const completePromise = this.uploadWaiter.waitComplete();
      this.sendJSON({ type: 'sftp_upload_end', expectedHash });
      await completePromise;
      checkBatch();
      this.recordTransfer?.(file.size - resumeOffset, performance.now() - transferStartedAt, 'upload');
      return true;
    } catch (e) {
      if (generation !== this.uploadQueueGeneration) return false;
      if (batch) {
        this.uploadWaiter.reset();
        const result = await this.requestDropStep('upload');
        if (generation !== this.uploadQueueGeneration) return false;
        if (result !== 'ok') {
          // Without a cleanup acknowledgement we cannot safely start the next stream.
          this.resetUploadQueue();
          this.closeWebSocket(1000, 'SFTP upload cleanup unconfirmed');
          this.hideProgress();
          this.showError(t('sftp.dropCleanupFailed'));
          return false;
        }
        this.uploadWaiter.reset(); // Discard progress from before the ordered cancel acknowledgement.
        if (batch.controller.signal.aborted) return false;
        throw e;
      }
      if (this.uploadCancelRequested) {
        await this.waitForUploadCancel();
        this.uploadWaiter.reset();
        return false;
      }
      // 错误上报交由调用方（队列默认 showError / 编辑器保存路径 notify）
      this.sendJSON({ type: 'sftp_upload_cancel' });
      this.uploadWaiter.reset();
      throw e;
    } finally {
      if (generation === this.uploadQueueGeneration) {
        this.uploadActive = false;
        this.uploadCancelRequested = false;
        this.uploadCancelConfirmed = false;
        this.uploadCancelWaiter = null;
      }
      reader?.releaseLock();
    }
  }

  // File download
  private downloadSelected(): void {
    this.downloadEntries([...this.selectedEntries.values()]);
  }

  private downloadEntries(entries: SFTPFileEntry[]): void {
    if (entries.length === 0 || !this.visible || !this.sftpReady) return;

    const basePath = this.currentPath;
    const toPath = (entry: SFTPFileEntry): string =>
      basePath === '/' ? `/${entry.name}` : `${basePath}/${entry.name}`;

    // 选中项包含文件夹（单个/多个文件夹，或文件夹与文件混选）时，打包为单个 ZIP 流式下载
    if (entries.some((entry) => entry.isDir)) {
      const paths = entries.map(toPath);
      if (paths.length > SFTP_ARCHIVE_POLICY.maxTopLevelPaths) {
        this.showError(
          t('sftp.archiveTooManyItems', { max: SFTP_ARCHIVE_POLICY.maxTopLevelPaths })
        );
        return;
      }
      const filename = buildArchiveFilename(
        basePath,
        entries.map((entry) => entry.name)
      );
      this.queueDownloadArchive(paths, filename);
      return;
    }

    // 仅选中普通文件时保持直接单文件/顺序文件下载
    if (!entries.some((entry) => entry.isLink)) {
      entries.forEach((entry) => {
        this.queueDownloadFile(toPath(entry), entry.name);
      });
      return;
    }

    // 包含软链接时先解析目标类型：指向目录的软链接（单独或与文件混选）同样走打包下载
    void this.downloadEntriesWithSymlinks(entries, basePath);
  }

  private async downloadEntriesWithSymlinks(
    entries: SFTPFileEntry[],
    basePath: string
  ): Promise<void> {
    const navGen = this.navigationGeneration;
    const resolveGen = ++this.downloadResolveGeneration;
    const toPath = (entry: SFTPFileEntry): string =>
      basePath === '/' ? `/${entry.name}` : `${basePath}/${entry.name}`;

    let hasResolvedDir = false;
    const validEntries: SFTPFileEntry[] = [];

    for (const entry of entries) {
      if (
        !this.visible ||
        !this.sftpReady ||
        this.navigationGeneration !== navGen ||
        this.downloadResolveGeneration !== resolveGen
      ) {
        return;
      }
      if (!entry.isLink) {
        validEntries.push(entry);
        continue;
      }
      const target = await this.linkResolver.resolve(toPath(entry));
      if (
        !this.visible ||
        !this.sftpReady ||
        this.navigationGeneration !== navGen ||
        this.downloadResolveGeneration !== resolveGen
      ) {
        return;
      }
      if (!target) continue;
      if (target.type === 'dir') {
        hasResolvedDir = true;
      }
      validEntries.push(entry);
    }

    if (validEntries.length === 0) return;

    if (hasResolvedDir) {
      const paths = validEntries.map(toPath);
      if (paths.length > SFTP_ARCHIVE_POLICY.maxTopLevelPaths) {
        this.showError(
          t('sftp.archiveTooManyItems', { max: SFTP_ARCHIVE_POLICY.maxTopLevelPaths })
        );
        return;
      }
      const filename = buildArchiveFilename(
        basePath,
        validEntries.map((entry) => entry.name)
      );
      this.queueDownloadArchive(paths, filename);
      return;
    }

    validEntries.forEach((entry) => {
      this.queueDownloadFile(toPath(entry), entry.name);
    });
  }

  private enqueueDownloadTask(task: () => Promise<void>): void {
    const generation = this.downloadQueueGeneration;
    const queuedBehindExistingWork = this.downloadQueuePending > 0;
    this.downloadQueuePending++;

    if (queuedBehindExistingWork) {
      this.downloadQueuedFiles++;
      this.setQueueStatus();
    }

    const run = this.downloadQueueTail.then(async () => {
      if (queuedBehindExistingWork) {
        this.downloadQueuedFiles = Math.max(0, this.downloadQueuedFiles - 1);
        this.setQueueStatus();
      }
      if (generation !== this.downloadQueueGeneration || !this.visible) return;
      await task();
    });

    this.downloadQueueTail = run
      .catch((e) => {
        this.showError(
          t('sftp.downloadFailed', { message: e instanceof Error ? e.message : String(e) })
        );
      })
      .finally(() => {
        if (generation === this.downloadQueueGeneration) {
          this.downloadQueuePending = Math.max(0, this.downloadQueuePending - 1);
        }
      });

    void this.downloadQueueTail;
  }

  private queueDownloadFile(path: string, filename: string): void {
    this.enqueueDownloadTask(() => this.downloadFile(path, filename));
  }

  private queueDownloadArchive(paths: string[], filename: string): void {
    this.enqueueDownloadTask(() => this.downloadArchive(paths, filename));
  }

  private resetDownloadQueue(): void {
    this.downloadQueueGeneration++;
    this.downloadResolveGeneration++;
    this.linkResolver.cancel();
    this.downloadQueuePending = 0;
    this.downloadQueuedFiles = 0;
    this.downloadActive = false;
    this.downloadIsArchive = false;
    this.downloadCancelRequested = false;
    this.downloadQueueTail = Promise.resolve();
    this.rejectDownloadWaiter(t('sftp.downloadCancelled'));
  }

  private async downloadFile(path: string, filename: string): Promise<void> {
    this.downloadActive = true;
    this.downloadIsArchive = false;
    this.downloadCancelRequested = false;
    this.setQueueStatus();
    this.downloadWaiter = new Deferred<void>();
    this.downloadChunks = [];
    this.downloadFilename = filename;
    this.downloadStartedAt = performance.now();
    this.sendJSON({ type: 'sftp_download', path });
    this.showProgress(t('sftp.downloading', { name: filename }), 0);
    try {
      await this.downloadWaiter.promise;
    } catch {
      // The triggering SFTP error/close handler already updated the UI.
    } finally {
      this.downloadActive = false;
      this.downloadIsArchive = false;
      this.downloadCancelRequested = false;
      this.downloadChunks = [];
      this.downloadFilename = '';
    }
  }

  private async downloadArchive(paths: string[], filename: string): Promise<void> {
    this.downloadActive = true;
    this.downloadIsArchive = true;
    this.downloadCancelRequested = false;
    this.setQueueStatus();
    this.downloadWaiter = new Deferred<void>();
    this.downloadChunks = [];
    this.downloadFilename = filename;
    this.sendJSON({ type: 'sftp_download_archive', paths, filename });
    this.showProgress(t('sftp.archiveScanning', { name: filename }), 0);
    try {
      await this.downloadWaiter.promise;
    } catch {
      // The triggering SFTP error/close handler already updated the UI.
    } finally {
      this.downloadActive = false;
      this.downloadIsArchive = false;
      this.downloadCancelRequested = false;
      this.downloadChunks = [];
      this.downloadFilename = '';
    }
  }

  private onDownloadScan(
    filename: string | undefined,
    files: number,
    dirs: number,
    bytes: number
  ): void {
    if (!this.downloadActive || this.downloadCancelRequested) return;
    if (typeof filename === 'string' && filename) {
      this.downloadFilename = filename;
    }
    const safeFiles = Number.isFinite(files) ? Math.max(0, Math.floor(files)) : 0;
    const safeDirs = Number.isFinite(dirs) ? Math.max(0, Math.floor(dirs)) : 0;
    const safeBytes = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
    if (safeFiles === 0 && safeDirs === 0) {
      this.showProgress(t('sftp.archiveScanning', { name: this.downloadFilename }), 0);
      return;
    }
    this.showProgress(
      t('sftp.archiveScanningProgress', {
        files: safeFiles,
        dirs: safeDirs,
        size: this.formatSize(safeBytes),
      }),
      0
    );
  }

  private onDownloadStart(filename: string, isArchive = false): void {
    if (this.downloadCancelRequested) return;
    this.downloadFilename = filename;
    this.downloadIsArchive = isArchive;
    this.downloadChunks = [];
    this.showProgress(
      t(isArchive ? 'sftp.archiving' : 'sftp.downloading', { name: filename }),
      0
    );
  }

  private onDownloadProgress(
    loaded: number,
    total: number,
    isArchive = false,
    completedFiles?: number,
    totalFiles?: number
  ): void {
    if (this.downloadCancelRequested) return;
    if (isArchive || this.downloadIsArchive) {
      const percent = total > 0 ? Math.min(100, (loaded / total) * 100) : 0;
      const progressPercent = this.container.querySelector('[data-sftp-progress-percent]')!;
      const progressBar = this.container.querySelector('[data-sftp-progress-bar]')! as HTMLElement;
      const progressText = this.container.querySelector('[data-sftp-progress-text]')!;

      progressPercent.textContent = Math.round(percent) + '%';
      progressBar.style.width = percent + '%';

      const loadedStr = this.formatSize(loaded);
      const totalStr = this.formatSize(total);
      if (
        typeof completedFiles === 'number' &&
        typeof totalFiles === 'number' &&
        totalFiles > 0
      ) {
        progressText.textContent = t('sftp.archiveProgress', {
          name: this.downloadFilename,
          completed: completedFiles,
          total: totalFiles,
          loaded: loadedStr,
          totalSize: totalStr,
        });
      } else {
        progressText.textContent = `${t('sftp.archiving', { name: this.downloadFilename })} (${loadedStr} / ${totalStr})`;
      }
      return;
    }
    this.updateProgress(loaded, total);
  }

  private onDownloadDone(
    filename: string,
    options: { isArchive?: boolean; skippedCount?: number } = {}
  ): void {
    if (this.downloadCancelRequested || !this.downloadWaiter) {
      this.downloadChunks = [];
      this.downloadFilename = '';
      this.downloadActive = false;
      this.downloadIsArchive = false;
      this.downloadCancelRequested = false;
      this.hideProgress();
      this.setIdleStatus(t('sftp.downloadCancelled'));
      this.resolveDownloadWaiter();
      return;
    }

    const isArchive = options.isArchive === true || this.downloadIsArchive;
    const blob = new Blob(this.downloadChunks, {
      type: isArchive ? 'application/zip' : 'application/octet-stream',
    });
    if (!isArchive) this.recordTransfer?.(blob.size, performance.now() - this.downloadStartedAt, 'download');
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_URL_REVOKE_DELAY_MS);

    this.downloadChunks = [];
    this.downloadFilename = '';
    this.downloadActive = false;
    this.downloadIsArchive = false;
    this.hideProgress();
    this.setIdleStatus(this.getItemsStatus());
    if (options.skippedCount && options.skippedCount > 0) {
      notify(t('sftp.archiveSkippedNotice', { name: filename, skipped: options.skippedCount }), {
        variant: 'warning',
      });
    }
    this.resolveDownloadWaiter();
  }

  private onDownloadCancelled(): void {
    this.downloadChunks = [];
    this.downloadFilename = '';
    this.downloadActive = false;
    this.downloadIsArchive = false;
    this.downloadCancelRequested = false;
    this.hideProgress();
    this.setIdleStatus(t('sftp.downloadCancelled'));
    this.resolveDownloadWaiter();
  }

  private resolveDownloadWaiter(): void {
    this.downloadWaiter?.resolve();
    this.downloadWaiter = null;
  }

  private rejectDownloadWaiter(message: string): void {
    this.downloadWaiter?.reject(new Error(message));
    this.downloadWaiter = null;
  }

  // ==================== 在线编辑 ====================

  private editSelected(): void {
    const selected = [...this.selectedEntries.values()];
    if (selected.length !== 1 || selected[0].isDir) return;
    void this.openEntry(selected[0], 'edit');
  }

  private async openEntry(
    entry: SFTPFileEntry,
    action: 'open' | 'download' | 'edit' = 'open'
  ): Promise<void> {
    this.linkResolver.cancel();
    if (!this.visible || !this.sftpReady) return;
    const path = this.currentPath === '/' ? `/${entry.name}` : `${this.currentPath}/${entry.name}`;
    let isDir = entry.isDir;
    let size = entry.size;
    if (entry.isLink) {
      const target = await this.linkResolver.resolve(path);
      if (!target) return;
      isDir = target.type === 'dir';
      size = target.size;
    }

    // Target type is only for opening; never mutate isDir/type used by link deletion.
    if (isDir) {
      this.navigate(path);
    } else if (action === 'download') {
      this.queueDownloadFile(path, entry.name);
    } else {
      await this.openEditorForFile(path, entry.name, size, {
        fallbackToDownload: action === 'open',
      });
    }
  }

  private openEditorForFile(
    path: string,
    filename: string,
    knownSize: number,
    options: { fallbackToDownload?: boolean } = {}
  ): Promise<void> {
    return this.editorCoordinator.openEditorForFile(path, filename, knownSize, options);
  }

  private closeActiveEditor(): void {
    this.editorCoordinator.closeActiveEditor();
  }

  private resetEditState(): void {
    this.editorCoordinator.resetEditState();
  }

  private cancelCurrentTransfer(): void {
    const batch = this.droppedUpload;
    if (batch?.running && (batch.inFile || !this.downloadActive)) {
      batch.controller.abort();
      if (batch.inFile) this.uploadWaiter.reject(t('sftp.uploadCancelled'));
      this.setStatus(t('sftp.uploadCancelled'));
      return;
    }
    if (this.uploadActive) {
      this.uploadCancelRequested = true;
      this.uploadCancelConfirmed = true;
      this.uploadWaiter.reject(t('sftp.uploadCancelled'));
      if (!this.uploadCancelWaiter) {
        this.uploadCancelWaiter = new Deferred<void>();
      }
      this.sendJSON({ type: 'sftp_upload_cancel' });
      this.hideProgress();
      this.setIdleStatus(t('sftp.uploadCancelled'));
      return;
    }

    if (this.downloadActive) {
      this.downloadCancelRequested = true;
      this.sendJSON({ type: 'sftp_download_cancel' });
      this.downloadChunks = [];
      this.downloadFilename = '';
      this.hideProgress();
      this.setIdleStatus(t('sftp.downloadCancelled'));
    }
  }

  // Upload callbacks
  private onUploadReady(): void {
    this.uploadWaiter.resolveReady();
  }

  private onUploadProgress(loaded: number, total: number): void {
    this.updateProgress(loaded, total);
    this.uploadWaiter.resolveProgress(loaded);
  }

  private onUploadComplete(path?: string, _hash?: string, hashMatch?: boolean): void {
    this.uploadWaiter.resolveComplete();
    if (this.droppedUpload?.inFile) {
      if (hashMatch === false && path) {
        notify(t('sftp.hashMismatch', { name: path.split('/').pop() || path }), { variant: 'warning', duration: 6000 });
      }
      return;
    }
    this.uploadActive = false;
    this.uploadCancelRequested = false;
    this.uploadCancelConfirmed = false;
    this.uploadCancelWaiter = null;
    this.hideProgress();
    this.setIdleStatus(this.getItemsStatus());
    this.refresh();

    const filename = path ? path.split('/').pop() || path : '';
    if (hashMatch === true && filename) {
      notify(t('sftp.hashVerified', { name: filename }), { variant: 'success', duration: 3000 });
    } else if (hashMatch === false && filename) {
      notify(t('sftp.hashMismatch', { name: filename }), { variant: 'warning', duration: 6000 });
    }
  }

  private onUploadCancelled(): void {
    this.uploadCancelConfirmed = true;
    this.uploadActive = false;
    this.uploadWaiter.reject(t('sftp.uploadCancelled'));
    this.hideProgress();
    this.setIdleStatus(t('sftp.uploadCancelled'));
    this.resolveUploadCancelWaiter();
  }

  private rejectUploadWaiter(message: string): void {
    this.uploadCancelConfirmed = true;
    this.uploadWaiter.reject(message);
    this.resolveUploadCancelWaiter();
  }

  private waitForUploadCancel(): Promise<void> {
    if (this.uploadCancelConfirmed) {
      return Promise.resolve();
    }
    if (!this.uploadCancelWaiter) {
      this.uploadCancelWaiter = new Deferred<void>();
    }
    return this.uploadCancelWaiter.promise;
  }

  private resolveUploadCancelWaiter(): void {
    this.uploadCancelWaiter?.resolve();
    this.uploadCancelWaiter = null;
  }

  // Delete
  private async deleteSelected(): Promise<void> {
    const entries = [...this.selectedEntries.values()];
    if (entries.length === 0) return;

    const confirmed = await confirmDeleteItems(entries.map((e) => e.name));
    if (!confirmed) return;

    this.pendingDeleteCount = entries.length;
    for (const entry of entries) {
      const path =
        this.currentPath === '/' ? `/${entry.name}` : `${this.currentPath}/${entry.name}`;
      this.sendJSON({ type: entry.isDir ? 'sftp_rmdir' : 'sftp_delete', path });
    }
  }

  private onDeleteResult(_path: string): void {
    this.pendingDeleteCount = Math.max(0, this.pendingDeleteCount - 1);
    if (this.pendingDeleteCount === 0) {
      this.setStatus(t('sftp.deleted'));
      this.clearSelection();
      this.refresh();
    }
  }

  // Rename
  private async showRenameDialog(): Promise<void> {
    const selected = [...this.selectedEntries.values()];
    if (selected.length !== 1) return;
    const entry = selected[0];

    const newName = await promptRename(entry.name);
    if (!newName || newName === entry.name) return;

    const oldPath =
      this.currentPath === '/' ? `/${entry.name}` : `${this.currentPath}/${entry.name}`;
    const newPath = this.currentPath === '/' ? `/${newName}` : `${this.currentPath}/${newName}`;

    this.sendJSON({ type: 'sftp_rename', oldPath, newPath });
  }

  private onRenameResult(): void {
    this.setStatus(t('sftp.renamed'));
    this.clearSelection();
    this.refresh();
  }

  // Sorting
  private toggleSort(field: SFTPSortField): void {
    if (this.sortOptions.field === field) {
      this.sortOptions.direction = this.sortOptions.direction === 'asc' ? 'desc' : 'asc';
    } else {
      this.sortOptions.field = field;
      this.sortOptions.direction = field === 'name' ? 'asc' : 'desc';
    }
    this.updateSortHeaderUI();
    this.renderEntries();
  }

  private updateSortHeaderUI(): void {
    const fields: SFTPSortField[] = ['name', 'size', 'mtime'];
    for (const f of fields) {
      const btn = this.container.querySelector(`[data-sftp-sort-${f}]`);
      if (!btn) continue;
      const icon = btn.querySelector('.sftp-sort-icon') as HTMLElement | null;
      if (!icon) continue;

      if (this.sortOptions.field === f) {
        icon.classList.remove('hidden');
        icon.textContent = this.sortOptions.direction === 'asc' ? 'arrow_upward' : 'arrow_downward';
        btn.classList.add('text-primary-container');
        btn.classList.remove('text-on-surface-variant');
      } else {
        icon.classList.add('hidden');
        btn.classList.remove('text-primary-container');
        btn.classList.add('text-on-surface-variant');
      }
    }
  }

  // Breadcrumbs
  private renderBreadcrumbs(path: string): void {
    const breadcrumbsEl = this.container.querySelector('[data-sftp-breadcrumbs]');
    if (!breadcrumbsEl) return;

    const crumbs = parsePathBreadcrumbs(path);
    breadcrumbsEl.innerHTML = crumbs
      .map((crumb, idx) => {
        const isLast = idx === crumbs.length - 1;
        const isRoot = idx === 0;
        return `
          <button type="button" class="sftp-crumb-item flex items-center px-1 py-0.5 rounded hover:bg-surface-variant text-[12px] cursor-pointer transition-colors ${isLast ? 'text-primary-container font-semibold' : 'text-on-surface-variant'}" data-path="${this.escapeHtml(crumb.path)}" title="${this.escapeHtml(crumb.path)}">
            ${isRoot ? '<span class="material-symbols-outlined" style="font-size: 15px; font-variation-settings: \'FILL\' 1;">storage</span>' : this.escapeHtml(crumb.name)}
          </button>
          ${isLast ? '' : '<span class="text-on-surface-variant/40 text-[10px] select-none mx-0.5">/</span>'}
        `;
      })
      .join('');

    breadcrumbsEl.querySelectorAll('.sftp-crumb-item').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const targetPath = (el as HTMLElement).dataset.path;
        if (targetPath && targetPath !== this.currentPath) {
          this.navigate(targetPath);
        }
      });
    });
  }

  private showPathInput(): void {
    const breadcrumbsEl = this.container.querySelector('[data-sftp-breadcrumbs]');
    const pathInput = this.container.querySelector('[data-sftp-path-input]') as HTMLInputElement | null;
    if (!breadcrumbsEl || !pathInput) return;
    breadcrumbsEl.classList.add('hidden');
    pathInput.classList.remove('hidden');
    pathInput.value = this.currentPath;
    pathInput.focus();
    pathInput.select();
  }

  private showBreadcrumbs(): void {
    const breadcrumbsEl = this.container.querySelector('[data-sftp-breadcrumbs]');
    const pathInput = this.container.querySelector('[data-sftp-path-input]') as HTMLInputElement | null;
    if (!breadcrumbsEl || !pathInput) return;
    pathInput.classList.add('hidden');
    breadcrumbsEl.classList.remove('hidden');
  }

  // New File
  private async showNewFileDialog(): Promise<void> {
    const name = await promptNewFileName();
    if (!name) return;

    const path = this.currentPath === '/' ? `/${name}` : `${this.currentPath}/${name}`;
    const emptyFile = new File([new Uint8Array(0)], name, { type: 'text/plain' });

    try {
      const ok = await this.enqueueUploadTask(emptyFile, this.currentPath, {
        overwriteFirst: false,
        reportError: true,
      });
      if (!ok) return;

      this.refresh();
      await this.openEditorForFile(path, name, 0);
    } catch (e) {
      notify(t('sftp.newFileFailed', { message: e instanceof Error ? e.message : String(e) }), {
        variant: 'danger',
      });
    }
  }

  // Mkdir
  private async showMkdirDialog(): Promise<void> {
    const name = await promptMkdirName();
    if (!name) return;

    const path = this.currentPath === '/' ? `/${name}` : `${this.currentPath}/${name}`;
    this.sendJSON({ type: 'sftp_mkdir', path });
  }

  private onMkdirResult(_path: string): void {
    this.refresh();
  }

  // UI helpers
  private showLoading(): void {
    this.container.querySelector('[data-sftp-loading]')!.classList.remove('hidden');
    this.container.querySelector('[data-sftp-loading]')!.classList.add('flex');
    this.container.querySelector('[data-sftp-empty]')!.classList.add('hidden');
    this.container.querySelector('[data-sftp-error]')!.classList.add('hidden');
    this.container.querySelector('[data-sftp-entries]')!.innerHTML = '';
  }

  private hideLoading(): void {
    this.container.querySelector('[data-sftp-loading]')!.classList.add('hidden');
    this.container.querySelector('[data-sftp-loading]')!.classList.remove('flex');
  }

  private showError(message: string): void {
    const errorEl = this.container.querySelector('[data-sftp-error]')!;
    const errorText = this.container.querySelector('[data-sftp-error-text]')!;
    errorText.textContent = formatSFTPErrorMessage(message);
    errorEl.classList.remove('hidden');
    errorEl.classList.add('flex');
    this.hideLoading();
    this.setStatus(t('sftp.statusError'));
  }

  private hideError(): void {
    this.container.querySelector('[data-sftp-error]')!.classList.add('hidden');
    this.container.querySelector('[data-sftp-error]')!.classList.remove('flex');
  }

  private showProgress(text: string, percent: number): void {
    this.progressTitle = text;
    const container = this.container.querySelector('[data-sftp-progress-container]')!;
    const progressText = this.container.querySelector('[data-sftp-progress-text]')!;
    const progressPercent = this.container.querySelector('[data-sftp-progress-percent]')!;
    const progressBar = this.container.querySelector('[data-sftp-progress-bar]')! as HTMLElement;

    container.classList.remove('hidden');
    progressText.textContent = text;
    progressPercent.textContent = Math.round(percent) + '%';
    progressBar.style.width = percent + '%';
  }

  private formatSpeed(bytesPerSec: number): string {
    if (bytesPerSec <= 0) return '';
    return `${this.formatSize(bytesPerSec)}/s`;
  }

  private formatETA(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    if (seconds < 60) return t('sftp.etaSeconds', { seconds });
    if (seconds < 3600) {
      const minutes = Math.floor(seconds / 60);
      const remainingSec = Math.floor(seconds % 60);
      return t('sftp.etaMinutes', { minutes, seconds: remainingSec });
    }
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    return t('sftp.etaHours', { hours, minutes });
  }

  private updateProgressWithSpeed(loaded: number, total: number, bytesPerSec?: number): void {
    const percent = total > 0 ? (loaded / total) * 100 : 0;
    const progressPercent = this.container.querySelector('[data-sftp-progress-percent]')!;
    const progressBar = this.container.querySelector('[data-sftp-progress-bar]')! as HTMLElement;
    const progressText = this.container.querySelector('[data-sftp-progress-text]')!;

    progressPercent.textContent = Math.round(percent) + '%';
    progressBar.style.width = percent + '%';

    const loadedStr = this.formatSize(loaded);
    const totalStr = this.formatSize(total);
    const speedStr = bytesPerSec && bytesPerSec > 0 ? ` · ${this.formatSpeed(bytesPerSec)}` : '';
    const remainingBytes = total - loaded;
    const etaStr =
      bytesPerSec && bytesPerSec > 0 && remainingBytes > 0
        ? ` · ${this.formatETA(Math.ceil(remainingBytes / bytesPerSec))}`
        : '';

    progressText.textContent = `${this.progressTitle} (${loadedStr} / ${totalStr}${speedStr}${etaStr})`;
  }

  private updateProgress(loaded: number, total: number): void {
    const percent = total > 0 ? (loaded / total) * 100 : 0;
    const progressPercent = this.container.querySelector('[data-sftp-progress-percent]')!;
    const progressBar = this.container.querySelector('[data-sftp-progress-bar]')! as HTMLElement;
    const progressText = this.container.querySelector('[data-sftp-progress-text]')!;

    progressPercent.textContent = Math.round(percent) + '%';
    progressBar.style.width = percent + '%';

    const loadedStr = this.formatSize(loaded);
    const totalStr = this.formatSize(total);
    progressText.textContent = `${this.progressTitle} (${loadedStr} / ${totalStr})`;
  }

  private hideProgress(): void {
    this.container.querySelector('[data-sftp-progress-container]')!.classList.add('hidden');
  }

  private setIdleStatus(fallback: string): void {
    if (this.setQueueStatus()) return;
    this.setStatus(fallback);
  }

  private setQueueStatus(): boolean {
    if (this.uploadQueuedFiles > 0) {
      this.setStatus(t('sftp.queuedUpload', { count: this.uploadQueuedFiles }));
      return true;
    }

    if (this.downloadQueuedFiles > 0) {
      this.setStatus(t('sftp.queuedDownload', { count: this.downloadQueuedFiles }));
      return true;
    }

    if (this.uploadActive) {
      this.setStatus(t('sftp.uploadingFiles'));
      return true;
    }

    if (this.downloadActive) {
      this.setStatus(t('sftp.downloadingFiles'));
      return true;
    }

    if (this.droppedUpload?.running) {
      this.setStatus(t('sftp.dropInProgress'));
      return true;
    }

    return false;
  }

  private setStatus(text: string): void {
    (this.container.querySelector('[data-sftp-status-text]') as HTMLElement).textContent = text;
  }

  private updateItemCount(_count: number): void {
    const dirs = this.entries.filter((e) => e.isDir).length;
    const files = this.entries.filter((e) => !e.isDir).length;
    (this.container.querySelector('[data-sftp-item-count]') as HTMLElement).textContent = t(
      'sftp.itemCounts',
      { dirs, files }
    );
  }

  private getItemsStatus(): string {
    return t('sftp.items', { count: this.entries.length });
  }

  private getFileIcon(filename: string): string {
    return getFileIcon(filename);
  }

  private formatSize(bytes: number): string {
    return formatSize(bytes);
  }

  private formatTimestamp(unixTime: number): string {
    return formatTimestamp(unixTime);
  }

  private escapeHtml(str: string): string {
    return escapeHtml(str);
  }

  dispose(): void {
    this.hideContextMenu();
    this.localeCleanup?.();
    this.localeCleanup = null;
    this.resetUploadQueue();
    this.resetDownloadQueue();
    this.editorCoordinator.dispose();
    this.closeWebSocket(1000, 'SFTP panel disposed');
    document.removeEventListener('keydown', this.keydownHandler);
    this.mobileLayout.removeEventListener('change', this.layoutChanged);
    this.entryRows.clear();
    this.highlightedNames.clear();
    this.container.remove();
  }
}
