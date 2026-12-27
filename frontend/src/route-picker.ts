import { t } from './i18n';
import type { SmartRouting } from './smart-routing';

type Status = NonNullable<ReturnType<SmartRouting['status']>>;

/** Probe estimates, not live terminal RTT or a promise that dialing will succeed. */
function summary(state: Status) {
  if (state.preference === 'worker') return t('routing.noProbe');
  if (state.blocked === 'no-permit') return t('routing.noPermit');
  if (state.blocked?.endsWith('-denied')) return t('routing.blocked');
  if (state.blocked === 'component' || state.blocked === 'unavailable')
    return t('routing.unavailable');
  if (state.retrySeconds > 0) return t('routing.cooldown');
  const { localMs, workerMs } = state;
  if (localMs !== null && workerMs !== null) {
    return t('routing.comparison', { local: localMs, worker: workerMs });
  }
  if (state.measuring) return t('routing.measuring');
  if (state.workerTimeout) return t('routing.timeout');
  if (state.reason === 'unpaired') return t('routing.incomplete');
  return t('routing.pending');
}

/** The same card can survive many background measurements. Keep focus and selection intact. */
export function updateRoutePicker(routing: SmartRouting, id: number) {
  const container = document.getElementById(`route-picker-${id}`);
  if (!container) return;
  const state = routing.status(id);
  if (!state) {
    container.classList.remove('flex');
    container.hidden = true;
    return;
  }
  let select = container.querySelector('select');
  if (!select) {
    select = document.createElement('select');
    select.className = 'bg-transparent text-primary text-xs min-w-0 cursor-pointer';
    select.setAttribute('aria-label', t('routing.label'));
    select.title = t('routing.help');
    for (const mode of ['auto', 'local', 'worker'] as const) {
      select.add(new Option(t(`routing.${mode}`), mode));
    }
    select.addEventListener('change', function () {
      routing.setPreference(id, this.value);
    });
    const estimate = document.createElement('span');
    estimate.className = 'text-dim text-[10px] truncate';
    container.append(select, estimate);
  }
  select.value = state.preference;
  const estimate = container.querySelector('span');
  if (estimate) {
    const text = summary(state);
    estimate.textContent = text;
    estimate.title = `${text} · ${t('routing.help')}`;
  }
  container.classList.add('flex');
  container.hidden = false;
}
