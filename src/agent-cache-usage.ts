// One in-memory usage snapshot for a task; never a transcript or authorization record.
export const MAX_AGENT_REPORTED_TOKENS_PER_CALL = 10_000_000;
const MAX_CACHE_CALLS_PER_TASK = 1_000;

export interface AgentCacheUsage {
  hitCalls: number;
  missCalls: number;
  unreportedCalls: number;
  reportedInputTokens: number;
  cachedTokens: number | null;
}

export function agentCacheCallCount(usage: AgentCacheUsage): number {
  return usage.hitCalls + usage.missCalls + usage.unreportedCalls;
}

function count(value: unknown, cap: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= cap;
}

/** Cache metrics need a pair of exact counters, not the rounded context-budget estimate. */
export function parseCachedTokens(input: unknown, cached: unknown): number | undefined {
  return count(input, MAX_AGENT_REPORTED_TOKENS_PER_CALL) && count(cached, input)
    ? cached : undefined;
}

/** Use the same numeric boundary for live and short-disconnect WebSocket frames. */
export function normalizeAgentCacheUsage(value: unknown): AgentCacheUsage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { hitCalls, missCalls, unreportedCalls, reportedInputTokens, cachedTokens } =
    value as Partial<AgentCacheUsage>;
  if (!count(hitCalls, MAX_CACHE_CALLS_PER_TASK) || !count(missCalls, MAX_CACHE_CALLS_PER_TASK) ||
    !count(unreportedCalls, MAX_CACHE_CALLS_PER_TASK)) return null;
  const reportedCalls = hitCalls + missCalls;
  const totalCalls = reportedCalls + unreportedCalls;
  if (totalCalls === 0 || totalCalls > MAX_CACHE_CALLS_PER_TASK ||
    !count(reportedInputTokens, reportedCalls * MAX_AGENT_REPORTED_TOKENS_PER_CALL)) return null;
  if (cachedTokens === null) {
    if (reportedCalls !== 0) return null;
  } else if (reportedCalls === 0 || !count(cachedTokens, reportedInputTokens) ||
    cachedTokens < hitCalls || (cachedTokens > 0 && hitCalls === 0)) return null;
  return { hitCalls, missCalls, unreportedCalls, reportedInputTokens, cachedTokens };
}
