import type { AgentCacheUsage } from './agent-cache-usage';

/** Small, in-memory UI recovery view; never a task journal or an authorization credential. */
export const MAX_AGENT_RECOVERY_TEXT_CHARS = 32_000;
export const MAX_AGENT_RESUME_CONTEXT_BYTES = 12 * 1024;
export const MAX_AGENT_RESUME_CLIENT_BYTES = 11 * 1024;

export interface AgentResumeContextMessage {
  role: string;
  content: string;
  hasTerminalSelection?: boolean;
}

export interface AgentResumeContextInput {
  messages: AgentResumeContextMessage[];
  wasInterrupted: boolean;
  interruptedSteps?: string[];
  partialResponse?: string;
  maxBytes?: number;
}

const utf8Encoder = new TextEncoder();
const OMITTED_MIDDLE = '\n[... truncated to fit context ...]\n';

function utf8Length(text: string): number {
  return utf8Encoder.encode(text).length;
}

function truncateEnds(text: string, chars: number): string {
  if (text.length <= chars) return text;
  if (chars <= OMITTED_MIDDLE.length + 16) return text.slice(0, Math.max(0, chars));
  const side = Math.floor((chars - OMITTED_MIDDLE.length) / 2);
  return `${text.slice(0, side)}${OMITTED_MIDDLE}${text.slice(-side)}`;
}

/** Bound untrusted text by UTF-8 byte length while preserving head and tail. */
export function boundAgentUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (utf8Length(text) <= maxBytes) return text;
  let low = 0;
  let high = Math.min(text.length, maxBytes);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8Length(truncateEnds(text, mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return truncateEnds(text, low);
}

/** Format recent UI turns and interruption details into a bounded seed summary. */
export function buildAgentResumeContext(input: AgentResumeContextInput): string {
  const maxBytes = Math.min(input.maxBytes ?? MAX_AGENT_RESUME_CLIENT_BYTES, MAX_AGENT_RESUME_CLIENT_BYTES);
  const statusLine = input.wasInterrupted
    ? 'Status: The previous Agent task was interrupted when the SSH connection disconnected/reconnected.'
    : 'Status: The previous SSH session disconnected and reconnected to a new shell session.';

  const steps = (input.interruptedSteps ?? [])
    .filter((step): step is string => typeof step === 'string' && step.trim().length > 0)
    .slice(-12)
    .map((step) => `- ${boundAgentUtf8(step.trim(), 240)}`);
  const stepsBlock = steps.length ? `Interrupted execution steps:\n${steps.join('\n')}` : '';

  const trimmedPartial = typeof input.partialResponse === 'string' ? input.partialResponse.trim() : '';
  const partialBlock = trimmedPartial
    ? `Interrupted partial assistant output:\n${boundAgentUtf8(trimmedPartial, 2048)}`
    : '';

  const suffixBlocks = [stepsBlock, partialBlock].filter(Boolean);
  const suffixText = suffixBlocks.join('\n\n');
  const reservedBytes = utf8Length(statusLine) + (suffixText ? utf8Length(suffixText) + 2 : 0) + 64;
  let budget = Math.max(512, maxBytes - reservedBytes);

  const selected: string[] = [];
  let omittedOlder = false;
  for (let i = input.messages.length - 1; i >= 0; i--) {
    const item = input.messages[i];
    const content = typeof item?.content === 'string' ? item.content.trim() : '';
    if (!content) continue;
    const label = item.role === 'user'
      ? (item.hasTerminalSelection ? 'User (attached terminal selection)' : 'User')
      : item.role === 'response'
        ? 'Assistant'
        : item.role === 'error'
          ? 'System Error'
          : null;
    if (!label) continue;

    const prefix = `${label}: `;
    let entry = `${prefix}${boundAgentUtf8(content, 4096)}`;
    let entryBytes = utf8Length(entry) + 2;
    if (entryBytes > budget) {
      if (selected.length === 0) {
        const contentBudget = Math.max(128, budget - utf8Length(prefix) - 4);
        entry = `${prefix}${boundAgentUtf8(content, contentBudget)}`;
        entryBytes = utf8Length(entry) + 2;
      } else {
        omittedOlder = true;
        break;
      }
    }
    selected.unshift(entry);
    budget -= entryBytes;
  }

  if (selected.length === 0 && suffixBlocks.length === 0) return '';

  const parts = [statusLine];
  if (selected.length > 0) {
    const header = omittedOlder
      ? 'Recent conversation (earlier messages omitted):'
      : 'Recent conversation:';
    parts.push(`${header}\n${selected.join('\n\n')}`);
  }
  parts.push(...suffixBlocks);
  return boundAgentUtf8(parts.join('\n\n'), maxBytes);
}

export interface AgentSessionState {
  runId: number;
  requestId: string | null;
  phase: 'idle' | 'thinking' | 'executing' | 'waiting_confirmation' | 'stopping';
  iteration: number;
  /** Present only after beginTurn accepted this request. */
  userIndex?: number;
  earliestEditableTurn?: number;
  tool?: string;
  text: string;
  textId: number;
  textComplete: boolean;
  textTruncated: boolean;
  messageKey?: 'agent.stopped' | 'agent.iterationLimit';
  outcome?: 'completed' | 'stopped' | 'failed' | 'limit';
  errorCode?: string;
  errorStatus?: number;
  mainCache?: AgentCacheUsage;
  confirmation?: { confirmationId: string; command: string; reason: string };
}

export function emptyAgentSessionState(runId = 0, requestId: string | null = null): AgentSessionState {
  return {
    runId, requestId, phase: 'idle', iteration: 0, text: '', textId: 0,
    textComplete: true, textTruncated: false,
  };
}

/** Optional display metrics are normalized separately and must never block task recovery. */
export type ReceivedAgentState = Omit<AgentSessionState, 'mainCache'> & { mainCache?: unknown };

export function isAgentSessionState(value: unknown): value is ReceivedAgentState {
  if (!value || typeof value !== 'object') return false;
  const state = value as ReceivedAgentState;
  const confirmation = state.confirmation;
  return Number.isSafeInteger(state.runId) && state.runId >= 0 &&
    (state.requestId === null || typeof state.requestId === 'string') &&
    (state.userIndex === undefined || (Number.isSafeInteger(state.userIndex) && state.userIndex >= 0)) &&
    (state.earliestEditableTurn === undefined ||
      (Number.isSafeInteger(state.earliestEditableTurn) && state.earliestEditableTurn >= 0)) &&
    ['idle', 'thinking', 'executing', 'waiting_confirmation', 'stopping'].includes(state.phase) &&
    Number.isSafeInteger(state.iteration) && state.iteration >= 0 &&
    Number.isSafeInteger(state.textId) && state.textId >= 0 &&
    typeof state.text === 'string' && state.text.length <= MAX_AGENT_RECOVERY_TEXT_CHARS &&
    typeof state.textComplete === 'boolean' && typeof state.textTruncated === 'boolean' &&
    (state.tool === undefined || typeof state.tool === 'string') &&
    (state.messageKey === undefined || ['agent.stopped', 'agent.iterationLimit'].includes(state.messageKey)) &&
    (state.phase !== 'waiting_confirmation' || !!confirmation) &&
    (!confirmation || (typeof confirmation.confirmationId === 'string' &&
      typeof confirmation.command === 'string' && typeof confirmation.reason === 'string'));
}
