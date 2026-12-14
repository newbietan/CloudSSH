import { expect, test } from './fixtures';
import { mockAnonymousSession } from './helpers';

async function mount(page: import('@playwright/test').Page, locale = 'zh-CN') {
  await mockAnonymousSession(page);
  await page.route('**/api/servers/1/memory', route => route.fulfill({ json: { workLogs: [], knowledge: [] } }));
  await page.goto(`/?lang=${locale}`);
  await page.evaluate(async () => {
    const module = await (window as any).eval("import('/src/agent/agent-panel.ts')");
    const root = document.createElement('div');
    root.id = 'responses-agent-test'; root.style.width = '900px'; root.style.height = '640px';
    document.body.appendChild(root);
    const panel = new module.AgentPanel(root, true, 1, 42);
    const sent: any[] = [];
    panel.render(); panel.show();
    panel.setWebSocketSend((data: string) => sent.push(JSON.parse(data)));
    (window as any).__responsesAgent = { panel, sent };
  });
}

test.describe('移动端建议与恢复入口', () => {
  test.use({ hasTouch: true });
  test('手机和平板隐藏四个建议但保留任务恢复，桌面仍显示建议', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mount(page);
    const chips = page.locator('#agent-quick-chips');
    for (const width of [390, 900]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(chips.locator('[data-prompt-key]:visible')).toHaveCount(0);
      await expect(chips).toBeHidden();
      expect(await chips.evaluate((el) => el.getBoundingClientRect().height)).toBe(0);
    }
    await page.evaluate(() => (window as any).__responsesAgent.panel.renderResumeChip());
    await expect(page.locator('#agent-resume-task-chip')).toBeVisible();
    await expect(chips.locator('[data-prompt-key]:visible')).toHaveCount(0);
    await page.evaluate(() => (window as any).__responsesAgent.panel.removeResumeChip());
    await expect(chips).toBeHidden();
    await page.setViewportSize({ width: 1280, height: 844 });
    await expect(chips.locator('[data-prompt-key]:visible')).toHaveCount(4);
    await chips.locator('[data-prompt-key]').first().click();
    await expect(page.locator('#agent-input')).not.toHaveValue('');
    expect(await page.evaluate(() => (window as any).__responsesAgent.sent)).toEqual([]);
  });
});

test('assistant SVG remains consistent through thinking, completion, cancellation and reactivation', async ({ page }) => {
  await mount(page);
  await expect(page.locator('.agent-panel-header svg[data-assistant-glyph="agent"]')).toBeAttached();
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__responsesAgent;
    panel.sendMessage('Inspect without running tools');
    const requestId = sent.at(-1).requestId;
    panel.handleAgentFrame({ subType: 'run_start', runId: 1, requestId });
    panel.handleAgentFrame({ subType: 'thinking', runId: 1, requestId, iteration: 0 });
  });
  await expect(page.locator('.tp-icon svg[data-assistant-glyph="agent"]')).toBeAttached();
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__responsesAgent;
    panel.handleAgentFrame({ subType: 'run_end', runId: 1, requestId: sent.at(-1).requestId, outcome: 'completed' });
  });
  await expect(page.locator('.tp-icon')).toHaveText('check_circle');
  await expect(page.locator('.tp-icon')).toHaveClass(/material-symbols-outlined/);
  await page.evaluate(() => (window as any).__responsesAgent.panel.reactivateThinkingProcess());
  await expect(page.locator('.tp-icon svg[data-assistant-glyph="agent"]')).toBeAttached();
  await expect(page.locator('.tp-icon')).not.toHaveClass(/material-symbols-outlined/);
  await page.evaluate(() => (window as any).__responsesAgent.panel.markLastActiveMessageAborted());
  await expect(page.locator('.tp-icon')).toHaveText('cancel');
  await page.evaluate(() => (window as any).__responsesAgent.panel.reactivateThinkingProcess());
  await expect(page.locator('.tp-icon svg[data-assistant-glyph="agent"]')).toBeAttached();
});

test('Responses text completion does not finish the task; run_end does', async ({ page }) => {
  await mount(page);
  await page.locator('#agent-input').fill('检查服务器');
  await page.locator('#agent-send-btn').click();
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__responsesAgent;
    const requestId = sent.at(-1).requestId;
    panel.handleAgentFrame({ subType: 'run_start', runId: 1, requestId });
    panel.handleAgentFrame({ subType: 'stream_chunk', runId: 1, requestId, content: '先检查内存。' });
    panel.handleAgentFrame({ subType: 'stream_end', runId: 1, requestId, content: '先检查内存。' });
    panel.handleAgentFrame({ subType: 'memory_updated' });
  });
  await expect(page.locator('#agent-send-btn')).toHaveClass(/is-stopping/);
  expect(await page.evaluate(() => !!localStorage.getItem('cloudssh_agent_draft_42_1'))).toBe(true);
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__responsesAgent;
    panel.handleAgentFrame({ subType: 'run_end', runId: 1, requestId: sent.at(-1).requestId, outcome: 'completed' });
  });
  await expect(page.locator('#agent-send-btn')).not.toHaveClass(/is-stopping/);
  expect(await page.evaluate(() => localStorage.getItem('cloudssh_agent_draft_42_1'))).toBeNull();
});

test('shows cumulative main cache updates, distinguishes unknown from zero, and isolates tasks', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await mount(page);
  const status = page.locator('#agent-cache-usage');
  await expect(status).toBeHidden();
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__responsesAgent;
    panel.sendMessage('Check cache statistics');
    panel.handleAgentFrame({ subType: 'run_start', runId: 1, requestId: sent.at(-1).requestId });
  });
  const update = (mainCache: unknown, extra: Record<string, unknown> = {}) => page.evaluate(({ mainCache, extra }) => {
    const { panel, sent } = (window as any).__responsesAgent;
    panel.handleAgentFrame({ subType: 'cache_usage', runId: 1, requestId: sent.at(-1).requestId, mainCache, ...extra });
  }, { mainCache, extra });
  const noReport = { hitCalls: 0, missCalls: 0, unreportedCalls: 1, reportedInputTokens: 0, cachedTokens: null };
  await update(noReport, { requestId: 'different-task' });
  await expect(status).toBeHidden();
  await update(noReport);
  await expect(status).toHaveText('缓存命中率：服务商未报告');
  const miss = { ...noReport, missCalls: 1, reportedInputTokens: 100, cachedTokens: 0 };
  await update(miss);
  await expect(status).toHaveText('缓存命中率 0% · 1/2 次已报告');
  const hit = { ...miss, hitCalls: 1, reportedInputTokens: 500, cachedTokens: 320 };
  await update(hit);
  await expect(status).toHaveText('缓存命中率 64% · 2/3 次已报告');
  await expect(status).toHaveRole('status');
  await expect(status).toHaveAttribute('title', /320\/500/);
  await update(miss); // Do not regress to an older cumulative frame.
  await update({ ...hit, hitCalls: 2, cachedTokens: 550 }); // Impossible token count.
  await update({ ...hit, hitCalls: 2 }, { runId: 91 });
  await expect(status).toHaveText('缓存命中率 64% · 2/3 次已报告');

  await page.evaluate(async () => {
    const { setLocale } = await (window as any).eval("import('/src/i18n/index.ts')");
    setLocale('en-US');
    const { panel, sent } = (window as any).__responsesAgent;
    panel.handleAgentFrame({ subType: 'run_end', runId: 1, requestId: sent.at(-1).requestId, outcome: 'completed' });
  });
  await expect(status).toHaveText('Prompt cache hit rate 64% · 2/3 calls reported');
  expect(await status.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await update({ ...hit, hitCalls: 2 }); // A finished task does not accept new updates.
  await expect(status).toHaveText('Prompt cache hit rate 64% · 2/3 calls reported');
  await page.evaluate(async () => {
    const { panel, sent } = (window as any).__responsesAgent;
    const { setLocale } = await (window as any).eval("import('/src/i18n/index.ts')");
    setLocale('zh-TW');
    panel.sendMessage('Start another task');
    panel.handleAgentFrame({ subType: 'run_start', runId: 2, requestId: sent.at(-1).requestId });
  });
  await expect(status).toBeHidden();
  await update({ ...miss, unreportedCalls: 0, reportedInputTokens: 0 }, { runId: 2 });
  await expect(status).toHaveText('快取命中率：無可計算的輸入');
  await expect(status).not.toHaveAttribute('title');
});

test('expands cache read/write breakdown and does not fabricate uncached counts when writes are unreported', async ({ page }) => {
  await mount(page);
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__responsesAgent;
    panel.sendMessage('Inspect cache breakdown');
    const requestId = sent.at(-1).requestId;
    panel.handleAgentFrame({ subType: 'run_start', runId: 1, requestId });
    panel.handleAgentFrame({ subType: 'cache_usage', runId: 1, requestId, mainCache: {
      hitCalls: 7, missCalls: 1, unreportedCalls: 0,
      reportedInputTokens: 50_000, cachedTokens: 43_200,
      cacheWriteTokens: 5_600, cacheWriteReportedCalls: 8,
      lastInputTokens: 10_000, lastCachedTokens: 9_520, lastCacheWriteTokens: 480,
    } });
  });
  const btn = page.locator('#agent-cache-details-btn');
  const details = page.locator('#agent-cache-details');
  await expect(page.locator('#agent-cache-usage')).toHaveText('缓存命中率 86.4%');
  await expect(details).toBeHidden();
  await btn.click();
  await expect(details).toBeVisible();
  expect(await details.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
  await expect(details).toContainText('95.2%');
  await expect(details).toContainText('50,000');
  await expect(details).toContainText('43,200');
  await expect(details).toContainText('5,600');
  await expect(details).toContainText('1,200');
  await expect(details).toContainText('8/8');
  await page.keyboard.press('Escape');
  await expect(details).toBeHidden();
  await expect(page.locator('body')).toHaveClass(/agent-panel-open/);
  await expect(btn).toBeVisible();

  await page.evaluate(() => {
    const { panel, sent } = (window as any).__responsesAgent;
    const requestId = sent.at(-1).requestId;
    panel.handleAgentFrame({ subType: 'cache_usage', runId: 1, requestId, mainCache: {
      hitCalls: 8, missCalls: 1, unreportedCalls: 0,
      reportedInputTokens: 60_000, cachedTokens: 50_000,
      cacheWriteTokens: null, cacheWriteReportedCalls: 0,
      lastInputTokens: 10_000, lastCachedTokens: 6_800, lastCacheWriteTokens: null,
    } });
  });
  await btn.click();
  await expect(details).toContainText('缓存写入');
  await expect(details).toContainText('未报告');
  await expect(details).not.toContainText('未缓存输入');
});

test('late memory updates do not erase an interrupted task draft', async ({ page }) => {
  await mount(page);
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__responsesAgent;
    panel.sendMessage('Interrupted inspection');
    const requestId = sent.at(-1).requestId;
    panel.handleAgentFrame({ subType: 'run_start', requestId, runId: 1 });
    panel.handleAgentFrame({ subType: 'run_end', requestId, runId: 1, outcome: 'failed' });
  });
  const before = await page.evaluate(() => localStorage.getItem('cloudssh_agent_draft_42_1'));
  expect(before).not.toBeNull();
  await page.evaluate(() => (window as any).__responsesAgent.panel.handleAgentFrame({ subType: 'memory_updated' }));
  expect(await page.evaluate(() => localStorage.getItem('cloudssh_agent_draft_42_1'))).toBe(before);
});

test('drafts isolate colliding server IDs by GitHub account and still resume for their owner', async ({ page }) => {
  await mount(page);
  const result = await page.evaluate(async () => {
    const { AgentPanel } = await (window as any).eval("import('/src/agent/agent-panel.ts')");
    const { panel: a } = (window as any).__responsesAgent;
    a.sendMessage('A-ONLY-SECRET');
    a.dispose();
    const b = new AgentPanel(document.body, true, 1, 43);
    b.render();
    const bText = document.getElementById('agent-messages')!.textContent;
    b.sendMessage('B-ONLY-SECRET');
    b.dispose();
    const resumedA = new AgentPanel(document.body, true, 1, 42);
    resumedA.render();
    const aText = document.getElementById('agent-messages')!.textContent;
    const hasResume = !!document.getElementById('agent-resume-task-chip');
    resumedA.clearSessionDraft();
    const bDraft = localStorage.getItem('cloudssh_agent_draft_43_1');
    resumedA.dispose();
    return { bText, aText, hasResume, bDraft, aDraft: localStorage.getItem('cloudssh_agent_draft_42_1') };
  });
  expect(result.bText).not.toContain('A-ONLY-SECRET');
  expect(result.aText).toContain('A-ONLY-SECRET');
  expect(result.aText).not.toContain('B-ONLY-SECRET');
  expect(result.hasResume).toBe(true);
  expect(result.bDraft).toContain('B-ONLY-SECRET');
  expect(result.aDraft).toBeNull();
});

for (const invalid of ['expired', 'completed', 'wrong-owner', 'wrong-server', 'invalid-time']) {
  test(`draft restore rejects ${invalid} data`, async ({ page }) => {
    await mount(page);
    const result = await page.evaluate(async invalid => {
      const { AgentPanel } = await (window as any).eval("import('/src/agent/agent-panel.ts')");
      (window as any).__responsesAgent.panel.dispose();
      const draft = { githubId: invalid === 'wrong-owner' ? 43 : 42,
        serverId: invalid === 'wrong-server' ? 2 : 1,
        updatedAt: invalid === 'expired' ? Date.now() - 31 * 60_000 : invalid === 'invalid-time' ? null : Date.now(),
        messages: [{ role: 'user', content: 'MUST-NOT-RESTORE' }], wasInterrupted: invalid !== 'completed' };
      localStorage.setItem('cloudssh_agent_draft_42_1', JSON.stringify(draft));
      const panel = new AgentPanel(document.body, true, 1, 42);
      panel.render();
      const text = document.getElementById('agent-messages')!.textContent;
      panel.dispose();
      return { text, stored: localStorage.getItem('cloudssh_agent_draft_42_1') };
    }, invalid);
    expect(result.text).not.toContain('MUST-NOT-RESTORE');
    expect(result.stored).toBeNull();
  });
}

test('missing identity or anonymous mode never reads or writes another account draft', async ({ page }) => {
  await mount(page);
  const result = await page.evaluate(async () => {
    const { AgentPanel } = await (window as any).eval("import('/src/agent/agent-panel.ts')");
    const { panel: owner } = (window as any).__responsesAgent;
    owner.sendMessage('OWNER-SECRET');
    owner.dispose();
    const original = localStorage.getItem('cloudssh_agent_draft_42_1');
    for (const args of [[true, undefined], [false, 42]]) {
      const panel = new AgentPanel(document.body, args[0], 1, args[1]);
      panel.render();
      if (document.getElementById('agent-messages')!.textContent!.includes('OWNER-SECRET')) {
        throw new Error('Draft restored without an authenticated owner');
      }
      panel.sendMessage('UNOWNED-MESSAGE');
      panel.dispose();
    }
    return { original, current: localStorage.getItem('cloudssh_agent_draft_42_1'),
      unscoped: localStorage.getItem('cloudssh_agent_draft_1') };
  });
  expect(result.current).toBe(result.original);
  expect(result.unscoped).toBeNull();
});

test('real logout clears account drafts, discards legacy data, and blocks late frame recreation before account switch', async ({ page }) => {
  await mockAnonymousSession(page);
  let githubId = 42;
  let logoutCount = 0;
  await page.route('**/api/auth/me', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { id: 1, github_id: githubId, username: `user-${githubId}`, avatar_url: '' } })
    : route.fallback());
  await page.route('**/api/servers', route => route.request().method() === 'GET'
    ? route.fulfill({ json: [] }) : route.fallback());
  await page.route('**/api/auth/logout', route => {
    if (route.request().method() !== 'POST') return route.fallback();
    logoutCount++;
    return route.fulfill({ json: { success: true } });
  });
  await page.addInitScript(() => {
    if (sessionStorage.getItem('drafts-seeded')) return;
    sessionStorage.setItem('drafts-seeded', 'true');
    const draft = { serverId: 1, updatedAt: Date.now(), wasInterrupted: true,
      messages: [{ role: 'user', content: 'B-OWN-SECRET' }] };
    localStorage.setItem('cloudssh_agent_draft_43_1', JSON.stringify({ ...draft, githubId: 43 }));
    localStorage.setItem('cloudssh_agent_draft_1', JSON.stringify({ ...draft,
      messages: [{ role: 'user', content: 'UNOWNED-LEGACY-SECRET' }] }));
    localStorage.setItem('cloudssh_agent_draft_42_2', 'another A draft');
  });
  await page.goto('/?lang=en-US');
  await expect(page.locator('#user-space-section')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('cloudssh_agent_draft_1'))).toBeNull();
  await page.evaluate(async () => {
    const main = await (window as any).eval("import('/src/main.ts')");
    const { tab } = main.showTerminalWithNewTab('A server', { host: 'a.example.com', port: 22, serverId: 1 });
    tab.terminal.onSessionReady();
    // Use the real TabManager-created panel to check identity propagation from /api/auth/me.
    if (tab.agentPanel.githubId !== 42) throw new Error('Wrong panel owner');
    tab.agentPanel.sendMessage('A-ONLY-SECRET');
    (window as any).__loggedOutPanel = tab.agentPanel;
    main.showConnectionPage();
    document.getElementById('logout-btn')!.click();
  });
  await expect(page.locator('#auth-section')).toBeVisible();
  expect(logoutCount).toBe(1);
  await page.evaluate(() => {
    const old = (window as any).__loggedOutPanel;
    old.handleAgentFrame({ subType: 'run_end', outcome: 'failed' });
    old.saveSessionDraft(true);
  });
  const afterLogout = await page.evaluate(() => ({
    a: localStorage.getItem('cloudssh_agent_draft_42_1'),
    aOther: localStorage.getItem('cloudssh_agent_draft_42_2'),
    b: localStorage.getItem('cloudssh_agent_draft_43_1'),
  }));
  expect(afterLogout.a).toBeNull();
  expect(afterLogout.aOther).toBeNull();
  expect(afterLogout.b).toContain('B-OWN-SECRET');
  githubId = 43;
  await page.reload();
  await expect(page.locator('#user-space-section')).toBeVisible();
  const bText = await page.evaluate(async () => {
    const main = await (window as any).eval("import('/src/main.ts')");
    const { tab } = main.showTerminalWithNewTab('B server', { host: 'b.example.com', port: 22, serverId: 1 });
    tab.terminal.onSessionReady();
    if (tab.agentPanel.githubId !== 43) throw new Error('Wrong panel owner after account switch');
    return document.getElementById('agent-messages')!.textContent;
  });
  expect(bText).toContain('B-OWN-SECRET');
  expect(bText).not.toContain('A-ONLY-SECRET');
  expect(bText).not.toContain('UNOWNED-LEGACY-SECRET');
});

test('replacement requests ignore stale output and stale completion', async ({ page }) => {
  await mount(page);
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__responsesAgent;
    panel.sendMessage('旧任务');
    const old = sent.at(-1).requestId;
    panel.sendMessage('新任务');
    panel.handleAgentFrame({ subType: 'run_end', requestId: old, outcome: 'completed' });
    panel.handleAgentFrame({ subType: 'stream_chunk', requestId: old, content: 'STALE OUTPUT' });
  });
  await expect(page.locator('#agent-send-btn')).toHaveClass(/is-stopping/);
  await expect(page.locator('#agent-messages')).not.toContainText('STALE OUTPUT');
  const ids = await page.evaluate(() => (window as any).__responsesAgent.sent.filter((frame: any) => frame.type === 'agent_start').map((frame: any) => frame.requestId));
  expect(ids[0]).not.toBe(ids[1]);
});

for (const [locale, expected] of [['zh-CN', '模型响应未完成'], ['zh-TW', '模型回應未完成'], ['en-US', 'model response is incomplete']]) {
  test(`Responses failure is localized without leaking provider text (${locale})`, async ({ page }) => {
    await mount(page, locale);
    await page.evaluate(() => {
      const { panel, sent } = (window as any).__responsesAgent;
      panel.sendMessage('Inspect');
      const requestId = sent.at(-1).requestId;
      panel.handleAgentFrame({ subType: 'error', runId: 1, requestId, code: 'responses_incomplete', message: 'SECRET_PROVIDER_BODY' });
      panel.handleAgentFrame({ subType: 'run_end', runId: 1, requestId, outcome: 'failed' });
    });
    await expect(page.locator('#agent-messages')).toContainText(expected);
    await expect(page.locator('#agent-messages')).not.toContainText('SECRET_PROVIDER_BODY');
    await expect(page.locator('#agent-send-btn')).not.toHaveClass(/is-stopping/);
  });
}

test('chat shows short errors without technical diagnostics or provider text', async ({ page }) => {
  await mount(page, 'en-US');
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__responsesAgent;
    panel.sendMessage('Inspect');
    const requestId = sent.at(-1).requestId;
    panel.handleAgentFrame({ subType: 'error', runId: 1, requestId, code: 'responses_http', status: 400,
      message: 'SECRET_PROVIDER_BODY', diagnostics: { purpose: 'checkpoint', stage: 'http',
        parameter: 'text.format', providerCode: 'unsupported_parameter',
        requestId: '12345678-1234-4123-8123-123456789abc', message: '<img src=x onerror="SECRET">',
        api_key: 'SECRET_KEY', upstreamRequestId: 'SECRET_HEADER' } });
    panel.handleAgentFrame({ subType: 'run_end', runId: 1, requestId, outcome: 'failed' });
  });
  const messages = page.locator('#agent-messages');
  await expect(messages).toContainText('Context compaction stopped');
  await expect(messages).toContainText('Responses API request failed (HTTP 400). Check your key, model, and provider capabilities.');
  for (const detail of ['text.format', 'unsupported_parameter', '12345678-1234-4123-8123-123456789abc']) {
    await expect(messages).not.toContainText(detail);
  }
  await expect(messages).not.toContainText('SECRET');
  await expect(messages.locator('img, script')).toHaveCount(0);
});

test('a rejected leading instruction gets a specific safe gateway message', async ({ page }) => {
  await mount(page, 'en-US');
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__responsesAgent;
    panel.sendMessage('Inspect');
    const requestId = sent.at(-1).requestId;
    panel.handleAgentFrame({ subType: 'error', runId: 1, requestId,
      code: 'responses_instruction_format', status: 400, message: 'PRIVATE_PROVIDER_DETAIL',
    });
    panel.handleAgentFrame({ subType: 'run_end', runId: 1, requestId, outcome: 'failed' });
  });
  await expect(page.locator('#agent-messages')).toContainText('This endpoint rejected the leading developer message');
  await expect(page.locator('#agent-messages')).not.toContainText('PRIVATE_PROVIDER_DETAIL');
  await expect(page.locator('#agent-cache-usage')).toBeHidden();
});

test('an auxiliary memory failure warns without removing the active task stream', async ({ page }) => {
  await mount(page, 'en-US');
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__responsesAgent;
    panel.sendMessage('New task');
    const requestId = sent.at(-1).requestId;
    panel.handleAgentFrame({ subType: 'stream_chunk', requestId, content: 'ACTIVE_STREAM' });
    panel.handleAgentFrame({ subType: 'memory_status', requestId, code: 'memory_failed',
      errorCode: 'responses_http', status: 500, diagnostics: { purpose: 'memory', stage: 'http',
        providerCode: 'server_error', requestId: '12345678-1234-4123-8123-123456789abc' } });
  });
  await expect(page.locator('.app-toast')).toContainText('Knowledge extraction failed');
  for (const detail of ['server_error', '12345678-1234-4123-8123-123456789abc']) {
    await expect(page.locator('.app-toast')).not.toContainText(detail);
  }
  await expect(page.locator('#agent-send-btn')).toHaveClass(/is-stopping/);
  await expect(page.locator('#agent-messages')).toContainText('ACTIVE_STREAM');
});

for (const [locale, fallback, paused] of [
  ['zh-CN', '近期对话', '安全暂停'],
  ['zh-TW', '近期對話', '安全暫停'],
  ['en-US', 'recent conversation', 'safely paused'],
]) {
  test(`context compaction local fallback and pause diagnostics are localized (${locale})`, async ({ page }) => {
    await mount(page, locale);
    await page.evaluate(() => {
      const { panel, sent } = (window as any).__responsesAgent;
      panel.sendMessage('Inspect');
      const requestId = sent.at(-1).requestId;
      panel.handleAgentFrame({ subType: 'stream_chunk', requestId, content: 'ACTIVE_CHECKPOINT_STREAM' });
      panel.handleAgentFrame({ subType: 'context_status', requestId: 'stale', compacted: true, checkpointSource: 'local' });
    });
    await expect(page.locator('.app-toast')).toHaveCount(0);
    await page.evaluate(() => {
      const { panel, sent } = (window as any).__responsesAgent;
      panel.handleAgentFrame({ subType: 'context_status', requestId: sent.at(-1).requestId, compacted: true, checkpointSource: 'local' });
    });
    await expect(page.locator('.app-toast').filter({ hasText: fallback })).toBeVisible();
    await expect(page.locator('#agent-send-btn')).toHaveClass(/is-stopping/);
    await expect(page.locator('#agent-messages')).toContainText('ACTIVE_CHECKPOINT_STREAM');
    await page.evaluate(() => {
      const { panel, sent } = (window as any).__responsesAgent;
      const requestId = sent.at(-1).requestId;
      panel.handleAgentFrame({ subType: 'error', requestId, runId: 1, code: 'responses_budget',
        message: 'SECRET_PROVIDER_BODY', diagnostics: { purpose: 'checkpoint', stage: 'http',
          requestId: '12345678-1234-4123-8123-123456789abc' } });
      panel.handleAgentFrame({ subType: 'run_end', requestId, runId: 1, outcome: 'failed' });
    });
    const messages = page.locator('#agent-messages');
    await expect(messages).toContainText(paused);
    for (const value of ['12345678-1234-4123-8123-123456789abc']) await expect(messages).not.toContainText(value);
    await expect(messages).not.toContainText('SECRET');
    await expect(page.locator('#agent-send-btn')).not.toHaveClass(/is-stopping/);
  });
}

test('model token budgets are derived and saved without resending the API key', async ({ page }) => {
  await mockAnonymousSession(page);
  const writes: any[] = [];
  const config = { configured: true, base_url: 'https://api.example.com/v1', model: 'model-test',
    api_key_last4: 'last', context_window: 128_000, max_output_tokens: 8192, budget_source: 'model' };
  await page.route('**/api/ai/config', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: config });
    if (route.request().method() !== 'PUT') return route.fallback();
    writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { success: true } });
  });
  await page.route('**/api/ai/models', route => route.request().method() === 'POST'
    ? route.fulfill({ json: { models: [{ id: config.model }, { id: 'gpt-6-luna' }] } }) : route.fallback());
  await page.goto('/?lang=en-US');
  await page.evaluate(async () => {
    const module = await (window as any).eval("import('/src/ai-config.ts')");
    (window as any).__aiBudgetPanel = new module.AIConfigPanel();
    (window as any).__aiBudgetPanel.show();
  });
  await expect(page.locator('#ai-budget-note')).toHaveCount(0);
  const save = page.locator('#ai-save-btn');
  await expect(page.locator('#ai-model')).toHaveValue(config.model);
  await expect(save).toBeDisabled();
  await page.locator('#ai-base-url').fill(`${config.base_url}/responses/`);
  await expect(save).toBeDisabled();
  await page.locator('#ai-api-key').fill('temporary-key');
  await expect(save).toBeEnabled();
  await page.locator('#ai-api-key').fill('');
  await expect(save).toBeDisabled();
  await page.locator('#ai-config-form').dispatchEvent('submit');
  await page.locator('#ai-fetch-models-btn').click();
  const model = page.locator('#ai-model-options').getByText('gpt-6-luna', { exact: true });
  await expect(model).toBeVisible();
  await expect(save).toBeDisabled();
  await model.click();
  await expect(save).toBeEnabled();
  await save.click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatchObject({ model: 'gpt-6-luna' });
  expect(writes[0]).not.toHaveProperty('api_key');
  expect(writes[0]).not.toHaveProperty('context_window');
  await expect(page.locator('#ai-config-modal')).toBeHidden();
});

test('confirmation buttons and closure frames bind to one ID, even for identical commands', async ({ page }) => {
  await mount(page);
  await page.evaluate(() => {
    document.getElementById('terminal-section')!.classList.remove('hidden');
    const { panel } = (window as any).__responsesAgent;
    panel.handleAgentFrame({ subType: 'confirm_required', confirmationId: 'AAAAAAAAAAAAAAAA',
      command: 'rm file', reason: 'delete' });
    (window as any).__oldConfirmButton = document.querySelector('.agent-confirm-yes');
  });
  await page.locator('.agent-confirm-yes').click();
  await page.evaluate(() => {
    const { panel } = (window as any).__responsesAgent;
    panel.handleAgentFrame({ subType: 'confirm_required', confirmationId: 'BBBBBBBBBBBBBBBB',
      command: 'rm file', reason: 'delete' });
    (window as any).__oldConfirmButton.click();
    panel.handleAgentFrame({ subType: 'confirm_closed', confirmationId: 'AAAAAAAAAAAAAAAA' });
  });
  await expect(page.locator('.agent-confirm')).toHaveCount(1);
  await page.locator('.agent-confirm-yes').click();
  const replies = await page.evaluate(() => (window as any).__responsesAgent.sent
    .filter((frame: any) => frame.type === 'agent_confirm'));
  expect(replies).toEqual([
    { type: 'agent_confirm', confirmationId: 'AAAAAAAAAAAAAAAA', approved: true, command: 'rm file' },
    { type: 'agent_confirm', confirmationId: 'BBBBBBBBBBBBBBBB', approved: true, command: 'rm file' },
  ]);
});

test('a queued old auto-confirm callback cannot approve or cancel the new timer', async ({ page }) => {
  await page.clock.install();
  await mount(page);
  await page.evaluate(() => {
    document.getElementById('terminal-section')!.classList.remove('hidden');
    const { panel } = (window as any).__responsesAgent;
    panel.agentMode = 'auto';
    const original = window.setTimeout;
    let oldTimer: (() => void) | undefined;
    window.setTimeout = ((fn: any, delay: number, ...args: any[]) => {
      if (delay === 3000 && !oldTimer) oldTimer = fn;
      return original(fn, delay, ...args);
    }) as typeof window.setTimeout;
    const frame = { subType: 'confirm_required', command: 'rm file', reason: 'delete' };
    panel.handleAgentFrame({ ...frame, confirmationId: 'AAAAAAAAAAAAAAAA' });
    panel.handleAgentFrame({ ...frame, confirmationId: 'BBBBBBBBBBBBBBBB' });
    oldTimer!();
    window.setTimeout = original;
    if (panel.autoConfirmTimer === null) throw new Error('Old callback cancelled current timer');
  });
  await page.clock.runFor(3000);
  const approvals = await page.evaluate(() => (window as any).__responsesAgent.sent
    .filter((frame: any) => frame.type === 'agent_confirm' && frame.approved));
  expect(approvals).toEqual([
    { type: 'agent_confirm', confirmationId: 'BBBBBBBBBBBBBBBB', approved: true, command: 'rm file' },
  ]);
  await expect(page.locator('.agent-confirm')).toHaveCount(0);
});

test('Markdown images are manual links and raw HTML stays text', async ({ page }) => {
  await mount(page);
  const imageUrl = 'https://example.test/agent-chart.png';
  let imageRequests = 0;
  await page.route(imageUrl, route => { imageRequests++; return route.abort(); });
  await page.evaluate(url => {
    const { panel } = (window as any).__responsesAgent;
    panel.handleAgentFrame({ subType: 'stream_chunk', content: 'Rendering chart' });
    panel.handleAgentFrame({ subType: 'stream_end', content:
      `![Metric chart](${url})\n\n<strong style="font-weight: normal">HTML sample</strong>` });
  }, imageUrl);
  const rendered = page.locator('.agent-response .agent-md-content');
  const chart = rendered.getByRole('link', { name: 'Metric chart' });
  await expect(chart).toHaveAttribute('href', imageUrl);
  await expect(chart).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(rendered).toContainText('HTML sample');
  await expect(rendered.locator('strong, img, [style]')).toHaveCount(0);
  expect(imageRequests).toBe(0);
});

test('normal Markdown still renders through DOMPurify without event attributes', async ({ page }) => {
  await mount(page);
  await page.evaluate(() => {
    const { panel } = (window as any).__responsesAgent;
    (window as any).__agentXss = 0;
    panel.handleAgentFrame({ subType: 'stream_chunk', content: 'streaming' });
    panel.handleAgentFrame({ subType: 'stream_end', content:
      '**safe bold** <img src=x onerror="window.__agentXss=1"><script>window.__agentXss=1</script>' });
  });
  const rendered = page.locator('.agent-response .agent-md-content');
  await expect(rendered.locator('strong')).toHaveText('safe bold');
  await expect(rendered.locator('[onerror], script')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__agentXss)).toBe(0);
});

test('AI settings disclose retention and reject legacy generation addresses locally', async ({ page }) => {
  await mockAnonymousSession(page);
  await page.route('**/api/ai/config', route => route.fulfill({ json: { configured: false } }));
  await page.goto('/?lang=en-US');
  await page.evaluate(async () => {
    const module = await (window as any).eval("import('/src/ai-config.ts')");
    new module.AIConfigPanel().show();
  });
  await expect(page.locator('[data-i18n="aiConfig.compatibleHint"]')).toContainText('Responses API');
  await expect(page.locator('[data-i18n="aiConfig.modelDiscoveryHint"]')).toContainText('does not confirm');
  await page.locator('#ai-base-url').fill('https://api.openai.com/v1/chat/completions');
  await page.locator('#ai-model').fill('gpt-test');
  await page.locator('#ai-api-key').fill('test-key');
  await page.locator('#ai-save-btn').click();
  await expect(page.locator('#ai-config-error')).toContainText('Legacy chat endpoints are not supported');
});

test('AI settings handle a non-JSON response and show the new saved key suffix', async ({ page }) => {
  await mockAnonymousSession(page);
  await page.route('**/api/ai/config', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { configured: true, base_url: 'https://api.example.test/v1', model: 'demo', api_key_last4: 'old1' } })
    : route.fulfill({ json: { success: true } }));
  await page.route('**/api/ai/models', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Login</title>' }));
  await page.goto('/?lang=en-US');
  await page.evaluate(async () => {
    const module = await (window as any).eval("import('/src/ai-config.ts')");
    new module.AIConfigPanel().show();
  });
  await expect(page.locator('#ai-key-hint')).toContainText('old1');
  await page.locator('#ai-fetch-models-btn').click();
  await expect(page.locator('#ai-fetch-status')).toContainText(/sign in|HTML/i);
  const field = page.locator('#ai-api-key');
  await expect(field).toHaveAttribute('autocomplete', 'new-password');
  await field.fill('demo-new2');
  await page.locator('#ai-save-btn').click();
  await expect(field).toHaveValue('');
  await expect(page.locator('#ai-key-hint')).toHaveAttribute('data-last4', 'new2');
});

test('masked knowledge stays out of the DOM and a late response cannot change the drawer', async ({ page }) => {
  await mount(page);
  const value = 'demo stored credential';
  const knowledge = (serverId: number, key: string, secret: string) => ({
    workLogs: [], knowledge: [{ id: serverId, user_id: 42, server_id: serverId,
      category: 'credential', key, value: secret, created_at: Date.now(), updated_at: Date.now() }],
  });
  let releaseOld!: () => void;
  let oldStarted!: () => void;
  const oldRequest = new Promise<void>(resolve => { oldStarted = resolve; });
  const release = new Promise<void>(resolve => { releaseOld = resolve; });
  await page.route('**/api/servers/1/memory', async route => {
    oldStarted();
    await release;
    await route.fulfill({ json: knowledge(1, 'Previous account', 'previous value') });
  });
  await page.route('**/api/servers/2/memory', route => route.fulfill({ json: knowledge(2, 'Current account', value) }));
  await page.evaluate(() => {
    const { panel } = (window as any).__responsesAgent;
    panel.openMemoryDrawer();
    panel.switchMemoryTab('knowledge');
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => {
      (window as any).__copiedKnowledge = text;
    }} });
  });
  await oldRequest;
  await page.evaluate(() => (window as any).__responsesAgent.panel.setServerId(2));
  const entry = page.locator('.agent-knowledge-item');
  await expect(entry).toContainText('Current account');
  const oldResponse = page.waitForResponse('**/api/servers/1/memory');
  releaseOld();
  await (await oldResponse).finished();
  await expect(entry).not.toContainText('Previous account');
  expect(await entry.evaluate(el => el.outerHTML)).not.toContain(value);
  await entry.locator('.agent-knowledge-copy-btn').click();
  await expect.poll(() => page.evaluate(() => (window as any).__copiedKnowledge)).toBe(value);
  await entry.locator('.agent-secret-toggle-btn').click();
  await expect(entry.locator('.agent-knowledge-value')).toHaveText(value);
  await entry.locator('.agent-secret-toggle-btn').click();
  expect(await entry.evaluate(el => el.outerHTML)).not.toContain(value);
});

test('stream deltas keep the text node and cursor without pulling readers to the bottom', async ({ page }) => {
  await mount(page);
  const messages = page.locator('#agent-messages');
  await page.evaluate(() => (window as any).__responsesAgent.panel.handleStreamChunk('First line\n'.repeat(100)));
  await expect.poll(() => messages.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  const result = await page.evaluate(async () => {
    const { panel } = (window as any).__responsesAgent;
    const messages = document.getElementById('agent-messages')!;
    const content = messages.querySelector('.agent-md-content')!;
    const [text, cursor] = content.childNodes;
    messages.scrollTop = 0;
    await new Promise(requestAnimationFrame);
    panel.handleStreamChunk('Another line');
    await new Promise(requestAnimationFrame);
    return { sameText: text === content.firstChild, sameCursor: cursor === content.lastChild, top: messages.scrollTop };
  });
  expect(result).toEqual({ sameText: true, sameCursor: true, top: 0 });
});

test('thinking box completely collapses live preview on completion even after interleaved text and tool calls', async ({ page }) => {
  await mount(page);
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__responsesAgent;
    panel.sendMessage('查看服务器硬件');
    const requestId = sent.at(-1).requestId;
    panel.handleAgentFrame({ subType: 'run_start', runId: 1, requestId });
    // Step 1: execute df -h
    panel.handleAgentFrame({ subType: 'executing', runId: 1, requestId, tool: 'execute_command', args: { command: 'df -h' } });
    // Interleaved text stream chunk (triggers mid-run collapse)
    panel.handleAgentFrame({ subType: 'stream_chunk', runId: 1, requestId, content: '正在分析...' });
    // Step 2: preview a file write without repeating its contents in the tool log.
    panel.handleAgentFrame({ subType: 'executing', runId: 1, requestId, tool: 'write_file',
      args: { path: 'report.md', content: 'Detailed inventory' } });
    // Final stream end and run_end
    panel.handleAgentFrame({ subType: 'stream_end', runId: 1, requestId, content: '硬件分析完成。' });
    panel.handleAgentFrame({ subType: 'run_end', runId: 1, requestId, outcome: 'completed' });
  });

  const thinkingBox = page.locator('.agent-thinking-process');
  await expect(thinkingBox).toBeVisible();
  await expect(thinkingBox).toHaveClass(/tp-done/);
  await expect(thinkingBox).not.toHaveClass(/tp-expanded/);
  // Live preview must be hidden on done
  await expect(page.locator('.tp-live-preview')).toBeHidden();
  await expect(thinkingBox.locator('.tp-status')).toContainText('已完成 3 个步骤');

  // Clicking accordion expands full history
  await thinkingBox.locator('.tp-accordion').click();
  await expect(thinkingBox).toHaveClass(/tp-expanded/);
  await expect(thinkingBox.locator('.tp-steps')).toContainText('$ df -h');
  await expect(thinkingBox.locator('.tp-steps')).toContainText('正在分析');
  await expect(thinkingBox.locator('.tp-steps')).toContainText('report.md');
  await expect(thinkingBox.locator('.tp-steps')).not.toContainText('Detailed inventory');
});

for (const inline of [false, true]) {
  for (const signal of ['composition', 'isComposing', '229']) {
    test(`Agent ${inline ? '内联编辑' : '主输入框'}按 ${signal} 保护选词回车，下一次 Enter 无需等待`, async ({ page }) => {
      await mount(page);
      if (inline) {
        await page.evaluate(() => {
          const { panel, sent } = (window as any).__responsesAgent;
          panel.sendMessage('原问题');
          const requestId = sent[0].requestId;
          panel.handleAgentFrame({ subType: 'run_start', runId: 1, requestId });
          panel.handleAgentFrame({ subType: 'run_end', runId: 1, requestId, outcome: 'completed' });
          sent.length = 0;
        });
        await page.locator('.agent-user-edit-btn').focus();
        await page.locator('.agent-user-edit-btn').press('Enter');
        const save = page.locator('.agent-user-edit-save');
        const editor = page.locator('.agent-user-edit-textarea');
        await expect(save).toBeDisabled();
        await editor.fill('新问题');
        await expect(save).toBeEnabled();
        await editor.fill(' 原问题 ');
        await expect(save).toBeDisabled();
        await editor.press('Enter');
        expect(await page.evaluate(() => (window as any).__responsesAgent.sent)).toEqual([]);
      }
      const input = page.locator(inline ? '.agent-user-edit-textarea' : '#agent-input');
      await input.focus();
      const result = await input.evaluate((el: HTMLTextAreaElement, signal) => {
        const { panel, sent } = (window as any).__responsesAgent;
        const key = (key: string, keyCode: number, isComposing = false) => {
          const event = new KeyboardEvent('keydown', {
            bubbles: true, cancelable: true, key, keyCode, isComposing,
          });
          el.dispatchEvent(event);
          return event.defaultPrevented;
        };
        el.value = 'nihao';
        if (signal === 'composition') {
          el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        }
        const prevented = key('Enter', signal === '229' ? 229 : 13, signal === 'isComposing');
        key('Escape', signal === '229' ? 229 : 27, signal === 'isComposing');
        const during = { count: sent.length, open: panel.isOpen, connected: el.isConnected };
        el.value = '你好';
        el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
        // Safari's confirmation Enter can arrive after compositionend with isComposing=false.
        key('Enter', 229);
        const afterConfirm = sent.length;
        key('Enter', 13); // Immediately send intentionally; there is no arbitrary cooldown.
        return { prevented, during, afterConfirm, sent: [...sent] };
      }, signal);
      expect(result.prevented).toBe(false);
      expect(result.during).toEqual({ count: 0, open: true, connected: true });
      expect(result.afterConfirm).toBe(0);
      expect(result.sent).toHaveLength(1);
      expect(result.sent[0]).toMatchObject({ type: 'agent_start', message: '你好' });
    });
  }
}

test('Agent 保留 Shift+Enter 换行与点击发送，失焦后不残留组词状态', async ({ page }) => {
  await mount(page);
  const input = page.locator('#agent-input');
  await input.fill('第一行');
  await input.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    el.blur(); // Interrupted composition may not deliver compositionend.
  });
  await input.focus();
  await input.press('Shift+Enter');
  await expect(input).toHaveValue('第一行\n');
  expect(await page.evaluate(() => (window as any).__responsesAgent.sent.length)).toBe(0);
  await page.locator('#agent-send-btn').click();
  const sent = await page.evaluate(() => (window as any).__responsesAgent.sent);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ type: 'agent_start', message: '第一行' });
});

test('Agent Markdown 徽章链接不嵌套 <a>，且高速流式输出保持贴底自动跟随', async ({ page }) => {
  await mount(page);
  await page.locator('#agent-messages').evaluate((el) => {
    (el as HTMLElement).style.flex = '0 0 180px';
    (el as HTMLElement).style.height = '180px';
    (el as HTMLElement).style.overflowY = 'auto';
  });
  await page.evaluate(() => {
    const { panel } = (window as any).__responsesAgent;
    panel.handleAgentFrame({
      subType: 'response',
      content: '状态：[![build](https://img.example/b.svg)](https://ci.example/run)',
    });
  });

  const badgeResult = await page.locator('#agent-messages').evaluate((el) => {
    const links = Array.from(el.querySelectorAll('a.agent-md-link'));
    const nested = el.querySelectorAll('a a').length;
    return { count: links.length, nested, href: links[0]?.getAttribute('href'), text: links[0]?.textContent };
  });
  expect(badgeResult.count).toBe(1);
  expect(badgeResult.nested).toBe(0);
  expect(badgeResult.href).toBe('https://ci.example/run');
  expect(badgeResult.text).toBe('build');

  // Rapid streaming chunks between rAF and async scroll event must not disable followMessages.
  await page.evaluate(async () => {
    const { panel } = (window as any).__responsesAgent;
    panel.sendMessage('stream');
    for (let i = 0; i < 20; i++) {
      panel.handleAgentFrame({ subType: 'stream_chunk', content: `第 ${i} 行高并发输出内容，用于拉高容器 scrollHeight。\n` });
    }
    await new Promise((r) => requestAnimationFrame(() => r(undefined)));
    for (let i = 20; i < 50; i++) {
      panel.handleAgentFrame({ subType: 'stream_chunk', content: `第 ${i} 行追加流式输出内容，触发 scrollHeight 增长。\n` });
    }
  });
  await expect.poll(async () => {
    return await page.locator('#agent-messages').evaluate((el) => ({
      gap: el.scrollHeight - el.scrollTop - el.clientHeight,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }));
  }).toMatchObject({ clientHeight: 180 });
  const scrollMetrics = await page.locator('#agent-messages').evaluate((el) => ({
    gap: el.scrollHeight - el.scrollTop - el.clientHeight,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
  expect(scrollMetrics.scrollHeight).toBeGreaterThan(scrollMetrics.clientHeight + 100);
  await expect.poll(() =>
    page.locator('#agent-messages').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
  ).toBeLessThanOrEqual(48);

  // Manual scroll up still pauses auto-follow cleanly until user resumes / sends a new message.
  await page.evaluate(async () => {
    const el = document.getElementById('agent-messages')!;
    const { panel } = (window as any).__responsesAgent;
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll'));
    panel.handleAgentFrame({ subType: 'stream_chunk', content: '手动上翻后的增量输出。\n' });
    await new Promise((r) => requestAnimationFrame(() => r(undefined)));
  });
  expect(await page.locator('#agent-messages').evaluate((el) => el.scrollTop)).toBeLessThan(48);
});
