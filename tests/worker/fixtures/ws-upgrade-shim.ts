export class MockWebSocket {
  peer: MockWebSocket | null = null;
  readyState = 1;
  closed = false;
  closeCode: number | null = null;
  closeReason = '';
  sent: Array<string | ArrayBuffer> = [];
  private attachment: unknown = null;
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  accept(): void {}

  serializeAttachment(value: unknown): void {
    this.attachment = value;
  }

  deserializeAttachment(): unknown {
    return this.attachment;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.closed) return;
    if (typeof data === 'string') {
      this.sent.push(data);
    } else if (data instanceof ArrayBuffer) {
      this.sent.push(data.slice(0));
    } else {
      this.sent.push(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
    }
  }

  close(code = 1000, reason = ''): void {
    this.closed = true;
    this.readyState = 3;
    this.closeCode = code;
    this.closeReason = reason;
    for (const listener of this.listeners.get('close') ?? []) {
      listener({ code, reason });
    }
  }
}

export function installWebSocketUpgradeShim(): void {
  const g = globalThis as Record<string, unknown>;
  if (g.__cloudsshWsTestShimInstalled) return;
  g.__cloudsshWsTestShimInstalled = true;

  const OriginalResponse = globalThis.Response;
  class MockWebSocketPair {
    0: MockWebSocket;
    1: MockWebSocket;
    constructor() {
      const a = new MockWebSocket();
      const b = new MockWebSocket();
      a.peer = b;
      b.peer = a;
      this[0] = a;
      this[1] = b;
    }
  }

  class MockResponse extends OriginalResponse {
    override webSocket: any = null;
    private overrideStatus?: number;
    constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: MockWebSocket }) {
      if (init?.status === 101) {
        super(null, { ...init, status: 200 });
        this.overrideStatus = 101;
        this.webSocket = init.webSocket ?? null;
      } else {
        super(body, init);
      }
    }
    override get status(): number {
      return this.overrideStatus ?? super.status;
    }
  }

  g.WebSocketPair = MockWebSocketPair;
  g.Response = MockResponse;
}
