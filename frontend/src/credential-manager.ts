import {
  CREDENTIAL_MAX_COUNT,
  CREDENTIAL_NAME_MAX_LENGTH,
  type CredentialKind,
  type CredentialSummary,
  formatKeyTypeLabel,
  normalizeCredentialCreateInput,
  normalizeCredentialUpdateInput,
  shortKeyFingerprint,
} from '../../src/credential-schema';
import { readApiJson } from './api-errors';
import { copyTextToClipboard } from './clipboard';
import { onLocaleChange, t } from './i18n';
import { bindPrivateKeyFile, preparePrivateKey } from './private-key-import';
import { confirmAction, notify } from './ui-feedback';

function escapeHtml(value: string): string {
  const el = document.createElement('div');
  el.textContent = value;
  return el.innerHTML;
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export interface CredentialManagerOptions {
  onChanged?: (credentials: CredentialSummary[], createdId?: number) => void;
  onFilterServers?: (credentialName: string) => void;
}

/**
 * SSH 凭据库管理弹窗（列表、新建、改名/轮换、删除引用保护、关联服务器查看）。
 */
export class CredentialManager {
  private readonly events = new AbortController();
  private modal: HTMLDivElement | null = null;
  private credentials: CredentialSummary[] = [];
  private viewMode: 'list' | 'form' = 'list';
  private editingId: number | null = null;
  private formKind: CredentialKind = 'publickey';
  private saving = false;
  private loading = false;
  private modalGeneration = 0;
  private expandedRefIds = new Set<number>();
  private resetKeyPicker?: () => void;
  private returnAfterCreate = false;

  constructor(private readonly options: CredentialManagerOptions = {}) {
    const unbind = onLocaleChange(() => {
      if (this.modal && !this.modal.classList.contains('hidden')) {
        this.renderStaticLabels();
        this.renderContent();
      }
    });
    this.events.signal.addEventListener('abort', unbind, { once: true });
  }

  getItems(): CredentialSummary[] {
    return this.credentials;
  }

  setItems(items: CredentialSummary[]): void {
    this.credentials = items;
  }

  async fetchCredentials(signal?: AbortSignal): Promise<CredentialSummary[]> {
    const combined = signal
      ? AbortSignal.any([this.events.signal, signal, AbortSignal.timeout(10000)])
      : AbortSignal.any([this.events.signal, AbortSignal.timeout(10000)]);
    const res = await fetch('/api/credentials', {
      cache: 'no-store',
      signal: combined,
    });
    const data = await readApiJson<CredentialSummary[]>(res, 'api.requestFailed');
    this.credentials = Array.isArray(data) ? data : [];
    return this.credentials;
  }

  async open(options?: { createKind?: CredentialKind; closeAfterCreate?: boolean }): Promise<void> {
    this.ensureModal();
    if (!this.modal) return;
    this.modalGeneration++;
    const gen = this.modalGeneration;
    this.returnAfterCreate = Boolean(options?.closeAfterCreate);
    this.modal.classList.remove('hidden');
    this.modal.classList.add('flex');

    if (options?.createKind) {
      this.openForm(null, options.createKind);
    } else {
      this.showListView();
    }

    this.loading = true;
    this.renderList();
    try {
      await this.fetchCredentials();
      if (gen !== this.modalGeneration) return;
      this.options.onChanged?.(this.credentials);
    } catch (error) {
      if (gen !== this.modalGeneration) return;
      notify(error instanceof Error ? error.message : t('api.requestFailed'), {
        variant: 'danger',
      });
    } finally {
      if (gen === this.modalGeneration) {
        this.loading = false;
        this.renderList();
      }
    }
  }

  close(): void {
    this.modalGeneration++;
    this.saving = false;
    this.returnAfterCreate = false;
    this.clearSecretInputs();
    if (!this.modal) return;
    this.modal.classList.add('hidden');
    this.modal.classList.remove('flex');
  }

  dispose(): void {
    this.close();
    this.events.abort();
    this.modal?.remove();
    this.modal = null;
  }

  private clearSecretInputs(): void {
    this.resetKeyPicker?.();
    const pwd = document.getElementById('cred-secret-password') as HTMLInputElement | null;
    if (pwd) pwd.value = '';
    const key = document.getElementById('cred-secret-key') as HTMLTextAreaElement | null;
    if (key) key.value = '';
  }

  private ensureModal(): void {
    if (this.modal) {
      this.renderStaticLabels();
      return;
    }
    const modal = document.createElement('div');
    modal.id = 'credential-manager-modal';
    modal.className =
      'app-modal responsive-modal hidden fixed inset-0 z-[120] items-center justify-center';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'cred-manager-title');
    modal.innerHTML = `
      <div class="modal-overlay absolute inset-0" data-cred-close></div>
      <div class="app-modal__panel app-modal__inset responsive-modal-panel cred-modal-panel z-10 w-full max-w-2xl mx-4 max-h-[85vh] flex flex-col overflow-hidden">
        <header class="app-modal__header mb-4">
          <div class="flex items-center gap-2 min-w-0 flex-1">
            <span class="material-symbols-outlined app-modal__icon" aria-hidden="true">vpn_key</span>
            <h2 id="cred-manager-title" class="app-modal__title"></h2>
          </div>
          <button type="button" id="cred-close-btn" data-cred-close class="app-modal__close" aria-label="">
            <span class="material-symbols-outlined" aria-hidden="true">close</span>
          </button>
        </header>

        <div class="cred-modal-body flex-1 min-h-0 overflow-y-auto custom-scrollbar pr-1">
          <div id="cred-list-view">
            <div class="flex flex-wrap items-center justify-between gap-2 mb-4">
              <p id="cred-list-summary" class="text-xs text-muted"></p>
              <button type="button" id="cred-add-btn" class="cyber-button text-primary py-1.5 px-3 text-xs font-bold tracking-[0.08em] uppercase flex items-center gap-1.5">
                <span class="material-symbols-outlined" style="font-size: 16px;" aria-hidden="true">add</span>
                <span id="cred-add-label"></span>
              </button>
            </div>
            <div id="cred-list-container" class="space-y-2.5"></div>
          </div>

          <form id="cred-form-view" class="hidden space-y-4">
            <div class="flex items-center justify-between gap-2">
              <button type="button" id="cred-form-back" class="cyber-button text-primary py-1 px-2.5 text-xs flex items-center gap-1">
                <span class="material-symbols-outlined" style="font-size: 15px;" aria-hidden="true">arrow_back</span>
                <span id="cred-form-back-label"></span>
              </button>
              <span id="cred-form-heading" class="text-xs font-bold text-primary tracking-[0.08em]"></span>
            </div>

            <div>
              <label for="cred-name-input" id="cred-name-label" class="block text-xs font-bold tracking-[0.1em] text-muted mb-2"></label>
              <input
                id="cred-name-input"
                type="text"
                maxlength="${CREDENTIAL_NAME_MAX_LENGTH}"
                class="terminal-input text-[13px] w-full"
                autocomplete="off"
                required
              />
            </div>

            <div>
              <span id="cred-kind-label" class="block text-xs font-bold tracking-[0.1em] text-muted mb-2"></span>
              <div id="cred-kind-tabs" class="server-choice-tabs">
                <button type="button" id="cred-kind-key" class="auth-tab auth-tab-active px-3 py-1 text-[11px] font-bold tracking-[0.1em] cursor-pointer transition-all" aria-pressed="true"></button>
                <button type="button" id="cred-kind-password" class="auth-tab px-3 py-1 text-[11px] font-bold tracking-[0.1em] cursor-pointer transition-all" aria-pressed="false"></button>
              </div>
              <p id="cred-kind-locked" class="hidden text-xs text-muted mt-1"></p>
            </div>

            <div id="cred-key-input-wrap">
              <label for="cred-secret-key" id="cred-key-label" class="block text-xs font-bold tracking-[0.1em] text-muted mb-2"></label>
              <textarea
                id="cred-secret-key"
                rows="5"
                class="terminal-input text-[11px] w-full"
                style="resize: vertical; border: 1px solid var(--border-strong); padding: 8px;"
              ></textarea>
              <div id="cred-key-picker" class="flex items-center gap-2 mt-2"></div>
            </div>

            <div id="cred-password-input-wrap" class="hidden">
              <label for="cred-secret-password" id="cred-password-label" class="block text-xs font-bold tracking-[0.1em] text-muted mb-2"></label>
              <input
                id="cred-secret-password"
                type="password"
                class="terminal-input text-[13px] w-full"
                placeholder="••••••••"
                autocomplete="new-password"
              />
            </div>

            <p id="cred-edit-hint" class="hidden text-xs text-muted"></p>

            <div class="flex justify-end gap-2 pt-3 border-t border-[var(--border)]">
              <button type="button" id="cred-form-cancel" class="cyber-button text-muted py-2 px-4 text-xs font-bold tracking-[0.08em]"></button>
              <button type="submit" id="cred-form-submit" class="cyber-button text-primary py-2 px-4 text-xs font-bold tracking-[0.08em] uppercase flex items-center gap-1.5"></button>
            </div>
          </form>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    this.modal = modal;

    const signal = this.events.signal;
    for (const closeEl of modal.querySelectorAll('[data-cred-close]')) {
      closeEl.addEventListener('click', () => this.close(), { signal });
    }
    modal.addEventListener(
      'keydown',
      (event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        if (this.viewMode === 'form' && !this.returnAfterCreate) {
          this.showListView();
        } else {
          this.close();
        }
      },
      { signal }
    );

    const keyPicker = modal.querySelector<HTMLElement>('#cred-key-picker');
    const keyTextarea = modal.querySelector<HTMLTextAreaElement>('#cred-secret-key');
    if (keyPicker && keyTextarea) {
      this.resetKeyPicker = bindPrivateKeyFile(
        keyPicker,
        keyTextarea,
        'cred-private-key-file',
        signal
      );
    }

    modal
      .querySelector('#cred-add-btn')
      ?.addEventListener('click', () => this.openForm(null, 'publickey'), { signal });
    modal
      .querySelector('#cred-form-back')
      ?.addEventListener('click', () => this.showListView(), { signal });
    modal.querySelector('#cred-form-cancel')?.addEventListener(
      'click',
      () => {
        if (this.returnAfterCreate) this.close();
        else this.showListView();
      },
      { signal }
    );
    modal
      .querySelector('#cred-kind-key')
      ?.addEventListener('click', () => this.setFormKind('publickey'), { signal });
    modal
      .querySelector('#cred-kind-password')
      ?.addEventListener('click', () => this.setFormKind('password'), { signal });
    modal.querySelector('#cred-form-view')?.addEventListener(
      'submit',
      (event) => {
        event.preventDefault();
        void this.handleSubmit();
      },
      { signal }
    );

    this.renderStaticLabels();
  }

  private renderStaticLabels(): void {
    if (!this.modal) return;
    const setText = (id: string, value: string) => {
      const el = document.getElementById(id);
      if (el) el.textContent = value;
    };
    setText('cred-manager-title', t('credentials.title'));
    const closeBtn = document.getElementById('cred-close-btn');
    if (closeBtn) {
      closeBtn.setAttribute('aria-label', t('common.close'));
      closeBtn.title = t('common.close');
    }
    setText('cred-add-label', t('credentials.add'));
    setText('cred-form-back-label', t('credentials.backToList'));
    setText('cred-name-label', t('credentials.name'));
    const nameInput = document.getElementById('cred-name-input') as HTMLInputElement | null;
    if (nameInput) nameInput.placeholder = t('credentials.namePlaceholder');
    setText('cred-kind-label', t('credentials.kind'));
    setText('cred-kind-key', t('common.privateKey'));
    setText('cred-kind-password', t('common.password'));
    setText('cred-key-label', t('common.privateKey'));
    const keyArea = document.getElementById('cred-secret-key') as HTMLTextAreaElement | null;
    if (keyArea) keyArea.placeholder = t('auth.keyPlaceholder');
    setText('cred-password-label', t('common.password'));
    setText('cred-edit-hint', t('credentials.editSecretHint'));
    setText('cred-form-cancel', t('common.cancel'));
  }

  private renderContent(): void {
    if (this.viewMode === 'list') this.renderList();
    else this.syncFormChrome();
  }

  private showListView(): void {
    this.viewMode = 'list';
    this.editingId = null;
    this.returnAfterCreate = false;
    this.clearSecretInputs();
    document.getElementById('cred-list-view')?.classList.remove('hidden');
    document.getElementById('cred-form-view')?.classList.add('hidden');
    this.renderList();
  }

  private openForm(item: CredentialSummary | null, defaultKind: CredentialKind = 'publickey'): void {
    this.viewMode = 'form';
    this.editingId = item ? item.id : null;
    this.formKind = item ? item.kind : defaultKind;
    this.clearSecretInputs();

    const nameInput = document.getElementById('cred-name-input') as HTMLInputElement | null;
    if (nameInput) nameInput.value = item ? item.name : '';

    document.getElementById('cred-list-view')?.classList.add('hidden');
    document.getElementById('cred-form-view')?.classList.remove('hidden');
    this.syncFormChrome();
    nameInput?.focus({ preventScroll: true });
  }

  private setFormKind(kind: CredentialKind): void {
    if (this.editingId !== null) return;
    this.formKind = kind;
    this.syncFormChrome();
  }

  private syncFormChrome(): void {
    const isEditing = this.editingId !== null;
    const heading = document.getElementById('cred-form-heading');
    if (heading) {
      heading.textContent = isEditing ? t('credentials.editTitle') : t('credentials.addTitle');
    }
    const kindTabs = document.getElementById('cred-kind-tabs');
    const kindLocked = document.getElementById('cred-kind-locked');
    kindTabs?.classList.toggle('hidden', isEditing);
    kindLocked?.classList.toggle('hidden', !isEditing);
    if (kindLocked && isEditing) {
      kindLocked.textContent =
        this.formKind === 'publickey'
          ? t('credentials.kindLockedKey')
          : t('credentials.kindLockedPassword');
    }

    const keyBtn = document.getElementById('cred-kind-key');
    const pwdBtn = document.getElementById('cred-kind-password');
    keyBtn?.classList.toggle('auth-tab-active', this.formKind === 'publickey');
    keyBtn?.setAttribute('aria-pressed', String(this.formKind === 'publickey'));
    pwdBtn?.classList.toggle('auth-tab-active', this.formKind === 'password');
    pwdBtn?.setAttribute('aria-pressed', String(this.formKind === 'password'));

    document
      .getElementById('cred-key-input-wrap')
      ?.classList.toggle('hidden', this.formKind !== 'publickey');
    document
      .getElementById('cred-password-input-wrap')
      ?.classList.toggle('hidden', this.formKind !== 'password');
    document.getElementById('cred-edit-hint')?.classList.toggle('hidden', !isEditing);

    const submitBtn = document.getElementById('cred-form-submit') as HTMLButtonElement | null;
    if (submitBtn) {
      submitBtn.disabled = this.saving;
      const icon = this.saving ? 'progress_activity' : 'save';
      const spinClass = this.saving ? ' animate-spin' : '';
      const label = this.saving
        ? t('server.saving')
        : isEditing
          ? t('server.update')
          : t('credentials.save');
      submitBtn.innerHTML = `<span class="material-symbols-outlined${spinClass}" style="font-size: 16px;" aria-hidden="true">${icon}</span><span>${escapeHtml(label)}</span>`;
    }
  }

  private renderList(): void {
    const summary = document.getElementById('cred-list-summary');
    const container = document.getElementById('cred-list-container');
    const addBtn = document.getElementById('cred-add-btn') as HTMLButtonElement | null;
    if (!container) return;

    if (summary) {
      summary.textContent = t('credentials.summary', {
        count: this.credentials.length,
        max: CREDENTIAL_MAX_COUNT,
      });
    }
    if (addBtn) {
      addBtn.disabled = this.credentials.length >= CREDENTIAL_MAX_COUNT;
    }

    if (this.loading && this.credentials.length === 0) {
      container.innerHTML = `<div class="text-xs text-muted py-8 text-center">${escapeHtml(t('credentials.loading'))}</div>`;
      return;
    }

    if (this.credentials.length === 0) {
      container.innerHTML = `
        <div class="cred-empty-state text-center py-10 px-4 border border-dashed border-[var(--border)]">
          <span class="material-symbols-outlined text-muted mb-2" style="font-size: 28px;" aria-hidden="true">vpn_key</span>
          <p class="text-xs text-muted mb-1">${escapeHtml(t('credentials.empty'))}</p>
          <p class="text-[11px] text-dim">${escapeHtml(t('credentials.emptyHint'))}</p>
        </div>
      `;
      return;
    }

    container.innerHTML = this.credentials.map((item) => this.renderCard(item)).join('');

    for (const item of this.credentials) {
      document.getElementById(`cred-edit-${item.id}`)?.addEventListener('click', () => {
        this.openForm(item);
      });
      document.getElementById(`cred-delete-${item.id}`)?.addEventListener('click', () => {
        void this.handleDelete(item);
      });
      document.getElementById(`cred-copy-fp-${item.id}`)?.addEventListener('click', async () => {
        if (!item.key_fingerprint) return;
        const ok = await copyTextToClipboard(item.key_fingerprint);
        notify(t(ok ? 'credentials.fingerprintCopied' : 'credentials.fingerprintCopyFailed'), {
          variant: ok ? 'success' : 'danger',
          duration: 1600,
        });
      });
      document.getElementById(`cred-usage-toggle-${item.id}`)?.addEventListener('click', () => {
        if (this.expandedRefIds.has(item.id)) this.expandedRefIds.delete(item.id);
        else this.expandedRefIds.add(item.id);
        this.renderList();
      });
      document.getElementById(`cred-filter-servers-${item.id}`)?.addEventListener('click', () => {
        this.close();
        this.options.onFilterServers?.(item.name);
      });
    }
  }

  private renderCard(item: CredentialSummary): string {
    const isKey = item.kind === 'publickey';
    const kindIcon = isKey ? 'vpn_key' : 'password';
    const kindBadge = isKey ? 'KEY' : 'PWD';
    const keyTypeLabel = formatKeyTypeLabel(item.key_type);
    const shortFp = shortKeyFingerprint(item.key_fingerprint);
    const expanded = this.expandedRefIds.has(item.id);
    const certBadge =
      isKey && item.has_certificate
        ? `<span class="text-[10px] font-bold tracking-[0.06em] text-[var(--accent-secondary)] border border-[var(--accent-secondary)] px-1.5 py-0.5">CERT</span>`
        : '';

    const metaRow = isKey
      ? `<div class="flex flex-wrap items-center gap-2 text-[11px] text-muted mt-1.5">
          ${keyTypeLabel ? `<span class="font-mono text-on-surface">${escapeHtml(keyTypeLabel)}</span>` : ''}
          ${
            shortFp
              ? `<button type="button" id="cred-copy-fp-${item.id}" class="cred-fp-btn font-mono text-[11px] text-muted hover:text-primary inline-flex items-center gap-1 cursor-pointer" title="${escapeAttr(item.key_fingerprint || '')}">
                  <span class="material-symbols-outlined" style="font-size: 13px;" aria-hidden="true">fingerprint</span>
                  <span>${escapeHtml(shortFp)}</span>
                  <span class="material-symbols-outlined" style="font-size: 12px;" aria-hidden="true">content_copy</span>
                </button>`
              : ''
          }
        </div>`
      : '';

    const usageText =
      item.usage_count > 0
        ? t('credentials.usedByCount', { count: item.usage_count })
        : t('credentials.unused');

    const usageControl =
      item.usage_count > 0
        ? `<button type="button" id="cred-usage-toggle-${item.id}" class="text-[11px] text-[var(--accent)] hover:underline inline-flex items-center gap-1 cursor-pointer" aria-expanded="${expanded}">
            <span class="material-symbols-outlined" style="font-size: 13px;" aria-hidden="true">link</span>
            <span>${escapeHtml(usageText)}</span>
          </button>`
        : `<span class="text-[11px] text-dim">${escapeHtml(usageText)}</span>`;

    const expandedServers =
      expanded && item.servers.length > 0
        ? `<div class="mt-2.5 pt-2.5 border-t border-[var(--border)] flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap gap-1.5">
              ${item.servers
                .map(
                  (s) =>
                    `<span class="text-[10px] text-on-surface border border-[var(--border-strong)] px-2 py-0.5">${escapeHtml(s.name)}</span>`
                )
                .join('')}
            </div>
            <button type="button" id="cred-filter-servers-${item.id}" class="text-[11px] text-primary hover:underline inline-flex items-center gap-1 cursor-pointer">
              <span class="material-symbols-outlined" style="font-size: 13px;" aria-hidden="true">search</span>
              <span>${escapeHtml(t('credentials.filterServers'))}</span>
            </button>
          </div>`
        : '';

    return `
      <div class="cred-card p-3.5 border border-[var(--border)] bg-[var(--bg-elevated)]" id="cred-card-${item.id}">
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="text-xs font-bold text-primary truncate max-w-full" title="${escapeAttr(item.name)}">${escapeHtml(item.name)}</span>
              <span class="shrink-0 text-[10px] font-bold tracking-[0.08em] text-muted border border-dim px-1.5 py-0.5 inline-flex items-center gap-1">
                <span class="material-symbols-outlined" style="font-size: 11px;" aria-hidden="true">${kindIcon}</span>
                ${kindBadge}
              </span>
              ${certBadge}
            </div>
            ${metaRow}
            <div class="mt-2 flex items-center gap-3 flex-wrap">
              ${usageControl}
            </div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" id="cred-edit-${item.id}" class="cyber-button text-primary py-1.5 px-2.5 text-[10px] font-bold flex items-center gap-1" title="${escapeAttr(t('credentials.editAction'))}" aria-label="${escapeAttr(t('credentials.editAction'))}">
              <span class="material-symbols-outlined" style="font-size: 14px;" aria-hidden="true">edit</span>
            </button>
            <button type="button" id="cred-delete-${item.id}" class="cyber-button py-1.5 px-2.5 text-[10px] font-bold flex items-center gap-1 text-error border-[var(--error)] hover:bg-[var(--error)] hover:text-[var(--bg)]" title="${escapeAttr(t('common.delete'))}" aria-label="${escapeAttr(t('common.delete'))}">
              <span class="material-symbols-outlined" style="font-size: 14px;" aria-hidden="true">delete</span>
            </button>
          </div>
        </div>
        ${expandedServers}
      </div>
    `;
  }

  private async handleSubmit(): Promise<void> {
    if (this.saving) return;
    const gen = this.modalGeneration;
    const editingId = this.editingId;
    const existing = editingId !== null ? this.credentials.find((c) => c.id === editingId) : null;

    const nameInput = document.getElementById('cred-name-input') as HTMLInputElement | null;
    const keyInput = document.getElementById('cred-secret-key') as HTMLTextAreaElement | null;
    const pwdInput = document.getElementById('cred-secret-password') as HTMLInputElement | null;
    const rawName = nameInput?.value ?? '';
    const rawSecret = this.formKind === 'publickey' ? (keyInput?.value ?? '') : (pwdInput?.value ?? '');
    const hasSecretInput =
      this.formKind === 'publickey' ? rawSecret.trim().length > 0 : rawSecret.length > 0;

    let finalSecret: string | undefined;
    if (editingId === null) {
      const check = normalizeCredentialCreateInput({
        name: rawName,
        kind: this.formKind,
        credential: rawSecret,
      });
      if (!check.ok) {
        notify(this.validationMessage(check.error), { variant: 'warning' });
        return;
      }
      finalSecret = check.value.credential;
    } else {
      const check = normalizeCredentialUpdateInput(this.formKind, {
        name: rawName,
        ...(hasSecretInput ? { credential: rawSecret } : {}),
      });
      if (!check.ok) {
        notify(this.validationMessage(check.error), { variant: 'warning' });
        return;
      }
      finalSecret = check.value.credential;
    }

    if (this.formKind === 'publickey' && finalSecret) {
      const prepared = await preparePrivateKey(finalSecret, true);
      if (!prepared || gen !== this.modalGeneration) return;
      finalSecret = prepared.key;
    }

    if (editingId !== null && finalSecret !== undefined && existing && existing.usage_count > 0) {
      const confirmed = await confirmAction({
        title: t('credentials.updateConfirmTitle'),
        message: t('credentials.updateConfirmMessage', {
          name: existing.name,
          count: existing.usage_count,
        }),
        confirmText: t('server.update'),
        cancelText: t('common.cancel'),
        variant: 'warning',
      });
      if (!confirmed || gen !== this.modalGeneration) return;
    }

    this.saving = true;
    this.syncFormChrome();

    try {
      const res =
        editingId === null
          ? await fetch('/api/credentials', {
              method: 'POST',
              redirect: 'manual',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: rawName.trim(),
                kind: this.formKind,
                credential: finalSecret,
              }),
            })
          : await fetch(`/api/credentials/${editingId}`, {
              method: 'PUT',
              redirect: 'manual',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: rawName.trim(),
                ...(finalSecret !== undefined ? { credential: finalSecret } : {}),
              }),
            });

      const saved = await readApiJson<CredentialSummary>(res, 'api.requestFailed');
      if (gen !== this.modalGeneration) return;

      await this.fetchCredentials();
      if (gen !== this.modalGeneration) return;

      this.options.onChanged?.(this.credentials, editingId === null ? saved.id : undefined);
      let savedMessage = t('credentials.updated');
      if (editingId === null) {
        savedMessage = t('credentials.created');
      } else if (finalSecret !== undefined) {
        savedMessage = t('credentials.updatedWithSecret', { count: saved.usage_count });
      }
      notify(savedMessage, { variant: 'success' });

      if (editingId === null && this.returnAfterCreate) {
        this.close();
      } else {
        this.showListView();
      }
    } catch (error) {
      if (gen === this.modalGeneration) {
        notify(error instanceof Error ? error.message : t('api.requestFailed'), {
          variant: 'danger',
        });
      }
    } finally {
      if (gen === this.modalGeneration) {
        this.saving = false;
        this.syncFormChrome();
      }
    }
  }

  private async handleDelete(item: CredentialSummary): Promise<void> {
    if (item.usage_count > 0) {
      const names = item.servers
        .slice(0, 5)
        .map((s) => s.name)
        .join('、');
      notify(
        t('credentials.deleteInUse', {
          count: item.usage_count,
          servers: names,
        }),
        { title: t('credentials.cannotDelete'), variant: 'warning', duration: 4500 }
      );
      return;
    }

    const confirmed = await confirmAction({
      title: t('credentials.deleteTitle'),
      message: t('credentials.deleteMessage', { name: item.name }),
      confirmText: t('common.delete'),
      cancelText: t('common.cancel'),
      variant: 'danger',
    });
    if (!confirmed) return;

    try {
      const res = await fetch(`/api/credentials/${item.id}`, {
        method: 'DELETE',
        redirect: 'manual',
      });
      await readApiJson<{ success?: boolean }>(res, 'api.requestFailed');
      this.expandedRefIds.delete(item.id);
      await this.fetchCredentials();
      this.options.onChanged?.(this.credentials);
      this.renderList();
      notify(t('credentials.deleted'), { variant: 'success' });
    } catch (error) {
      notify(error instanceof Error ? error.message : t('api.requestFailed'), {
        variant: 'danger',
      });
      await this.fetchCredentials().catch(() => null);
      this.renderList();
    }
  }

  private validationMessage(code: string): string {
    switch (code) {
      case 'nameRequired':
        return t('credentials.validationNameRequired');
      case 'nameTooLong':
        return t('credentials.validationNameTooLong', { max: CREDENTIAL_NAME_MAX_LENGTH });
      case 'credentialRequired':
        return this.formKind === 'publickey'
          ? t('auth.validationPrivateKey')
          : t('auth.validationPassword');
      case 'credentialTooLarge':
        return t('credentials.validationTooLarge');
      default:
        return t('api.requestFailed');
    }
  }
}
