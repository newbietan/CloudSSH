import { expect, type Page, test } from './fixtures';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

async function mountTerminal(page: Page, output: string, ready = true): Promise<void> {
  await page.goto('/');
  await expect(page.locator('#connection-form')).toBeVisible();
  await page.evaluate(async ({ output, ready }) => {
    const { SSHTerminal } = await (window as any).eval("import('/src/terminal.ts')");
    const root = document.createElement('div');
    root.id = 'touch-scroll-terminal';
    root.style.cssText = 'position:fixed;left:0;top:0;width:390px;height:320px;z-index:100;';
    document.body.appendChild(root);
    const terminal = new SSHTerminal(root.id);
    terminal.mount();
    const inputs: string[] = [];
    // Exercise the real xterm -> trzsz -> WebSocket path, including legacy binary mouse reports.
    const socket: any = {
      readyState: WebSocket.OPEN,
      send(data: string | Uint8Array) {
        if (typeof data === 'string' && data.startsWith('{')) {
          const message = JSON.parse(data);
          if (message.type === 'ping') {
            queueMicrotask(() => {
              socket.onmessage(new MessageEvent('message', {
                data: JSON.stringify({ type: 'pong', id: message.id }),
              }));
            });
          }
          return;
        }
        inputs.push(typeof data === 'string' ? data : String.fromCharCode(...data));
      },
      close() { this.readyState = WebSocket.CLOSED; },
    };
    terminal.connectWithWebSocket(socket, undefined, { resetDisplay: false });
    if (ready) {
      socket.onmessage(new MessageEvent('message', {
        data: JSON.stringify({ type: 'status', event: 'shell_ready' }),
      }));
    }
    const xterm = terminal.terminal;
    await new Promise<void>((resolve) => xterm.write(output, resolve));
    const screen = root.querySelector<HTMLElement>('.xterm-screen')!;
    const rect = screen.getBoundingClientRect();
    const cellWidth = rect.width / xterm.cols;
    const cellHeight = rect.height / xterm.rows;
    const startX = rect.left + 9.5 * cellWidth;
    const startY = rect.top + 7.5 * cellHeight;
    const pointer = (type: string, x = 0, y = 0, pointerType = 'touch') => {
      const target = type === 'pointerup' || type === 'pointercancel' ? window : screen;
      target.dispatchEvent(new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 158,
        pointerType,
        clientX: startX + x * cellWidth,
        clientY: startY + y * cellHeight,
      }));
    };
    const swipe = (lines: number) => {
      pointer('pointerdown');
      pointer('pointermove', 0, lines);
      pointer('pointerup', 0, lines);
    };
    (window as any).__touchScroll = { terminal, xterm, socket, inputs, pointer, swipe };
  }, { output, ready });
}

const alternate = '\x1b[?1049h';

test('触摸滑动通过 xterm 编码双向远端滚轮（VT200/drag/any 与 SGR/legacy/pixels）', async ({ page }) => {
  await mountTerminal(page, alternate);
  for (const protocol of [
    { name: 'VT200 + SGR', tracking: 1000, encoding: '\x1b[?1006h', mode: 'vt200' },
    { name: 'drag + SGR (tmux)', tracking: 1002, encoding: '\x1b[?1006h', mode: 'drag' },
    { name: 'any + SGR', tracking: 1003, encoding: '\x1b[?1006h', mode: 'any' },
    { name: 'VT200 + legacy', tracking: 1000, encoding: '', mode: 'vt200' },
    { name: 'VT200 + SGR pixels', tracking: 1000, encoding: '\x1b[?1016h', mode: 'vt200' },
  ]) {
    const result = await page.evaluate(async (p) => {
      const { terminal, xterm, inputs, swipe } = (window as any).__touchScroll;
      await new Promise<void>((resolve) =>
        xterm.write(`\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1016l\x1b[?${p.tracking}h${p.encoding}`, resolve)
      );
      inputs.length = 0;
      terminal.setMobileModifier('ctrl');
      swipe(4.25);
      const up = inputs.splice(0);
      swipe(-4.25);
      return {
        mode: xterm.modes.mouseTrackingMode,
        up,
        down: [...inputs],
        modifier: terminal.getMobileModifier(),
        viewportY: xterm.buffer.active.viewportY,
        hasSelection: xterm.hasSelection(),
      };
    }, protocol);
    expect(result.mode, protocol.name).toBe(protocol.mode);
    expect(result.up, protocol.name).toHaveLength(4);
    expect(result.down, protocol.name).toHaveLength(4);
    if (!protocol.encoding) {
      expect(result.up).toEqual(Array(4).fill('\x1b[M`*('));
      expect(result.down).toEqual(Array(4).fill('\x1b[Ma*('));
    } else {
      const up = protocol.encoding.includes('1016') ? /^\[<64;\d+;\d+M$/ : /^\[<64;10;8M$/;
      const down = protocol.encoding.includes('1016') ? /^\[<65;\d+;\d+M$/ : /^\[<65;10;8M$/;
      for (const input of result.up) {
        expect(input.startsWith('\x1b')).toBe(true);
        expect(input.slice(1)).toMatch(up);
      }
      for (const input of result.down) {
        expect(input.startsWith('\x1b')).toBe(true);
        expect(input.slice(1)).toMatch(down);
      }
      expect(new Set(result.up).size).toBe(1);
      expect(new Set(result.down).size).toBe(1);
    }
    expect(result.modifier).toBe('ctrl');
    expect(result.viewportY).toBe(0);
    expect(result.hasSelection).toBe(false);
  }
});

test('普通终端保留本地历史滑动，备用屏幕/X10 及 Shell 未就绪或断线门控均不发远端滚轮', async ({ page }) => {
  await mountTerminal(page, Array.from({ length: 120 }, (_, i) => `line ${i}\r\n`).join(''), false);
  const result = await page.evaluate(async () => {
    const { xterm, socket, inputs, swipe } = (window as any).__touchScroll;
    xterm.scrollToBottom();
    const before = xterm.buffer.active.viewportY;
    swipe(4.25);
    const after = xterm.buffer.active.viewportY;

    // Shell not ready: mouse mode must not emit wheel reports.
    await new Promise<void>((resolve) => xterm.write('\x1b[?1049h\x1b[?1002h\x1b[?1006h', resolve));
    swipe(4.25);
    const beforeReady = [...inputs];

    // Ready, but alternate screen without mouse mode and X10 must not fall back to keys.
    socket.onmessage(new MessageEvent('message', {
      data: JSON.stringify({ type: 'status', event: 'shell_ready' }),
    }));
    await new Promise<void>((resolve) => xterm.write('\x1b[?1002l\x1b[?1006l', resolve));
    swipe(4.25);
    await new Promise<void>((resolve) => xterm.write('\x1b[?9h', resolve));
    swipe(-4.25);
    const altAndX10 = [...inputs];

    // Closed WebSocket blocks wheel reports even with mouse mode active.
    await new Promise<void>((resolve) => xterm.write('\x1b[?1002h\x1b[?1006h', resolve));
    socket.readyState = WebSocket.CLOSED;
    swipe(4.25);
    return { before, after, beforeReady, altAndX10, closed: [...inputs] };
  });
  expect(result.after).toBeLessThan(result.before);
  expect(result.beforeReady).toEqual([]);
  expect(result.altAndX10).toEqual([]);
  expect(result.closed).toEqual([]);
});

test('非垂直/桌面指针忽略、选区优先、取消与协议变更终止手势且极大位移有界', async ({ page }) => {
  await mountTerminal(page, `${alternate}\x1b[?1002h\x1b[?1006hhello tmux`);
  const result = await page.evaluate(async () => {
    const { terminal, xterm, inputs, pointer, swipe } = (window as any).__touchScroll;
    // Short tap, horizontal drag, and desktop mouse pointer do not trigger touch wheel.
    pointer('pointerdown');
    pointer('pointermove', 0, 0.25);
    pointer('pointerup', 0, 0.25);
    pointer('pointerdown');
    pointer('pointermove', 10, 1);
    pointer('pointermove', 10, 5);
    pointer('pointerup', 10, 5);
    pointer('pointerdown', 0, 0, 'mouse');
    pointer('pointermove', 0, 4.25, 'mouse');
    pointer('pointerup', 0, 4.25, 'mouse');
    const ignored = [...inputs];

    // Selection mode takes precedence over remote mouse scroll.
    terminal.setMobileSelectionMode(true);
    swipe(4.25);
    const selected = xterm.hasSelection();
    const selectionInputs = inputs.splice(0);
    terminal.setMobileSelectionMode(false);

    // pointercancel terminates the active gesture.
    pointer('pointerdown');
    pointer('pointermove', 0, 4.25);
    pointer('pointercancel', 0, 4.25);
    const countAfterCancel = inputs.length;
    pointer('pointermove', 0, 8.25);
    pointer('pointerup', 0, 8.25);
    const countAfterPostCancel = inputs.length;
    inputs.length = 0;

    // Protocol change aborts in-flight gesture; huge swipe is bounded; disconnect clears state.
    pointer('pointerdown');
    await new Promise<void>((resolve) => xterm.write('\x1b[?1002l\x1b[?1049l', resolve));
    pointer('pointermove', 0, 4.25);
    pointer('pointerup', 0, 4.25);
    const afterModeChange = inputs.length;
    await new Promise<void>((resolve) => xterm.write('\x1b[?1049h\x1b[?1002h', resolve));
    swipe(10000);
    const largeSwipe = inputs.splice(0);
    pointer('pointerdown');
    terminal.disconnect();
    return {
      ignored,
      selected,
      selectionInputs,
      countAfterCancel,
      countAfterPostCancel,
      afterModeChange,
      largeSwipe,
      pendingGesture: terminal.mobileScrollGesture,
    };
  });
  expect(result.ignored).toEqual([]);
  expect(result.selected).toBe(true);
  expect(result.selectionInputs).toEqual([]);
  expect(result.countAfterCancel).toBe(4);
  expect(result.countAfterPostCancel).toBe(4);
  expect(result.afterModeChange).toBe(0);
  expect(result.largeSwipe).toHaveLength(16);
  expect(result.largeSwipe).toEqual(Array(16).fill('\x1b[<64;10;8M'));
  expect(result.pendingGesture).toBeNull();
});
