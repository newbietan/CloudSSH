import { expect, test } from './fixtures';

test.use({ hasTouch: false, isMobile: false });

test('终端选区正常结束自动复制，右键粘贴遵循 bracketed paste 并统一换行', async ({ page }) => {
  await page.goto('/?lang=zh-CN');

  const result = await page.evaluate(async () => {
    const terminalModule = await (window as any).eval("import('/src/terminal.ts')");
    const root = document.createElement('div');
    root.id = 'terminal-clipboard-test-root';
    root.style.width = '800px';
    root.style.height = '320px';
    document.body.appendChild(root);

    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const copiedTexts: string[] = [];
    let clipboardText = 'one\r\ntwo\n';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => { copiedTexts.push(text); },
        readText: async () => clipboardText,
      },
    });

    const terminal = new terminalModule.SSHTerminal(root.id);
    terminal.mount();
    const xterm = (terminal as any).terminal;
    await new Promise<void>((resolve) => xterm.write('hello', resolve));
    xterm.select(0, 0, 5);

    // pointercancel suppresses auto-copy; normal pointerup copies and shows success toast.
    root.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 20, clientY: 20 }));
    window.dispatchEvent(new PointerEvent('pointercancel', { button: 0 }));
    window.dispatchEvent(new PointerEvent('pointerup', { button: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const copiedAfterCancel = copiedTexts.length;

    root.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 20, clientY: 20 }));
    window.dispatchEvent(new PointerEvent('pointerup', { button: 0, clientX: 80, clientY: 20 }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const toast = document.querySelector<HTMLElement>('.app-toast');
    const toastText = toast?.textContent || '';
    const toastVariant = toast?.dataset.variant || '';

    // Context-menu paste respects bracketed paste mode and normalizes newlines.
    (terminal as any).ws = { readyState: WebSocket.OPEN, close: () => undefined };
    (terminal as any).sessionReady = true;
    const pasted: string[] = [];
    const inputDisposable = xterm.onData((data: string) => pasted.push(data));

    await new Promise<void>((resolve) => xterm.write('\x1b[?2004h', resolve));
    root.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const bracketed = pasted.join('');

    pasted.length = 0;
    await new Promise<void>((resolve) => xterm.write('\x1b[?2004l', resolve));
    root.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const plain = pasted.join('');

    const direct: string[] = [];
    terminal.trzszFilter = { processTerminalInput: (text: string) => direct.push(text) };
    const nativePaste = (text: string) => {
      const data = new DataTransfer();
      data.setData('text/plain', text);
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: data });
      xterm.textarea.dispatchEvent(event);
    };
    await new Promise<void>((resolve) => xterm.write('\x1b[?2004h', resolve));
    pasted.length = 0;
    const rejected: boolean[] = [];
    for (const control of ['\x1b[200~', '\x1b[201~', '\u009b201~', '\x03', '\u202e', '\u2066']) {
      clipboardText = `one${control}\ntwo`;
      nativePaste(clipboardText);
      rejected.push(await terminal.pasteFromClipboard(), terminal.insertSnippet(clipboardText, true),
        terminal.fillInput(`one${control}`));
    }
    rejected.push(terminal.fillInput('one\t'), terminal.insertSnippet('one\v', true));
    const blocked = { accepted: rejected.some(Boolean), pasted: [...pasted], direct: [...direct] };
    nativePaste('中文\ttext\r\nnext');
    terminal.insertSnippet('one\n\ttwo', true);
    terminal.fillInput('echo 👋');
    const allowed = { pasted, direct };

    inputDisposable.dispose();
    terminal.dispose();
    root.remove();
    if (clipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
    } else {
      delete (navigator as any).clipboard;
    }
    return { copiedAfterCancel, copiedTexts, toastText, toastVariant, bracketed, plain, blocked, allowed };
  });

  expect(result.copiedAfterCancel).toBe(0);
  expect(result.copiedTexts).toEqual(['hello']);
  expect(result.toastText).toContain('已复制');
  expect(result.toastVariant).toBe('success');
  expect(result.bracketed).toBe('\x1b[200~one\rtwo\r\x1b[201~');
  expect(result.plain).toBe('one\rtwo\r');
  expect(result.blocked).toEqual({ accepted: false, pasted: [], direct: [] });
  expect(result.allowed).toEqual({
    pasted: ['\x1b[200~中文\ttext\rnext\x1b[201~', '\x1b[200~one\r\ttwo\x1b[201~'],
    direct: ['\r', 'echo 👋'],
  });
});
