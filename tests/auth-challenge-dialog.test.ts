import { describe, expect, it } from 'vitest';
import {
  normalizeAuthChallengeMessage,
  sanitizeAuthChallengeText,
} from '../frontend/src/auth-challenge-dialog';

describe('keyboard-interactive 挑战消息', () => {
  it('接受多提示、零提示和已有密码操作所需的消息字段', () => {
    expect(normalizeAuthChallengeMessage({
      type: 'auth_challenge',
      id: 'round-1',
      name: 'Two-factor authentication',
      instruction: '先输入密码\r\n再输入 OTP',
      prompts: [
        { text: 'Password: ', echo: false },
        { text: 'OTP: ', echo: true },
      ],
      canUseStoredPassword: true,
    })).toEqual({
      type: 'auth_challenge',
      id: 'round-1',
      name: 'Two-factor authentication',
      instruction: '先输入密码\n再输入 OTP',
      prompts: [
        { text: 'Password: ', echo: false },
        { text: 'OTP: ', echo: true },
      ],
      canUseStoredPassword: true,
    });

    expect(normalizeAuthChallengeMessage({
      type: 'auth_challenge',
      id: 'round-2',
      name: '',
      instruction: '',
      prompts: [],
    })?.prompts).toEqual([]);
  });

  it('过滤控制字符和双向覆盖字符，并限制远程展示文本长度', () => {
    expect(sanitizeAuthChallengeText('OTP\u001b\u0000\u202e: 123\r\nnext', 100, true))
      .toBe('OTP: 123\nnext');
    expect(sanitizeAuthChallengeText('line 1\nline 2', 100))
      .toBe('line 1 line 2');
    expect(sanitizeAuthChallengeText('abcdef', 3)).toBe('abc…');
  });

  it('拒绝畸形提示、超量提示和不透明 ID 缺失的消息', () => {
    expect(normalizeAuthChallengeMessage({
      type: 'auth_challenge', id: '', prompts: [],
    })).toBeNull();
    expect(normalizeAuthChallengeMessage({
      type: 'auth_challenge', id: 'bad', prompts: [{ text: 'Password', echo: 'no' }],
    })).toBeNull();
    expect(normalizeAuthChallengeMessage({
      type: 'auth_challenge', id: 'bad-copy', name: 42, instruction: '', prompts: [],
    })).toBeNull();
    expect(normalizeAuthChallengeMessage({
      type: 'auth_challenge',
      id: 'too-many',
      prompts: Array.from({ length: 33 }, () => ({ text: '', echo: false })),
    })).toBeNull();
  });
});
