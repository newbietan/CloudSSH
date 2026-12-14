import {
  normalizeResponseDiagnostics, RESPONSE_PARAMETERS, type ResponseDiagnostics,
} from '../../agent-response-diagnostics';

type Parameter = NonNullable<ResponseDiagnostics['parameter']>;

function parameter(value: unknown): Parameter | undefined {
  if (typeof value !== 'string') return undefined;
  if (/^tools(?:\[\d+\]|\.\d+)?\.strict$/.test(value)) return 'tools.strict';
  if (value === 'text.format.type' || value === 'response_format') return 'text.format';
  return RESPONSE_PARAMETERS.find(item => item === value);
}

function isUnsupported(code: unknown, message: string): boolean {
  return (typeof code === 'string' && /^unsupported_(parameter|value|feature)$/.test(code)) ||
    /\b(unsupported|not supported|not support|unrecognized (?:parameter|option|field)|unknown (?:parameter|option|field))\b/i.test(message);
}

/** Only infer the name next to the rejection, never a word elsewhere (e.g. “vector store” or “store-metadata”). */
function rejectedOption(message: string): Parameter | undefined {
  const id = /(\w+(?:\[\d+\])?(?:\.\w+)*)/.source;
  const quotedOrBare = `(?:(['"\`])${id}\\1|${id}(?![\\w\\-\\[]|\\.\\w))`;
  const prefix = new RegExp(`\\b(?:unsupported|unrecognized|unknown|not support)(?: the)?(?: parameter| option| field| value)?[\\s:]+${quotedOrBare}`, 'i');
  const suffix = new RegExp(`(?:^|[:;]\\s*|\\b(?:parameter|option|field)\\s+)${quotedOrBare}(?:\\s+(?:parameter|option|field))?(?:\\s+is)?\\s+not supported\\b`, 'i');
  const match = prefix.exec(message) ?? suffix.exec(message);
  return parameter((match?.[2] ?? match?.[3])?.toLowerCase());
}

/** Only leading-role validation or an explicit requirement for the top-level field. */
function rejectedInstructionParameter(
  param: unknown,
  code: unknown,
  message: string
): 'input' | 'instructions' | undefined {
  if (param == null || param === 'instructions') {
    const requiredField = /^missing required (?:parameter|field):\s*['"`]?instructions['"`]?[.!]?$/i;
    const requiredMessage = /^['"`]?instructions['"`]? (?:is|are) required[.!]?$/i;
    if ((param === 'instructions' && code === 'missing_required_parameter') ||
      requiredField.test(message) || requiredMessage.test(message)) return 'instructions';
  }
  const firstRole = param === 'input[0].role' || param === 'input.0.role';
  if (firstRole && (isUnsupported(code, message) ||
    /^invalid (?:value|role):\s*['"`]?developer\b/i.test(message))) return 'input';
  if (firstRole || param == null || param === 'input' || param === 'input.role' || param === 'role') {
    const unsupportedRole = /^unsupported (?:input )?role:\s*['"`]?developer['"`]?(?:[.!](?:\s|$)|$)/i;
    const roleNotSupported = /^(?:['"`]?developer['"`]? role|role ['"`]?developer['"`]?) (?:is )?not supported[.!]?$/i;
    if (unsupportedRole.test(message) || roleNotSupported.test(message)) return 'input';
  }
  return undefined;
}

/** Inspect a bounded error in memory. Never retain or display its free-form message. */
export function providerError(value: unknown): {
  diagnostics: ResponseDiagnostics;
  unsupported?: Parameter;
  incompatibleInstructionFormat?: true;
} {
  if (!value || typeof value !== 'object') return { diagnostics: {} };
  const root = value as Record<string, unknown>;
  const raw = root.error && typeof root.error === 'object'
    ? root.error as Record<string, unknown> : root;
  const message = typeof raw.message === 'string' ? raw.message.slice(0, 4096).trim() : '';
  const code = typeof raw.code === 'string' ? raw.code : raw.type;
  const terminalCode = ['context_length_exceeded', 'max_tokens_exceeded', 'model_not_found',
    'unsupported_model', 'invalid_api_key', 'authentication_error', 'permission_denied',
    'rate_limit_exceeded', 'insufficient_quota', 'content_policy_violation'].includes(String(code));

  // Gateway detail/type can explain a layout error, never authorize a retry without an option.
  const hint = message || (typeof raw.detail === 'string' ? raw.detail.slice(0, 4096).trim() : '');
  const instruction = terminalCode ? undefined : rejectedInstructionParameter(raw.param, code, hint);
  if (instruction) {
    return {
      diagnostics: normalizeResponseDiagnostics({ parameter: instruction, providerCode: code }),
      incompatibleInstructionFormat: true,
    };
  }

  const explicitlyUnsupported = !terminalCode && isUnsupported(raw.code, message);
  let param = parameter(raw.param);
  if (explicitlyUnsupported) {
    if (param === 'tools' && /\bstrict\b/i.test(message)) param = 'tools.strict';
    if (raw.param == null || raw.param === '') param = rejectedOption(message);
  }
  const diagnostics = normalizeResponseDiagnostics({ parameter: param, providerCode: code });
  return { diagnostics, ...(explicitlyUnsupported && param ? { unsupported: param } : {}) };
}

export function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : NaN;
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, Math.min(ms, 30_000)) : undefined;
}
