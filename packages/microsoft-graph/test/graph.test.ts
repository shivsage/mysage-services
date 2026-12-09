// The Graph client against a fake Microsoft (login + Graph on one local server).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MicrosoftGraph, mayBeBill, shareId, NotConnectedError, type TokenRecord } from '@mysage/microsoft-graph';

let srv: http.Server, base = '';
const calls: string[] = [];
let refreshCount = 0;
const folders: Record<string, { id: string; name: string; webUrl: string; folder: {} }> = {};

before(async () => {
  srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x'); const body = Buffer.concat(chunks);
      calls.push(req.method + ' ' + url.pathname);
      const json = (code: number, b: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
      if (url.pathname.endsWith('/oauth2/v2.0/token')) {
        const f = new URLSearchParams(body.toString());
        if (f.get('grant_type') === 'authorization_code') return json(200, { access_token: 'AT1', refresh_token: 'RT1', expires_in: 3600, scope: 'Mail.Read https://graph.microsoft.com/Files.ReadWrite.All User.Read' });
        refreshCount++;
        return json(200, { access_token: f.get('scope')?.includes('Files') ? 'ATF' : 'ATM', refresh_token: 'RT2', expires_in: 3600 });
      }
      if (url.pathname === '/g/me') return json(200, { mail: 'finance@corp.example', displayName: 'Finance' });
      if (url.pathname === '/g/me/mailFolders/inbox/messages') return json(200, { value: [
        { id: 'M1', internetMessageId: '<a@x>', receivedDateTime: '2026-11-02T10:00:00Z', subject: 'Your invoice', from: { emailAddress: { address: 'billing@zoom.example' } }, hasAttachments: true },
        { id: 'M2', subject: 'PROJ-1 updated', from: { emailAddress: { address: 'jira@corp.atlassian.net' } }, hasAttachments: false },
        { id: 'M3', subject: 'Lunch?', from: { emailAddress: { address: 'colleague@corp.example' } }, bodyPreview: 'Want to eat?' }
      ] });
      if (url.pathname === '/g/me/messages/M1/$value') { res.end('Subject: Your invoice\r\n\r\nhello'); return; }
      if (url.pathname === '/g/me/messages/GONE/$value') return json(404, { error: { message: 'not found' } });
      if (url.pathname === '/g/me/drive/root') return json(200, { id: 'ROOT', parentReference: { driveId: 'D1' } });
      const child = /^\/g\/drives\/D1\/items\/([^/]+):\/([^/]+)$/.exec(decodeURIComponent(url.pathname));
      if (child && req.method === 'GET') { const f = folders[child[1] + '/' + child[2]]; return f ? json(200, f) : json(404, { error: { message: 'nope' } }); }
      const mk = /^\/g\/drives\/D1\/items\/([^/]+)\/children$/.exec(url.pathname);
      if (mk && req.method === 'POST') { const b = JSON.parse(body.toString()); const f = { id: 'F_' + b.name.replace(/\W/g, ''), name: b.name, webUrl: 'https://sp/' + b.name, folder: {} }; folders[mk[1] + '/' + b.name] = f; return json(201, f); }
      if (mk && req.method === 'GET') return json(200, { value: [{ id: 'I1', name: 'a.pdf', size: 3, webUrl: 'https://sp/a.pdf', file: {}, createdDateTime: '2026-11-01' }, { id: 'X', name: 'sub', folder: {} }] });
      const put = /^\/g\/drives\/D1\/items\/([^/]+):\/([^/]+):\/content$/.exec(decodeURIComponent(url.pathname));
      if (put && req.method === 'PUT') return json(201, { id: 'NEW', name: put[2], size: body.length, webUrl: 'https://sp/' + put[2], createdDateTime: '2026-11-05' });
      json(404, { error: { message: 'unhandled ' + url.pathname } });
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + (srv.address() as AddressInfo).port;
});
after(() => srv.close());

function client() {
  let saved: TokenRecord | null = null;
  const store = { get: async () => saved, set: async (t: TokenRecord | null) => { saved = t; } };
  const g = new MicrosoftGraph({ tenantId: 'organizations', clientId: 'cid', clientSecret: 'sec', redirectUri: 'http://cb', loginBase: base + '/login', graphBase: base + '/g' }, store);
  return { g, saved: () => saved };
}

test('sign-in URL, finishing sign-in and status', async () => {
  const { g, saved } = client();
  const u = new URL(g.authUrl({ state: 'st', files: true, loginHint: 'f@corp.example' }));
  assert.equal(u.searchParams.get('scope'), 'offline_access User.Read Mail.Read Files.ReadWrite.All');
  assert.equal(u.searchParams.get('state'), 'st');
  await assert.rejects(g.listMessages({ since: '2026-11-01' }), NotConnectedError);
  const r = await g.finishSignIn('CODE', { files: true });
  assert.deepEqual(r, { account: 'finance@corp.example', files: true });
  assert.equal(saved()!.refresh_token, 'RT1');
  assert.deepEqual(await g.status(), { connected: true, account: 'finance@corp.example', files_connected: true, problem: '' });
});

test('lists likely bills only, downloads MIME, handles a deleted email', async () => {
  const { g } = client();
  await g.finishSignIn('CODE', { files: true });
  const out = await g.listMessages({ since: '2026-11-01' });
  assert.deepEqual(out.messages.map((m) => m.id), ['M1']);
  assert.equal(out.skipped_not_bills, 2);
  assert.match(out.messages[0].key, /^ms:[0-9a-f]{20}$/);
  assert.equal((await g.listMessages({ since: '2026-11-01', onlyBills: false })).messages.length, 3);
  assert.match((await g.getMessageMime('M1'))!.toString(), /Your invoice/);
  assert.equal(await g.getMessageMime('GONE'), null);
});

test('uploads into OneDrive/<root>/<path>, making folders once, and lists files', async () => {
  const { g, saved } = client();
  await g.finishSignIn('CODE', { files: true });
  const f = await g.upload({ path: ['2026-11'], name: 'INV-1.pdf', contentType: 'application/pdf', data: Buffer.from('pdf') });
  assert.deepEqual({ id: f.id, drive: f.drive_id, folder: f.folder_link, size: f.size }, { id: 'NEW', drive: 'D1', folder: 'https://sp/2026-11', size: 3 });
  const made = calls.filter((c) => c.startsWith('POST') && c.endsWith('/children')).length;
  await g.upload({ path: ['2026-11'], name: 'INV-2.pdf', data: Buffer.from('x') });
  assert.equal(calls.filter((c) => c.startsWith('POST') && c.endsWith('/children')).length, made); // cached
  const l = await g.list({ path: ['2026-11'] });
  assert.deepEqual(l.files.map((x) => x.name), ['a.pdf']);
  assert.equal(saved()!.refresh_token, 'RT2'); // rotated refresh token was kept
  assert.ok(refreshCount >= 1);
});

test('bill filter and SharePoint share ids', () => {
  assert.equal(mayBeBill({ subject: 'Payment received ₹500', from: { emailAddress: { address: 'x@y.z' } } }), true);
  assert.equal(mayBeBill({ subject: 'Invoice', hasAttachments: true, from: { emailAddress: { address: 'notifications@github.com' } } }), false);
  assert.equal(shareId('https://corp.sharepoint.com/sites/F/Shared Documents/Forms/AllItems.aspx?id=/sites/F/Shared Documents/Inv'),
    shareId('https://corp.sharepoint.com/sites/F/Shared Documents/Inv'));
  assert.throws(() => shareId('not a link'));
});
