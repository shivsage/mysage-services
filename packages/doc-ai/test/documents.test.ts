// Reading only the document types asked for, against a fake Gemini that classifies by file name.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readDocuments, normalizeClassification, normalizeDocument, type GeminiConfig, type FileInput, type ReadDocumentsOptions } from '@mysage/doc-ai';

let srv: http.Server, cfg: GeminiConfig;
let calls: { stage: 'classify' | 'extract'; body: any }[] = [];
let emailIsReceipt = false;

const typeOf = (name: string) => /card/i.test(name) ? 'credit_card_statement' : /statement/i.test(name) ? 'bank_statement' : /inv/i.test(name) ? 'invoice' : 'other';
const fileNames = (body: any): string[] => body.contents[0].parts.filter((p: any) => p.text?.startsWith('File: ')).map((p: any) => p.text.slice(6));
const answer = (res: http.ServerResponse, out: unknown) => res.end(JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(out) }] } }] }));

before(async () => {
  srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET') return res.end(JSON.stringify({ models: [{ name: 'models/gemini-3-flash', supportedGenerationMethods: ['generateContent'] }] }));
      const body = JSON.parse(raw);
      const props = body.generationConfig.responseSchema.properties;
      if (props.classified) {
        calls.push({ stage: 'classify', body });
        const names = fileNames(body);
        return answer(res, { summary: 'Statements and a bill', classified: [
          ...(emailIsReceipt ? [{ source: 'email', document_type: 'receipt', confidence: 0.8, reason: 'paid receipt in the body' }] : []),
          ...names.map((n) => ({ source: n, document_type: typeOf(n), confidence: 0.9, reason: 'looks like one' })),
          { source: 'ghost.pdf', document_type: 'invoice', confidence: 1 }   // a file that was never sent: ignored
        ] });
      }
      calls.push({ stage: 'extract', body });
      const wanted = [...body.contents[0].parts[0].text.matchAll(/^- (.+): ([a-z_]+)$/gm)].map((m) => ({ source: m[1], type: m[2] }));
      return answer(res, { documents: wanted.map((w) => ({
        source: w.source, document_type: w.type, issuer: ' HDFC  Bank ', document_date: '2026-11-30', reference_number: 'ST-11',
        currency: 'inr', confidence: 1.4, notes: 'Card 4111 1111 1111 1234 was used',
        bill: { amount: '14160.456', tax_amount: 2160, due_date: '2026-12-15', billing_period: 'Nov 2026', billing_type: 'Subscription', category: 'Made up',
          line_items: [{ description: 'Pro', amount: '12000' }] },
        bank_statement: { account_holder: 'Acme Pvt Ltd', account_number: 'XXXX XXXX 1234 5678', period_start: '2026-11-01', period_end: '2026-11-30',
          opening_balance: -500, closing_balance: 152340.5, total_credits: 200000, total_debits: 47159.5,
          transactions: [{ date: '2026-11-02', description: 'NEFT to 50100123456789 Zoom', amount: -14160, balance: 185840 }, { description: '', amount: null }] },
        card_statement: { card_number: '4111111111114321', total_due: 9800, minimum_due: 490, due_date: '2026-12-20' }
      })) });
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  cfg = { apiKey: 'fake', apiBase: 'http://127.0.0.1:' + (srv.address() as AddressInfo).port };
});
after(() => srv.close());
beforeEach(() => { calls = []; emailIsReceipt = false; });

const pdf = (name: string): FileInput => ({ name, contentType: 'application/pdf', data: Buffer.from('%PDF-1.4 ' + name) });
const files = () => [pdf('INV-77.pdf'), pdf('HDFC statement Nov.pdf'), { name: 'logo.png', data: Buffer.from('png') }, { name: 'notes.docx', data: Buffer.from('x') }];
const opts = (o: Partial<ReadDocumentsOptions>): ReadDocumentsOptions => ({
  files: files(), documentTypes: ['bank_statement'], categories: ['Software and SaaS', 'Other'], billingTypes: ['Subscription', 'One-time'], ...o
});

test('an email with an invoice and a statement, asked for statements: only the statement is read', async () => {
  const out = await readDocuments(cfg, opts({}));
  assert.deepEqual(calls.map((c) => c.stage), ['classify', 'extract']);
  assert.deepEqual(fileNames(calls[0].body), ['INV-77.pdf', 'HDFC statement Nov.pdf', 'logo.png']);   // every readable file is classified
  assert.deepEqual(fileNames(calls[1].body), ['HDFC statement Nov.pdf']);                             // only the statement is sent again
  assert.deepEqual(calls[1].body.generationConfig.responseSchema.properties.documents.items.properties.document_type.enum, ['bank_statement']);
  const ex = calls[1].body.generationConfig.responseSchema.properties.documents.items.properties;
  assert.ok(ex.bank_statement && !ex.bill && !ex.card_statement && !ex.bank_statement.properties.transactions);

  assert.equal(out.model, 'gemini-3-flash');
  assert.deepEqual(out.files_read, ['INV-77.pdf', 'HDFC statement Nov.pdf', 'logo.png']);
  assert.deepEqual(out.skipped, [
    { name: 'notes.docx', reason: 'unsupported_type' },
    { name: 'INV-77.pdf', reason: 'type_not_requested', document_type: 'invoice' },
    { name: 'logo.png', reason: 'type_not_requested', document_type: 'other' }
  ]);
  assert.equal(out.documents.length, 1);
  const d = out.documents[0];
  assert.equal(d.source, 'file'); assert.equal(d.source_name, 'HDFC statement Nov.pdf'); assert.equal(d.document_type, 'bank_statement');
  assert.equal(d.confidence, 1);                                         // clamped
  assert.equal(d.data!.issuer, 'HDFC Bank'); assert.equal(d.data!.currency, 'INR');
  assert.equal(d.data!.notes, 'Card ****1234 was used');                 // long numbers in text are masked
  assert.equal(d.data!.bill, null); assert.equal(d.data!.card_statement, null);
  assert.deepEqual(d.data!.bank_statement, {
    account_holder: 'Acme Pvt Ltd', account_last4: '5678', period_start: '2026-11-01', period_end: '2026-11-30',
    opening_balance: -500, closing_balance: 152340.5, total_credits: 200000, total_debits: 47159.5, transactions: []
  });
});

test('include_transactions lists statement lines, with account numbers masked', async () => {
  const out = await readDocuments(cfg, opts({ includeTransactions: true, documentTypes: ['bank_statement', 'credit_card_statement'], files: [pdf('statement.pdf'), pdf('card-dec.pdf')] }));
  const ex = calls[1].body.generationConfig.responseSchema.properties.documents.items.properties;
  assert.ok(ex.bank_statement.properties.transactions && ex.card_statement.properties.transactions);
  const bank = out.documents.find((d) => d.document_type === 'bank_statement')!;
  assert.deepEqual(bank.data!.bank_statement!.transactions, [{ date: '2026-11-02', description: 'NEFT to ****6789 Zoom', amount: -14160, balance: 185840 }]);
  const card = out.documents.find((d) => d.document_type === 'credit_card_statement')!;
  assert.equal(card.data!.card_statement!.card_last4, '4321');
  assert.equal(card.data!.card_statement!.total_due, 9800);
  assert.equal(card.data!.bank_statement, null);
});

test('classify mode answers with one call and no data', async () => {
  const out = await readDocuments(cfg, opts({ mode: 'classify', documentTypes: ['invoice', 'bank_statement'] }));
  assert.deepEqual(calls.map((c) => c.stage), ['classify']);
  assert.deepEqual(out.documents.map((d) => [d.source_name, d.document_type, d.data]), [['INV-77.pdf', 'invoice', null], ['HDFC statement Nov.pdf', 'bank_statement', null]]);
});

test('nothing of the asked type: no second call; nothing readable: no call at all', async () => {
  const out = await readDocuments(cfg, opts({ documentTypes: ['payslip'] }));
  assert.deepEqual(calls.map((c) => c.stage), ['classify']);
  assert.deepEqual(out.documents, []);
  assert.equal(out.skipped.filter((s) => s.reason === 'type_not_requested').length, 3);

  calls = [];
  const none = await readDocuments(cfg, opts({ files: [{ name: 'a.docx', data: Buffer.from('x') }] }));
  assert.equal(calls.length, 0);
  assert.deepEqual(none.skipped, [{ name: 'a.docx', reason: 'unsupported_type' }]);
});

test('the email text can itself be a document; invoices get bill fields checked against the lists', async () => {
  emailIsReceipt = true;
  const out = await readDocuments(cfg, opts({
    email: { from: 'billing@zoom.example', to: 'accounts@acme.example', subject: 'Payment received', date: null, text: 'We received ₹14,160.' },
    documentTypes: ['receipt', 'invoice']
  }));
  assert.deepEqual(out.documents.map((d) => [d.source, d.document_type]), [['email', 'receipt'], ['file', 'invoice']]);
  const bill = out.documents[1].data!.bill!;
  assert.equal(bill.amount, 14160.46);
  assert.equal(bill.category, 'Other');            // not in the list: falls back
  assert.equal(bill.billing_type, 'Subscription');
  assert.equal(out.documents[1].data!.bank_statement, null);
  assert.match(calls[1].body.contents[0].parts[0].text, /- email: receipt\n- INV-77\.pdf: invoice/);
});

test('classification is cleaned: one entry per file, unknown names dropped, missing files become "other"', () => {
  const out = normalizeClassification([
    { source: 'A.PDF', document_type: 'invoice', confidence: 2, reason: 'x' },
    { source: 'a.pdf', document_type: 'receipt', confidence: 1 },      // a second answer for the same file
    { source: 'zzz.pdf', document_type: 'invoice', confidence: 1 },    // not sent
    { source: 'email', document_type: 'made_up', confidence: 0.5 }
  ], ['a.pdf', 'b.pdf']);
  assert.deepEqual(out, [
    { source: 'email', source_name: 'email', document_type: 'other', confidence: 0.5, reason: '' },
    { source: 'file', source_name: 'a.pdf', document_type: 'invoice', confidence: 1, reason: 'x' },
    { source: 'file', source_name: 'b.pdf', document_type: 'other', confidence: 0, reason: 'not classified' }
  ]);
});

test('only the field group of the type is kept, and account numbers never leave in full', () => {
  const x = { issuer: 'Acme', bill: { amount: 10 }, bank_statement: { account_number: '12' }, card_statement: { card_number: '1234 5678 9012 3456' } };
  const card = normalizeDocument(x, { type: 'credit_card_statement', categories: ['Other'], billingTypes: ['One-time'] });
  assert.equal(card.bill, null); assert.equal(card.bank_statement, null);
  assert.equal(card.card_statement!.card_last4, '3456');
  const bank = normalizeDocument(x, { type: 'bank_statement', categories: ['Other'], billingTypes: ['One-time'] });
  assert.equal(bank.bank_statement!.account_last4, '');      // fewer than 4 digits: nothing
  const po = normalizeDocument(x, { type: 'purchase_order', categories: ['Other'], billingTypes: ['One-time'] });
  assert.deepEqual([po.bill, po.bank_statement, po.card_statement], [null, null, null]);
  assert.equal(po.issuer, 'Acme');
});
