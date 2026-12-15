import { describe, expect, it } from 'vitest';
import { enUS } from '../frontend/src/i18n/locales/en-US';
import { zhCN } from '../frontend/src/i18n/locales/zh-CN';
import { zhTW } from '../frontend/src/i18n/locales/zh-TW';
import { getAlternateLocale, normalizeLocale, resolveLocale, setLocale, t } from '../frontend/src/i18n';
import { getResponseLanguageInstruction } from '../src/worker/agent/prompt';

describe('国际化核心', () => {
  it('所有语言包的键与插值占位符完全一致', () => {
    const keys = Object.keys(zhCN).sort();
    expect(Object.keys(enUS).sort()).toEqual(keys);
    expect(Object.keys(zhTW).sort()).toEqual(keys);
    const placeholders = (text: string) =>
      [...new Set(text.match(/(?<!\{)\{[a-zA-Z0-9_]+\}(?!\})/g) ?? [])].sort();
    for (const key of keys as Array<keyof typeof zhCN>) {
      expect(placeholders(enUS[key]), `en-US ${key}`).toEqual(placeholders(zhCN[key]));
      expect(placeholders(zhTW[key]), `zh-TW ${key}`).toEqual(placeholders(zhCN[key]));
    }
  });

  it('按 URL、持久化设置、浏览器语言的优先级解析语言', () => {
    expect(resolveLocale({
      urlLocale: 'en',
      storedLocale: 'zh-CN',
      browserLocales: ['zh-CN'],
    })).toBe('en-US');
    expect(resolveLocale({ storedLocale: 'en_US', browserLocales: ['zh-CN'] })).toBe('en-US');
    expect(resolveLocale({ urlLocale: 'zh-TW', browserLocales: ['en-US'] })).toBe('zh-TW');
    expect(resolveLocale({ browserLocales: ['zh-HK'] })).toBe('zh-TW');
    expect(resolveLocale({ browserLocales: ['zh-MO'] })).toBe('zh-TW');
    expect(resolveLocale({ browserLocales: ['fr-FR', 'en-GB'] })).toBe('en-US');
    expect(resolveLocale({ browserLocales: ['fr-FR'] })).toBe('zh-CN');
  });

  it('归一化受支持的语言并拒绝未知语言', () => {
    expect(normalizeLocale('zh-Hans-CN')).toBe('zh-CN');
    expect(normalizeLocale('zh-Hant-TW')).toBe('zh-TW');
    expect(normalizeLocale('zh-TW')).toBe('zh-TW');
    expect(normalizeLocale('zh-HK')).toBe('zh-TW');
    expect(normalizeLocale('zh-MO')).toBe('zh-TW');
    expect(normalizeLocale('zh_HK')).toBe('zh-TW');
    expect(normalizeLocale('zh_Hant_TW')).toBe('zh-TW');
    expect(normalizeLocale('en-GB')).toBe('en-US');
    expect(normalizeLocale('ja-JP')).toBeNull();
  });

  it('语言按钮按固定顺序循环三种语言', () => {
    expect(getAlternateLocale('zh-CN')).toBe('zh-TW');
    expect(getAlternateLocale('zh-TW')).toBe('en-US');
    expect(getAlternateLocale('en-US')).toBe('zh-CN');
  });

  it('切换词典并插值参数', () => {
    setLocale('en-US', { persist: false });
    expect(t('terminal.connectionClosed', { code: 1000 })).toBe('Connection closed (code=1000)');
    setLocale('zh-CN', { persist: false });
    expect(t('terminal.connectionClosed', { code: 1000 })).toBe('连接已关闭（代码=1000）');
    setLocale('zh-TW', { persist: false });
    expect(t('terminal.connectionClosed', { code: 1000 })).toBe('連線已關閉（程式碼=1000）');
  });

  it('繁體中文不使用明顯簡體機翻詞彙', () => {
    expect(Object.values(zhTW).join('\n')).not.toMatch(/引數|賬號|退出登入|例項|許可權|重新增立/);
  });
});

describe('Agent 响应语言', () => {
  it('根据界面语言生成明确且不改变命令内容的语言指令', () => {
    expect(getResponseLanguageInstruction('en-US')).toContain('Respond in English');
    expect(getResponseLanguageInstruction('zh-CN')).toContain('使用简体中文回答');
    expect(getResponseLanguageInstruction('zh-TW')).toContain('使用繁體中文回答');
    expect(getResponseLanguageInstruction('en-US')).toContain('commands');
  });
});
