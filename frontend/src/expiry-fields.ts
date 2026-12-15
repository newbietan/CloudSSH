import {
  RENEW_CYCLES,
  type RenewCycle,
  type ServerExpiry,
  type ServerExpiryInput,
  addMonthsAnchored,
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
 * Shared optional expiry + auto-renew fieldset mounted into both Linux (SSH)
 * and Windows Server (RDP) panels inside #server-modal.
 */
export class ExpiryFieldsControl {
  private readonly root = document.createElement('div');
  private readonly dateInput = document.createElement('input');
  private readonly clearBtn = document.createElement('button');
  private readonly optionsWrap = document.createElement('div');
  private readonly autoRenewCheck = document.createElement('input');
  private readonly cycleWrap = document.createElement('div');
  private readonly cycleButtons = new Map<RenewCycle, HTMLButtonElement>();
  private readonly autoHint = localizedElement('p', 'expiry.autoRenewHint');
  private readonly quickExtendRow = document.createElement('div');
  private selectedCycle: RenewCycle = 'monthly';

  constructor(
    container: HTMLElement,
    prefix: 'ssh' | 'rdp',
    private readonly onChange: () => void
  ) {
    this.root.className = 'server-expiry-section';

    const dateRow = document.createElement('div');
    dateRow.className = 'server-expiry-date-row';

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

    dateRow.append(dateLabel, this.dateInput, this.clearBtn);

    // Progressive disclosure: auto-renew, cycle picker, and quick-extend appear only when a date is set.
    this.optionsWrap.className = 'server-expiry-options hidden';

    const autoRow = document.createElement('div');
    autoRow.className = 'server-expiry-auto-row';

    const autoLabel = document.createElement('label');
    autoLabel.className = 'server-expiry-checkbox-label';
    this.autoRenewCheck.id = `server-${prefix}-expiry-auto`;
    this.autoRenewCheck.type = 'checkbox';
    this.autoRenewCheck.className = 'accent-[var(--accent)] w-4 h-4';
    const autoText = localizedElement('span', 'expiry.autoRenew');
    autoLabel.append(this.autoRenewCheck, autoText);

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

    autoRow.append(autoLabel, this.cycleWrap);

    this.autoHint.className = 'text-[11px] text-muted hidden';

    this.quickExtendRow.className = 'server-expiry-extend-row hidden';
    const extendLabel = localizedElement('span', 'expiry.quickExtend');
    extendLabel.className = 'text-[11px] text-dim shrink-0';
    this.quickExtendRow.append(extendLabel);

    for (const [months, key] of [
      [1, 'expiry.extend1m'],
      [3, 'expiry.extend3m'],
      [12, 'expiry.extend1y'],
    ] as const) {
      const btn = localizedElement('button', key);
      btn.type = 'button';
      btn.className = 'server-expiry-extend-btn text-[11px] px-2 py-0.5 cursor-pointer';
      btn.addEventListener('click', () => this.extendByMonths(months));
      this.quickExtendRow.append(btn);
    }

    this.optionsWrap.append(autoRow, this.autoHint, this.quickExtendRow);
    this.root.append(dateRow, this.optionsWrap);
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

  private extendByMonths(months: number): void {
    const today = localTodayIso();
    const current = this.dateInput.value.trim();
    const base = isValidIsoDate(current) && current >= today ? current : today;
    this.dateInput.value = addMonthsAnchored(base, months);
    this.syncVisibility();
    this.onChange();
  }

  private syncVisibility(): void {
    const hasDate = isValidIsoDate(this.dateInput.value.trim());
    const autoRenew = hasDate && this.autoRenewCheck.checked;
    this.clearBtn.classList.toggle('hidden', !hasDate);
    this.optionsWrap.classList.toggle('hidden', !hasDate);
    this.cycleWrap.classList.toggle('hidden', !autoRenew);
    this.autoHint.classList.toggle('hidden', !autoRenew);
    this.quickExtendRow.classList.toggle('hidden', !hasDate || autoRenew);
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
        ? JSON.stringify([expiry.expires_at, expiry.auto_renew === true, expiry.auto_renew ? (expiry.renew_cycle ?? 'monthly') : null])
        : 'null';
    return this.snapshot() === baseline;
  }
}
