import { expect, test, type Page } from './fixtures';

// Use the real tab, terminal frame handlers and drawers; only replace the two SSH transports.
async function openTabs(page: Page) {
  await page.route('**/api/auth/me', route => route.fulfill({
    json: { id: 1, github_id: 42, username: 'tester', avatar_url: '' },
  }));
  await page.route('**/api/servers', route => route.fulfill({ json: [] }));
  await page.route('**/api/servers/*/memory', route => route.fulfill({
    json: { workLogs: [], knowledge: [] },
  }));
  await page.goto('/?lang=zh-CN');
  await expect(page.locator('#user-space-section')).toBeVisible();
  await page.evaluate(async () => {
    const path = '/src/main.ts';
    const main = await import(path);
    const manager = main.getTabManager();
    const replies: unknown[] = [];
    function connect(name: string, serverId: number) {
      const { tab, terminal } = main.showTerminalWithNewTab(name, {
        host: `${name}.example.test`, port: 22, serverId,
      });
      const sent: any[] = [];
      terminal.sendWebSocketMessage = (data: string) => {
        const frame = JSON.parse(data);
        sent.push(frame);
        if (frame.type === 'agent_confirm') replies.push({ name, ...frame });
      };
      terminal.onSessionReady(false);
      const panel = tab.agentPanel;
      panel.show();
      panel.setAgentMode('auto');
      panel.sendMessage(`inspect ${name}`);
      const requestId = sent.at(-1).requestId;
      const emit = (frame: object) => terminal.onAgentFrameHandler({
        type: 'agent_frame', runId: 1, requestId, ...frame,
      });
      emit({ subType: 'run_start' });
      return {
        tab, terminal, panel, sent, requestId, emit,
        select: () => manager.switchTab(tab.id),
        confirm: (confirmationId: string) => emit({
          subType: 'confirm_required', confirmationId, command: 'restart service', reason: name,
        }),
      };
    }
    const a = connect('Alpha', 1);
    const b = connect('Beta', 2);
    (window as any).__agentTabs = { a, b, manager, replies };
  });
}

async function freezeClock(page: Page) {
  const start = new Date('2026-01-01T00:00:00Z');
  await page.clock.install({ time: start });
  await page.clock.pauseAt(new Date(start.getTime() + 10_000));
}

const replies = (page: Page) => page.evaluate(() => (window as any).__agentTabs.replies);

function decision(name: string, confirmationId: string, approved: boolean) {
  return { name, type: 'agent_confirm', confirmationId, command: 'restart service', approved };
}

test('tab clicks swap open drawers in place and restore each draft, scroll position and closed state', async ({ page }) => {
  await openTabs(page);
  const alpha = page.locator('#tab-bar .tab-item', { hasText: 'Alpha' });
  const beta = page.locator('#tab-bar .tab-item', { hasText: 'Beta' });
  const panel = page.locator('#agent-panel');
  const input = panel.locator('#agent-input');
  const messages = panel.locator('#agent-messages');
  await input.fill('draft Beta');
  await page.evaluate(() => {
    const { b } = (window as any).__agentTabs;
    b.emit({ subType: 'stream_chunk', content: 'line of progress\n'.repeat(160), textId: 1 });
  });
  await expect.poll(() => messages.evaluate(el => el.scrollTop)).toBeGreaterThan(500);
  await messages.evaluate(el => { el.scrollTop = 160; });
  await expect.poll(() => page.evaluate(() => (window as any).__agentTabs.b.panel.followMessages)).toBe(false);
  await alpha.click();
  await expect(panel).toHaveCount(1);
  await expect(panel).toBeVisible();
  await expect(messages).toContainText('inspect Alpha');
  await expect(messages).not.toContainText('inspect Beta');
  await expect(page.locator('#agent-toggle-btn')).toHaveAttribute('aria-selected', 'true');
  await expect(input).toHaveValue('');
  await input.fill('draft Alpha');
  await page.evaluate(() => (window as any).__agentTabs.b.emit({
    subType: 'stream_chunk', content: 'background progress', textId: 1,
  }));
  await beta.click();
  await expect(page.locator('body')).toHaveClass(/agent-panel-open/);
  await expect(input).toHaveValue('draft Beta');
  await expect(messages).toContainText('background progress');
  await expect.poll(() => messages.evaluate(el => el.scrollTop)).toBe(160);
  await expect(messages).toHaveCSS('animation-name', 'agent-tab-resume');
  await panel.locator('#agent-close-btn').click();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await alpha.click();
  await expect(input).toHaveValue('draft Alpha');
  await expect(messages).toHaveCSS('animation-name', 'none');
  await beta.click();
  await expect(panel).toBeHidden();
  await expect(page.locator('#agent-toggle-btn')).toHaveAttribute('aria-selected', 'false');
  await expect(page.locator('body')).not.toHaveClass(/agent-panel-open/);
  await alpha.click();
  await beta.locator('.tab-close').click();
  await expect(input).toHaveValue('draft Alpha');
  await expect(page.locator('body')).toHaveClass(/agent-panel-open/);
  await page.locator('#new-tab-btn').click();
  await expect(page.locator('#user-space-section')).toBeVisible();
  await expect(panel).toBeHidden();
  await page.locator('#back-to-terminal-btn').click();
  await expect(input).toHaveValue('draft Alpha');
});

test('Auto keeps the original deadline across switches and handles requests arriving in the background', async ({ page }) => {
  await openTabs(page);
  await freezeClock(page);
  await page.evaluate(() => {
    const { a, b } = (window as any).__agentTabs;
    b.confirm('beta-confirmation-1');
    a.select();
    document.getElementById('agent-input')!.focus();
  });
  await page.clock.runFor(1100);
  await expect(page.locator('#agent-input')).toBeFocused();
  await page.evaluate(() => {
    const { a, b } = (window as any).__agentTabs;
    b.select();
    a.confirm('alpha-confirmation');
  });
  await expect(page.locator('.agent-confirm-yes')).toContainText('2s');
  await expect(page.locator('.agent-confirm')).toContainText('Beta');
  await page.clock.runFor(1899);
  expect(await replies(page)).toEqual([]);
  await page.clock.runFor(1);
  expect(await replies(page)).toEqual([decision('Beta', 'beta-confirmation-1', true)]);
  await page.locator('#agent-input').focus();
  await page.clock.runFor(1200);
  await expect(page.locator('#agent-input')).toBeFocused();
  expect(await replies(page)).toEqual([
    decision('Beta', 'beta-confirmation-1', true), decision('Alpha', 'alpha-confirmation', true),
  ]);
});

test('manual requests wait for their own tab; manual override and explicit close disarm Auto', async ({ page }) => {
  await openTabs(page);
  await freezeClock(page);
  await page.evaluate(() => {
    const { a, b } = (window as any).__agentTabs;
    a.panel.setAgentMode('interactive');
    a.confirm('alpha-confirmation');
    b.confirm('beta-confirmation-1');
    b.panel.setAgentMode('interactive');
    a.select();
  });
  await page.clock.runFor(4000);
  expect(await replies(page)).toEqual([]);
  await expect(page.locator('.agent-confirm')).toContainText('Alpha');
  await expect(page.locator('.agent-confirm-no')).toBeFocused();
  await page.locator('.agent-confirm-yes').click();
  await page.evaluate(() => (window as any).__agentTabs.b.select());
  await expect(page.locator('.agent-confirm')).toContainText('Beta');
  await page.locator('.agent-confirm-no').click();
  await page.evaluate(() => {
    const { b } = (window as any).__agentTabs;
    b.panel.setAgentMode('auto');
    b.confirm('beta-confirmation-2');
    document.getElementById('agent-close-btn')!.click();
  });
  await page.clock.runFor(4000);
  expect(await replies(page)).toEqual([
    decision('Alpha', 'alpha-confirmation', true), decision('Beta', 'beta-confirmation-1', false),
    decision('Beta', 'beta-confirmation-2', false),
  ]);
});

test('server picker hides all drawers and pauses old and new Auto requests until terminal return', async ({ page }) => {
  await openTabs(page);
  await freezeClock(page);
  await page.evaluate(() => (window as any).__agentTabs.b.confirm('beta-confirmation-1'));
  await page.clock.runFor(1500);
  await page.evaluate(() => document.getElementById('new-tab-btn')!.click());
  await expect(page.locator('#user-space-section')).toBeVisible();
  await expect(page.locator('#agent-panel')).toBeHidden();
  await page.evaluate(() => (window as any).__agentTabs.a.confirm('alpha-confirmation'));
  await page.clock.runFor(4000);
  expect(await replies(page)).toEqual([]);
  await page.evaluate(() => document.getElementById('back-to-terminal-btn')!.click());
  await expect(page.locator('.agent-confirm')).toContainText('Beta');
  await page.clock.runFor(2999);
  expect(await replies(page)).toEqual([]);
  await page.clock.runFor(1);
  expect(await replies(page)).toEqual([
    decision('Alpha', 'alpha-confirmation', true), decision('Beta', 'beta-confirmation-1', true),
  ]);
});

test('a background reconnect cancels Auto and restores only a manual decision for the same ID', async ({ page }) => {
  await openTabs(page);
  await freezeClock(page);
  await page.evaluate(() => {
    const { a } = (window as any).__agentTabs;
    a.confirm('alpha-confirmation');
    a.terminal.onSessionClosed(new CloseEvent('close', { code: 1006 }), true);
    a.terminal.onSessionReady(true);
    a.emit({ subType: 'state', syncId: a.sent.at(-1).syncId, state: {
      runId: 1, requestId: a.requestId, phase: 'waiting_confirmation', iteration: 1,
      text: '', textId: 0, textComplete: true, textTruncated: false,
      confirmation: { confirmationId: 'alpha-confirmation', command: 'restart service', reason: 'Alpha' },
    } });
  });
  await page.clock.runFor(4000);
  await expect(page.locator('.agent-confirm')).toHaveCount(0);
  await page.evaluate(() => (window as any).__agentTabs.a.select());
  await page.clock.runFor(4000);
  expect(await replies(page)).toEqual([]);
  await expect(page.locator('.agent-confirm-badge')).toHaveCount(0);
  await page.locator('.agent-confirm-yes').click();
  expect(await replies(page)).toEqual([decision('Alpha', 'alpha-confirmation', true)]);
});
