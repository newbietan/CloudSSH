import {
  DEFAULT_REMIND_DAYS_BEFORE,
  type ExpiryNotifyChannel,
  type ExpiryReminderSettingsSummary,
  REMIND_DAYS_OPTIONS,
  type RemindDaysBefore,
  defaultReminderSummary,
  isValidNotifyChannel,
  isValidRemindDaysBefore,
  normalizeTimeZone,
  validateFeishuWebhookUrl,
  validateTelegramBotToken,
  validateTelegramChatId,
} from '../../src/server-expiry-schema';
import { formatTimestampWithRelative } from '../../src/server-memory-schema';
import { readApiJson } from './api-errors';
import { getLocale, localizedElement, onLocaleChange, t } from './i18n';
import { createModalHeader } from './modal-ui';
import { notify } from './ui-feedback';

function detectedBrowserTimezone(): string {
  try {
    return normalizeTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return 'UTC';
  }
}

/**
 * Account-level expiry reminder settings dialog (native <dialog class="app-modal">).
 * Supports in-app only ('none'), Telegram Bot, and Feishu/Lark custom bot webhooks.
 */
export class ExpiryReminderPanel {
  private dialog: HTMLDialogElement | null = null;
  private form: HTMLFormElement | null = null;
  private channelSelect!: HTMLSelectElement;
  private leadDaysSelect!: HTMLSelectElement;
  private timezoneHintEl!: HTMLElement;
  private telegramSection!: HTMLElement;
  private telegramTokenInput!: HTMLInputElement;
  private telegramTokenHint!: HTMLElement;
  private telegramChatInput!: HTMLInputElement;
  private feishuSection!: HTMLElement;
  private feishuWebhookInput!: HTMLInputElement;
  private feishuWebhookHint!: HTMLElement;
  private feishuSecretInput!: HTMLInputElement;
  private feishuSecretHint!: HTMLElement;
  private feishuClearSecretBtn!: HTMLButtonElement;
  private deliveryStatusEl!: HTMLElement;
  private feedbackEl!: HTMLElement;
  private testBtn!: HTMLButtonElement;
  private saveBtn!: HTMLButtonElement;

  private saved: ExpiryReminderSettingsSummary = defaultReminderSummary();
  private clearFeishuSecret = false;
  private loading = false;
  private saving = false;
  private testing = false;
  private generation = 0;

  constructor(private readonly onSaved?: (summary: ExpiryReminderSettingsSummary) => void) {
    onLocaleChange(() => {
      if (this.dialog?.open) {
        this.refreshDynamicCopy();
      }
    });
  }

  open(): void {
    if (!this.dialog) this.mount();
    const generation = ++this.generation;
    this.loading = true;
    this.saving = false;
    this.testing = false;
    this.clearFeishuSecret = false;
    this.setFeedback('', null);
    this.deliveryStatusEl.replaceChildren();
    this.deliveryStatusEl.classList.add('hidden');
    this.clearSecretInputs();
    this.syncControls();
    if (!this.dialog!.open) {
      this.dialog!.showModal();
    }
    void this.load(generation);
  }

  close(): void {
    this.generation++;
    this.clearSecretInputs();
    this.clearFeishuSecret = false;
    if (this.dialog?.open) this.dialog.close();
  }

  private clearSecretInputs(): void {
    if (this.telegramTokenInput) this.telegramTokenInput.value = '';
    if (this.feishuWebhookInput) this.feishuWebhookInput.value = '';
    if (this.feishuSecretInput) this.feishuSecretInput.value = '';
  }

  private mount(): void {
    const dialog = document.createElement('dialog');
    dialog.id = 'expiry-reminder-modal';
    dialog.className = 'app-modal';
    dialog.style.setProperty('--app-modal-width', '34rem');
    dialog.setAttribute('aria-labelledby', 'expiry-reminder-title');

    const panel = document.createElement('div');
    panel.className = 'app-modal__panel app-modal__inset';

    const { header } = createModalHeader('expiry-reminder-title', 'expiryReminder.title', () =>
      this.close()
    );
    header.classList.add('mb-4');

    const subtitle = localizedElement('p', 'expiryReminder.subtitle');
    subtitle.className = 'text-xs text-muted mb-4 leading-relaxed';

    const form = document.createElement('form');
    form.id = 'expiry-reminder-form';
    form.className = 'space-y-4';
    form.noValidate = true;

    // Top row: channel + advance days
    const topGrid = document.createElement('div');
    topGrid.className = 'expiry-reminder-top-grid';

    const channelGroup = document.createElement('div');
    const channelLabel = localizedElement('label', 'expiryReminder.channelLabel');
    channelLabel.htmlFor = 'expiry-reminder-channel';
    channelLabel.className = 'block text-xs font-bold tracking-[0.08em] text-muted mb-2';
    this.channelSelect = document.createElement('select');
    this.channelSelect.id = 'expiry-reminder-channel';
    this.channelSelect.className = 'terminal-input text-[13px] w-full cursor-pointer expiry-reminder-select';
    for (const [value, key] of [
      ['none', 'expiryReminder.channelNone'],
      ['telegram', 'expiryReminder.channelTelegram'],
      ['feishu', 'expiryReminder.channelFeishu'],
    ] as const) {
      const opt = localizedElement('option', key);
      opt.value = value;
      this.channelSelect.append(opt);
    }
    channelGroup.append(channelLabel, this.channelSelect);

    const leadGroup = document.createElement('div');
    const leadLabel = localizedElement('label', 'expiryReminder.leadDaysLabel');
    leadLabel.htmlFor = 'expiry-reminder-lead-days';
    leadLabel.className = 'block text-xs font-bold tracking-[0.08em] text-muted mb-2';
    this.leadDaysSelect = document.createElement('select');
    this.leadDaysSelect.id = 'expiry-reminder-lead-days';
    this.leadDaysSelect.className = 'terminal-input text-[13px] w-full cursor-pointer expiry-reminder-select';
    for (const days of REMIND_DAYS_OPTIONS) {
      const opt = document.createElement('option');
      opt.value = String(days);
      opt.textContent = t('expiryReminder.leadDaysOption', { days });
      this.leadDaysSelect.append(opt);
    }
    leadGroup.append(leadLabel, this.leadDaysSelect);

    topGrid.append(channelGroup, leadGroup);

    this.timezoneHintEl = document.createElement('p');
    this.timezoneHintEl.id = 'expiry-reminder-timezone';
    this.timezoneHintEl.className = 'text-[11px] text-muted';

    // Telegram fieldset
    this.telegramSection = document.createElement('div');
    this.telegramSection.id = 'expiry-reminder-telegram-fields';
    this.telegramSection.className = 'expiry-reminder-channel-box space-y-3 hidden';

    const tgTokenGroup = document.createElement('div');
    const tgTokenLabel = localizedElement('label', 'expiryReminder.telegramToken');
    tgTokenLabel.htmlFor = 'expiry-tg-token';
    tgTokenLabel.className = 'block text-xs font-bold tracking-[0.08em] text-muted mb-1.5';
    this.telegramTokenInput = document.createElement('input');
    this.telegramTokenInput.id = 'expiry-tg-token';
    this.telegramTokenInput.type = 'password';
    this.telegramTokenInput.autocomplete = 'new-password';
    this.telegramTokenInput.spellcheck = false;
    this.telegramTokenInput.className = 'terminal-input text-[13px] w-full font-mono';
    this.telegramTokenInput.dataset.i18nPlaceholder = 'expiryReminder.telegramTokenPlaceholder';
    this.telegramTokenInput.placeholder = t('expiryReminder.telegramTokenPlaceholder');
    this.telegramTokenHint = document.createElement('p');
    this.telegramTokenHint.id = 'expiry-tg-token-hint';
    this.telegramTokenHint.className = 'text-[11px] text-[var(--accent-secondary)] mt-1 hidden';
    tgTokenGroup.append(tgTokenLabel, this.telegramTokenInput, this.telegramTokenHint);

    const tgChatGroup = document.createElement('div');
    const tgChatLabel = localizedElement('label', 'expiryReminder.telegramChatId');
    tgChatLabel.htmlFor = 'expiry-tg-chat-id';
    tgChatLabel.className = 'block text-xs font-bold tracking-[0.08em] text-muted mb-1.5';
    this.telegramChatInput = document.createElement('input');
    this.telegramChatInput.id = 'expiry-tg-chat-id';
    this.telegramChatInput.type = 'text';
    this.telegramChatInput.autocomplete = 'off';
    this.telegramChatInput.spellcheck = false;
    this.telegramChatInput.className = 'terminal-input text-[13px] w-full font-mono';
    this.telegramChatInput.dataset.i18nPlaceholder = 'expiryReminder.telegramChatIdPlaceholder';
    this.telegramChatInput.placeholder = t('expiryReminder.telegramChatIdPlaceholder');
    const tgHelp = localizedElement('p', 'expiryReminder.telegramHelp');
    tgHelp.className = 'text-[11px] text-muted mt-1';
    tgChatGroup.append(tgChatLabel, this.telegramChatInput, tgHelp);

    this.telegramSection.append(tgTokenGroup, tgChatGroup);

    // Feishu fieldset
    this.feishuSection = document.createElement('div');
    this.feishuSection.id = 'expiry-reminder-feishu-fields';
    this.feishuSection.className = 'expiry-reminder-channel-box space-y-3 hidden';

    const fsWebhookGroup = document.createElement('div');
    const fsWebhookLabel = localizedElement('label', 'expiryReminder.feishuWebhook');
    fsWebhookLabel.htmlFor = 'expiry-feishu-webhook';
    fsWebhookLabel.className = 'block text-xs font-bold tracking-[0.08em] text-muted mb-1.5';
    this.feishuWebhookInput = document.createElement('input');
    this.feishuWebhookInput.id = 'expiry-feishu-webhook';
    this.feishuWebhookInput.type = 'url';
    this.feishuWebhookInput.autocomplete = 'off';
    this.feishuWebhookInput.spellcheck = false;
    this.feishuWebhookInput.className = 'terminal-input text-[13px] w-full font-mono';
    this.feishuWebhookInput.dataset.i18nPlaceholder = 'expiryReminder.feishuWebhookPlaceholder';
    this.feishuWebhookInput.placeholder = t('expiryReminder.feishuWebhookPlaceholder');
    this.feishuWebhookHint = document.createElement('p');
    this.feishuWebhookHint.id = 'expiry-feishu-webhook-hint';
    this.feishuWebhookHint.className = 'text-[11px] text-[var(--accent-secondary)] mt-1 hidden';
    const fsHelp = localizedElement('p', 'expiryReminder.feishuHelp');
    fsHelp.className = 'text-[11px] text-muted mt-1';
    fsWebhookGroup.append(fsWebhookLabel, this.feishuWebhookInput, this.feishuWebhookHint, fsHelp);

    const fsSecretGroup = document.createElement('div');
    const fsSecretHeader = document.createElement('div');
    fsSecretHeader.className = 'flex items-center justify-between gap-2 mb-1.5';
    const fsSecretLabel = localizedElement('label', 'expiryReminder.feishuSecret');
    fsSecretLabel.htmlFor = 'expiry-feishu-secret';
    fsSecretLabel.className = 'block text-xs font-bold tracking-[0.08em] text-muted';
    this.feishuClearSecretBtn = localizedElement('button', 'expiryReminder.feishuClearSecret');
    this.feishuClearSecretBtn.type = 'button';
    this.feishuClearSecretBtn.id = 'expiry-feishu-clear-secret';
    this.feishuClearSecretBtn.className = 'text-[11px] text-[var(--accent)] hover:underline cursor-pointer hidden';
    fsSecretHeader.append(fsSecretLabel, this.feishuClearSecretBtn);

    this.feishuSecretInput = document.createElement('input');
    this.feishuSecretInput.id = 'expiry-feishu-secret';
    this.feishuSecretInput.type = 'password';
    this.feishuSecretInput.autocomplete = 'new-password';
    this.feishuSecretInput.spellcheck = false;
    this.feishuSecretInput.className = 'terminal-input text-[13px] w-full font-mono';
    this.feishuSecretInput.dataset.i18nPlaceholder = 'expiryReminder.feishuSecretPlaceholder';
    this.feishuSecretInput.placeholder = t('expiryReminder.feishuSecretPlaceholder');
    this.feishuSecretHint = document.createElement('p');
    this.feishuSecretHint.id = 'expiry-feishu-secret-hint';
    this.feishuSecretHint.className = 'text-[11px] text-muted mt-1 hidden';
    fsSecretGroup.append(fsSecretHeader, this.feishuSecretInput, this.feishuSecretHint);

    this.feishuSection.append(fsWebhookGroup, fsSecretGroup);

    const privacyNote = localizedElement('p', 'expiryReminder.privacyNote');
    privacyNote.className = 'text-[11px] text-dim leading-relaxed';

    this.deliveryStatusEl = document.createElement('div');
    this.deliveryStatusEl.id = 'expiry-reminder-delivery-status';
    this.deliveryStatusEl.className = 'text-[11px] space-y-1 hidden';

    this.feedbackEl = document.createElement('div');
    this.feedbackEl.id = 'expiry-reminder-feedback';
    this.feedbackEl.className = 'text-xs hidden';
    this.feedbackEl.setAttribute('role', 'status');

    const actions = document.createElement('div');
    actions.className = 'expiry-reminder-actions';

    this.testBtn = document.createElement('button');
    this.testBtn.type = 'button';
    this.testBtn.id = 'expiry-reminder-test-btn';
    this.testBtn.className = 'cyber-button text-primary py-2.5 px-4 text-xs font-bold tracking-[0.08em] uppercase flex items-center justify-center gap-1.5';
    this.testBtn.innerHTML = `<span class="material-symbols-outlined" style="font-size:16px" aria-hidden="true">send</span><span data-i18n="expiryReminder.testBtn">${t('expiryReminder.testBtn')}</span>`;

    this.saveBtn = document.createElement('button');
    this.saveBtn.type = 'submit';
    this.saveBtn.id = 'expiry-reminder-save-btn';
    this.saveBtn.className = 'cyber-button py-2.5 px-5 text-xs font-bold tracking-[0.08em] uppercase flex items-center justify-center gap-1.5 bg-[var(--accent)] text-[var(--on-accent)]';
    this.saveBtn.innerHTML = `<span class="material-symbols-outlined" style="font-size:16px" aria-hidden="true">save</span><span data-i18n="expiryReminder.saveBtn">${t('expiryReminder.saveBtn')}</span>`;

    actions.append(this.testBtn, this.saveBtn);

    form.append(
      topGrid,
      this.timezoneHintEl,
      this.telegramSection,
      this.feishuSection,
      privacyNote,
      this.deliveryStatusEl,
      this.feedbackEl,
      actions
    );

    panel.append(header, subtitle, form);
    dialog.append(panel);
    document.body.append(dialog);

    this.dialog = dialog;
    this.form = form;

    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) this.close();
    });
    dialog.addEventListener('close', () => {
      this.clearSecretInputs();
    });

    this.channelSelect.addEventListener('change', () => {
      this.setFeedback('', null);
      this.syncControls();
    });
    this.leadDaysSelect.addEventListener('change', () => {
      this.setFeedback('', null);
      this.syncControls();
    });
    for (const input of [
      this.telegramTokenInput,
      this.telegramChatInput,
      this.feishuWebhookInput,
      this.feishuSecretInput,
    ]) {
      input.addEventListener('input', () => {
        if (input === this.feishuSecretInput && input.value.trim()) {
          this.clearFeishuSecret = false;
        }
        this.setFeedback('', null);
        this.syncControls();
      });
    }
    this.feishuClearSecretBtn.addEventListener('click', () => {
      this.clearFeishuSecret = true;
      this.feishuSecretInput.value = '';
      this.syncControls();
    });
    this.testBtn.addEventListener('click', () => {
      void this.handleTest();
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.handleSave();
    });
  }

  private refreshDynamicCopy(): void {
    for (const opt of Array.from(this.leadDaysSelect.options)) {
      const days = Number(opt.value);
      opt.textContent = t('expiryReminder.leadDaysOption', { days });
    }
    this.renderHintsAndStatus();
  }

  private currentChannel(): ExpiryNotifyChannel {
    return isValidNotifyChannel(this.channelSelect.value) ? this.channelSelect.value : 'none';
  }

  private currentLeadDays(): RemindDaysBefore {
    const parsed = Number(this.leadDaysSelect.value);
    return isValidRemindDaysBefore(parsed) ? parsed : DEFAULT_REMIND_DAYS_BEFORE;
  }

  private hasUsableChannelConfig(channel: ExpiryNotifyChannel): boolean {
    if (channel === 'none') return true;
    if (channel === 'telegram') {
      const typedToken = this.telegramTokenInput.value.trim();
      const hasToken =
        typedToken.length > 0
          ? validateTelegramBotToken(typedToken) !== null
          : this.saved.channel === 'telegram' && this.saved.telegram_bot_token_last4 !== null;
      const validChat = validateTelegramChatId(this.telegramChatInput.value.trim()) !== null;
      return hasToken && validChat;
    }
    const typedUrl = this.feishuWebhookInput.value.trim();
    return typedUrl.length > 0
      ? validateFeishuWebhookUrl(typedUrl) !== null
      : this.saved.channel === 'feishu' && this.saved.feishu_webhook_hint !== null;
  }

  private hasDirtyChanges(): boolean {
    const channel = this.currentChannel();
    const leadDays = this.currentLeadDays();
    if (channel !== this.saved.channel || leadDays !== this.saved.remind_days_before) return true;
    if (channel === 'telegram') {
      if (this.telegramTokenInput.value.trim() !== '') return true;
      if (this.telegramChatInput.value.trim() !== (this.saved.telegram_chat_id ?? '')) return true;
    }
    if (channel === 'feishu') {
      if (this.feishuWebhookInput.value.trim() !== '') return true;
      if (this.feishuSecretInput.value.trim() !== '' || this.clearFeishuSecret) return true;
    }
    return false;
  }

  private renderHintsAndStatus(): void {
    const tz = detectedBrowserTimezone();
    this.timezoneHintEl.textContent = t('expiryReminder.timezoneHint', { timezone: tz });

    const savedTgToken =
      this.saved.channel === 'telegram' ? this.saved.telegram_bot_token_last4 : null;
    this.telegramTokenHint.textContent = savedTgToken
      ? t('expiryReminder.telegramTokenSaved', { last4: savedTgToken })
      : '';
    this.telegramTokenHint.classList.toggle('hidden', !savedTgToken);

    const savedFsHook = this.saved.channel === 'feishu' ? this.saved.feishu_webhook_hint : null;
    this.feishuWebhookHint.textContent = savedFsHook
      ? t('expiryReminder.feishuWebhookSaved', { hint: savedFsHook })
      : '';
    this.feishuWebhookHint.classList.toggle('hidden', !savedFsHook);

    const savedFsSecret = this.saved.channel === 'feishu' && this.saved.feishu_has_secret;
    this.feishuClearSecretBtn.classList.toggle(
      'hidden',
      !savedFsSecret || this.clearFeishuSecret
    );
    if (this.clearFeishuSecret) {
      this.feishuSecretHint.textContent = t('expiryReminder.feishuSecretCleared');
      this.feishuSecretHint.classList.remove('hidden');
    } else if (savedFsSecret) {
      this.feishuSecretHint.textContent = t('expiryReminder.feishuSecretSaved');
      this.feishuSecretHint.classList.remove('hidden');
    } else {
      this.feishuSecretHint.textContent = '';
      this.feishuSecretHint.classList.add('hidden');
    }

    const lines: HTMLElement[] = [];
    if (this.saved.last_sent_at) {
      const p = document.createElement('p');
      p.className = 'text-muted';
      p.textContent = t('expiryReminder.lastSent', {
        time: formatTimestampWithRelative(this.saved.last_sent_at, Date.now(), getLocale()),
      });
      lines.push(p);
    }
    if (this.saved.last_error) {
      const p = document.createElement('p');
      p.className = 'text-[var(--error)]';
      p.textContent = t('expiryReminder.lastError', { error: this.saved.last_error });
      lines.push(p);
    }
    this.deliveryStatusEl.replaceChildren(...lines);
    this.deliveryStatusEl.classList.toggle('hidden', lines.length === 0);
  }

  private syncControls(): void {
    const channel = this.currentChannel();
    this.telegramSection.classList.toggle('hidden', channel !== 'telegram');
    this.feishuSection.classList.toggle('hidden', channel !== 'feishu');
    this.renderHintsAndStatus();

    const busy = this.loading || this.saving || this.testing;
    this.channelSelect.disabled = busy;
    this.leadDaysSelect.disabled = busy;
    this.telegramTokenInput.disabled = busy;
    this.telegramChatInput.disabled = busy;
    this.feishuWebhookInput.disabled = busy;
    this.feishuSecretInput.disabled = busy;
    this.feishuClearSecretBtn.disabled = busy;

    const showTest = channel === 'telegram' || channel === 'feishu';
    this.testBtn.classList.toggle('hidden', !showTest);
    this.testBtn.disabled = busy || !showTest || !this.hasUsableChannelConfig(channel);
    const testLabel = this.testBtn.querySelector<HTMLElement>('span:last-child');
    if (testLabel) {
      testLabel.textContent = this.testing ? t('expiryReminder.testing') : t('expiryReminder.testBtn');
    }

    this.saveBtn.disabled =
      busy || !this.hasDirtyChanges() || !this.hasUsableChannelConfig(channel);
    const saveLabel = this.saveBtn.querySelector<HTMLElement>('span:last-child');
    if (saveLabel) {
      saveLabel.textContent = this.saving ? t('expiryReminder.saving') : t('expiryReminder.saveBtn');
    }
  }

  private setFeedback(message: string, kind: 'success' | 'error' | null): void {
    this.feedbackEl.textContent = message;
    this.feedbackEl.classList.toggle('hidden', !message);
    this.feedbackEl.classList.toggle('text-[var(--accent)]', kind === 'success');
    this.feedbackEl.classList.toggle('text-[var(--error)]', kind === 'error');
  }

  private async load(generation: number): Promise<void> {
    try {
      const res = await fetch('/api/user/expiry-reminders', {
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      const data = await readApiJson<ExpiryReminderSettingsSummary>(res, 'api.requestFailed');
      if (generation !== this.generation) return;
      this.saved = { ...defaultReminderSummary(), ...data };
      this.applySavedToForm();
    } catch (err) {
      if (generation !== this.generation) return;
      this.setFeedback(err instanceof Error ? err.message : t('api.requestFailed'), 'error');
    } finally {
      if (generation === this.generation) {
        this.loading = false;
        this.syncControls();
      }
    }
  }

  private applySavedToForm(): void {
    this.channelSelect.value = this.saved.channel;
    this.leadDaysSelect.value = String(this.saved.remind_days_before);
    this.telegramTokenInput.value = '';
    this.telegramChatInput.value = this.saved.telegram_chat_id ?? '';
    this.feishuWebhookInput.value = '';
    this.feishuSecretInput.value = '';
    this.clearFeishuSecret = false;
    this.refreshDynamicCopy();
  }

  private async handleTest(): Promise<void> {
    const channel = this.currentChannel();
    if (channel !== 'telegram' && channel !== 'feishu') return;
    if (!this.hasUsableChannelConfig(channel)) {
      this.setFeedback(
        t(channel === 'telegram' ? 'expiryReminder.validationTelegram' : 'expiryReminder.validationFeishu'),
        'error'
      );
      return;
    }

    const generation = this.generation;
    this.testing = true;
    this.setFeedback('', null);
    this.syncControls();

    try {
      const body: Record<string, unknown> = {
        channel,
        locale: getLocale(),
      };
      if (channel === 'telegram') {
        const token = this.telegramTokenInput.value.trim();
        if (token) body.telegram_bot_token = token;
        body.telegram_chat_id = this.telegramChatInput.value.trim();
      } else {
        const url = this.feishuWebhookInput.value.trim();
        if (url) body.feishu_webhook_url = url;
        const secret = this.feishuSecretInput.value.trim();
        if (secret) body.feishu_secret = secret;
        else if (this.clearFeishuSecret) body.feishu_secret = null;
      }

      const res = await fetch('/api/user/expiry-reminders/test', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      await readApiJson<{ success: boolean }>(res, 'api.requestFailed');
      if (generation !== this.generation) return;
      this.setFeedback(t('expiryReminder.testSuccess'), 'success');
    } catch (err) {
      if (generation !== this.generation) return;
      this.setFeedback(err instanceof Error ? err.message : t('api.requestFailed'), 'error');
    } finally {
      if (generation === this.generation) {
        this.testing = false;
        this.syncControls();
      }
    }
  }

  private async handleSave(): Promise<void> {
    const channel = this.currentChannel();
    if (!this.hasUsableChannelConfig(channel)) {
      this.setFeedback(
        t(channel === 'telegram' ? 'expiryReminder.validationTelegram' : 'expiryReminder.validationFeishu'),
        'error'
      );
      return;
    }

    const generation = this.generation;
    this.saving = true;
    this.setFeedback('', null);
    this.syncControls();

    try {
      const body: Record<string, unknown> = {
        channel,
        remind_days_before: this.currentLeadDays(),
        timezone: detectedBrowserTimezone(),
        locale: getLocale(),
      };
      if (channel === 'telegram') {
        const token = this.telegramTokenInput.value.trim();
        if (token) body.telegram_bot_token = token;
        body.telegram_chat_id = this.telegramChatInput.value.trim();
      } else if (channel === 'feishu') {
        const url = this.feishuWebhookInput.value.trim();
        if (url) body.feishu_webhook_url = url;
        const secret = this.feishuSecretInput.value.trim();
        if (secret) body.feishu_secret = secret;
        else if (this.clearFeishuSecret) body.feishu_secret = null;
      }

      const res = await fetch('/api/user/expiry-reminders', {
        method: 'PUT',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const updated = await readApiJson<ExpiryReminderSettingsSummary>(res, 'api.requestFailed');
      if (generation !== this.generation) return;
      this.saved = { ...defaultReminderSummary(), ...updated };
      this.applySavedToForm();
      this.onSaved?.(this.saved);
      notify(t('expiryReminder.saved'), { variant: 'success' });
      this.setFeedback(t('expiryReminder.saved'), 'success');
    } catch (err) {
      if (generation !== this.generation) return;
      this.setFeedback(err instanceof Error ? err.message : t('api.requestFailed'), 'error');
    } finally {
      if (generation === this.generation) {
        this.saving = false;
        this.syncControls();
      }
    }
  }
}
