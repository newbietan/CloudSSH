import { describe, expect, it, vi } from 'vitest';
import { getLocale, setLocale } from '../frontend/src/i18n';
import { matchTerminalShortcut, SSHTerminal } from '../frontend/src/terminal';
import { localizedSSHMessage } from '../frontend/src/terminal-status';
import { centerTerminalText, terminalTextWidth } from '../frontend/src/terminal-text';
import { normalizeTerminalSize } from '../src/types';

const keyEvent = (
  key: string,
  mods: Partial<Record<'ctrlKey' | 'shiftKey' | 'metaKey' | 'altKey', boolean>> = {}
) => ({
  key,
  ctrlKey: false,
  shiftKey: false,
  metaKey: false,
  altKey: false,
  ...mods,
});

describe('terminal utils', () => {
  it('insertSnippet 仅去除边界换行，单行填入、多行粘贴，拒绝隐式控制且不发送回车', () => {
    const terminal: SSHTerminal = Object.create(SSHTerminal.prototype);
    const fillInput = vi.fn(() => true);
    const pasteText = vi.fn(() => true);
    const sendInput = vi.fn(() => true);
    Object.assign(terminal, { fillInput, pasteText, sendInput });

    for (const command of [
      'pwd\r', 'pwd\t\n', '\vpwd\n', 'pwd\u009b', 'pwd\u202e', 'pwd\u2028', 'a\rb', '\fone\ntwo',
    ]) {
      expect(terminal.insertSnippet(command, true)).toBe(false);
    }
    expect(terminal.insertSnippet('\n pwd\r\n', true)).toBe(true);
    expect(terminal.insertSnippet('one\r\n\ttwo\n', true)).toBe(true);
    expect(fillInput.mock.calls).toEqual([['pwd']]);
    expect(pasteText.mock.calls).toEqual([['one\r\n\ttwo']]);
    expect(sendInput.mock.calls).toEqual([['\r'], ['\r']]);
  });

  it('matchTerminalShortcut maps search/clear shortcuts without stealing Ctrl+K or Ctrl+C', () => {
    expect(matchTerminalShortcut(keyEvent('F', { ctrlKey: true, shiftKey: true }))).toBe('search');
    expect(matchTerminalShortcut(keyEvent('f', { ctrlKey: true, shiftKey: true }))).toBe('search');
    expect(matchTerminalShortcut(keyEvent('f', { metaKey: true }))).toBe('search');
    expect(matchTerminalShortcut(keyEvent('K', { metaKey: true }))).toBe('clear');
    expect(matchTerminalShortcut(keyEvent('k', { ctrlKey: true, shiftKey: true }))).toBe('clear');
    expect(matchTerminalShortcut(keyEvent('k', { ctrlKey: true }))).toBeNull();
    expect(matchTerminalShortcut(keyEvent('c', { ctrlKey: true }))).toBeNull();
    expect(matchTerminalShortcut(keyEvent('Enter'))).toBeNull();
  });

  it('normalizeTerminalSize floors decimals and enforces 10..2000 x 5..2000 finite bounds', () => {
    expect(normalizeTerminalSize(80, 24)).toEqual({ cols: 80, rows: 24 });
    expect(normalizeTerminalSize(80.5, 24.7)).toEqual({ cols: 80, rows: 24 });
    expect(normalizeTerminalSize(10, 5)).toEqual({ cols: 10, rows: 5 });
    expect(normalizeTerminalSize(2000, 2000)).toEqual({ cols: 2000, rows: 2000 });

    for (const [cols, rows] of [
      [5, 24],
      [2001, 24],
      [80, 2],
      [80, 2001],
      ['80', 24],
      [80, '24'],
      [Number.NaN, 24],
      [Number.POSITIVE_INFINITY, 24],
    ]) {
      expect(normalizeTerminalSize(cols, rows)).toBeNull();
    }
  });

  it('terminalTextWidth & centerTerminalText handle CJK double-width and truncation', () => {
    expect(terminalTextWidth('Connecting to CloudSSH')).toBe(22);
    expect(terminalTextWidth('正在连接 CloudSSH')).toBe(17);

    const zh = centerTerminalText('正在连接 CloudSSH', 34);
    const en = centerTerminalText('Connecting to CloudSSH', 34);
    expect(terminalTextWidth(zh)).toBe(34);
    expect(terminalTextWidth(en)).toBe(34);
    expect(zh.trim()).toBe('正在连接 CloudSSH');

    const truncated = centerTerminalText('这是一个非常非常长的终端连接状态提示', 12);
    expect(terminalTextWidth(truncated)).toBe(12);
    expect(truncated).toContain('…');
  });

  it('localizedSSHMessage interpolates known events and falls back to raw message', () => {
    const prev = getLocale();
    try {
      setLocale('en-US');
      expect(
        localizedSSHMessage('raw', 'jump_hop_connecting', {
          index: 1,
          total: 2,
          name: 'bastion',
          host: '1.2.3.4',
          port: 22,
        })
      ).toContain('bastion (1.2.3.4:22)');
      expect(localizedSSHMessage('raw fallback', 'unknown_event')).toBe('raw fallback');
      expect(localizedSSHMessage('raw fallback')).toBe('raw fallback');
    } finally {
      setLocale(prev);
    }
  });
});
