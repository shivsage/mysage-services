// POST /v1/extract/documents end to end: a raw email with an invoice and a bank statement, asked for one type.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MemoryStore } from '@mysage/store';
import { buildMessage } from '@mysage/smtp';
import { createClient, MySageApiError } from '@mysage/client';
import { createApp } from '../src/app.ts';
import { Tenants, hashKey } from '../src/tenants.ts';

const KEY = 'msk_' + 'd'.repeat(43), KEY_NO_AI = 'msk_' + 'n'.repeat(43);
let gem: http.Server, server: http.Server, base = '';
const sent: string[][] = [];   // file names in each generateContent call

before(async () => {
  gem = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET') return res.end(JSON.stringify({ models: [{ name: 'models/gemini-3-flash', supportedGenerationMethods: ['generateContent'] }] }));
      const body = JSON.parse(raw);
      const names: string[] = body.contents[0].parts.filter((p: any) => p.text?.startsWith('File: ')).map((p: any) => p.text.slice(6));
      sent.push(names);
      const out = body.generationConfig.responseSchema.properties.classified
        ? { summary: 'An invoice and a statement', classified: names.map((n) => ({ source: n, document_type: /statement/.test(n) ? 'bank_statement' : 'invoice', confidence: 0.95, reason: 'layout' })) }
        : { documents: names.map((n) => ({ source: n, document_type: 'bank_statement', issuer: 'HDFC Bank', currency: 'INR', confidence: 0.9,
            bank_statement: { account_number: '50100123456789', closing_balance: 152340.5 } })) };
      res.end(JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(out) }] } }] }));
    });
  });
  await new Promise<void>((r) => gem.listen(0, '127.0.0.1', r));
  const app = createApp({
    store: new MemoryStore(), publicUrl: 'http://x', log: () => {}, schedulerIntervalMs: 0,
    tenants: new Tenants([
      { id: 'docs', name: 'Docs', api_key_sha256: hashKey(KEY), webhook_secret: 's', email: { transport: 'log', from: { email: 'bot@x.example' } },
        gemini: { api_key: 'fake', api_base: 'http://127.0.0.1:' + (gem.address() as AddressInfo).port } },
      { id: 'no-ai', name: 'No AI', api_key_sha256: hashKey(KEY_NO_AI), webhook_secret: 's', email: { transport: 'log', from: { email: 'bot@y.example' } } }
    ])
  });
  server = app.server;
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});
after(() => { server.close(); gem.close(); });
const c = (key = KEY) => createClient({ baseUrl: base, apiKey: key });

test('document_types picks which attachments of an email are read', async () => {
  const { raw } = buildMessage({
    from: { email: 'alerts@bank.example' }, to: [{ email: 'accounts@acme.example' }], subject: 'Your documents', text: 'Attached.',
    attachments: [{ filename: 'invoice-77.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.4 a') },
      { filename: 'statement-nov.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.4 b') }]
  });
  const out = await c().extract.documents({ raw_email_base64: Buffer.from(raw).toString('base64'), document_types: ['bank_statement'] });
  assert.deepEqual(sent, [['invoice-77.pdf', 'statement-nov.pdf'], ['statement-nov.pdf']]);
  assert.equal(out.documents.length, 1);
  assert.equal(out.documents[0].document_type, 'bank_statement');
  assert.equal(out.documents[0].data!.bank_statement!.account_last4, '6789');
  assert.equal(out.documents[0].data!.bank_statement!.closing_balance, 152340.5);
  assert.deepEqual(out.skipped, [{ name: 'invoice-77.pdf', reason: 'type_not_requested', document_type: 'invoice' }]);
});

test('unknown document types are refused; a tenant without Gemini gets not_configured; the endpoint is documented', async () => {
  await assert.rejects(c().extract.documents({ files: [{ name: 'a.pdf', content_base64: 'JVBERg==' }], document_types: ['statements' as any] }),
    (e: MySageApiError) => e.status === 422 && e.code === 'validation_failed');
  await assert.rejects(c().extract.documents({ document_types: ['invoice'] } as any), (e: MySageApiError) => e.status === 422);
  await assert.rejects(c(KEY_NO_AI).extract.documents({ files: [{ name: 'a.pdf', content_base64: 'JVBERg==' }] }),
    (e: MySageApiError) => e.status === 409 && e.code === 'not_configured');
  const spec: any = await (await fetch(base + '/openapi.json')).json();
  assert.ok(spec.paths['/v1/extract/documents'].post);
  assert.ok(spec.components.schemas.ExtractDocumentsRequest.properties.document_types);
});
