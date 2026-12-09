import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMessage, documentAttachments, decodeWords, htmlToText } from '@mysage/mime';
import { buildMessage } from '@mysage/smtp';

test('reads back what the SMTP package writes: headers, text, attachments', () => {
  const pdf = Buffer.from('%PDF-1.4 fake invoice');
  const { raw } = buildMessage({
    from: { email: 'billing@vendor.example', name: 'Vendor Billing' },
    to: [{ email: 'accounts@company.example', name: 'Accounts' }],
    subject: 'Invoice ₹14,160 for November',
    text: 'Your invoice is attached.\nTotal: ₹14,160',
    html: '<p>Your invoice is <b>attached</b>.</p>',
    attachments: [{ filename: 'INV-001.pdf', contentType: 'application/pdf', content: pdf }]
  });
  const m = parseMessage(raw);
  assert.match(m.from, /billing@vendor\.example/);
  assert.equal(m.subject, 'Invoice ₹14,160 for November');
  assert.match(m.text, /Total: ₹14,160/);
  assert.equal(m.attachments.length, 1);
  assert.equal(m.attachments[0].filename, 'INV-001.pdf');
  assert.deepEqual(m.attachments[0].data, pdf);
});

test('decodes encoded header words', () => {
  assert.equal(decodeWords('=?UTF-8?B?' + Buffer.from('Rechnung für Sie').toString('base64') + '?='), 'Rechnung für Sie');
});

test('turns HTML into readable text', () => {
  const t = htmlToText('<style>p{}</style><p>Amount&nbsp;due:</p><table><tr><td>₹500</td></tr></table>');
  assert.match(t, /Amount\s+due:/);
  assert.match(t, /₹500/);
  assert.doesNotMatch(t, /p\{\}/);
});

test('documentAttachments drops inline pictures, keeps inline PDFs and adds extensions', () => {
  const out = documentAttachments([
    { filename: 'logo.png', contentType: 'image/png', data: Buffer.alloc(1), inline: true },
    { filename: 'bill', contentType: 'application/pdf', data: Buffer.alloc(1), inline: true },
    { filename: '', contentType: 'image/jpeg', data: Buffer.alloc(1), inline: false }
  ]);
  assert.deepEqual(out.map((a) => a.filename), ['bill.pdf', 'attachment-3.jpg']);
});
