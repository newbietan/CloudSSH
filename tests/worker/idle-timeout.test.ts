import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  MIN_IDLE_TIMEOUT_MS,
  parseIdleTimeout,
} from '../../src/worker/idle-timeout';
import { SSHSession } from '../../src/worker/ssh-session';

afterEach(() => vi.useRealTimers());

describe('parseIdleTimeout', () => {
  it('parses units, disable keywords, min clamp, and invalid fallbacks', () => {
    for (const empty of [undefined, null, '', '   ', 'invalid_string', '-30m', 'abc123']) {
      expect(parseIdleTimeout(empty)).toBe(DEFAULT_IDLE_TIMEOUT_MS);
    }
    for (const off of ['0', 'false', 'none', 'off', '  OFF  ']) {
      expect(parseIdleTimeout(off)).toBe(0);
    }
    expect(parseIdleTimeout('1800')).toBe(1800_000);
    expect(parseIdleTimeout('30m')).toBe(30 * 60_000);
    expect(parseIdleTimeout('15min')).toBe(15 * 60_000);
    expect(parseIdleTimeout('45minutes')).toBe(45 * 60_000);
    expect(parseIdleTimeout('1.5hours')).toBe(1.5 * 3600_000);
    expect(parseIdleTimeout('120s')).toBe(120_000);
    expect(parseIdleTimeout('20000ms')).toBe(20_000);
    expect(parseIdleTimeout('5s')).toBe(MIN_IDLE_TIMEOUT_MS);
    expect(parseIdleTimeout('1000ms')).toBe(MIN_IDLE_TIMEOUT_MS);
  });
});

describe('SSHSession 空闲超时机制', () => {
  function createTestSession(idleTimeoutMs: number) {
    const sent: string[] = [];
    const ws = {
      readyState: 1,
      send: vi.fn((data: string) => sent.push(data)),
      close: vi.fn(),
    };
    const session = new SSHSession(
      ws as unknown as WebSocket,
      { close: vi.fn() } as never,
      { host: 'target.example.com', port: 22, username: 'test', password: 'pwd', authMethod: 'password' },
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      { openShellOnAuth: true, ownsWebSocket: true, idleTimeoutMs }
    );
    (session as any).state = 'ready';
    (session as any).startIdleWatchdog();
    return { session, ws, sent };
  }

  const parsedEvents = (sent: string[]) =>
    sent.map((s) => {
      try { return JSON.parse(s); } catch { return null; }
    });

  it('emits session_idle_warning before deadline, clears it on user input, and closes with session_idle_timeout when idle', async () => {
    vi.useFakeTimers();
    const { session, ws, sent } = createTestSession(12_000);

    // Advance into warning lead window (warning triggers at 12_000 - 4_000 = 8_000ms)
    await vi.advanceTimersByTimeAsync(9_000);
    expect(session.isIdleWarningEmitted()).toBe(true);
    expect(parsedEvents(sent).find((m) => m?.type === 'status' && m?.event === 'session_idle_warning')).toBeDefined();
    expect(ws.close).not.toHaveBeenCalled();

    // User input refreshes activity and clears warning
    const beforeInput = session.getLastUserActivityAt();
    await session.handleWebSocketMessage('ls -la\n');
    expect(session.getLastUserActivityAt()).toBeGreaterThanOrEqual(beforeInput);
    expect(session.isIdleWarningEmitted()).toBe(false);

    // Remaining idle past full 12_000ms triggers timeout error and normal close(1000)
    await vi.advanceTimersByTimeAsync(13_000);
    expect(ws.close).toHaveBeenCalledWith(1000);
    const timeoutError = parsedEvents(sent).find((m) => m?.type === 'error' && m?.event === 'session_idle_timeout');
    expect(timeoutError).toBeDefined();
    expect(timeoutError.message).toContain('空闲超时');
    session.close(true);
  });
});
