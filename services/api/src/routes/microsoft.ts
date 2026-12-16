// Microsoft 365 mailbox and SharePoint / OneDrive files:
//   GET  /v1/mailboxes, GET /v1/mailboxes/microsoft, POST /v1/mailboxes/microsoft/connect,
//   GET  /v1/mailboxes/microsoft/messages, GET /v1/mailboxes/microsoft/messages/{id}
//   POST /v1/files, GET /v1/files, GET /v1/files/{drive_id}/{id}/content
// plus the browser callback GET /oauth/microsoft/callback (no API key: it is checked by its state).
import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ConnectMailboxRequest, ListMessagesQuery, UploadFileRequest, ListFilesQuery } from '@mysage/contracts';
import { parseMessage } from '@mysage/mime';
import { GraphError, NotConnectedError } from '@mysage/microsoft-graph';
import { esc } from '@mysage/notify';
import { ApiError, FILE_JSON_LIMIT, fromBase64, route, type Route } from '../http.ts';
import { toParsedEmail } from './documents.ts';
import type { Services } from '../services.ts';

interface OAuthState { id: string; tenant_id: string; files: boolean; mailbox?: string; return_url?: string; expires: number }
const STATE_MINUTES = 15;
const MAX_MIME = 40 * 1024 * 1024;

/** Graph errors in the API's error shape. */
async function g<T>(p: Promise<T>): Promise<T> {
  try { return await p; }
  catch (e) {
    if (e instanceof NotConnectedError) throw new ApiError('not_configured', e.message);
    if (e instanceof GraphError) {
      if (e.status === 404) throw new ApiError('not_found', e.message);
      if (e.status === 400) throw new ApiError('validation_failed', e.message);
      if (e.status === 429) throw new ApiError('rate_limited', e.message);
      throw new ApiError('upstream_error', e.message);
    }
    throw e;
  }
}

export function microsoftRoutes(s: Services): Route[] {
  return [
    route('GET', '/v1/mailboxes', async ({ tenant }) => ({ status: 200, body: { mailboxes: await s.mailboxes(tenant) } })),
    route('GET', '/v1/mailboxes/microsoft', async ({ tenant }) => {
      if (!tenant.microsoft) return { status: 200, body: { configured: false, connected: false, account: '', files_connected: false, problem: 'Microsoft 365 is not set up for this tenant' } };
      return { status: 200, body: { configured: true, ...(await s.graph(tenant).status()) } };
    }),
    route('POST', '/v1/mailboxes/microsoft/connect', async ({ json, tenant }) => {
      const r = await json(ConnectMailboxRequest);
      const graph = r.mailbox ? await s.graphFor(tenant, r.mailbox) : s.graph(tenant);
      const state = crypto.randomBytes(24).toString('base64url');
      await s.store.put<OAuthState>('oauth_states', state, { id: state, tenant_id: tenant.id, files: r.files, ...(r.mailbox ? { mailbox: r.mailbox } : {}), ...(r.return_url ? { return_url: r.return_url } : {}), expires: Date.now() + STATE_MINUTES * 60_000 });
      const st = await graph.status();
      return { status: 200, body: { auth_url: graph.authUrl({ state, files: r.files, loginHint: r.mailbox || st.account || undefined }) } };
    }),
    route('GET', '/v1/mailboxes/microsoft/messages', async ({ query, tenant }) => {
      const q = query(ListMessagesQuery);
      return { status: 200, body: await g(s.graph(tenant).listMessages({ since: q.since, max: q.max, onlyBills: q.only_bills })) };
    }),
    route('GET', '/v1/mailboxes/microsoft/messages/{id}', async ({ params, tenant, url }) => {
      const raw = await g(s.graph(tenant).getMessageMime(params.id, MAX_MIME));
      if (!raw) throw new ApiError('not_found', 'This email is no longer in the mailbox, or it is larger than 40 MB');
      return { status: 200, body: toParsedEmail(parseMessage(raw), url.searchParams.get('include_attachment_content') !== 'false') };
    }),

    route('POST', '/v1/files', async ({ json, tenant }) => {
      const r = await json(UploadFileRequest, FILE_JSON_LIMIT);
      const data = fromBase64(r.file.content_base64, 'file.content_base64');
      const out = await g(s.graph(tenant).upload({ folderLink: r.folder_link, path: r.path, name: r.file.name.replace(/[\\/:*?"<>|]/g, '_'), contentType: r.file.content_type, data }));
      return { status: 201, body: out };
    }),
    route('GET', '/v1/files', async ({ query, tenant }) => {
      const q = query(ListFilesQuery);
      const path = q.path.split('/').map((x) => x.trim()).filter(Boolean);
      if (path.some((x) => /[\\:*?"<>|]/.test(x) || x === '..' || x === '.')) throw new ApiError('validation_failed', 'path has characters that are not allowed in folder names');
      return { status: 200, body: await g(s.graph(tenant).list({ folderLink: q.folder_link, path })) };
    }),
    route('GET', '/v1/files/{drive_id}/{id}/content', async ({ params, tenant, res }) => {
      const b = await g(s.graph(tenant).download(params.drive_id, params.id));
      if (!b) throw new ApiError('not_found', 'The file is no longer there');
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': b.length, 'cache-control': 'no-store' });
      res.end(b);
    })
  ];
}

/** GET /oauth/microsoft/callback: where Microsoft sends the browser after sign-in. */
export async function microsoftCallback(s: Services, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const page = (code: number, title: string, msg: string) => {
    res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end('<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc(title) +
      '</title></head><body style="font-family:Arial,sans-serif;max-width:480px;margin:60px auto;padding:0 16px;color:#0f172a"><h1 style="font-size:22px">' + esc(title) + '</h1><p style="color:#475569">' + esc(msg) + '</p></body></html>');
  };
  const stateId = url.searchParams.get('state') || '';
  const st = /^[A-Za-z0-9_-]{20,64}$/.test(stateId) ? await s.store.get<OAuthState>('oauth_states', stateId) : null;
  if (st) await s.store.delete('oauth_states', stateId); // one use only
  if (!st || Date.now() > st.expires) return page(400, 'This sign-in link has expired', 'Start the connection again from the app.');
  const done = (ok: boolean, detail: string) => {
    if (st.return_url) {
      const u = new URL(st.return_url); u.searchParams.set('microsoft', ok ? 'connected' : 'error'); if (!ok) u.searchParams.set('message', detail);
      res.writeHead(303, { location: u.toString() }); res.end(); return;
    }
    page(ok ? 200 : 400, ok ? 'Microsoft 365 connected' : 'Microsoft 365 was not connected', detail);
  };
  const err = url.searchParams.get('error');
  if (err) return done(false, url.searchParams.get('error_description')?.split(/\r?\n/)[0] || err);
  const code = url.searchParams.get('code');
  if (!code) return done(false, 'Microsoft did not send a sign-in code.');
  const t = s.tenants.get(st.tenant_id);
  if (!t) return done(false, 'Unknown tenant.');
  try {
    const r = await (st.mailbox ? await s.graphFor(t, st.mailbox) : s.graph(t)).finishSignIn(code, { files: st.files, expectAccount: st.mailbox });
    done(true, 'Connected as ' + r.account + (st.files ? (r.files ? ', with SharePoint / OneDrive.' : '. Files access was not approved.') : '.') + ' You can close this page.');
  } catch (e: any) { done(false, e.message); }
}
