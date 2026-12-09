// The BOA-39 email parameters, end to end: from, headers, priority, threading, unsubscribe, inline images, tags and
// metadata, idempotency, scheduling and cancel, suppressions.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MemoryStore } from '@mysage/store';
import { buildMessage, type MailMessage } from '@mysage/smtp';
import { parseMessage } from '@mysage/mime';
import { createClient, MySageApiError } from '@mysage/client';
import { createApp } from '../src/app.ts';
import { Tenants, hashKey } from '../src/tenants.ts';
import type { Services } from '../src/services.ts';

const KEY = 'msk_' + 'e'.repeat(43);
const mails: MailMessage[] = [];
let server: http.Server, base = '', services: Services;

before(async () => {
  const app = createApp({
    store: new MemoryStore(), publicUrl: 'http://x', log: () => {}, schedulerIntervalMs: 0,
    tenants: new Tenants([{ id: 'mail-tenant', name: 'Mail Tenant', api_key_sha256: hashKey(KEY), webhook_secret: 's',
      email: { transport: 'log', from: { email: 'bot@corp.example', name: 'Corp Bot' }, allowed_from: ['@billing.corp.example', 'ceo@corp.example'] } }]),
    onMailLog: (_t, m) => mails.push(m)
  });
  server = app.server; services = app.services;
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});
after(() => server.close());
const c = () => createClient({ baseUrl: base, apiKey: KEY });
const rejectsWith = (p: Promise<unknown>, status: number, re?: RegExp) => assert.rejects(p, (e: MySageApiError) => {
  assert.equal(e.status, status, e.message); if (re) assert.match(e.message, re); return true;
});

test('message options reach the email: from, headers, priority, threading, unsubscribe, inline image', async () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const rec = await c().emails.send({
    from: { email: 'invoices@billing.corp.example', name: 'Corp Billing' },
    to: [{ email: 'a@example.com' }], subject: 'November statement', html: '<img src="cid:logo"> Hello', text: 'Hello',
    priority: 'high', headers: { 'X-Campaign': 'nov-2026' }, in_reply_to: '<abc@corp.example>', references: ['<abc@corp.example>'],
    stream: 'broadcast', list_unsubscribe: { url: 'https://corp.example/u/123', mailto: 'unsub@corp.example' },
    attachments: [{ name: 'logo.png', content_type: 'image/png', content_base64: png.toString('base64'), disposition: 'inline', content_id: 'logo' },
      { name: 'statement.pdf', content_type: 'application/pdf', content_base64: Buffer.from('%PDF').toString('base64') }],
    tags: [{ name: 'kind', value: 'statement' }], metadata: { invoice_id: 'inv_42' }
  });
  assert.equal(rec.status, 'logged');
  assert.equal(rec.stream, 'broadcast');
  assert.deepEqual(rec.tags, [{ name: 'kind', value: 'statement' }]);
  assert.deepEqual(rec.metadata, { invoice_id: 'inv_42' });

  const m = mails.at(-1)!;
  assert.equal(m.from.email, 'invoices@billing.corp.example');
  const { raw } = buildMessage(m);
  const head = raw.slice(0, raw.indexOf('\r\n\r\n'));
  for (const h of ['From: "Corp Billing" <invoices@billing.corp.example>', 'Importance: high', 'X-Priority: 1', 'X-Campaign: nov-2026',
    'In-Reply-To: <abc@corp.example>', 'References: <abc@corp.example>',
    'List-Unsubscribe: <https://corp.example/u/123>, <mailto:unsub@corp.example>', 'List-Unsubscribe-Post: List-Unsubscribe=One-Click']) {
    assert.ok(head.includes(h), 'missing header ' + h);
  }
  assert.match(raw, /multipart\/mixed[\s\S]*multipart\/related[\s\S]*multipart\/alternative/);
  assert.match(raw, /Content-ID: <logo>/);
  assert.match(raw, /Content-Disposition: inline; filename="logo.png"/);
  const parsed = parseMessage(raw);
  assert.deepEqual(parsed.attachments.map((a) => [a.filename, a.inline]), [['logo.png', true], ['statement.pdf', false]]);
});

test('bad parameters are refused with a reason', async () => {
  const base1 = { to: [{ email: 'a@example.com' }], subject: 's', text: 't' };
  await rejectsWith(c().emails.send({ ...base1, from: { email: 'someone@gmail.com' } }), 403, /may not send from/);
  await rejectsWith(c().emails.send({ ...base1, stream: 'broadcast' }), 422, /list_unsubscribe/);
  await rejectsWith(c().emails.send({ ...base1, headers: { 'Subject': 'x' } } as any), 422);
  await rejectsWith(c().emails.send({ ...base1, headers: { 'X-MySage-Tenant': 'x' } }), 422);
  await rejectsWith(c().emails.send({ ...base1, list_unsubscribe: { url: 'http://insecure.example/u' } } as any), 422);
  await rejectsWith(c().emails.send({ ...base1, attachments: [{ name: 'a.png', content_base64: 'AA==', disposition: 'inline' }] } as any), 422, /content_id/);
  await rejectsWith(c().emails.send({ ...base1, scheduled_at: new Date(Date.now() + 40 * 86400_000).toISOString() }), 422, /30 days/);
  await rejectsWith(c().emails.send({ ...base1, tags: [{ name: 'has space', value: 'x' }] }), 422);
  await rejectsWith(c().emails.send({ ...base1, to: Array.from({ length: 30 }, (_, i) => ({ email: 'u' + i + '@example.com' })), cc: Array.from({ length: 21 }, (_, i) => ({ email: 'c' + i + '@example.com' })) }), 422, /50 recipients/);
});

test('Idempotency-Key: same key and body sends once; a different body is refused', async () => {
  const before = mails.length;
  const req = { to: [{ email: 'once@example.com' }], subject: 'Once', text: 'only once' };
  const first = await c().emails.send(req, { idempotencyKey: 'order-77/receipt' });
  const r = await fetch(base + '/v1/emails', { method: 'POST', headers: { authorization: 'Bearer ' + KEY, 'content-type': 'application/json', 'idempotency-key': 'order-77/receipt' }, body: JSON.stringify(req) });
  assert.equal(r.status, 201);
  assert.equal(r.headers.get('idempotent-replayed'), 'true');
  assert.equal(((await r.json()) as { id: string }).id, first.id);
  assert.equal(mails.length, before + 1);
  await rejectsWith(c().emails.send({ ...req, text: 'changed' }, { idempotencyKey: 'order-77/receipt' }), 422, /different request body/);
  const other = await c().emails.send(req, { idempotencyKey: 'order-78/receipt' });
  assert.notEqual(other.id, first.id);
});

test('scheduled_at: stored, sent by the scheduler when due, or cancelled', async () => {
  const later = new Date(Date.now() + 3600_000).toISOString();
  const r = await fetch(base + '/v1/emails', { method: 'POST', headers: { authorization: 'Bearer ' + KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ to: [{ email: 'later@example.com' }], subject: 'Later', text: 'x', scheduled_at: later,
      attachments: [{ name: 'a.txt', content_base64: Buffer.from('hi').toString('base64') }] }) });
  assert.equal(r.status, 202);
  const rec = (await r.json()) as { id: string; status: string; scheduled_at: string };
  assert.equal(rec.status, 'scheduled');
  const keep = await c().emails.send({ to: [{ email: 'cancel@example.com' }], subject: 'Never', text: 'x', scheduled_at: later });

  const before = mails.length;
  assert.equal(await services.emails.runDue(Date.now()), 0); // not due yet
  assert.equal((await c().emails.cancel(keep.id)).status, 'cancelled');
  assert.equal(await services.emails.runDue(Date.now() + 2 * 3600_000), 1);
  assert.equal(mails.length, before + 1);
  assert.equal(mails.at(-1)!.attachments![0].content.toString(), 'hi');
  const sent = await c().emails.get(rec.id);
  assert.equal(sent.status, 'logged');
  assert.ok(sent.sent_at);
  await rejectsWith(c().emails.cancel(rec.id), 409);
});

test('suppressions: suppressed recipients are left out; all suppressed means nothing is sent', async () => {
  const s = await c().suppressions.add({ email: 'Bounced@Example.com', reason: 'hard_bounce' });
  assert.equal(s.email, 'bounced@example.com');
  await c().suppressions.add({ email: 'nonews@example.com', reason: 'unsubscribe', stream: 'broadcast' });
  assert.equal((await c().suppressions.list()).suppressions.length, 2);

  const rec = await c().emails.send({ to: [{ email: 'bounced@example.com' }, { email: 'ok@example.com' }], cc: [{ email: 'nonews@example.com' }], subject: 's', text: 't' });
  assert.equal(rec.status, 'logged');
  assert.deepEqual(rec.suppressed, ['bounced@example.com']);
  const m = mails.at(-1)!;
  assert.deepEqual(m.to.map((a) => a.email), ['ok@example.com']);
  assert.deepEqual(m.cc?.map((a) => a.email), ['nonews@example.com']); // only suppressed for broadcast

  const none = await c().emails.send({ to: [{ email: 'bounced@example.com' }], subject: 's', text: 't' });
  assert.equal(none.status, 'suppressed');

  await c().suppressions.remove('bounced@example.com');
  await rejectsWith(c().suppressions.remove('bounced@example.com'), 404);
  assert.equal((await c().emails.send({ to: [{ email: 'bounced@example.com' }], subject: 's', text: 't' })).status, 'logged');
});
