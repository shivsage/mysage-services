// End to end through HTTP: memory store, log email transport (nothing is sent), a fake Gemini, a captured webhook.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MemoryStore } from '@mysage/store';
import { buildMessage, type MailMessage } from '@mysage/smtp';
import { createClient, verifyWebhook, MySageApiError } from '@mysage/client';
import { createApp } from '../src/app.ts';
import { Tenants, hashKey } from '../src/tenants.ts';

const KEY_A = 'msk_' + 'a'.repeat(43), KEY_B = 'msk_' + 'b'.repeat(43);
const SECRET = 'whsec_test_secret';
const mails: { tenant: string; m: MailMessage }[] = [];
const hooks: { url: string; body: string; signature: string }[] = [];
let gem: http.Server, gemRequests: any[] = [];
let base = '', server: http.Server;

before(async () => {
  // A fake Gemini: lists one model and answers generateContent with a fixed invoice.
  gem = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && req.url?.startsWith('/v1beta/models')) return res.end(JSON.stringify({ models: [{ name: 'models/gemini-3-flash', supportedGenerationMethods: ['generateContent'] }] }));
      gemRequests.push({ url: req.url, body: JSON.parse(body) });
      res.end(JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({
        is_invoice_email: true, summary: 'Zoom invoice for November',
        invoices: [{ source: 'INV-77.pdf', vendor: '  Zoom ', amount: 14160.456, currency: 'inr', invoice_number: 'INV-77', invoice_date: '2026-11-03',
          billing_period: '01/11/2026 – 30/11/2026', billing_type: 'Subscription', category: 'Made up', line_items: [{ description: 'Pro', amount: '12000' }], confidence: 1.7, notes: null }]
      }) }] } }] }));
    });
  });
  await new Promise<void>((r) => gem.listen(0, '127.0.0.1', r));
  const gemBase = 'http://127.0.0.1:' + (gem.address() as AddressInfo).port;

  const tenants = new Tenants([
    { id: 'tenant-a', name: 'Tenant A', api_key_sha256: hashKey(KEY_A), webhook_secret: SECRET,
      branding: { product_suffix: 'Recon Portal' },
      email: { transport: 'log', from: { email: 'bot@a.example', name: 'A Bot' } },
      gemini: { api_key: 'fake', api_base: gemBase } },
    { id: 'tenant-b', name: 'Tenant B', api_key_sha256: hashKey(KEY_B), webhook_secret: 'other', email: { transport: 'log', from: { email: 'bot@b.example' } } }
  ]);
  const app = createApp({
    store: new MemoryStore(), tenants, publicUrl: 'http://placeholder', log: () => {},
    onMailLog: (tenant, m) => mails.push({ tenant, m }),
    webhookRetryDelaysMs: [],
    fetch: (async (url: string, init: RequestInit) => {
      hooks.push({ url, body: String(init.body), signature: (init.headers as Record<string, string>)['x-mysage-signature'] });
      return new Response('ok');
    }) as typeof fetch
  });
  server = app.server;
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  (app.services.o as { publicUrl: string }).publicUrl = base; // links in emails point at this test server
});
after(() => { server.close(); gem.close(); });

const a = () => createClient({ baseUrl: base, apiKey: KEY_A });
const b = () => createClient({ baseUrl: base, apiKey: KEY_B });
const page = (path: string, init: RequestInit = {}) => fetch(base + path, { redirect: 'manual', ...init });
const post = (path: string, form: Record<string, string>, cookie = '') => page(path, {
  method: 'POST', body: new URLSearchParams(form).toString(),
  headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) }
});

test('health check and API docs need no key; the API does', async () => {
  assert.equal((await fetch(base + '/healthz')).status, 200);
  const doc: any = await (await fetch(base + '/openapi.json')).json();
  assert.equal(doc.openapi, '3.1.0');
  assert.ok(doc.paths['/v1/approvals'].post);
  const r = await fetch(base + '/v1/emails/x');
  assert.equal(r.status, 401);
  assert.equal(((await r.json()) as any).error.code, 'unauthorized');
  await assert.rejects(createClient({ baseUrl: base, apiKey: 'msk_' + 'z'.repeat(43) }).emails.get('x'), (e: MySageApiError) => e.status === 401);
});

test('sends an email from a template, and only its tenant can look it up', async () => {
  const before = mails.length;
  const rec = await a().emails.send({ to: [{ email: 'Someone@Example.com', name: 'Some One' }], template: 'notice', variables: { subject: 'Hello', body: 'First line.\n\nSecond paragraph.' } });
  assert.equal(rec.status, 'logged');
  assert.equal(rec.subject, 'Hello');
  assert.equal(mails.length, before + 1);
  assert.match(mails.at(-1)!.m.html!, /Recon Portal/);
  assert.deepEqual(await a().emails.get(rec.id), rec);
  await assert.rejects(b().emails.get(rec.id), (e: MySageApiError) => e.status === 404);
});

test('a bad request is answered with 422 and each problem', async () => {
  await assert.rejects(a().emails.send({ to: [{ email: 'not-an-email' }], subject: 'x' } as any), (e: MySageApiError) => {
    assert.equal(e.status, 422); assert.equal(e.code, 'validation_failed');
    const d = e.details as { path: string }[];
    assert.ok(d.some((x) => x.path === 'to.0.email'));
    return true;
  });
  await assert.rejects(a().emails.send({ to: [{ email: 'a@b.co' }], template: 'verification-code', variables: {} }), (e: MySageApiError) => e.status === 422);
});

test('approval: verify with an emailed code, answer, webhook signed', async () => {
  const out = await a().approvals.create({
    recipient: { email: 'Dev.Owner@Example.com', name: 'Dev Owner' },
    items: [
      { reference: 'inv_1', title: 'Zoom', amount_text: '₹14,160', detail: 'Subscription · monthly', question: 'Still using this?' },
      { reference: 'inv_2', title: 'Figma', amount_text: '$45', question: 'Still using this?' }
    ],
    callback_url: 'https://app.example/hooks/approvals',
    metadata: { batch: '2026-11' }
  });
  assert.equal(out.approvals.length, 2);
  assert.equal(out.email.status, 'logged');
  const [first, second] = out.approvals;
  assert.equal(first.status, 'pending');
  assert.equal(first.recipient.email, 'dev.owner@example.com');
  const request = mails.at(-1)!.m;
  assert.match(request.text!, new RegExp(first.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const path = new URL(first.url).pathname;

  // Opening the link shows only the verify step; answering without verifying does nothing.
  let r = await page(path);
  assert.equal(r.status, 200);
  let html = await r.text();
  assert.match(html, /Email me a code/);
  assert.match(html, /de\*+@example\.com/);
  assert.doesNotMatch(html, /name="choice"/);
  r = await post(path, { choice: 'accept' });
  assert.equal(r.status, 303);
  assert.equal((await a().approvals.get(first.id)).status, 'pending');

  // Ask for a code; asking again at once is refused.
  r = await post(path + '/code', {});
  assert.equal(r.status, 303);
  const codeMail = mails.at(-1)!.m;
  assert.equal(codeMail.to[0].email, 'dev.owner@example.com');
  const code = /code is (\d{6})/.exec(codeMail.text!)![1];
  r = await post(path + '/code', {});
  assert.equal(r.status, 429);

  // Wrong code, then the right one.
  r = await post(path + '/verify', { code: code === '000000' ? '111111' : '000000' });
  assert.equal(r.status, 400);
  assert.match(await r.text(), /4 tries left/);
  r = await post(path + '/verify', { code });
  assert.equal(r.status, 303);
  const cookie = r.headers.get('set-cookie')!.split(';')[0];
  assert.match(r.headers.get('set-cookie')!, /HttpOnly; SameSite=Lax/);

  // Verified: the choices show; an unknown choice is refused; a real one is saved.
  html = await (await page(path, { headers: { cookie } })).text();
  for (const label of ['Accept', 'Reject', 'Not mine']) assert.match(html, new RegExp('>' + label + '<'));
  r = await post(path, { choice: 'maybe' }, cookie);
  assert.equal(r.status, 400);
  r = await post(path, { choice: 'reject', note: '  cancelled last month ' }, cookie);
  assert.equal(r.status, 200);
  html = await r.text();
  assert.match(html, /Thanks, Dev!/);
  assert.match(html, /Figma/); // the other item still waiting

  const got = await a().approvals.get(first.id);
  assert.equal(got.status, 'answered');
  assert.deepEqual({ ...got.answer, answered_at: 'x' }, { value: 'reject', label: 'Reject', note: 'cancelled last month', verified_email: 'dev.owner@example.com', answered_at: 'x' });
  assert.deepEqual(got.metadata, { batch: '2026-11' });
  await assert.rejects(b().approvals.get(first.id), (e: MySageApiError) => e.status === 404);

  // The webhook arrived, signed with tenant A's secret.
  await new Promise((ok) => setTimeout(ok, 50));
  const hook = hooks.find((h) => JSON.parse(h.body).approval.id === first.id)!;
  assert.equal(hook.url, 'https://app.example/hooks/approvals');
  const parsed = verifyWebhook(SECRET, hook.body, hook.signature)!;
  assert.equal(parsed.event, 'approval.answered');
  assert.equal(parsed.approval.answer?.value, 'reject');
  assert.equal(verifyWebhook('wrong', hook.body, hook.signature), null);
  assert.ok(!('token' in parsed.approval) && !('tenant_id' in parsed.approval));

  // Same session works for the second item (same person); answering twice is not possible.
  r = await post(new URL(second.url).pathname, { choice: 'accept' }, cookie);
  assert.equal(r.status, 200);
  r = await post(path, { choice: 'accept' }, cookie);
  assert.equal(r.status, 303);
  assert.equal((await a().approvals.get(first.id)).answer?.value, 'reject');
  await assert.rejects(a().approvals.cancel(first.id), (e: MySageApiError) => e.status === 409);

  // Signing out ends the session.
  r = await post(path + '/signout', {}, cookie);
  assert.match(r.headers.get('set-cookie')!, /Max-Age=0/);
  html = await (await page(path, { headers: { cookie } })).text();
  assert.match(html, /Email me a code/);
});

test('a cancelled approval link stops working; custom choices are offered', async () => {
  const out = await a().approvals.create({
    recipient: { email: 'x@example.com' },
    items: [{ reference: 'po_9', title: 'Laptop purchase', question: 'Approve this purchase?' }],
    choices: [{ value: 'approve', label: 'Approve', tone: 'positive' }, { value: 'hold', label: 'Put on hold' }],
    allow_note: false
  });
  const ap = out.approvals[0];
  assert.deepEqual(ap.choices.map((c) => c.tone), ['positive', 'neutral']);
  assert.equal((await a().approvals.cancel(ap.id)).status, 'cancelled');
  assert.equal((await page(new URL(ap.url).pathname)).status, 404);
  await assert.rejects(a().approvals.create({ recipient: { email: 'x@example.com' }, items: [{ reference: 'r', title: 't', question: 'q' }],
    choices: [{ value: 'same', label: 'A' }, { value: 'same', label: 'B' }] }), (e: MySageApiError) => e.status === 422);
});

test('extracts invoices from a raw email with a PDF attached, and cleans the answer', async () => {
  const { raw } = buildMessage({
    from: { email: 'billing@zoom.example' }, to: [{ email: 'accounts@a.example' }], subject: 'Your Zoom invoice',
    text: 'Invoice attached.', attachments: [{ filename: 'INV-77.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.4 x') },
      { filename: 'notes.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', content: Buffer.from('x') }]
  });
  const out = await a().extract.invoices({ raw_email_base64: Buffer.from(raw).toString('base64'), known_vendors: ['Zoom'], context: 'a company in India' });
  assert.equal(out.model, 'gemini-3-flash');
  assert.deepEqual(out.files_read, ['INV-77.pdf']);
  assert.deepEqual(out.files_skipped, [{ name: 'notes.docx', reason: 'unsupported_type' }]);
  const inv = out.invoices[0];
  assert.equal(inv.source, 'file');
  assert.equal(inv.vendor, 'Zoom');
  assert.equal(inv.amount, 14160.46);
  assert.equal(inv.currency, 'INR');
  assert.equal(inv.invoice_date, '2026-11-03');
  assert.equal(inv.category, 'Other');         // not in the list: falls back
  assert.equal(inv.confidence, 1);             // clamped
  const sent = gemRequests.at(-1).body;
  assert.match(sent.systemInstruction.parts[0].text, /a company in India/);
  assert.equal(sent.contents[0].parts.filter((p: any) => p.inlineData).length, 1);
  assert.equal(sent.generationConfig.thinkingConfig, undefined);

  await assert.rejects(b().extract.invoices({ files: [{ name: 'a.pdf', content_base64: 'JVBERg==' }] }), (e: MySageApiError) => e.status === 409 && e.code === 'not_configured');
});

test('parses a raw email', async () => {
  const { raw } = buildMessage({ from: { email: 'x@y.example' }, to: [{ email: 'z@y.example' }], subject: 'Hi', text: 'Body', attachments: [{ filename: 'a.txt', content: Buffer.from('hello') }] });
  const p = await a().mime.parse({ raw_base64: Buffer.from(raw).toString('base64') });
  assert.equal(p.subject, 'Hi');
  assert.equal(Buffer.from(p.attachments[0].content_base64!, 'base64').toString(), 'hello');
  const q = await a().mime.parse({ raw_base64: Buffer.from(raw).toString('base64'), include_attachment_content: false });
  assert.equal(q.attachments[0].content_base64, undefined);
});

test('Microsoft endpoints say when they are not set up', async () => {
  assert.equal((await a().mailboxes.microsoft.status()).configured, false);
  await assert.rejects(a().mailboxes.microsoft.connect(), (e: MySageApiError) => e.code === 'not_configured');
  await assert.rejects(a().files.list(), (e: MySageApiError) => e.code === 'not_configured');
  const r = await fetch(base + '/oauth/microsoft/callback?state=' + 'x'.repeat(30) + '&code=abc');
  assert.equal(r.status, 400);
});
