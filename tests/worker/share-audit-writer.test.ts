import { describe, expect, it, vi } from 'vitest';
import {
  SHARE_AUDIT_FLUSH_CHARS,
  ShareAuditWriter,
} from '../../src/worker/share-audit-writer';

describe('ShareAuditWriter 分享会话审计器', () => {
  it('非分享会话时不执行任何审计写入', async () => {
    const fetchFn = vi.fn();
    const env: any = {
      SSH_SHARE: {
        idFromName: vi.fn(),
        get: vi.fn(() => ({ fetch: fetchFn })),
      },
    };
    const writer = new ShareAuditWriter({ env, sessionPolicy: undefined });
    writer.start();

    const ok = await writer.writeAudit('test.event', { foo: 'bar' });
    expect(ok).toBe(false);
    expect(fetchFn).not.toHaveBeenCalled();

    writer.recordTerminalOutput(new TextEncoder().encode('some output'));
    await writer.flushTerminalOutput();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('分享会话时正常向 SSH_SHARE 投递审计事件', async () => {
    const fetchFn = vi.fn(async (_req: Request) => ({ ok: true } as any));
    const env: any = {
      SSH_SHARE: {
        idFromName: vi.fn(() => 'share-id'),
        get: vi.fn(() => ({ fetch: fetchFn })),
      },
    };
    const policy: any = {
      source: 'share',
      shareRef: 'token-ref-123',
    };
    const writer = new ShareAuditWriter({ env, sessionPolicy: policy });
    writer.start();

    const ok = await writer.writeAudit('session.started', { audited: true });
    expect(ok).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    const callArg = (fetchFn.mock.calls as any)[0][0] as Request;
    expect(callArg.url).toBe('http://internal/internal/audit/event');
  });

  it('达到缓冲容量上限时自动分块截断并触发刷新', async () => {
    const postedEvents: any[] = [];
    const fetchFn = vi.fn(async (req: Request) => {
      postedEvents.push(await req.json());
      return { ok: true } as any;
    });
    const env: any = {
      SSH_SHARE: {
        idFromName: vi.fn(() => 'share-id'),
        get: vi.fn(() => ({ fetch: fetchFn })),
      },
    };
    const policy: any = {
      source: 'share',
      shareRef: 'token-ref-123',
    };
    const writer = new ShareAuditWriter({ env, sessionPolicy: policy });
    writer.start();

    // 写入超过单次 flush 限制的数据（8KB * 2）
    const largeText = 'A'.repeat(SHARE_AUDIT_FLUSH_CHARS * 2);
    writer.recordTerminalOutput(new TextEncoder().encode(largeText));
    await writer.flushTerminalOutput();

    expect(postedEvents.length).toBeGreaterThanOrEqual(2);
    for (const event of postedEvents) {
      expect(event.eventType).toBe('terminal.output');
      expect(event.details.text.length).toBeLessThanOrEqual(SHARE_AUDIT_FLUSH_CHARS);
    }
  });

  it('关闭后立即 dispose 也会等待在途刷新、尾部输出和解码器残片，再通知关闭一次', async () => {
    const pending: Promise<unknown>[] = [];
    const events: unknown[] = [];
    let release!: () => void;
    const firstWrite = new Promise<void>((resolve) => { release = resolve; });
    const fetch = async (request: Request) => {
      const body = await request.json<{ details?: { text: string }; normal?: boolean }>();
      events.push(request.url.endsWith('/session/closed') ? body.normal : body.details?.text);
      if (events.length === 1) await firstWrite;
      return new Response(null, { status: 204 });
    };
    const writer = new ShareAuditWriter({
      env: { SSH_SHARE: { idFromName: () => 'id', get: () => ({ fetch }) } } as never,
      sessionPolicy: { source: 'share', shareRef: 'ref' } as never,
      waitUntil: (work) => pending.push(work),
    });
    writer.start();
    const head = 'A'.repeat(SHARE_AUDIT_FLUSH_CHARS);
    writer.recordTerminalOutput(new TextEncoder().encode(head));
    await vi.waitFor(() => expect(events).toEqual([head]));
    writer.recordTerminalOutput(new TextEncoder().encode('尾部字').slice(0, -1));
    writer.notifySessionClosed(true);
    writer.dispose();
    writer.notifySessionClosed(false);
    writer.recordTerminalOutput(new TextEncoder().encode('late'));
    release();
    await Promise.all(pending);
    expect(events).toEqual([head, '尾部�', true]);
  });

  it('审计写入失败时触发致命错误回调', async () => {
    const onFatalFailure = vi.fn();
    const fetchFn = vi.fn(async () => ({ ok: false } as any));
    const env: any = {
      SSH_SHARE: {
        idFromName: vi.fn(() => 'share-id'),
        get: vi.fn(() => ({ fetch: fetchFn })),
      },
    };
    const policy: any = {
      source: 'share',
      shareRef: 'token-ref-123',
    };
    const writer = new ShareAuditWriter({
      env,
      sessionPolicy: policy,
      onFatalAuditFailure: onFatalFailure,
    });
    writer.start();

    writer.recordTerminalOutput(new TextEncoder().encode('critical failure'));
    const ok = await writer.flushTerminalOutput();
    expect(ok).toBe(false);
    expect(onFatalFailure).toHaveBeenCalled();
  });
});
