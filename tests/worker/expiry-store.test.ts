import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { ExpiryStore } from '../../src/worker/expiry-store';
import { computeFeishuSignature } from '../../src/worker/expiry-notify';
import { RdpStore } from '../../src/worker/rdp-store';
import { testRdpConnectKey } from '../fixtures/rdp-connect';
import type { RdpConnectGrant } from '../../src/worker/rdp-connect-crypto';

function createFixture() {
  const database = new DatabaseSync(':memory:');
  database.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, github_id INTEGER UNIQUE NOT NULL, username TEXT NOT NULL);
    INSERT INTO users (id, github_id, username) VALUES (1, 1001, 'alice');
    CREATE TABLE servers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      host TEXT NOT NULL
    );
  `);

  const db = {
    exec(query: string, ...params: (string | number | null)[]) {
      const stmt = database.prepare(query);
      if (/^\s*(SELECT|PRAGMA)/i.test(query)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows, one: () => rows[0] };
      }
      return { toArray: () => [], rowsWritten: Number(stmt.run(...params).changes) };
    },
  } as unknown as SqlStorage;

  const transaction = <T>(callback: () => T): T => {
    database.exec('BEGIN');
    try {
      const result = callback();
      database.exec('COMMIT');
      return result;
    } catch (err) {
      database.exec('ROLLBACK');
      throw err;
    }
  };

  let scheduleHits = 0;
  const encrypt = async (value: string) => `enc:${Buffer.from(value).toString('base64')}`;
  const decrypt = async (value: string) => {
    if (!value.startsWith('enc:')) throw new Error('bad ciphertext');
    return Buffer.from(value.slice(4), 'base64').toString('utf8');
  };

  const expiryStore = new ExpiryStore(db, transaction, encrypt, decrypt, () => {
    scheduleHits++;
  });
  const rdpStore = new RdpStore(
    db,
    transaction,
    encrypt,
    decrypt,
    undefined,
    undefined,
    undefined,
    expiryStore
  );

  return {
    database,
    expiryStore,
    rdpStore,
    getScheduleHits: () => scheduleHits,
    insertSshServer: (name: string, host = '198.51.100.10') => {
      const result = database
        .prepare('INSERT INTO servers (user_id, name, host) VALUES (1, ?, ?)')
        .run(name, host);
      return Number(result.lastInsertRowid);
    },
  };
}

describe('ExpiryStore & Telegram/Feishu reminder delivery', () => {
  // Saving an RDP profile reads its expiry back and rolls overdue auto-renewals forward.
  // Use the same creation time as the reminder scenario, not the test runner's wall clock.
  const beforeNine = Date.parse('2026-12-15T00:30:00Z');

  it('rolls overdue auto-renew servers forward on read and persists new cycle', () => {
    const { database, expiryStore, insertSshServer } = createFixture();
    try {
      const serverId = insertSshServer('Tokyo-VPS');
      expiryStore.upsert(1, 'ssh', String(serverId), {
        expires_at: '2026-01-31',
        auto_renew: true,
        renew_cycle: 'monthly',
        anchor_day: 31,
      });

      const marchNow = Date.parse('2026-03-05T02:00:00Z');
      const map = expiryStore.getMapForUser(1, 'ssh', marchNow);
      expect(map.get(String(serverId))).toEqual({
        expires_at: '2026-03-31',
        auto_renew: true,
        renew_cycle: 'monthly',
        anchor_day: 31,
      });
    } finally {
      database.close();
    }
  });

  it('updates Windows RDP expiry-only changes without bumping revision or terminating active leases', async () => {
    const { database, rdpStore } = createFixture();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(beforeNine);
    const origin = 'https://rdp.cloudssh.example';
    const bind = '2'.repeat(64);
    const req = (path: string, method: string, body?: unknown) =>
      rdpStore.handle(
        new Request(`https://internal/internal/rdp/${path}?user_id=1`, {
          method,
          headers: { 'X-RDP-Origin': origin },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      );

    try {
      const baseProfile = {
        name: 'Win-Build',
        route: 'direct',
        host: '93.184.215.14',
        login: { username: 'Administrator', domain: '', password: 'secret-password' },
        expiry: { expires_at: '2026-12-20', auto_renew: true, renew_cycle: 'monthly' },
      };
      const createdRes = await req('profiles', 'POST', baseProfile);
      expect(createdRes.status).toBe(201);
      const created = (await createdRes.json()) as { id: string; revision: number; expiry?: unknown };
      expect(created.expiry).toEqual({
        expires_at: '2026-12-20',
        auto_renew: true,
        renew_cycle: 'monthly',
        anchor_day: 20,
      });

      // Establish an active RDP lease.
      const { clientKey } = await testRdpConnectKey();
      const ticketRes = await req('ticket', 'POST', {
        clientKey,
        profile: created.id,
        binding: bind,
        savedRevision: created.revision,
      });
      const { ticket } = (await ticketRes.json()) as RdpConnectGrant;
      const claimRes = await req('claim', 'POST', { ticket, binding: bind });
      const { id: lease } = (await claimRes.json()) as { id: string };

      // Edit ONLY expiry -> revision and active lease must stay intact!
      const updatedRes = await req(`profiles/${created.id}`, 'PUT', {
        name: 'Win-Build',
        route: 'direct',
        host: '93.184.215.14',
        revision: created.revision,
        expiry: { expires_at: '2027-01-20', auto_renew: false, renew_cycle: null },
      });
      expect(updatedRes.status).toBe(200);
      const updated = (await updatedRes.json()) as { revision: number; expiry?: unknown };
      expect(updated.revision).toBe(created.revision);
      expect(updated.expiry).toEqual({
        expires_at: '2027-01-20',
        auto_renew: false,
        renew_cycle: null,
        anchor_day: 20,
      });
      expect((await req('renew', 'POST', { lease })).status).toBe(200);

      // Deleting the RDP profile cascades deletion of its expiry row.
      expect((await req(`profiles/${created.id}`, 'DELETE')).status).toBe(200);
      expect(database.prepare('SELECT COUNT(*) AS c FROM server_expiry').get()).toEqual({ c: 0 });
    } finally {
      clock.mockRestore();
      database.close();
    }
  });

  it('groups Linux and Windows reminders into one Telegram message, hides sensitive hosts, and deduplicates', async () => {
    const { database, expiryStore, rdpStore, insertSshServer } = createFixture();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(beforeNine);
    try {
      const sshId = insertSshServer('Prod-API', '203.0.113.99');
      expiryStore.upsert(1, 'ssh', String(sshId), {
        expires_at: '2026-12-16',
        auto_renew: false,
        renew_cycle: null,
        anchor_day: 16,
      });

      const rdpRes = await rdpStore.handle(
        new Request('https://internal/internal/rdp/profiles?user_id=1', {
          method: 'POST',
          headers: { 'X-RDP-Origin': 'https://cloudssh.example' },
          body: JSON.stringify({
            name: 'Win-GPU',
            route: 'direct',
            host: '93.184.215.14',
            login: { username: 'Administrator', domain: '', password: 'secret' },
            expiry: { expires_at: '2026-12-16', auto_renew: true, renew_cycle: 'monthly' },
          }),
        })
      );
      expect(rdpRes.status).toBe(201);

      const saved = await expiryStore.updateSettings(1, {
        channel: 'telegram',
        remind_days_before: 1,
        timezone: 'Asia/Shanghai',
        locale: 'zh-CN',
        telegram_bot_token: '123456789:AAH_valid-Token_1234567890',
        telegram_chat_id: '987654321',
      });
      expect(saved.ok).toBe(true);
      if (saved.ok) {
        expect(saved.summary.telegram_bot_token_last4).toBe('7890');
        expect(saved.summary.telegram_chat_id).toBe('987654321');
      }

      // Before 09:00 Asia/Shanghai on Dec 15 (00:30 UTC): nextAlarmAt targets 01:00 UTC.
      expect(expiryStore.nextAlarmAt(beforeNine)).toBe(Date.parse('2026-12-15T01:00:00Z'));

      const sentPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        sentPayloads.push({
          url: String(input),
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        return Response.json({ ok: true, result: { message_id: 42 } });
      }) as unknown as typeof fetch;

      // At 09:00 Asia/Shanghai on Dec 15 (01:00 UTC): one grouped Telegram message sent.
      const atNine = Date.parse('2026-12-15T01:00:00Z');
      await expiryStore.processDueReminders(atNine, mockFetch);
      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0].url).toBe(
        'https://api.telegram.org/bot123456789:AAH_valid-Token_1234567890/sendMessage'
      );
      const text = String(sentPayloads[0].body.text);
      expect(text).toContain('Prod-API');
      expect(text).toContain('Win-GPU');
      expect(text).toContain('明日到期');
      expect(text).toContain('明日自动续费');
      // Privacy invariant: host IPs / credentials must never appear in outbound notifications.
      expect(text).not.toContain('203.0.113.99');
      expect(text).not.toContain('93.184.215.14');

      // Re-running Alarm immediately does not resend.
      await expiryStore.processDueReminders(atNine + 60_000, mockFetch);
      expect(sentPayloads).toHaveLength(1);

      // Next scheduled alarm advances automatically to next month's auto-renew reminder (Jan 15 09:00 Asia/Shanghai).
      expect(expiryStore.nextAlarmAt(atNine + 60_000)).toBe(Date.parse('2027-01-15T01:00:00Z'));
    } finally {
      clock.mockRestore();
      database.close();
    }
  });

  it.each(['recover', 'delete', 'exhaust'])('respects the actual retry deadlines: %s', async mode => {
    const { database, expiryStore, insertSshServer } = createFixture();
    try {
      const now = Date.parse('2026-12-15T09:00:00Z');
      const key = String(insertSshServer('Test'));
      expiryStore.upsert(1, 'ssh', key, {
        expires_at: '2026-12-16', auto_renew: false, renew_cycle: null, anchor_day: 16,
      });
      const saved = await expiryStore.updateSettings(1, {
        channel: 'telegram', timezone: 'UTC', remind_days_before: 1, locale: 'en-US',
        telegram_bot_token: '123456789:AAH_valid-Token_1234567890', telegram_chat_id: '987654321',
      });
      expect(saved.ok).toBe(true);
      const fail = vi.fn(async () => new Response(null, { status: 503 }));
      let due = now;
      for (const delay of [5, 15]) {
        await expiryStore.processDueReminders(due, fail);
        const next = due + delay * 60_000;
        expect(expiryStore.nextAlarmAt(due)).toBe(next);
        expect(expiryStore.nextAlarmAt(due + 1000)).toBe(next);
        await expiryStore.processDueReminders(next - 1, fail);
        due = next;
      }
      expect(fail).toHaveBeenCalledTimes(2);
      if (mode === 'exhaust') {
        await expiryStore.processDueReminders(due, fail);
        expect(expiryStore.nextAlarmAt(due)).toBe(now + 86_400_000);
      } else {
        if (mode === 'delete') expiryStore.delete(1, 'ssh', key);
        else await expiryStore.processDueReminders(due, async () => Response.json({ ok: true }));
        expect(expiryStore.nextAlarmAt(due)).toBeNull();
      }
    } finally {
      database.close();
    }
  });

  it('signs Feishu interactive cards with HMAC-SHA256 and enforces test rate limits', async () => {
    const { database, expiryStore, insertSshServer } = createFixture();
    try {
      const sshId = insertSshServer('Core-DB');
      expiryStore.upsert(1, 'ssh', String(sshId), {
        expires_at: '2026-12-16',
        auto_renew: false,
        renew_cycle: null,
        anchor_day: 16,
      });

      const webhookUrl = 'https://open.feishu.cn/open-apis/bot/v2/hook/12345678-abcd-ef01-2345-6789abcdef01';
      const secret = 'feishu-signing-secret';
      const saved = await expiryStore.updateSettings(1, {
        channel: 'feishu',
        remind_days_before: 1,
        timezone: 'UTC',
        locale: 'en-US',
        feishu_webhook_url: webhookUrl,
        feishu_secret: secret,
      });
      expect(saved.ok).toBe(true);
      if (saved.ok) {
        expect(saved.summary.feishu_has_secret).toBe(true);
        expect(saved.summary.feishu_webhook_hint).toBe('https://open.feishu.cn/.../••••ef01');
      }

      const nowMs = Date.parse('2026-12-15T09:00:00Z');
      let capturedBody: Record<string, unknown> = {};
      const okFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return Response.json({ code: 0, msg: 'success' });
      }) as unknown as typeof fetch;

      await expiryStore.processDueReminders(nowMs, okFetch);
      expect(capturedBody.msg_type).toBe('interactive');
      const expectedSig = await computeFeishuSignature(secret, nowMs);
      expect(capturedBody.timestamp).toBe(expectedSig.timestamp);
      expect(capturedBody.sign).toBe(expectedSig.sign);

      // Test send uses saved encrypted Feishu config when fields are omitted, and enforces 60s cooldown.
      const test1 = await expiryStore.sendTest(1, { channel: 'feishu', locale: 'en-US' }, okFetch, nowMs);
      expect(test1.ok).toBe(true);
      const test2 = await expiryStore.sendTest(
        1,
        { channel: 'feishu', locale: 'en-US' },
        okFetch,
        nowMs + 10_000
      );
      expect(test2.ok).toBe(false);
      if (!test2.ok) {
        expect(test2.status).toBe(429);
        expect(test2.retryAfterSec).toBe(50);
      }

      // Disabling reminders clears stored encrypted credentials and cancels alarm scheduling.
      const disabled = await expiryStore.updateSettings(1, { channel: 'none', remind_days_before: 1 });
      expect(disabled.ok).toBe(true);
      expect(expiryStore.nextAlarmAt(nowMs)).toBeNull();
      const rawRow = database
        .prepare('SELECT secret_config_enc, has_secret FROM expiry_reminder_settings WHERE user_id = 1')
        .get() as { secret_config_enc: string | null; has_secret: number };
      expect(rawRow).toEqual({ secret_config_enc: null, has_secret: 0 });
    } finally {
      database.close();
    }
  });

  it('overwrites body.user_id with authenticated user.id on /api/user/expiry-reminders PUT (prevents IDOR)', async () => {
    const workerMod = await import('../../src/worker/index');
    const { withUnboundAdmin } = await import('./fixtures/unbound-admin');
    const { githubSessionCookie } = await import('./github-session-fixture');
    const worker = withUnboundAdmin(workerMod.default);

    const secret = 'test-github-secret';
    const cookie = githubSessionCookie(42, secret);
    const forwarded: Array<{ path: string; method: string; body?: unknown }> = [];
    const userDbStub = {
      fetch: vi.fn(async (req: Request) => {
        const u = new URL(req.url);
        if (u.pathname === '/internal/session/verify') {
          return Response.json({ id: 7, github_id: 42, username: 'tester', avatar_url: null });
        }
        const body = req.method === 'GET' ? undefined : await req.json();
        forwarded.push({ path: u.pathname + u.search, method: req.method, body });
        return Response.json({ ok: true });
      }),
    };
    const env = {
      GITHUB_CLIENT_ID: 'cid',
      GITHUB_CLIENT_SECRET: secret,
      USER_DB: { idFromName: () => 'id', get: () => userDbStub },
      SSH_SESSION: { idFromName: () => 's', get: () => ({ fetch: vi.fn() }) },
      SSH_SHARE: { idFromName: () => 'sh', get: () => ({ fetch: vi.fn() }) },
    } as never;

    const authedPut = await worker.fetch(
      new Request('https://cloudssh.test/api/user/expiry-reminders', {
        method: 'PUT',
        headers: {
          Cookie: cookie,
          Origin: 'https://cloudssh.test',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ user_id: 999, channel: 'none', remind_days_before: 3 }),
      }),
      env
    );
    expect(authedPut.status).toBe(200);
    expect(forwarded[0]).toEqual({
      path: '/internal/expiry-reminders',
      method: 'PUT',
      body: { user_id: 7, channel: 'none', remind_days_before: 3 },
    });
  });
});
