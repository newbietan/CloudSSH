// HTML 模板仅插入经 escapeHtml 转义的动态值或可信内置 i18n 词条。
import type { AppConfig } from './app-bootstrap';
import { onLocaleChange, t, translateDocument } from './i18n';
import { openAdminHashGeneratorDialog } from './admin-hash-generator';
import { loadKnownHost } from './known-hosts';
import { type FirstShellReady, isUnifiedLocalSession, LOCAL_APP, startBridgedLocalSession } from './local-session';
import { BrowserDeviceForm } from './local-device-form';
import { credentialTooLarge, type LocalTarget, validDeviceHost } from './local-vault';
import { localAddress } from '../../src/local-protocol';
import { isRestrictedTcpPort } from '../../src/tcp-port-policy';
import { parsePort } from './port';
import { bindPrivateKeyFile } from './private-key-import';
import { stretchAdminPassword } from './password-stretch';
import { populateRegionSelect } from './regions';
import { requestCloudflareSshCertificate } from './cf-ssh-ca';
import type { TabInfo } from './tab-manager';
import type { SSHHostInfo } from './terminal';
import { type ColorScheme, getActiveColorScheme, onColorSchemeChange } from './theme';
import { notify } from './ui-feedback';

export interface ConnectionFormOptions {
  /** 首屏已经确认的运行时配置，禁止先渲染匿名表单再异步替换。 */
  config: AppConfig;
  openTerminal: (label: string, hostInfo: SSHHostInfo) => TabInfo;
  closeTerminal: (id: string) => void;
}

export class ConnectionForm {
  private options: ConnectionFormOptions;
  private devices?: BrowserDeviceForm;
  private turnstileEnabled = false;
  private turnstileVerified = false;
  private turnstileWidgetId: string | null = null;
  private turnstileSitekey = '';
  private turnstileTheme: ColorScheme | null = null;
  /** 密码模式下的浏览器预拉伸参数（/api/config 公开下发）；null = 非密码模式 */
  private passwordAuthParams: { iterations: number; salt: string } | null = null;
  private adminDialogTurnstileId: string | null = null;

  constructor(options: ConnectionFormOptions) {
    this.options = options;
    this.renderConfiguredForm(options.config);
    onColorSchemeChange((colorScheme) => {
      if (
        this.turnstileEnabled &&
        this.turnstileSitekey &&
        !this.turnstileVerified &&
        this.turnstileTheme !== colorScheme
      ) {
        this.renderTurnstile();
      }
    });
    onLocaleChange(() => {
      const select = document.getElementById('anon-region') as HTMLSelectElement | null;
      if (select) populateRegionSelect(select, select.value);
      void this.devices?.refresh();
    });
  }

  private renderConfiguredForm(config: AppConfig): void {
    this.turnstileEnabled = config.turnstileEnabled;
    this.turnstileSitekey = config.sitekey || '';
    this.cfSshCaEnabled = config.authMode === 'cf_access';

    if ((config.authMode === 'password' || config.adminBoundPasswordEnabled === true) && config.passwordAuth) {
      this.passwordAuthParams = {
        iterations: config.passwordAuth.iterations, salt: config.passwordAuth.salt,
      };
    }
    // Select the final panel before creating any credential inputs or reading local history.
    if (config.authMode === 'password') {
      if (config.passwordHashInvalid || !config.passwordAuth) {
        this.renderAdminHashInvalid();
        return;
      }
    }
    if (config.authMode !== 'cf_access' && config.githubAuthRequired) {
      if (this.passwordAuthParams) this.renderAdminAuthRequired(config.githubAuthEnabled);
      else this.renderGitHubAuthRequired(config.githubAuthEnabled);
      return;
    }

    this.render();
    if (LOCAL_APP) {
      document.getElementById('anon-region')?.parentElement?.remove();
      document.getElementById('status-text')?.parentElement?.remove();
      (document.getElementById('host') as HTMLInputElement).placeholder = '192.168.1.10 / fd00::10';
    }
    this.devices = new BrowserDeviceForm(row => this.fillConnection(row));
    this.applyCfSshCaAvailability();
    if (this.cfSshCaEnabled && config.cfAccessEmail) {
      const badge = document.getElementById('cf-ca-access-badge');
      const emailSpan = document.getElementById('cf-ca-access-email');
      if (badge && emailSpan) {
        emailSpan.textContent = t('auth.cfAccessDetected', { email: config.cfAccessEmail });
        badge.classList.remove('hidden');
      }
    }

    // Access owns its external login flow; preserve the existing SSH CA form behavior.
    if (LOCAL_APP || config.authMode === 'cf_access') return;
    if (this.turnstileEnabled && this.turnstileSitekey) this.renderTurnstile();
    this.renderLoginButtons(config.githubAuthEnabled);
    // GitHub deployments keep the existing #password-setup-only generator entry.
    if (config.authMode === 'anonymous') this.renderAdminHashGenEntry();
  }

  private renderGitHubAuthRequired(githubAuthEnabled: boolean): void {
    const container = document.getElementById('connection-form-container');
    if (!container) return;

    container.innerHTML = `
      <div class="flex min-h-[320px] flex-col items-center justify-center gap-5 px-4 text-center" id="github-auth-required-panel">
        <span class="material-symbols-outlined text-[var(--accent)]" style="font-size: 42px;" aria-hidden="true">lock</span>
        <div class="space-y-2">
          <h2 class="text-sm font-bold tracking-[0.1em] text-on-surface" data-i18n="auth.githubRequired">此 CloudSSH 实例需要 GitHub 登录</h2>
          <p class="mx-auto max-w-md text-xs leading-6 text-muted" data-i18n="auth.githubRequiredHint">登录成功且账号获得管理员授权后，才能使用 SSH 和账号功能。</p>
        </div>
        ${
          githubAuthEnabled
            ? '<span id="github-login-placeholder"></span>'
            : '<p class="text-xs text-error" data-i18n="auth.githubNotConfigured">管理员尚未完整配置 GitHub OAuth，当前无法登录。</p>'
        }
      </div>
    `;
    translateDocument(container);
    if (githubAuthEnabled) this.renderGitHubLoginButton();
    // GitHub 模式（含强制面板）不展示生成器入口：已做出登录选择的用户升级后界面零变化；
    // 切换密码模式经 #password-setup 路由（README 引导）
  }

  private renderGitHubLoginButton(): void {
    const placeholder = document.getElementById('github-login-placeholder');
    if (!placeholder) return;

    placeholder.innerHTML = `
      <button type="button" id="github-login-btn" class="github-login-btn text-[11px] font-bold tracking-[0.1em] text-muted hover:text-primary transition-all cursor-pointer flex items-center gap-1.5 bg-transparent border border-dim px-3 py-1 hover:border-[var(--accent)]">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>
        <span data-i18n="auth.login">使用 GitHub 登录</span>
      </button>
    `;
    translateDocument(placeholder);

    document.getElementById('github-login-btn')?.addEventListener('click', () => {
      window.location.href = '/api/auth/github';
    });
  }

  // ==================== 单管理员密码登录 UI ====================

  private renderLoginButtons(github: boolean): void {
    if (github) this.renderGitHubLoginButton();
    if (this.passwordAuthParams) this.renderAdminLoginButton(github);
  }

  private renderAdminLoginButton(append = false): void {
    const placeholder = document.getElementById('github-login-placeholder');
    if (!placeholder) return;

    if (!append) placeholder.replaceChildren();
    else placeholder.classList.add('flex', 'flex-wrap', 'items-center', 'justify-center', 'gap-2');
    placeholder.insertAdjacentHTML('beforeend', `
      <button type="button" id="admin-login-btn" class="github-login-btn text-[11px] font-bold tracking-[0.1em] text-muted hover:text-primary transition-all cursor-pointer flex items-center gap-1.5 bg-transparent border border-dim px-3 py-1 hover:border-[var(--accent)]">
        <span class="material-symbols-outlined" style="font-size: 14px;" aria-hidden="true">admin_panel_settings</span>
        <span data-i18n="auth.adminLogin">管理员登录</span>
      </button>
    `);
    translateDocument(placeholder);

    document.getElementById('admin-login-btn')?.addEventListener('click', () => {
      this.openAdminLoginDialog();
    });
  }

  /** REQUIRE_AUTH=true 且密码模式：强制登录面板（文案替换为管理员语义） */
  private renderAdminAuthRequired(github: boolean): void {
    const container = document.getElementById('connection-form-container');
    if (!container) return;

    container.innerHTML = `
      <div class="flex min-h-[320px] flex-col items-center justify-center gap-5 px-4 text-center" id="admin-auth-required-panel">
        <span class="material-symbols-outlined text-[var(--accent)]" style="font-size: 42px;" aria-hidden="true">lock</span>
        <div class="space-y-2">
          <h2 class="text-sm font-bold tracking-[0.1em] text-on-surface" data-i18n="auth.adminRequired">此 CloudSSH 实例需要管理员登录</h2>
          <p class="mx-auto max-w-md text-xs leading-6 text-muted" data-i18n="${github ? 'auth.adminBinding.dualLogin' : 'auth.adminRequiredHint'}"></p>
        </div>
        <span id="github-login-placeholder"></span>
      </div>
    `;
    translateDocument(container);
    this.renderLoginButtons(github);
  }

  /** 坏哈希 fail closed 错误面板（后端同样拒绝登录，前端同步呈现原因） */
  private renderAdminHashInvalid(): void {
    const container = document.getElementById('connection-form-container');
    if (!container) return;

    container.innerHTML = `
      <div class="flex min-h-[320px] flex-col items-center justify-center gap-5 px-4 text-center">
        <span class="material-symbols-outlined text-error" style="font-size: 42px;" aria-hidden="true">report</span>
        <div class="space-y-2">
          <h2 class="text-sm font-bold tracking-[0.1em] text-on-surface" data-i18n="auth.adminHashInvalidTitle">管理员密码配置无效</h2>
          <p class="mx-auto max-w-md text-xs leading-6 text-muted" data-i18n="auth.adminHashInvalid">ADMIN_PASSWORD_HASH 格式损坏，登录已停止，请联系管理员修复。</p>
        </div>
        <button type="button" id="admin-hash-regen-btn" class="github-login-btn text-[11px] font-bold tracking-[0.1em] text-muted hover:text-primary transition-all cursor-pointer flex items-center gap-1.5 bg-transparent border border-dim px-3 py-1 hover:border-[var(--accent)]">
          <span class="material-symbols-outlined" style="font-size: 14px;" aria-hidden="true">refresh</span>
          <span data-i18n="auth.adminHashGenRegenerate">在浏览器中重新生成</span>
        </button>
      </div>
    `;
    translateDocument(container);
    document.getElementById('admin-hash-regen-btn')?.addEventListener('click', () => {
      openAdminHashGeneratorDialog();
    });
  }

  /** 匿名/GitHub 模式页脚离散入口：浏览器内生成 ADMIN_PASSWORD_HASH（无需本地 Node 工具） */
  private renderAdminHashGenEntry(): void {
    const placeholder = document.getElementById('github-login-placeholder');
    const row = placeholder?.parentElement;
    if (!row || document.getElementById('admin-hash-gen-entry')) return;

    const entry = document.createElement('button');
    entry.type = 'button';
    entry.id = 'admin-hash-gen-entry';
    entry.className =
      'text-[10px] text-muted/70 hover:text-muted transition-all bg-transparent border-none cursor-pointer tracking-[0.05em] px-1';
    entry.textContent = t('auth.adminHashGenEntry');
    entry.title = t('auth.adminHashGenHint');
    entry.addEventListener('click', () => {
      openAdminHashGeneratorDialog();
    });
    row.appendChild(entry);
  }

  /** 管理员登录对话框：密码输入 + 可选 Turnstile，本地 PBKDF2 预拉伸后提交 */
  private openAdminLoginDialog(): void {
    if (!this.passwordAuthParams) return;

    this.closeAdminLoginDialog();

    const sequence = Date.now();
    const titleId = `admin-login-title-${sequence}`;
    const dialog = document.createElement('dialog');
    dialog.id = 'admin-login-dialog';
    dialog.className = 'app-modal app-modal--motion auth-challenge-dialog';
    dialog.setAttribute('aria-labelledby', titleId);
    dialog.setAttribute('aria-modal', 'true');

    const form = document.createElement('form');
    form.className = 'app-modal__panel app-modal__inset auth-challenge-dialog__panel';
    form.method = 'dialog';
    form.noValidate = true;

    const header = document.createElement('header');
    header.className = 'app-modal__header';
    const icon = document.createElement('span');
    icon.className = 'app-modal__icon auth-challenge-dialog__icon material-symbols-outlined';
    icon.textContent = 'admin_panel_settings';
    icon.setAttribute('aria-hidden', 'true');
    const title = document.createElement('h2');
    title.className = 'app-modal__title';
    title.textContent = t('auth.adminLoginTitle');
    title.id = titleId;
    header.append(icon, title);

    const label = document.createElement('label');
    label.className = 'auth-challenge-dialog__label';
    label.textContent = t('auth.adminPasswordLabel');
    const passwordInput = document.createElement('input');
    passwordInput.type = 'password';
    passwordInput.className = 'auth-challenge-dialog__input';
    passwordInput.autocomplete = 'current-password';
    passwordInput.setAttribute('data-i18n-aria-label', 'auth.adminPasswordLabel');
    passwordInput.setAttribute('aria-label', t('auth.adminPasswordLabel'));

    const turnstileContainer = document.createElement('div');
    turnstileContainer.className = 'flex justify-center';
    let turnstileToken = '';
    if (this.turnstileEnabled && this.turnstileSitekey && window.turnstile) {
      const widget = document.createElement('div');
      turnstileContainer.appendChild(widget);
      this.adminDialogTurnstileId = window.turnstile.render(widget, {
        sitekey: this.turnstileSitekey,
        theme: getActiveColorScheme(),
        callback: (token: string) => {
          turnstileToken = token;
        },
        'expired-callback': () => {
          turnstileToken = '';
        },
        'error-callback': () => {
          turnstileToken = '';
        },
      });
    }

    const errorText = document.createElement('div');
    errorText.className = 'auth-challenge-dialog__warning';
    errorText.setAttribute('role', 'alert');
    errorText.style.display = 'none';

    const actions = document.createElement('div');
    actions.className = 'auth-challenge-dialog__actions';
    const cancelButton = document.createElement('button');
    cancelButton.type = 'button';
    cancelButton.className = 'auth-challenge-dialog__button auth-challenge-dialog__button--cancel';
    cancelButton.textContent = t('auth.adminLoginCancel');
    const submitButton = document.createElement('button');
    submitButton.type = 'button';
    submitButton.className = 'auth-challenge-dialog__button auth-challenge-dialog__button--submit';
    submitButton.textContent = t('auth.adminLoginSubmit');
    actions.append(cancelButton, submitButton);

    form.append(header, label, passwordInput, turnstileContainer, errorText, actions);
    dialog.appendChild(form);
    document.body.appendChild(dialog);

    const closeDialog = (): void => this.closeAdminLoginDialog();

    const showError = (message: string): void => {
      errorText.textContent = message;
      errorText.style.display = '';
    };

    let pending = false;
    const submit = async (): Promise<void> => {
      if (pending) return;
      const password = passwordInput.value;
      if (!password) {
        showError(t('auth.validationPassword'));
        passwordInput.focus();
        return;
      }
      // 密码模式下登录必验 Turnstile（与后端 handlePasswordLogin 的必验分支对齐）
      if (this.turnstileEnabled && this.turnstileSitekey && !turnstileToken) {
        showError(t('auth.turnstileRequired'));
        return;
      }
      if (!this.passwordAuthParams) return;

      pending = true;
      submitButton.disabled = true;
      errorText.style.display = 'none';
      try {
        // 浏览器本地 PBKDF2 预拉伸（server relief），原始密码不出浏览器
        const key = await stretchAdminPassword(
          password,
          this.passwordAuthParams.salt,
          this.passwordAuthParams.iterations
        );
        const response = await fetch('/api/auth/password/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key, turnstileToken }),
        });

        if (response.ok) {
          // 登录成功：重载进入用户空间（init → /api/auth/me → showUserSpace）
          closeDialog();
          window.location.reload();
          return;
        }

        // 失败时统一重置 Turnstile 状态与组件，避免二次提交携已消费的旧 Token 导致卡死
        if (this.turnstileEnabled && this.turnstileSitekey) {
          turnstileToken = '';
          if (this.adminDialogTurnstileId && window.turnstile) {
            try {
              window.turnstile.reset(this.adminDialogTurnstileId);
            } catch {
              /* 容忍已重置或未挂载异常 */
            }
          }
        }

        // 错误按状态码映射 i18n，不回显后端原文
        if (response.status === 401) {
          showError(t('auth.adminLoginFailed'));
          passwordInput.select();
        } else if (response.status === 429) {
          const data = (await response.json().catch(() => ({}))) as { retryAfterSec?: number };
          showError(t('auth.adminLoginLocked', { seconds: data.retryAfterSec ?? 60 }));
        } else if (response.status === 403) {
          showError(t('auth.adminLoginTurnstileFailed'));
        } else if (response.status === 500) {
          showError(t('auth.adminHashInvalid'));
        } else if (response.status === 501) {
          showError(t('auth.adminLoginUnavailable'));
        } else {
          showError(t('auth.adminLoginNetwork'));
        }
      } catch {
        showError(t('auth.adminLoginNetwork'));
      } finally {
        pending = false;
        submitButton.disabled = false;
      }
    };

    cancelButton.addEventListener('click', closeDialog);
    dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      closeDialog();
    });
    form.addEventListener('submit', (e) => {
      // method=dialog 的原生提交会绕过清理逻辑，统一走自定义提交闭包
      e.preventDefault();
      void submit();
    });
    passwordInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void submit();
      }
    });
    submitButton.addEventListener('click', () => void submit());

    dialog.showModal();
    passwordInput.focus();
  }

  /** 关闭并销毁管理员登录对话框（含 Turnstile 组件与密码字段残留清理） */
  private closeAdminLoginDialog(): void {
    if (this.adminDialogTurnstileId) {
      try {
        window.turnstile?.remove(this.adminDialogTurnstileId);
      } catch {
        /* 组件已随 DOM 移除时静默容忍 */
      }
      this.adminDialogTurnstileId = null;
    }
    const dialog = document.getElementById('admin-login-dialog');
    const passwordInput = dialog?.querySelector<HTMLInputElement>('input[type="password"]');
    if (passwordInput) passwordInput.value = '';
    dialog?.remove();
  }

  private renderTurnstile(): void {
    const container = document.getElementById('turnstile-widget');
    if (!container || !window.turnstile) return;

    if (this.turnstileWidgetId) {
      window.turnstile.remove(this.turnstileWidgetId);
      this.turnstileWidgetId = null;
      container.replaceChildren();
    }

    const wrapper = document.getElementById('turnstile-container');
    if (wrapper) wrapper.style.display = 'block';

    this.turnstileTheme = getActiveColorScheme();
    this.turnstileWidgetId = window.turnstile.render(container, {
      sitekey: this.turnstileSitekey,
      theme: this.turnstileTheme,
      callback: async (token: string) => {
        // Verify with backend and get cookie
        try {
          const response = await fetch('/api/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token }),
          });
          const result = (await response.json()) as { success: boolean };
          if (result.success) {
            this.turnstileVerified = true;
            // Hide Turnstile widget after successful verification
            const wrapper = document.getElementById('turnstile-container');
            if (wrapper) wrapper.style.display = 'none';
          }
        } catch {
          this.turnstileVerified = false;
        }
      },
      'expired-callback': () => {
        this.turnstileVerified = false;
      },
      'error-callback': () => {
        this.turnstileVerified = false;
      },
    });
  }

  private render(): void {
    const container = document.getElementById('connection-form-container')!;

    container.innerHTML = `
      <form class="space-y-6" id="connection-form">
        <div class="ssh-endpoint-fields">
          <div class="ssh-host-field">
            <label for="host" class="block text-xs font-bold tracking-[0.1em] text-muted mb-2" data-i18n="auth.host">主机地址</label>
            <div class="flex items-center">
              <span class="text-muted mr-2">&gt;</span>
               <input id="host" class="terminal-input text-[13px]" placeholder="192.168.1.1 or 2001:db8::1" type="text" required>
            </div>
          </div>
          <div class="ssh-port-field">
            <label for="port" class="block text-xs font-bold tracking-[0.1em] text-muted mb-2" data-i18n="auth.port">端口</label>
            <div class="flex items-center">
              <span class="text-muted mr-2">:</span>
              <input id="port" class="terminal-input text-[13px]" placeholder="22" type="number" inputmode="numeric" min="1" max="65535" step="1" value="22" required>
            </div>
          </div>
        </div>
        <div>
          <label for="username" class="block text-xs font-bold tracking-[0.1em] text-muted mb-2" data-i18n="auth.user">用户名</label>
          <div class="flex items-center">
            <span class="material-symbols-outlined text-muted mr-2" style="font-size: 16px;">person</span>
            <input id="username" class="terminal-input text-[13px]" placeholder="admin" type="text" required>
          </div>
        </div>
        <div>
          <label class="block text-xs font-bold tracking-[0.1em] text-muted mb-2" data-i18n="auth.method">认证方式</label>
          <div class="flex gap-2 mb-3">
            <button type="button" id="auth-tab-password" class="auth-tab auth-tab-active px-3 py-1 text-[11px] font-bold tracking-[0.1em] cursor-pointer transition-all" data-i18n="common.password">密码</button>
            <button type="button" id="auth-tab-key" class="auth-tab px-3 py-1 text-[11px] font-bold tracking-[0.1em] cursor-pointer transition-all" data-i18n="common.privateKey">私钥</button>
            <button type="button" id="auth-tab-cf-ca" class="auth-tab hidden px-3 py-1 text-[11px] font-bold tracking-[0.1em] cursor-pointer transition-all" data-i18n="auth.cfSshCa">Cloudflare CA</button>
            <button type="button" id="auth-tab-none" class="auth-tab px-3 py-1 text-[11px] font-bold tracking-[0.1em] cursor-pointer transition-all" data-i18n="auth.none"></button>
          </div>
          <p id="auth-none-section" class="text-xs text-muted" style="display:none;" data-i18n="auth.noneHint"></p>
          <div id="auth-cf-ca-section" style="display:none;" class="space-y-3">
            <div>
              <label for="cf-ca-team" class="block text-[11px] font-bold tracking-[0.1em] text-muted mb-1" data-i18n="auth.cfTeamName">Zero Trust 团队标识</label>
              <div class="flex items-center">
                <span class="material-symbols-outlined text-muted mr-2" style="font-size: 16px;">verified_user</span>
                <input id="cf-ca-team" class="terminal-input text-[13px]" data-i18n-placeholder="auth.cfTeamNamePlaceholder" placeholder="mycompany" type="text" autocomplete="off">
              </div>
            </div>
            <div id="cf-ca-access-badge" class="hidden text-[11px] text-[var(--accent)] flex items-center gap-1.5 p-2 border border-dim bg-surface/40">
              <span class="material-symbols-outlined" style="font-size: 14px;">check_circle</span>
              <span id="cf-ca-access-email"></span>
            </div>
          </div>
          <div id="auth-password-section">
            <div class="flex items-center">
              <span class="material-symbols-outlined text-muted mr-2" style="font-size: 16px;">key</span>
              <input id="password" class="terminal-input text-[13px]" placeholder="••••••••" type="password" autocomplete="current-password" data-i18n-aria-label="common.password" aria-label="密码">
            </div>
          </div>
          <div id="auth-key-section" style="display:none;">
            <textarea id="private-key" class="terminal-input text-[11px] w-full" rows="5" data-i18n-placeholder="auth.keyPlaceholder" data-i18n-aria-label="common.privateKey" aria-label="私钥" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----&#10;...粘贴私钥内容...&#10;-----END OPENSSH PRIVATE KEY-----" style="resize:vertical;border:1px solid var(--border-strong);padding:8px;"></textarea>
            <div id="anon-key-picker" class="flex items-center gap-2 mt-2"></div>
          </div>
        </div>
        <div id="turnstile-container" style="display:none;">
          <div id="turnstile-widget" class="flex justify-center"></div>
        </div>
        <div>
          <label for="anon-region" class="block text-xs font-bold tracking-[0.1em] text-muted mb-2"><span data-i18n="auth.regionHint">连接区域</span> <span class="text-[9px] opacity-60" data-i18n="auth.regionOptional">可选；自动模式由 Cloudflare 调度</span></label>
          <select id="anon-region" class="terminal-input text-[13px] cursor-pointer" style="border:1px solid var(--border-strong);border-bottom:1px solid var(--border-strong);padding:6px 8px;">
            <option value="">自动</option>
          </select>
        </div>
        <div class="flex items-center gap-2 mt-2">
          <input type="checkbox" id="remember-me" class="accent-[var(--accent)] w-4 h-4 cursor-pointer">
          <label for="remember-me" class="text-xs text-muted cursor-pointer select-none" data-i18n="auth.remember">保存设备</label>
        </div>
        <div class="pt-4">
          <button id="connect-btn" class="connect-btn w-full py-3 px-4 text-xs font-bold tracking-[0.1em] uppercase flex items-center justify-center gap-2" type="submit">
            <span class="material-symbols-outlined" style="font-size: 18px;">power_settings_new</span>
            <span data-i18n="auth.execute">建立连接</span>
          </button>
        </div>
        <div class="flex flex-wrap justify-between items-center gap-x-2 gap-y-1 mt-4">
          <span id="status-text" class="text-[13px] text-muted flex items-center gap-1">
            <span class="w-2 h-2 bg-surface-dot inline-block"></span> <span data-i18n="auth.statusOffline">状态：离线</span>
          </span>
          <span id="github-login-placeholder"></span>
        </div>

      </form>
    `;
    translateDocument(container);

    const form = document.getElementById('connection-form')!;
    form.addEventListener('reset', () => this.setAuthMode('password'));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      // The embedding site cannot submit this form via postMessage or initiate an SSH connection.
      if (LOCAL_APP && (!event.isTrusted || document.hidden ||
          (navigator.userActivation && !navigator.userActivation.isActive))) return;
      void this.devices?.submit(() => this.handleConnect());
    });

    // 填充区域下拉选项（自动选项已存在于 HTML，populateRegionSelect 会完整替换）
    const anonRegionSelect = document.getElementById('anon-region') as HTMLSelectElement | null;
    if (anonRegionSelect) {
      populateRegionSelect(anonRegionSelect, '');
    }

    // Auth method tab switching
    document.getElementById('auth-tab-password')!.addEventListener('click', () => {
      this.setAuthMode('password');
    });
    document.getElementById('auth-tab-key')!.addEventListener('click', () => {
      this.setAuthMode('key');
    });
    document.getElementById('auth-tab-cf-ca')!.addEventListener('click', () => {
      this.setAuthMode('cf_ca');
    });
    document.getElementById('auth-tab-none')!.addEventListener('click', () => {
      this.setAuthMode('none');
    });

    this.resetKeyPicker = bindPrivateKeyFile(document.getElementById('anon-key-picker')!,
      document.querySelector<HTMLTextAreaElement>('#private-key')!, 'private-key-file');
  }

  private authMode: 'password' | 'key' | 'none' | 'cf_ca' = 'password';
  private connectionGeneration = 0;
  private resetKeyPicker?: () => void;
  /** 仅 Cloudflare Access 登录模式展示 SSH CA；其他模式没有 Access JWT，入口直接隐藏。 */
  private cfSshCaEnabled = false;

  private applyCfSshCaAvailability(): void {
    document.getElementById('auth-tab-cf-ca')?.classList.toggle('hidden', !this.cfSshCaEnabled);
    if (!this.cfSshCaEnabled && this.authMode === 'cf_ca') {
      this.setAuthMode('password');
    }
  }

  private setAuthMode(mode: 'password' | 'key' | 'none' | 'cf_ca'): void {
    if (mode === 'cf_ca' && !this.cfSshCaEnabled) return;
    this.connectionGeneration++;
    this.resetKeyPicker?.();
    this.authMode = mode;
    document.getElementById('remember-me')!.parentElement!.hidden = mode === 'cf_ca';
    this.devices?.reset();
    for (const value of ['password', 'key', 'none', 'cf_ca'] as const) {
      const tabId = value === 'cf_ca' ? 'auth-tab-cf-ca' : `auth-tab-${value}`;
      const tab = document.getElementById(tabId)!;
      tab.classList.toggle('auth-tab-active', mode === value);
      tab.setAttribute('aria-pressed', String(mode === value));
      document.getElementById(`auth-${value === 'cf_ca' ? 'cf-ca' : value}-section`)!.style.display =
        mode === value ? '' : 'none';
    }
  }

  private fillConnection(item: LocalTarget): void {
    (document.getElementById('host') as HTMLInputElement).value = item.host;
    (document.getElementById('port') as HTMLInputElement).value = String(item.port);
    (document.getElementById('username') as HTMLInputElement).value = item.username;
    const region = document.getElementById('anon-region') as HTMLSelectElement | null;
    if (region) region.value = item.region || '';
    this.setAuthMode(
      item.authMethod === 'publickey' ? 'key' : item.authMethod === 'none' ? 'none' : 'password'
    );
    // Never expose a saved secret through an editable field.
    (document.getElementById('password') as HTMLInputElement).value = '';
    (document.getElementById('private-key') as HTMLTextAreaElement).value = '';
  }

  private async handleConnect(): Promise<void> {
    const connectButton = document.getElementById('connect-btn') as HTMLButtonElement;
    if (connectButton.disabled) return;
    const hostInput = (document.getElementById('host') as HTMLInputElement).value;
    const address = hostInput.replace(/^\[|\]$/g, '').trim();
    const host = LOCAL_APP ? localAddress(address) ?? '' : address;
    const portInput = document.getElementById('port') as HTMLInputElement;
    const port = parsePort(portInput.value);
    const username = (document.getElementById('username') as HTMLInputElement).value;
    const password = (document.getElementById('password') as HTMLInputElement).value;
    const privateKey = (document.getElementById('private-key') as HTMLTextAreaElement).value;
    let selectedPassword = this.authMode === 'password' ? password : undefined;
    let onFirstShellReady: FirstShellReady | undefined;
    let selectedPrivateKey = this.authMode === 'key' ? privateKey : undefined;
    let tabLabel = `${username}@${host}`;
    const authMethod = this.authMode === 'password' ? 'password' : this.authMode === 'none' ? 'none' : 'publickey';
    let certificate: string | undefined;

    if (LOCAL_APP && !host) {
      notify(t('local.target'), { variant: 'warning' });
      document.getElementById('host')?.focus();
      return;
    }
    // 匿名路径区域选择（仅作为 manual override；系统不会对此路径自动推断）
    const anonRegionSelect = document.getElementById('anon-region') as HTMLSelectElement | null;
    const regionValue = anonRegionSelect ? anonRegionSelect.value : '';

    const validHost = validDeviceHost(host);
    if (!validHost || !username || username.length > 1024) {
      notify(t('auth.validationHostUser'), {
        title: t('auth.incompleteConnection'),
        variant: 'warning',
      });
      document.getElementById(validHost ? 'username' : 'host')?.focus();
      return;
    }

    if (port === null || isRestrictedTcpPort(port)) {
      notify(t(port === null ? 'auth.validationPort' : LOCAL_APP ? 'local.target' : 'rdp.restrictedPort'), {
        title: t('auth.incompleteConnection'),
        variant: 'warning',
      });
      portInput.focus();
      return;
    }

    if (this.authMode === 'key' && !privateKey && !this.devices?.usingSaved) {
      notify(t('auth.validationPrivateKey'), {
        title: t('auth.incompleteCredentials'),
        variant: 'warning',
      });
      (document.getElementById('private-key') as HTMLTextAreaElement)?.focus();
      return;
    }

    if (!this.devices?.usingSaved && credentialTooLarge(selectedPrivateKey ?? selectedPassword ?? '')) {
      notify(t('credentials.validationTooLarge'), { variant: 'warning' });
      document.getElementById(this.authMode === 'key' ? 'private-key' : 'password')?.focus();
      return;
    }

    // Check Turnstile if enabled
    if (this.turnstileEnabled && !this.turnstileVerified) {
      notify(t('auth.turnstileRequired'), {
        title: t('auth.verificationRequired'),
        variant: 'warning',
      });
      document
        .getElementById('turnstile-container')
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }

    if (this.authMode === 'cf_ca') {
      if (!this.cfSshCaEnabled) {
        this.setAuthMode('password');
        return;
      }
      const teamInput = document.getElementById('cf-ca-team') as HTMLInputElement | null;
      const cfTeamName = teamInput?.value.trim() || '';
      if (!cfTeamName) {
        notify(t('auth.cfTeamRequired'), {
          title: t('auth.incompleteCredentials'),
          variant: 'warning',
        });
        teamInput?.focus();
        return;
      }
      const statusTextEl = document.getElementById('status-text');
      if (statusTextEl) {
        statusTextEl.innerHTML = `<span class="w-2 h-2 bg-primary-container animate-pulse inline-block"></span> ${t('auth.cfMinting')}`;
      }
      const generation = this.connectionGeneration;
      const isCurrent = () => generation === this.connectionGeneration && this.authMode === 'cf_ca' &&
        this.cfSshCaEnabled && !document.getElementById('auth-section')!.classList.contains('hidden') &&
        (document.getElementById('host') as HTMLInputElement).value === hostInput &&
        (document.getElementById('username') as HTMLInputElement).value === username &&
        parsePort(portInput.value) === port && teamInput?.value.trim() === cfTeamName;
      connectButton.disabled = true;
      try {
        const creds = await requestCloudflareSshCertificate(cfTeamName);
        if (!isCurrent()) return;
        selectedPrivateKey = creds.privateKey;
        certificate = creds.certificate;
      } catch (err: any) {
        if (!isCurrent()) return;
        notify(err.message || t('server.connectFailed'), {
          title: t('server.connectFailed'),
          variant: 'danger',
        });
        return;
      } finally {
        connectButton.disabled = false;
        if (statusTextEl && !document.getElementById('auth-section')!.classList.contains('hidden')) {
          statusTextEl.innerHTML = `<span class="w-2 h-2 bg-surface-dot inline-block"></span> ${t('auth.statusOffline')}`;
        }
      }
    } else {
      const devices = this.devices;
      if (!devices) return;
      connectButton.disabled = true;
      const generation = this.connectionGeneration;
      try {
        const login = await devices.prepare({ host, port, username, authMethod, region: regionValue },
          authMethod === 'publickey' ? privateKey : password);
        if (!login || generation !== this.connectionGeneration || (anonRegionSelect?.value ?? '') !== regionValue ||
            document.getElementById('auth-section')!.classList.contains('hidden') ||
            (document.getElementById('host') as HTMLInputElement).value !== hostInput ||
            (document.getElementById('username') as HTMLInputElement).value !== username ||
            (document.getElementById('password') as HTMLInputElement).value !== password ||
            (document.getElementById('private-key') as HTMLTextAreaElement).value !== privateKey ||
            parsePort(portInput.value) !== port) return;
        selectedPassword = login.password;
        selectedPrivateKey = login.privateKey;
        if (login.label) tabLabel = login.label;
        onFirstShellReady = login.onFirstShellReady;
      } finally { connectButton.disabled = false; }
    }

    // A failed local dial or declined host-key change leaves the submitted form editable.
    const clearCredentials = () => {
      this.devices?.reset();
      this.resetKeyPicker?.();
      (document.getElementById('password') as HTMLInputElement).value = '';
      (document.getElementById('private-key') as HTMLTextAreaElement).value = '';
    };

    if (isUnifiedLocalSession()) {
      connectButton.disabled = true;
      try {
        let knownHost;
        try { knownHost = await loadKnownHost(host, port, true); }
        catch { notify(t('local.storageError'), { variant: 'danger' }); return; }
        const started = await startBridgedLocalSession(tabLabel, {
          host,
          port,
          username,
          password: selectedPassword,
          authMethod,
          privateKey: selectedPrivateKey,
          certificate,
          expectedFingerprint: knownHost?.fingerprint,
          expectedHostKeyType: knownHost?.keyType,
        }, { onFirstShellReady });
        if (started) clearCredentials();
      } finally {
        connectButton.disabled = false;
      }
      return;
    }

    clearCredentials();
    const tab = this.options.openTerminal(tabLabel, { host, port, username });

    try {
      // 加载已知主机指纹（TOFU 验证）
      const knownHost = await loadKnownHost(host, port, LOCAL_APP);
      if (!tab.containerEl.isConnected) return;

      await tab.terminal.connect({
        host,
        port,
        username,
        password: selectedPassword,
        authMethod,
        privateKey: selectedPrivateKey,
        certificate,
        expectedFingerprint: knownHost?.fingerprint,
        expectedHostKeyType: knownHost?.keyType,
        locationHint: regionValue || undefined,
      }, { onFirstShellReady });
    } catch {
      this.options.closeTerminal(tab.id);
    }
  }
}
