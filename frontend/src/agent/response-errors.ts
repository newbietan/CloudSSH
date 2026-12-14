import { normalizeResponseDiagnostics, RESPONSE_ERROR_CODES } from '../../../src/agent-response-diagnostics';
import { t } from '../i18n';

export function responseErrorMessage(code: unknown, status?: number, details?: unknown): string {
  const known = RESPONSE_ERROR_CODES.find(value => value === code) || 'responses_failed';
  const httpStatus = Number.isInteger(status) && status! >= 100 && status! <= 599 ? status! : '';
  const diagnostics = normalizeResponseDiagnostics(details);
  // Map explicit allowlisted capacity/quota failures (including HTTP 200 SSE stream errors) to clear user guidance.
  let messageKey: Parameters<typeof t>[0] = `agent.errors.${known}` as Parameters<typeof t>[0];
  if (known === 'responses_failed' || known === 'responses_http') {
    if (diagnostics.providerCode === 'insufficient_quota') {
      messageKey = 'agent.errors.responses_quota';
    } else if (diagnostics.providerCode === 'rate_limit_exceeded' || (known === 'responses_http' && httpStatus === 429)) {
      messageKey = 'agent.errors.responses_rate_limit';
    } else if (diagnostics.providerCode === 'overloaded_error') {
      messageKey = 'agent.errors.responses_overloaded';
    }
  }
  const base = t(messageKey, { status: httpStatus });
  // Technical diagnostics belong to the DEBUG_MODE terminal channel, never chat/toasts.
  return diagnostics.purpose === 'checkpoint'
    ? t('agent.checkpointFailure') + '\n' + (known === 'responses_incomplete' ? t('agent.checkpointIncomplete') : base)
    : base;
}
