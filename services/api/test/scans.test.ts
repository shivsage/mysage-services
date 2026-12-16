// POST /v1/documents/scan end to end: connecting two mailboxes, filters, results, webhook, cancel, failures, restart.
// One local server plays Microsoft (login + Graph) and Gemini.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MemoryStore } from '@mysage/store';
import { buildMessage } from '@mysage/smtp';
import { createClient, verifyWebhook, MySageApiError } from '@mysage/client';
import type { DocumentScan, ScanDocumentsRequest, ScanWebhook } from '@mysage/contracts';
import { createApp } from '../src/app.ts';
import { Tenants, hashKey } from '../src/tenants.ts';

const KEY = 'msk_' + 's'.repeat(43), KEY_OTHER = 'msk_' + 'o'.repeat(43);
const STATEMENTS = 'statements@corp.example', FINANCE = 'finance@corp.example';
interface Mail { id: string; from: string; subject: string; at: string; files: string[]; body?: string }
const pdfMail = (id: string, from: string, day: string, files: string[], subject = 'Documents'): Mail => ({ id, from, subject, at: day + 'T10:00:00Z', files });
const boxes: Record<string, Record<string, Mail[]>> = {};

let fake: http.Server, fakeBase = '', store = new MemoryStore();
let app: ReturnType<typeof createApp>, base = '';
const hooks: { url: string; body: string; signature: string; event: string }[] = [];
let listed: { who: string; folder: string; filter: string }[] = [];
let geminiFiles: string[][] = [];
let geminiDown = false;
let hold: Promise<void> | null = null;   // when set, Gemini waits for it before answering

before(async () => {
  fake = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', async () => {
      const url = new URL(req.url!, 'http://x');
      const json = (code: number, b: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
      if (url.pathname.endsWith('/oauth2/v2.0/token')) {             // the sign-in code is the account
        const f = new URLSearchParams(raw); const who = f.get('code') || f.get('refresh_token')!.slice(3);
        return json(200, { access_token: 'AT-' + who, refresh_token: 'RT-' + who, expires_in: 3600, scope: 'Mail.Read' });
      }
      if (url.pathname.startsWith('/g/')) {
        const who = String(req.headers.authorization).slice('Bearer AT-'.length);
        if (url.pathname === '/g/me') return json(200, { mail: who });
        if (url.pathname === '/g/me/mailFolders/inbox/childFolders') return json(200, { value: url.searchParams.get('$filter') === "displayName eq 'Bank''s'" ? [{ id: 'SUB' }] : [] });
        const list = /^\/g\/me\/mailFolders\/(\w+)\/messages$/.exec(url.pathname);
        if (list) {
          listed.push({ who, folder: list[1], filter: url.searchParams.get('$filter')! });
          return json(200, { value: (boxes[who]?.[list[1]] || []).map((m) => ({ id: m.id, internetMessageId: '<' + m.id + '@x>', receivedDateTime: m.at, subject: m.subject,
            from: { emailAddress: { address: m.from } }, hasAttachments: m.files.length > 0, bodyPreview: m.body || '' })) });
        }
        const get = /^\/g\/me\/messages\/(\w+)\/\$value$/.exec(url.pathname);
        const m = get && Object.values(boxes[who] || {}).flat().find((x) => x.id === get[1]);
        if (!m) return json(404, { error: { message: 'gone' } });
        return res.end(buildMessage({ from: { email: m.from }, to: [{ email: who }], subject: m.subject, text: 'Attached.',
          attachments: m.files.map((f) => ({ filename: f, contentType: 'application/pdf', content: Buffer.from('%PDF-1.4 ' + f) })) }).raw);
      }
      if (req.method === 'GET') return json(200, { models: [{ name: 'models/gemini-3-flash', supportedGenerationMethods: ['generateContent'] }] });
      const body = JSON.parse(raw);
      const names: string[] = body.contents[0].parts.filter((p: any) => p.text?.startsWith('File: ')).map((p: any) => p.text.slice(6));
      geminiFiles.push(names);
      if (hold) await hold;
      if (geminiDown) return json(400, { error: { message: 'API key not valid' } });
      const out = body.generationConfig.responseSchema.properties.classified
        ? { summary: 's', classified: names.map((n) => ({ source: n, document_type: /statement/.test(n) ? 'bank_statement' : 'invoice', confidence: 0.9, reason: 'layout' })) }
        : { documents: names.map((n) => ({ source: n, document_type: 'bank_statement', issuer: 'HDFC Bank', currency: 'INR', confidence: 0.9, bank_statement: { account_number: '50100123456789', closing_balance: 10.5 } })) };
      json(200, { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(out) }] } }] });
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  fakeBase = 'http://127.0.0.1:' + (fake.address() as AddressInfo).port;
  await startApp();
  await connect(FINANCE);                  // the default mailbox
  await connect(STATEMENTS, STATEMENTS);   // an additional one
});
after(() => { app.server.close(); fake.close(); });
beforeEach(() => {
  hooks.length = 0; listed = []; geminiFiles = []; geminiDown = false; hold = null;
  for (const k of Object.keys(boxes)) delete boxes[k];
});

async function startApp() {
  const common = { webhook_secret: 'whsec', email: { transport: 'log' as const, from: { email: 'bot@x.example' } },
    gemini: { api_key: 'fake', api_base: fakeBase }, microsoft: { tenant_id: 't', client_id: 'c', client_secret: 's', login_base: fakeBase + '/login', graph_base: fakeBase + '/g' } };
  app = createApp({
    store, publicUrl: 'http://x', log: () => {}, schedulerIntervalMs: 0, webhookRetryDelaysMs: [],
    tenants: new Tenants([{ id: 'scan', name: 'Scan', api_key_sha256: hashKey(KEY), ...common }, { id: 'other', name: 'Other', api_key_sha256: hashKey(KEY_OTHER), ...common }]),
    fetch: (async (url: string, init: RequestInit) => {
      const h = init.headers as Record<string, string>;
      hooks.push({ url, body: String(init.body), signature: h['x-mysage-signature'], event: h['x-mysage-event'] });
      return new Response('ok');
    }) as typeof fetch
  });
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + (app.server.address() as AddressInfo).port;
}
const c = (key = KEY) => createClient({ baseUrl: base, apiKey: key });
/** Signs in as `account` in the browser, for `mailbox` (or as the default mailbox). */
async function connect(account: string, mailbox?: string) {
  const { auth_url } = await c().mailboxes.microsoft.connect(mailbox ? { mailbox } : {});
  const u = new URL(auth_url);
  if (mailbox) assert.equal(u.searchParams.get('login_hint'), mailbox);
  return fetch(base + '/oauth/microsoft/callback?code=' + encodeURIComponent(account) + '&state=' + u.searchParams.get('state'));
}
const until = async (ok: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 400; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail('timed out');
};
async function finished(id: string): Promise<DocumentScan> {
  let s!: DocumentScan;
  await until(async () => { s = await c().scans.get(id); return !!s.finished_at; });
  return s;
}
const ask = (o: Partial<ScanDocumentsRequest> = {}): ScanDocumentsRequest => ({ mailbox: STATEMENTS, document_types: ['bank_statement'], since: '2026-11-01', until: '2026-11-30', ...o });
const code = (status: number, name: string) => (e: MySageApiError) => { assert.equal(e.status + ' ' + e.code, status + ' ' + name, e.message); return true; };

test('two mailboxes: each keeps its own sign-in, and the wrong account is refused', async () => {
  const want = [{ address: FINANCE, provider: 'microsoft', default: true, files_connected: false }, { address: STATEMENTS, provider: 'microsoft', default: false, files_connected: false }];
  assert.deepEqual((await c().mailboxes.list()).mailboxes, want);
  assert.equal((await c().mailboxes.microsoft.status()).account, FINANCE);        // the original endpoint is unchanged
  const r = await connect('someone@else.example', 'payroll@corp.example');
  assert.equal(r.status, 400); assert.match(await r.text(), /signed in as someone@else\.example/);
  assert.deepEqual((await c().mailboxes.list()).mailboxes, want);                   // nothing was saved
  assert.deepEqual((await c(KEY_OTHER).mailboxes.list()).mailboxes, []);
});

test('a scan reads only the mailbox, senders and document types asked for, then calls back without the data', async () => {
  boxes[FINANCE] = { inbox: [pdfMail('F1', 'alerts@hdfcbank.example', '2026-11-02', ['statement-finance.pdf'])] };
  boxes[STATEMENTS] = { inbox: [
    pdfMail('S1', 'alerts@mail.hdfcbank.example', '2026-11-03', ['statement-oct.pdf', 'invoice-1.pdf']),   // a subdomain of the sender
    pdfMail('S2', 'billing@zoom.example', '2026-11-04', ['statement-zoom.pdf']),                            // another sender
    { ...pdfMail('S3', 'alerts@hdfcbank.example', '2026-11-05', []), subject: 'Hello', body: 'Happy Diwali' } // nothing to read
  ] };
  const started = await c().scans.start(ask({ senders: ['@HDFCbank.example'], callback_url: 'https://app.example/hook' }));
  assert.equal(started.status, 'queued'); assert.match(started.scan_id, /^scan_[0-9a-f]{32}$/);
  const s = await finished(started.scan_id);
  assert.equal(s.status, 'done', s.error);
  assert.deepEqual([s.emails_found, s.emails_scanned, s.emails_failed, s.emails_filtered, s.documents_found, s.truncated], [1, 1, 0, 2, 1, false]);
  assert.deepEqual(listed, [{ who: STATEMENTS, folder: 'inbox', filter: 'receivedDateTime ge 2026-11-01T00:00:00Z and receivedDateTime lt 2026-12-01T00:00:00Z' }]);
  assert.deepEqual(geminiFiles, [['statement-oct.pdf', 'invoice-1.pdf'], ['statement-oct.pdf']]);
  const d = s.documents[0];
  assert.deepEqual(d.email, { id: 'S1', message_id: '<S1@x>', received_at: '2026-11-03T10:00:00Z', from: 'alerts@mail.hdfcbank.example', subject: 'Documents' });
  assert.equal(d.data!.bank_statement!.account_last4, '6789');
  assert.deepEqual(s.skipped.map((x) => [x.email.id, x.name, x.reason, x.document_type]), [['S1', 'invoice-1.pdf', 'type_not_requested', 'invoice']]);

  await until(() => hooks.length === 1);
  assert.equal(hooks[0].url, 'https://app.example/hook'); assert.equal(hooks[0].event, 'scan.finished');
  const hook = verifyWebhook<ScanWebhook>('whsec', hooks[0].body, hooks[0].signature)!;
  assert.equal(hook.scan.scan_id, started.scan_id); assert.equal(hook.scan.documents_found, 1);
  assert.doesNotMatch(hooks[0].body, /HDFC Bank|6789/);

  await assert.rejects(c(KEY_OTHER).scans.get(started.scan_id), code(404, 'not_found'));
  await assert.rejects(c(KEY_OTHER).scans.cancel(started.scan_id), code(404, 'not_found'));
  await assert.rejects(c().scans.cancel(started.scan_id), code(409, 'conflict'));
});

test('sub-folders, max_emails and classify mode', async () => {
  boxes[STATEMENTS] = { SUB: ['1', '2', '3'].map((n) => pdfMail('B' + n, 'a@b.example', '2026-11-0' + n, ['statement-' + n + '.pdf'])) };
  const s = await finished((await c().scans.start(ask({ folder: "inbox/Bank's", max_emails: 2, mode: 'classify' }))).scan_id);
  assert.equal(s.status, 'done', s.error);
  assert.deepEqual(s.documents.map((d) => [d.source_name, d.data]), [['statement-1.pdf', null], ['statement-2.pdf', null]]);
  assert.equal(s.truncated, true);
  assert.equal(geminiFiles.length, 2);
  const missing = await finished((await c().scans.start(ask({ folder: 'Inbox/Nope' }))).scan_id);
  assert.equal(missing.status, 'failed'); assert.match(missing.error!, /"Inbox\/Nope" was not found/);
});

test('one bad email does not stop a scan; three in a row do', async () => {
  boxes[STATEMENTS] = { inbox: ['1', '2', '3', '4', '5'].map((n) => pdfMail('E' + n, 'a@b.example', '2026-11-0' + n, ['statement-' + n + '.pdf'])) };
  let release!: () => void; hold = new Promise((r) => { release = r; });
  const id = (await c().scans.start(ask({ callback_url: 'https://app.example/hook' }))).scan_id;
  await until(() => geminiFiles.length === 1);
  boxes[STATEMENTS].inbox.splice(1, 1);      // E2 is deleted while E1 is being read
  release(); hold = null;
  const s = await finished(id);
  assert.equal(s.status, 'done'); assert.equal(s.documents_found, 4);
  assert.deepEqual(s.failed_emails.map((f) => f.email.id), ['E2']);

  geminiDown = true; geminiFiles = []; hooks.length = 0;
  const bad = await finished((await c().scans.start(ask({ callback_url: 'https://app.example/hook' }))).scan_id);
  assert.equal(bad.status, 'failed'); assert.match(bad.error!, /did not accept the API key/);
  assert.equal(geminiFiles.length, 3); assert.equal(bad.emails_scanned, 3);
  await until(() => hooks.length === 1);
  assert.equal(JSON.parse(hooks[0].body).scan.status, 'failed');
});

test('cancelling keeps what was found and is not overwritten by the worker', async () => {
  boxes[STATEMENTS] = { inbox: ['1', '2', '3'].map((n) => pdfMail('C' + n, 'a@b.example', '2026-11-0' + n, ['statement-' + n + '.pdf'])) };
  let release!: () => void; hold = new Promise((r) => { release = r; });
  const id = (await c().scans.start(ask())).scan_id;
  const waiting = (await c().scans.start(ask())).scan_id;       // a second scan waits for the first
  await until(() => geminiFiles.length === 1);
  assert.equal((await c().scans.get(waiting)).status, 'queued');
  assert.equal((await c().scans.cancel(id)).status, 'cancelled');
  release(); hold = null;
  assert.equal((await finished(waiting)).status, 'done');         // the next one still runs
  const s = await c().scans.get(id);
  assert.equal(s.status, 'cancelled'); assert.equal(s.emails_scanned, 0);
});

test('after a restart a scan carries on without reading the same emails again', async () => {
  boxes[STATEMENTS] = { inbox: ['1', '2', '3'].map((n) => pdfMail('R' + n, 'a@b.example', '2026-11-0' + n, ['statement-' + n + '.pdf'])) };
  let release!: () => void; hold = new Promise((r) => { release = r; });
  const id = (await c().scans.start(ask({ mode: 'classify' }))).scan_id;
  await until(() => geminiFiles.length >= 1);
  const closed = new Promise<void>((r) => app.server.close(() => r())); app.server.closeAllConnections(); await closed;
  release(); hold = null;
  await new Promise((r) => setTimeout(r, 100));                   // the email in hand is finished and saved
  assert.equal(geminiFiles.length, 1, 'stopped part-way');
  await startApp();
  const s = await finished(id);
  assert.equal(s.status, 'done');
  assert.deepEqual(s.documents.map((d) => d.email.id), ['R1', 'R2', 'R3']);
  assert.deepEqual(geminiFiles.flat(), ['statement-1.pdf', 'statement-2.pdf', 'statement-3.pdf']);
});

test('requests that cannot work are refused straight away', async () => {
  await assert.rejects(c().scans.start(ask({ mailbox: 'nobody@corp.example' })), code(409, 'not_configured'));
  await assert.rejects(c(KEY_OTHER).scans.start(ask()), code(409, 'not_configured'));      // another app's mailbox
  for (const bad of [{ since: '2026-02-31' }, { until: '2026-10-01' }, { document_types: [] }, { senders: ['hdfc'] }, { max_emails: 501 }, { mailbox: 'x' }, { since: '2999-01-01', until: undefined }]) {
    await assert.rejects(c().scans.start(ask(bad)), code(422, 'validation_failed'), JSON.stringify(bad));
  }
  const spec: any = await (await fetch(base + '/openapi.json')).json();
  assert.ok(spec.paths['/v1/documents/scan'].post.responses['202'] && spec.paths['/v1/documents/scans/{id}'].get && spec.paths['/v1/mailboxes'].get);
});

test('expired results are gone, and at most five scans can be waiting', async () => {
  boxes[STATEMENTS] = { inbox: [pdfMail('X1', 'a@b.example', '2026-11-01', ['statement.pdf'])] };
  let release!: () => void; hold = new Promise((r) => { release = r; });
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push((await c().scans.start(ask())).scan_id);
  await assert.rejects(c().scans.start(ask()), code(429, 'rate_limited'));
  release(); hold = null;
  for (const id of ids) assert.equal((await finished(id)).status, 'done');
  const r: any = await store.get('document_scans', ids[0]);
  await store.put('document_scans', ids[0], { ...r, expires_at: '2020-01-01T00:00:00Z' });
  await assert.rejects(c().scans.get(ids[0]), code(404, 'not_found'));
});
