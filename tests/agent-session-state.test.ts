import { describe, expect, it } from 'vitest';
import { normalizeAgentCacheUsage } from '../src/agent-cache-usage';
import {
  boundAgentUtf8,
  buildAgentResumeContext,
  emptyAgentSessionState,
  isAgentSessionState,
  MAX_AGENT_RECOVERY_TEXT_CHARS,
  MAX_AGENT_RESUME_CLIENT_BYTES,
} from '../src/agent-session-state';

const noCacheReport = { hitCalls: 0, missCalls: 0, unreportedCalls: 1, reportedInputTokens: 0, cachedTokens: null };

describe('Agent main cache usage wire contract', () => {
  it('keeps an unknown report distinct from a confirmed zero and returns only numeric usage data', () => {
    expect(normalizeAgentCacheUsage({ ...noCacheReport, ignored: 'not part of the view' })).toEqual(noCacheReport);
    const miss = { ...noCacheReport, missCalls: 1, unreportedCalls: 0, reportedInputTokens: 500, cachedTokens: 0 };
    expect(normalizeAgentCacheUsage(miss)).toEqual(miss);
    expect(isAgentSessionState({ ...emptyAgentSessionState(1, 'request'), mainCache: miss })).toBe(true);
    const detailed = {
      hitCalls: 2, missCalls: 1, unreportedCalls: 0, reportedInputTokens: 5000, cachedTokens: 3200,
      cacheWriteTokens: 1200, cacheWriteReportedCalls: 3,
      lastInputTokens: 2000, lastCachedTokens: 1800, lastCacheWriteTokens: 100,
    };
    expect(normalizeAgentCacheUsage(detailed)).toEqual(detailed);
  });

  it.each([
    { cachedTokens: 0 },
    { reportedInputTokens: 1 },
    { unreportedCalls: 1001 },
    { unreportedCalls: 0 },
    { missCalls: 1, reportedInputTokens: 10, cachedTokens: 11 },
    { missCalls: 1, reportedInputTokens: 10, cachedTokens: 1 },
    { hitCalls: 1, reportedInputTokens: 10, cachedTokens: 0 },
    { missCalls: 1, reportedInputTokens: 10, cachedTokens: '0' },
    { missCalls: 1, reportedInputTokens: 10_000_001, cachedTokens: 0 },
    { missCalls: 1, reportedInputTokens: 100, cachedTokens: 0, cacheWriteTokens: 50, cacheWriteReportedCalls: 0 },
    { missCalls: 1, reportedInputTokens: 100, cachedTokens: 0, cacheWriteTokens: null, cacheWriteReportedCalls: 1 },
    { missCalls: 1, reportedInputTokens: 100, cachedTokens: 0, lastInputTokens: 50, lastCachedTokens: 51 },
    { missCalls: 1, reportedInputTokens: 100, cachedTokens: 0, lastInputTokens: 50, lastCachedTokens: 10, lastCacheWriteTokens: 51 },
  ])('discards malformed counters without rejecting a valid task: %j', overrides => {
    const mainCache = { ...noCacheReport, ...overrides };
    const state = { ...emptyAgentSessionState(2, 'request'), phase: 'thinking', mainCache };
    expect(normalizeAgentCacheUsage(mainCache)).toBeNull();
    expect(isAgentSessionState(state)).toBe(true);
    expect(isAgentSessionState({ ...state, phase: 'waiting_confirmation' })).toBe(false);
  });
});

describe('Agent recovery state wire contract', () => {
  it('accepts empty and bounded active states', () => {
    expect(isAgentSessionState(emptyAgentSessionState())).toBe(true);
    expect(isAgentSessionState({ ...emptyAgentSessionState(2, 'request'), phase: 'thinking',
      text: 'x'.repeat(MAX_AGENT_RECOVERY_TEXT_CHARS), textComplete: false })).toBe(true);
  });

  it.each([
    null,
    { ...emptyAgentSessionState(), runId: -1 },
    { ...emptyAgentSessionState(), textId: NaN },
    { ...emptyAgentSessionState(), text: 'x'.repeat(MAX_AGENT_RECOVERY_TEXT_CHARS + 1) },
    { ...emptyAgentSessionState(), messageKey: 'unknown-key' },
    { ...emptyAgentSessionState(), phase: 'waiting_confirmation' },
    { ...emptyAgentSessionState(), phase: 'waiting_confirmation', confirmation: {
      confirmationId: 'id', command: 123, reason: 'reason',
    } },
  ])('rejects malformed state without adopting its task: %j', state => {
    expect(isAgentSessionState(state)).toBe(false);
  });
});

describe('Agent reconnect resume context builder', () => {
  const encoder = new TextEncoder();

  it('returns empty string when there is no conversation or interrupted execution data', () => {
    expect(buildAgentResumeContext({
      messages: [],
      wasInterrupted: false,
      interruptedSteps: [],
      partialResponse: '   ',
    })).toBe('');
  });

  it('formats conversation turns, interrupted steps, and partial assistant output', () => {
    const context = buildAgentResumeContext({
      messages: [
        { role: 'response', content: 'Configuration updated.' },
        { role: 'user', content: 'Run speedtest and reboot if needed', hasTerminalSelection: true },
        { role: 'error', content: 'Connection dropped' },
      ],
      wasInterrupted: true,
      interruptedSteps: ['$ speedtest --accept-license'],
      partialResponse: 'Testing international node...',
    });

    expect(context).toContain('interrupted');
    expect(context).toContain('Assistant: Configuration updated.');
    expect(context).toContain('User (attached terminal selection): Run speedtest and reboot if needed');
    expect(context).toContain('System Error: Connection dropped');
    expect(context).toContain('$ speedtest --accept-license');
    expect(context).toContain('Testing international node...');
  });

  it('keeps the newest turn and stays within the UTF-8 byte budget for large CJK histories', () => {
    const messages = Array.from({ length: 12 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'response',
      content: `第${index}轮：${'测试输出'.repeat(600)}`,
    }));
    messages.push({ role: 'user', content: '用speedtest进行测速，看一下国际互联速度和国内三网速度' });

    const context = buildAgentResumeContext({
      messages,
      wasInterrupted: true,
      interruptedSteps: ['$ command -v speedtest'],
    });

    expect(encoder.encode(context).length).toBeLessThanOrEqual(MAX_AGENT_RESUME_CLIENT_BYTES);
    expect(context).toContain('用speedtest进行测速，看一下国际互联速度和国内三网速度');
    expect(context).toContain('$ command -v speedtest');
    expect(context).toContain('earlier messages omitted');
    expect(boundAgentUtf8('测'.repeat(5000), 1024)).not.toBe('');
    expect(encoder.encode(boundAgentUtf8('测'.repeat(5000), 1024)).length).toBeLessThanOrEqual(1024);
  });
});
