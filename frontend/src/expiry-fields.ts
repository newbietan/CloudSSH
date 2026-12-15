import {
  RENEW_CYCLES,
  type RenewCycle,
  type ServerExpiry,
  type ServerExpiryInput,
  isValidIsoDate,
  todayIsoInTimezone,
} from '../../src/server-expiry-schema';
import { localizedElement, t, type TranslationKey } from './i18n';

export function localTodayIso(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return todayIsoInTimezone(tz);
  } catch {
    return todayIsoInTimezone('UTC');
  }
}

export function cycleLabelKey(cycle: RenewCycle): TranslationKey {
  if (cycle === 'yearly') return 'expiry.cycleYearly';
  if (cycle === 'quarterly') return 'expiry.cycleQuarterly';
  return 'expiry.cycleMonthly';
}

/**
 * Shared optional expiry + auto-renew row mounted into both Linux (SSH)
 * and Windows Server (RDP) panels inside #server-modal.
 */
export class ExpiryFieldsControl {
  private readonly root = document.createElement('div');
  private readonly dateInput = document.createElement('input');
  private readonly clearBtn = document.createElement('button');
  private readonly autoGroup = document.createElement('div');
  private readonly autoRenewCheck = document.createElement('input');
  private readonly cycleWrap = document.createElement('div');
  private readonly cycleButtons = new Map<RenewCycle, HTMLButtonElement>();
  private selectedCycle: RenewCycle = 'monthly';

  constructor(
    container: HTMLElement,
    prefix: 'ssh' | 'rdp',
    private readonly onChange: () => void
  ) {
    this.root.className = 'server-expiry-section';

    const row = document.createElement('div');
    row.className = 'server-expiry-date-row';

    const dateLabel = document.createElement('label');
    dateLabel.htmlFor = `server-${prefix}-expiry-date`;
    dateLabel.className = 'server-expiry-heading';
    const icon = document.createElement('span');
    icon.className = 'material-symbols-outlined';
    icon.style.fontSize = '15px';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = 'event';
    const title = localizedElement('span', 'expiry.sectionTitle');
    dateLabel.append(icon, title);

    this.dateInput.id = `server-${prefix}-expiry-date`;
    this.dateInput.type = 'date';
    this.dateInput.className = 'terminal-input text-[13px] server-expiry-date-input';
    this.dateInput.min = '1970-01-01';
    this.dateInput.max = '2199-12-31';

    this.clearBtn.type = 'button';
    this.clearBtn.id = `server-${prefix}-expiry-clear`;
    this.clearBtn.className = 'cyber-button px-2.5 py-1 text-[11px] text-muted hidden shrink-0';
    this.clearBtn.dataset.i18n = 'expiry.clearDate';
    this.clearBtn.textContent = t('expiry.clearDate');

    // Horizontal inline auto-renew toggle + cycle selector (shown once a date is chosen).
    this.autoGroup.className = 'server-expiry-auto-row hidden';

    const switchLabel = document.createElement('label');
    switchLabel.className = 'server-expiry-switch-label';
    switchLabel.htmlFor = `server-${prefix}-expiry-auto`;

    const switchText = localizedElement('span', 'expiry.autoRenew');
    switchText.className = 'server-expiry-switch-text';

    this.autoRenewCheck.id = `server-${prefix}-expiry-auto`;
    this.autoRenewCheck.type = 'checkbox';
    this.autoRenewCheck.setAttribute('role', 'switch');
    this.autoRenewCheck.className = 'server-expiry-switch-input';

    const switchTrack = document.createElement('span');
    switchTrack.className = 'server-expiry-switch-track';
    switchTrack.setAttribute('aria-hidden', 'true');
    const switchThumb = document.createElement('span');
    switchThumb.className = 'server-expiry-switch-thumb';
    switchTrack.append(switchThumb);

    switchLabel.append(switchText, this.autoRenewCheck, switchTrack);

    this.cycleWrap.className = 'server-expiry-cycle-group hidden';
    this.cycleWrap.setAttribute('role', 'group');
    this.cycleWrap.dataset.i18nAriaLabel = 'expiry.cycleLabel';
    this.cycleWrap.setAttribute('aria-label', t('expiry.cycleLabel'));

    for (const cycle of RENEW_CYCLES) {
      const btn = localizedElement('button', cycleLabelKey(cycle));
      btn.type = 'button';
      btn.id = `server-${prefix}-expiry-cycle-${cycle}`;
      btn.className = 'auth-tab px-2.5 py-1 text-[11px] font-bold tracking-[0.06em] cursor-pointer transition-all';
      btn.dataset.cycle = cycle;
      btn.setAttribute('aria-pressed', String(cycle === this.selectedCycle));
      btn.addEventListener('click', () => {
        this.selectedCycle = cycle;
        this.syncVisibility();
        this.onChange();
      });
      this.cycleButtons.set(cycle, btn);
      this.cycleWrap.append(btn);
    }

    this.autoGroup.append(switchLabel, this.cycleWrap);
    row.append(dateLabel, this.dateInput, this.clearBtn, this.autoGroup);
    this.root.append(row);
    container.replaceChildren(this.root);

    this.dateInput.addEventListener('input', () => {
      this.syncVisibility();
      this.onChange();
    });
    this.dateInput.addEventListener('change', () => {
      this.syncVisibility();
      this.onChange();
    });
    this.autoRenewCheck.addEventListener('change', () => {
      this.syncVisibility();
      this.onChange();
    });
    this.clearBtn.addEventListener('click', () => {
      this.setValue(null);
      this.onChange();
    });

    this.syncVisibility();
  }

  private syncVisibility(): void {
    const hasDate = isValidIsoDate(this.dateInput.value.trim());
    const autoRenew = hasDate && this.autoRenewCheck.checked;
    this.clearBtn.classList.toggle('hidden', !hasDate);
    this.autoGroup.classList.toggle('hidden', !hasDate);
    this.cycleWrap.classList.toggle('hidden', !autoRenew);
    this.autoRenewCheck.setAttribute('aria-checked', String(autoRenew));
    for (const [cycle, btn] of this.cycleButtons) {
      const active = cycle === this.selectedCycle;
      btn.classList.toggle('auth-tab-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
  }

  setValue(expiry: ServerExpiry | null | undefined): void {
    if (expiry && isValidIsoDate(expiry.expires_at)) {
      this.dateInput.value = expiry.expires_at;
      this.autoRenewCheck.checked = expiry.auto_renew === true;
      this.selectedCycle = expiry.renew_cycle ?? 'monthly';
    } else {
      this.dateInput.value = '';
      this.autoRenewCheck.checked = false;
      this.selectedCycle = 'monthly';
    }
    this.syncVisibility();
  }

  getPayload(): ServerExpiryInput | null {
    const raw = this.dateInput.value.trim();
    if (!raw || !isValidIsoDate(raw)) return null;
    const autoRenew = this.autoRenewCheck.checked;
    return {
      expires_at: raw,
      auto_renew: autoRenew,
      renew_cycle: autoRenew ? this.selectedCycle : null,
    };
  }

  snapshot(): string {
    const payload = this.getPayload();
    if (!payload) return 'null';
    return JSON.stringify([payload.expires_at, payload.auto_renew === true, payload.renew_cycle ?? null]);
  }

  isEqualTo(expiry: ServerExpiry | null | undefined): boolean {
    const baseline =
      expiry && isValidIsoDate(expiry.expires_at)
        ? JSON.stringify([
            expiry.expires_at,
            expiry.auto_renew === true,
            expiry.auto_renew ? (expiry.renew_cycle ?? 'monthly') : null,
          ])
        : 'null';
    return this.snapshot() === baseline;
  }
}
