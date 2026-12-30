import { expect, test, type Page } from './fixtures';

async function mount(page: Page, tabs = false) {
  await page.route('**/api/servers/1/memory', route => route.fulfill({ json: { workLogs: [], knowledge: [] } }));
  await page.goto('/?lang=zh-CN');
  await expect(page.locator('#app')).toBeVisible();
  await page.evaluate(async (withTabs) => {
    const sent: any[] = [];
    let panel: any;
    let manager: any;
    let tab: any;
    if (withTabs) {
      const module = await (window as any).eval("import('/src/tab-manager.ts')");
      const bar = document.createElement('div'); bar.id = 'recovery-tabs';
      const area = document.createElement('div'); area.id = 'recovery-area';
      area.style.cssText = 'width:900px;height:640px;position:relative';
      document.body.append(bar, area);
      manager = new module.TabManager(bar.id, area.id);
      manager.setUser(42);
      tab = manager.createTab('recovery', { host: 'ssh.example.com', port: 22, serverId: 1 });
      tab.terminal.sendWebSocketMessage = (data: string) => sent.push(JSON.parse(data));
      tab.terminal.onSessionReady(false);
      panel = tab.agentPanel;
    } else {
      const module = await (window as any).eval("import('/src/agent/agent-panel.ts')");
      panel = new module.AgentPanel(document.body, true, 1, 42);
      panel.render();
      panel.setWebSocketSend((data: string) => sent.push(JSON.parse(data)));
    }
    document.getElementById('terminal-section')?.classList.remove('hidden');
    panel.show();
    (window as any).__recovery = { panel, sent, manager, tab };
  }, tabs);
}

async function state(page: Page, overrides: Record<string, unknown> = {}) {
  await page.evaluate((extra) => {
    const { panel, sent } = (window as any).__recovery;
    const query = sent.filter((frame: any) => frame.type === 'agent_sync').at(-1);
    const request = sent.find((frame: any) => frame.type === 'agent_start');
    panel.handleAgentFrame({ subType: 'state', syncId: query.syncId, state: {
      runId: 1, requestId: request?.requestId ?? 'surviving-request', phase: 'thinking',
      iteration: 2, text: '', textId: 0, textComplete: true, textTruncated: false, ...extra,
    } });
  }, overrides);
}

test('只允许编辑后端保留的轮次，拒绝不清空历史，错过确认帧可用同步快照提交', async ({ page }) => {
  await mount(page);
  const users = page.locator('.agent-message.agent-user');
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__recovery;
    for (let i = 0; i < 3; i++) {
      panel.sendMessage(`问题 ${i}`);
      const run = { requestId: sent.at(-1).requestId, runId: i + 1 };
      panel.handleAgentFrame({ ...run, subType: 'run_start' });
      panel.handleAgentFrame({ ...run, subType: 'context_status', userIndex: i, earliestEditableTurn: 0 });
      panel.handleAgentFrame({ ...run, subType: 'response', content: `回答 ${i}` });
      if (i !== 2) panel.handleAgentFrame({ ...run, subType: 'run_end', outcome: 'completed' });
    }
    const requestId = sent.at(-1).requestId;
    panel.handleAgentFrame({ subType: 'context_status', requestId: 'stale', earliestEditableTurn: 9 });
    panel.handleAgentFrame({ subType: 'context_status', requestId, compacted: true, earliestEditableTurn: 1 });
  });
  await expect(users.nth(0).locator('.agent-user-edit-btn')).toHaveCount(0);
  await expect(users.nth(1).locator('.agent-user-edit-btn')).toHaveCount(1);
  const draft = () => page.evaluate(() => localStorage.getItem('cloudssh_agent_draft_42_1'));
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__recovery;
    panel.handleAgentFrame({ subType: 'run_end', requestId: sent.at(-1).requestId,
      runId: 3, outcome: 'stopped', earliestEditableTurn: 1 });
  });
  const original = await draft();
  expect(original).toContain('回答 2');
  await users.nth(1).locator('.agent-user-edit-btn').press('Enter');
  const editor = users.nth(1).locator('textarea');
  await editor.fill('修改后的问题');
  await editor.press('Enter');
  // 服务端预检期间编辑控件锁定，按 Esc/取消不能撤销在途编辑导致稍后误清历史。
  await expect(editor).toBeDisabled();
  await expect(users.nth(1).locator('.agent-user-edit-cancel')).toBeDisabled();
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__recovery;
    const run = { requestId: sent.at(-1).requestId, runId: 4 };
    panel.handleAgentFrame({ ...run, subType: 'run_start' });
    panel.handleAgentFrame({ ...run, subType: 'error', code: 'responses_history' });
    panel.handleAgentFrame({ ...run, subType: 'run_end', outcome: 'failed', earliestEditableTurn: 2 });
  });
  await expect(editor).toBeEnabled();
  await expect(users.nth(1).locator('.agent-user-edit-cancel')).toBeEnabled();
  await expect(editor).toHaveValue('修改后的问题');
  await expect(users.nth(1).locator('.agent-user-edit-save')).toBeDisabled();
  await editor.press('Enter');
  expect(await draft()).toBe(original);
  await expect(page.locator('#agent-messages')).toContainText('回答 2');
  await users.nth(1).locator('.agent-user-edit-cancel').click();
  await expect(users.nth(1).locator('.agent-user-edit-btn')).toHaveCount(0);
  // 断线重连后经 agent_sync 收到被拒的内联编辑，同样不得污染本地草稿或锁死编辑器。
  await users.nth(2).locator('.agent-user-edit-btn').press('Enter');
  await users.nth(2).locator('textarea').fill('同步被拒');
  await users.nth(2).locator('textarea').press('Enter');
  const rejectedReqId = await page.evaluate(() => {
    const { panel, sent } = (window as any).__recovery;
    const id = sent.at(-1).requestId;
    panel.suspendConnection();
    panel.resumeConnection();
    return id;
  });
  await state(page, {
    requestId: rejectedReqId, runId: 5, phase: 'idle', outcome: 'failed',
    errorCode: 'responses_history', earliestEditableTurn: 2,
  });
  expect(await draft()).toBe(original);
  await expect(users.nth(2).locator('textarea')).toBeEnabled();
  await users.nth(2).locator('textarea').fill('重试');
  await users.nth(2).locator('textarea').press('Enter');
  const requestId = await page.evaluate(() => {
    const { panel, sent } = (window as any).__recovery;
    const requestId = sent.at(-1).requestId;
    panel.suspendConnection();
    panel.resumeConnection();
    return requestId;
  });
  await state(page, { requestId, runId: 6, userIndex: 2, earliestEditableTurn: 3 });
  await expect(users.nth(2)).toContainText('重试');
  await expect(page.locator('#agent-messages')).not.toContainText('回答 2');
  await expect(users.locator('.agent-user-edit-btn')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__recovery.sent
    .filter((f: any) => f.type === 'agent_start').map((f: any) => f.userIndex ?? null)))
    .toEqual([null, null, null, 1, 2, 2]);
});

test('短线恢复以服务端缓存统计和流式快照为准，连续重连忽略旧同步且任务结束后可继续', async ({ page }) => {
  await mount(page);
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__recovery;
    panel.sendMessage('Inspect cache');
    const requestId = sent.at(-1).requestId;
    panel.handleAgentFrame({ subType: 'run_start', runId: 1, requestId });
    panel.handleAgentFrame({ subType: 'stream_chunk', requestId, runId: 1, textId: 1, content: 'before' });
    panel.suspendConnection();
    panel.sendMessage('must not send while offline');
    panel.resumeConnection();
    panel.handleAgentFrame({ subType: 'state', syncId: 'stale-socket-query', state: {} });
    panel.handleAgentFrame({ subType: 'cache_usage', runId: 1, requestId, mainCache: {
      hitCalls: 0, missCalls: 1, unreportedCalls: 0, reportedInputTokens: 100, cachedTokens: 0,
    } });
  });
  const status = page.locator('#agent-cache-usage');
  await expect(status).toHaveText('缓存命中率 —');
  await state(page, {
    text: 'before + during disconnect', textId: 1, textComplete: false,
    mainCache: { hitCalls: 2, missCalls: 0, unreportedCalls: 0, reportedInputTokens: 300, cachedTokens: 240 },
  });
  await expect(status).toHaveText('缓存命中率 80%');
  await expect(page.locator('#agent-messages')).toContainText('before + during disconnect');

  // Repeated reconnects replace snapshot cleanly; bad metric resets to idle; stale syncId ignored.
  for (let round = 1; round <= 2; round++) {
    await page.evaluate(() => {
      const { panel } = (window as any).__recovery;
      panel.suspendConnection(); panel.resumeConnection();
    });
    await state(page, {
      text: `progress-${round}`, textId: 1, textComplete: false,
      ...(round === 2 ? { mainCache: { cachedTokens: -1 } } : {}),
    });
    await expect(page.locator('#agent-messages')).toContainText(`progress-${round}`);
    await expect(page.locator('.agent-message.agent-response')).toHaveCount(1);
  }
  await expect(status).toHaveText('缓存命中率 —');
  await expect(page.locator('#agent-cache-details-btn')).toBeHidden();
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__recovery;
    const oldQuery = sent.find((f: any) => f.type === 'agent_sync');
    panel.handleAgentFrame({ subType: 'state', syncId: oldQuery.syncId, state: {
      runId: 99, requestId: 'wrong-task', phase: 'idle', iteration: 0,
      text: 'STALE RESPONSE', textId: 1, textComplete: true, textTruncated: false,
    } });
  });
  await expect(page.locator('#agent-messages')).not.toContainText('STALE RESPONSE');
  await expect(page.locator('#agent-send-btn')).toHaveClass(/is-stopping/);

  // Completing while offline transitions cleanly to idle without duplicating text, allowing next task.
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__recovery;
    const requestId = sent.find((f: any) => f.type === 'agent_start').requestId;
    panel.handleAgentFrame({ subType: 'cache_usage', runId: 1, requestId, mainCache: {
      hitCalls: 2, missCalls: 1, unreportedCalls: 0, reportedInputTokens: 400, cachedTokens: 240,
    } });
    panel.suspendConnection(); panel.resumeConnection();
  });
  await expect(status).toHaveText('缓存命中率 60%');
  await state(page, { phase: 'idle', text: 'offline-completed', textId: 1, outcome: 'completed' });
  await expect(page.locator('.agent-md-content').filter({ hasText: 'offline-completed' })).toHaveCount(1);
  await page.locator('#agent-input').fill('next task');
  await page.locator('#agent-send-btn').click();
  expect(await page.evaluate(() => (window as any).__recovery.sent
    .filter((f: any) => f.type === 'agent_start').map((f: any) => f.message)))
    .toEqual(['Inspect cache', 'next task']);
});

test('真实 WebSocket 关闭与 session_resumed 事件驱动恢复，不重新发送原任务', async ({ page }) => {
  await page.route('**/api/servers/1/memory', route => route.fulfill({ json: { workLogs: [], knowledge: [] } }));
  await page.addInitScript(() => {
    const sockets: any[] = [];
    const sent: any[] = [];
    let requestId = '', running = false;
    class RecoverySocket {
      static readonly CONNECTING = 0; static readonly OPEN = 1; static readonly CLOSING = 2; static readonly CLOSED = 3;
      readyState = 0; binaryType = 'arraybuffer';
      onopen: any = null; onmessage: any = null; onclose: any = null; onerror: any = null;
      constructor(readonly url: string) {
        const ssh = new URL(url).pathname === '/api/ssh';
        if (ssh) sockets.push(this);
        setTimeout(() => {
          this.readyState = 1; this.onopen?.(new Event('open'));
          if (!ssh) return;
          if (new URL(url).searchParams.has('resume_token')) {
            this.emit({ type: 'session_resumed', resumeToken: 'rotated-token' });
          } else {
            this.emit({ type: 'session_created', sessionId: 'session:agent-recovery', resumeToken: 'resume-token' });
            this.emit({ type: 'status', event: 'shell_ready', message: 'Shell 已就绪' });
          }
        }, 0);
      }
      emit(frame: unknown) { if (this.readyState === 1) this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) })); }
      send(data: unknown) {
        if (typeof data !== 'string') return;
        let message: any; try { message = JSON.parse(data); } catch { return; }
        sent.push(message);
        if (message.type === 'ping') this.emit({ type: 'pong', id: message.id });
        if (message.type === 'agent_start') {
          requestId = message.requestId; running = true;
          this.emit({ type: 'agent_frame', subType: 'run_start', requestId, runId: 1 });
          this.emit({ type: 'agent_frame', subType: 'stream_chunk', requestId, runId: 1, textId: 1, content: 'before interruption' });
        }
        if (message.type === 'agent_stop') {
          running = false;
          this.emit({ type: 'agent_frame', subType: 'run_end', requestId, runId: 1, outcome: 'stopped' });
        }
        if (message.type === 'agent_sync') this.emit({
          type: 'agent_frame', subType: 'state', syncId: message.syncId,
          state: { runId: 1, requestId, phase: running ? 'thinking' : 'idle', iteration: 2,
            text: running ? 'before interruption + missed output' : '', textId: 1,
            textComplete: !running, textTruncated: false, ...(running ? {} : { outcome: 'stopped' }) },
        });
      }
      close(code = 1000) {
        if (this.readyState === 3) return;
        this.readyState = 3;
        setTimeout(() => this.onclose?.(new CloseEvent('close', { code, wasClean: code === 1000 })), 0);
      }
    }
    Object.defineProperty(window, 'WebSocket', { configurable: true, value: RecoverySocket });
    (window as any).__recoveryWire = { sockets, sent };
  });
  await page.goto('/?lang=zh-CN');
  await page.evaluate(async () => {
    const module = await (window as any).eval("import('/src/tab-manager.ts')");
    const bar = document.createElement('div'); bar.id = 'wire-tabs';
    const area = document.createElement('div'); area.id = 'wire-area';
    area.style.cssText = 'width:900px;height:640px;position:relative';
    document.body.append(bar, area);
    document.getElementById('terminal-section')?.classList.remove('hidden');
    const manager = new module.TabManager(bar.id, area.id);
    manager.setUser(42);
    const tab = manager.createTab('wire', { host: 'ssh.example.com', port: 22, serverId: 1 });
    await tab.terminal.connect({ host: 'ssh.example.com', port: 22, username: 'alice', password: '' });
    tab.agentPanel.show();
    (window as any).__recoveryWire.tab = tab;
    (window as any).__recoveryWire.originalPanel = tab.agentPanel;
  });
  await page.locator('#agent-input').fill('inspect');
  await page.locator('#agent-send-btn').click();
  await expect(page.locator('#agent-messages')).toContainText('before interruption');
  await page.evaluate(() => (window as any).__recoveryWire.sockets[0].close(1006));
  await expect(page.locator('#agent-messages')).toContainText('before interruption + missed output');
  expect(await page.evaluate(() => {
    const wire = (window as any).__recoveryWire;
    return { retained: wire.tab.agentPanel === wire.originalPanel,
      starts: wire.sent.filter((f: any) => f.type === 'agent_start').length,
      resumed: new URL(wire.sockets[1].url).searchParams.has('resume_token') };
  })).toEqual({ retained: true, starts: 1, resumed: true });
  await page.locator('#agent-send-btn').click();
  await page.locator('#agent-input').fill('next task');
  await expect(page.locator('#agent-send-btn')).toBeEnabled();
});

test('同一 SSH 恢复保留面板，新建 Shell 或换号则销毁旧面板并拒绝迟到状态', async ({ page }) => {
  await mount(page, true);
  const retained = await page.evaluate(() => {
    const { panel, sent, tab } = (window as any).__recovery;
    panel.sendMessage('检查服务器');
    panel.handleAgentFrame({ subType: 'run_start', runId: 1, requestId: sent.at(-1).requestId });
    tab.terminal.onSessionClosed(new CloseEvent('close', { code: 1006 }), true);
    return tab.agentPanel === panel;
  });
  expect(retained).toBe(true);
  await expect(page.locator('#agent-connection-status')).toContainText('恢复');
  await page.evaluate(() => (window as any).__recovery.tab.terminal.onSessionReady(true));
  await state(page);
  await expect(page.locator('#agent-send-btn')).toHaveClass(/is-stopping/);

  // New shell replaces and disposes the old panel.
  const replaced = await page.evaluate(() => {
    const { panel, tab } = (window as any).__recovery;
    tab.terminal.onSessionClosed(new CloseEvent('close', { code: 1006 }), true);
    tab.terminal.onSessionReady(false);
    const oldDisposed = tab.agentPanel !== panel && panel.disposed;
    (window as any).__recovery.panel = tab.agentPanel;
    return oldDisposed;
  });
  expect(replaced).toBe(true);

  // Account switch disposes recovering panel and blocks late state frames.
  const switchResult = await page.evaluate(() => {
    const { panel, manager, sent } = (window as any).__recovery;
    panel.sendMessage('account A task'); panel.suspendConnection(); panel.resumeConnection();
    const query = sent.at(-1);
    const before = sent.length;
    manager.setUser(99);
    panel.handleAgentFrame({ subType: 'state', syncId: query.syncId, state: {
      runId: 1, requestId: 'account-A', phase: 'thinking', iteration: 1,
      text: 'PRIVATE OLD CONTENT', textId: 1, textComplete: false, textTruncated: false,
    } });
    panel.resumeConnection(); panel.sendMessage('must not send');
    return { disposed: panel.disposed, sentAfter: sent.length, before };
  });
  expect(switchResult.disposed).toBe(true);
  expect(switchResult.sentAfter).toBe(switchResult.before);
  await expect(page.locator('body')).not.toContainText('PRIVATE OLD CONTENT');
});

test('恢复确认暂停/禁用 Auto、隐藏面板不暗中拒绝且 run_end 清理隐藏确认', async ({ page }) => {
  await mount(page);
  await page.clock.install();

  // 1. Syncing pauses existing Auto confirm and blocks manual approval while state unknown.
  await page.evaluate(() => {
    const { panel } = (window as any).__recovery;
    panel.setAgentMode('auto');
    panel.handleAgentFrame({ subType: 'confirm_required', confirmationId: 'existing-confirmation', command: 'restart svc', reason: 'restart' });
    panel.resumeConnection();
  });
  await page.clock.runFor(1_000);
  await page.locator('.agent-confirm-yes').click();
  await page.clock.runFor(3_000);
  expect(await page.evaluate(() => (window as any).__recovery.sent.some((f: any) => f.type === 'agent_confirm' && f.approved))).toBe(false);

  // 2. Recovered confirmation never restarts Auto; explicit approve sends original ID.
  await state(page, {
    phase: 'waiting_confirmation', mainCache: 'invalid',
    confirmation: { confirmationId: 'same-confirmation', command: 'restart example-service', reason: 'service restart' },
  });
  await expect(page.locator('#agent-cache-usage')).toHaveText('缓存命中率 —');
  await page.clock.runFor(4_000);
  expect(await page.evaluate(() => (window as any).__recovery.sent.some((f: any) => f.type === 'agent_confirm'))).toBe(false);
  await page.locator('.agent-confirm-yes').click();
  expect(await page.evaluate(() => (window as any).__recovery.sent.at(-1))).toMatchObject({
    type: 'agent_confirm', confirmationId: 'same-confirmation', approved: true, command: 'restart example-service',
  });

  // 3. Hidden panel does not silently reject recovered confirm; reopening lets user deny.
  await page.evaluate(() => {
    const { panel, sent } = (window as any).__recovery;
    sent.length = 0;
    panel.hide(); panel.suspendConnection(); panel.resumeConnection();
  });
  await state(page, { phase: 'waiting_confirmation', confirmation: {
    confirmationId: 'hidden-confirmation', command: 'restart example-service', reason: 'restart',
  } });
  expect(await page.evaluate(() => (window as any).__recovery.sent.some((f: any) => f.type === 'agent_confirm'))).toBe(false);
  await page.evaluate(() => (window as any).__recovery.panel.show());
  await page.locator('.agent-confirm-no').click();
  expect(await page.evaluate(() => (window as any).__recovery.sent.at(-1))).toMatchObject({
    type: 'agent_confirm', confirmationId: 'hidden-confirmation', approved: false,
  });

  // 4. run_end clears a hidden recovered confirmation even without confirm_closed.
  await page.evaluate(() => {
    const { panel } = (window as any).__recovery;
    panel.hide(); panel.suspendConnection(); panel.resumeConnection();
  });
  await state(page, { phase: 'waiting_confirmation', confirmation: {
    confirmationId: 'finished-confirmation', command: 'restart example-service', reason: 'restart',
  } });
  await page.evaluate(() => {
    const { panel } = (window as any).__recovery;
    panel.handleAgentFrame({ subType: 'run_end', requestId: 'surviving-request', runId: 1, outcome: 'stopped' });
    panel.show();
  });
  await expect(page.locator('.agent-confirm')).toHaveCount(0);
  await expect(page.locator('#agent-input')).toBeEnabled();
});

test('busy 自愈同步；同步失败仍能停止当前任务，而不是必须断开 SSH', async ({ page }) => {
  await mount(page);
  await page.clock.install();
  await page.evaluate(() => {
    const { panel } = (window as any).__recovery;
    panel.sendMessage('new request');
    panel.handleAgentFrame({ subType: 'error', code: 'agent_busy', message: 'busy' });
  });
  expect(await page.evaluate(() => (window as any).__recovery.sent.at(-1).type)).toBe('agent_sync');
  await page.clock.runFor(5_100);
  await expect(page.locator('[data-agent-retry]')).toBeVisible();
  await page.locator('[data-agent-force-stop]').click();
  expect(await page.evaluate(() => (window as any).__recovery.sent.some((f: any) => f.type === 'agent_stop'))).toBe(true);
  await state(page, { phase: 'idle', outcome: 'stopped' });
  await page.locator('#agent-input').fill('next task');
  await expect(page.locator('#agent-send-btn')).toBeEnabled();
});

test('远端关闭 (1011) 后新会话交接对话/步骤与续接上下文，保持编辑索引对齐；已完成对话不误报中断', async ({ page }) => {
  await mount(page, true);
  await page.evaluate(() => {
    const { panel, sent, tab } = (window as any).__recovery;
    panel.sendMessage('配置 xray');
    const r1 = sent.at(-1).requestId;
    panel.handleAgentFrame({ subType: 'run_start', runId: 1, requestId: r1 });
    panel.handleAgentFrame({ subType: 'stream_end', runId: 1, requestId: r1, content: '配置已完成，需要测速吗？' });
    panel.handleAgentFrame({ subType: 'run_end', runId: 1, requestId: r1, outcome: 'completed' });

    panel.sendMessage('用speedtest进行测速');
    const r2 = sent.at(-1).requestId;
    panel.handleAgentFrame({ subType: 'run_start', runId: 2, requestId: r2 });
    panel.handleAgentFrame({ subType: 'executing', runId: 2, requestId: r2, tool: 'execute_command', args: { command: 'command -v speedtest' } });
    panel.handleAgentFrame({ subType: 'stream_chunk', runId: 2, requestId: r2, content: '正在执行测速' });

    tab.terminal.onSessionClosed(new CloseEvent('close', { code: 1011 }), true);
    tab.terminal.onSessionReady(false);
    (window as any).__recovery.newPanel = tab.agentPanel;
    (window as any).__recovery.oldPanel = panel;
  });

  expect(await page.evaluate(() => {
    const { oldPanel, newPanel } = (window as any).__recovery;
    return { replaced: newPanel !== oldPanel, oldDisposed: oldPanel.disposed, newVisible: newPanel.isOpen };
  })).toEqual({ replaced: true, oldDisposed: true, newVisible: true });
  await expect(page.locator('.agent-session-notice')).toContainText('SSH 连接已重连');
  await expect(page.locator('#agent-resume-task-chip')).toBeVisible();

  await page.locator('#agent-input').fill('继续');
  await page.locator('#agent-send-btn').click();
  const firstNewStart = await page.evaluate(() => (window as any).__recovery.sent.at(-1));
  expect(firstNewStart).toMatchObject({ type: 'agent_start', message: '继续' });
  for (const text of ['配置已完成，需要测速吗？', '用speedtest进行测速', '$ command -v speedtest', '正在执行测速']) {
    expect(firstNewStart.resumeContext).toContain(text);
  }

  await page.evaluate(() => {
    const { newPanel, sent } = (window as any).__recovery;
    const reqId = sent.at(-1).requestId;
    newPanel.handleAgentFrame({ subType: 'run_start', runId: 1, requestId: reqId });
    newPanel.handleAgentFrame({ subType: 'context_status', runId: 1, requestId: reqId, userIndex: 0 });
    newPanel.handleAgentFrame({ subType: 'stream_end', runId: 1, requestId: reqId, content: '已接续执行测速。' });
    newPanel.handleAgentFrame({ subType: 'run_end', runId: 1, requestId: reqId, outcome: 'completed' });
  });

  await expect(page.locator('[data-restored-user="true"] .agent-user-edit-btn')).toHaveCount(0);
  const currentUserMsg = page.locator('.agent-message.agent-user:not([data-restored-user="true"])').first();
  await currentUserMsg.locator('.agent-user-edit-btn').click({ force: true });
  const editTextarea = currentUserMsg.locator('.agent-user-edit-textarea');
  await expect(editTextarea).toBeFocused();
  await editTextarea.fill('改为只测国际互联');
  await currentUserMsg.locator('.agent-user-edit-save').click();
  const editedStart = await page.evaluate(() => (window as any).__recovery.sent.at(-1));
  expect(editedStart).toMatchObject({ type: 'agent_start', message: '改为只测国际互联', userIndex: 0 });
  expect(editedStart.resumeContext).toBeUndefined();

  // Complete this turn, then reconnect (resumed=false): completed conversation leaves no draft or resume chip.
  await page.evaluate(() => {
    const { newPanel, sent, tab } = (window as any).__recovery;
    const reqId = sent.at(-1).requestId;
    newPanel.handleAgentFrame({ subType: 'run_start', runId: 2, requestId: reqId });
    newPanel.handleAgentFrame({ subType: 'context_status', runId: 2, requestId: reqId, userIndex: 0 });
    newPanel.handleAgentFrame({ subType: 'stream_end', runId: 2, requestId: reqId, content: '测速完成。' });
    newPanel.handleAgentFrame({ subType: 'run_end', runId: 2, requestId: reqId, outcome: 'completed' });
    tab.terminal.onSessionClosed(new CloseEvent('close', { code: 1011 }), true);
    tab.terminal.onSessionReady(false);
  });
  await expect(page.locator('#agent-messages')).toContainText('测速完成。');
  await expect(page.locator('#agent-resume-task-chip')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('cloudssh_agent_draft_42_1'))).toBeNull();
});

test('本地中断草稿恢复与跨账号隔离：拒绝错误归属的 carryover，草稿首轮也附带上下文', async ({ page }) => {
  await mount(page);
  const crossAccountText = await page.evaluate(async () => {
    const { AgentPanel } = await (window as any).eval("import('/src/agent/agent-panel.ts')");
    const { panel } = (window as any).__recovery;
    panel.sendMessage('ACCOUNT_42_SECRET');
    const carryover = panel.exportReconnectCarryover();
    panel.dispose();

    const wrongOwner = new AgentPanel(document.body, true, 1, 99, carryover);
    wrongOwner.render();
    const leaked = document.getElementById('agent-messages')?.textContent || '';
    wrongOwner.dispose();
    return leaked;
  });
  expect(crossAccountText).not.toContain('ACCOUNT_42_SECRET');

  await page.evaluate(async () => {
    const { AgentPanel } = await (window as any).eval("import('/src/agent/agent-panel.ts')");
    const sent: any[] = [];
    const resumed = new AgentPanel(document.body, true, 1, 42);
    resumed.render();
    resumed.show();
    resumed.setWebSocketSend((data: string) => sent.push(JSON.parse(data)));
    (window as any).__draftRecovery = { resumed, sent };
  });

  await expect(page.locator('#agent-messages')).toContainText('ACCOUNT_42_SECRET');
  await page.locator('#agent-resume-task-chip').click();
  const draftStart = await page.evaluate(() => (window as any).__draftRecovery.sent.at(-1));
  expect(draftStart.type).toBe('agent_start');
  expect(draftStart.resumeContext).toContain('ACCOUNT_42_SECRET');
});
