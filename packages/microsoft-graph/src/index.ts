// Microsoft 365 through Microsoft Graph. From SaaS-Recon outlook.js, turned into a class so one process can serve many
// tenants: the sign-in token lives in a TokenStore you provide, and the sign-in state is handled by the caller.
// Delegated access only: Mail.Read for the signed-in person's own mail, and optionally Files.ReadWrite.All for
// SharePoint / OneDrive. One refresh token serves both, but each gets its own access token, so if Files.ReadWrite.All
// is not approved only file calls fail and mail keeps working.
import crypto from 'node:crypto';

export const MAIL_SCOPE = 'offline_access User.Read Mail.Read';
export const FILES_SCOPE = 'Files.ReadWrite.All';
const SCOPES = { mail: MAIL_SCOPE, files: 'offline_access ' + FILES_SCOPE } as const;
type Kind = keyof typeof SCOPES;

export interface MicrosoftConfig {
  tenantId: string;        // directory (tenant) id, or "organizations"
  clientId: string;
  clientSecret: string;
  redirectUri: string;     // must match the app registration
  loginBase?: string;      // default https://login.microsoftonline.com
  graphBase?: string;      // default https://graph.microsoft.com/v1.0
  rootFolder?: string;     // OneDrive folder used when no SharePoint folder link is given; default "mySage Invoices"
}
export interface TokenRecord {
  refresh_token: string;
  account: string;
  name: string;
  connected_at: string;
  files: boolean;
  files_error: string;
}
/** Where the long-lived sign-in is kept. Keep it secret: the refresh token reads the mailbox. */
export interface TokenStore {
  get(): Promise<TokenRecord | null>;
  set(t: TokenRecord | null): Promise<void>;
}
export interface MessageMeta {
  id: string;            // Graph immutable id
  key: string;           // short stable key
  message_id: string;    // Message-ID header
  received_at: string | null;
  subject: string;
  from: string;
  has_attachments: boolean;
}
export interface DriveFile { id: string; drive_id: string; name: string; size: number; link: string; folder_link: string; created_at?: string }

export class GraphError extends Error {
  status: number; code: string; codes: number[];
  constructor(message: string, status = 0, code = '', codes: number[] = []) {
    super(message); this.name = 'GraphError'; this.status = status; this.code = code; this.codes = codes;
  }
}
/** Thrown when the tenant must (re)connect in a browser. */
export class NotConnectedError extends GraphError {
  constructor(message: string) { super(message, 409, 'not_connected'); this.name = 'NotConnectedError'; }
}

// A work mailbox is mostly not bills (Jira and GitHub mail), so only emails that could be a bill are worth reading:
// ones with a file attached, or a bill word in the subject or first lines. Jira and GitHub notifications are skipped.
const NOT_BILLS = /^(notifications@github\.com|(jira|confluence)@[a-z0-9-]+\.atlassian\.net)$/i;
const BILL_WORDS = /invoice|\bbill(s|ed|ing)?\b|receipt|payment|\bpaid\b|subscription|renew|statement|\btax\b|\bgst\b|amount due|charged|order (no|number|#)|purchase|₹|\brs\.? ?\d|\binr\b|\busd\b|\$ ?\d/i;
export function mayBeBill(x: { from?: { emailAddress?: { address?: string } }; hasAttachments?: boolean; subject?: string; bodyPreview?: string }): boolean {
  const from = String(x.from?.emailAddress?.address || '').trim();
  return !NOT_BILLS.test(from) && (!!x.hasAttachments || BILL_WORDS.test((x.subject || '') + ' ' + (x.bodyPreview || '')));
}

const DOCUMENT_WORDS = /credit note|refund|payslip|pay ?stub|salary|contract|agreement|quotation|proposal|certificate|\btds\b|form.?16|purchase order/i;
/** Like mayBeBill, for any document type: a file attached, or a bill or document word in the subject or first lines. */
export function mayHaveDocuments(x: Parameters<typeof mayBeBill>[0]): boolean {
  const from = String(x.from?.emailAddress?.address || '').trim();
  return mayBeBill(x) || (!NOT_BILLS.test(from) && DOCUMENT_WORDS.test((x.subject || '') + ' ' + (x.bodyPreview || '')));
}
/** Whether an address is one of `senders`: full addresses, or "@domain" (which includes its subdomains). Empty = everyone. */
export function fromSenders(address: string, senders: string[]): boolean {
  if (!senders.length) return true;
  const a = address.trim().toLowerCase(), domain = a.slice(a.lastIndexOf('@') + 1);
  return senders.some((x) => { const w = x.trim().toLowerCase(); return w.startsWith('@') ? domain === w.slice(1) || domain.endsWith('.' + w.slice(1)) : a === w; });
}

/**
 * A SharePoint folder link — a "Copy link" sharing link, the folder's address, or the browser address of the folder view
 * (…/AllItems.aspx?id=/sites/Finance/Shared Documents/Invoices) — as a Graph shares id.
 */
export function shareId(link: string): string {
  let u = String(link).trim();
  let x: URL;
  try { x = new URL(u); } catch { throw new GraphError('The folder link is not a link: ' + u, 400, 'bad_link'); }
  const id = x.searchParams.get('id');
  if (id && /\/Forms\/[^/]+\.aspx$/i.test(x.pathname)) u = x.origin + id;
  return 'u!' + Buffer.from(u.replace(/\/+$/, ''), 'utf8').toString('base64').replace(/=+$/, '').replace(/\//g, '_').replace(/\+/g, '-');
}

const idKey = (graphId: string) => crypto.createHash('sha1').update(graphId).digest('hex').slice(0, 20);
const itemPath = (driveId: string, id: string) => '/drives/' + encodeURIComponent(driveId) + '/items/' + encodeURIComponent(id);
const until = (b: any) => Date.now() + (Number(b.expires_in) - 60) * 1000;

interface GraphOpts { raw?: boolean; maxBytes?: number; kind?: Kind; method?: string; body?: unknown; type?: string; missing?: unknown }

export class MicrosoftGraph {
  private cfg: Required<MicrosoftConfig>;
  private tokens: TokenStore;
  private cached: Partial<Record<Kind, { token: string; until: number }>> = {};
  private folders = new Map<string, { driveId: string; id: string; link: string }>();

  constructor(cfg: MicrosoftConfig, tokens: TokenStore) {
    this.cfg = {
      ...cfg,
      loginBase: (cfg.loginBase || 'https://login.microsoftonline.com').replace(/\/+$/, ''),
      graphBase: (cfg.graphBase || 'https://graph.microsoft.com/v1.0').replace(/\/+$/, ''),
      rootFolder: cfg.rootFolder || 'mySage Invoices'
    };
    this.tokens = tokens;
  }

  // ---------- sign-in ----------
  /** The Microsoft sign-in address. `state` is yours: keep it and check it when the browser comes back. */
  authUrl(o: { state: string; files?: boolean; loginHint?: string }): string {
    const q: Record<string, string> = {
      client_id: this.cfg.clientId, response_type: 'code', redirect_uri: this.cfg.redirectUri, response_mode: 'query',
      scope: o.files ? MAIL_SCOPE + ' ' + FILES_SCOPE : MAIL_SCOPE, state: o.state, prompt: 'select_account'
    };
    if (o.loginHint) q.login_hint = o.loginHint;
    return this.cfg.loginBase + '/' + encodeURIComponent(this.cfg.tenantId) + '/oauth2/v2.0/authorize?' + new URLSearchParams(q);
  }

  private async tokenCall(params: Record<string, string>): Promise<any> {
    let r: Response;
    try {
      r = await fetch(this.cfg.loginBase + '/' + encodeURIComponent(this.cfg.tenantId) + '/oauth2/v2.0/token', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret, scope: MAIL_SCOPE, ...params }),
        signal: AbortSignal.timeout(20000)
      });
    } catch (e: any) { throw new GraphError('Could not reach Microsoft: ' + e.message, 502, 'unreachable'); }
    const b: any = await r.json().catch(() => ({}));
    if (!r.ok) {
      const why = String(b.error_description || 'HTTP ' + r.status).split(/\r?\n/)[0].replace(/ Trace ID:.*$/, '');
      throw new GraphError('Microsoft sign-in failed: ' + why, r.status, b.error || '', b.error_codes || []);
    }
    return b;
  }

  /**
   * Finishes the sign-in with the `code` Microsoft sent back. `files` = what was asked for in authUrl.
   * With `expectAccount`, signing in as anyone else is refused and nothing is saved.
   */
  async finishSignIn(code: string, o: { files?: boolean; expectAccount?: string } = {}): Promise<{ account: string; files: boolean }> {
    const wantFiles = !!o.files;
    const b = await this.tokenCall({ code, redirect_uri: this.cfg.redirectUri, grant_type: 'authorization_code', scope: wantFiles ? MAIL_SCOPE + ' ' + FILES_SCOPE : MAIL_SCOPE });
    if (!b.refresh_token) throw new GraphError("Microsoft did not return a long-term token. Check that offline_access is in the app's API permissions.", 400, 'no_refresh_token');
    const granted = String(b.scope || '').split(/\s+/).map((x) => x.replace(/^https:\/\/graph\.microsoft\.com\//i, '').toLowerCase());
    const files = granted.includes(FILES_SCOPE.toLowerCase());
    this.cached = { mail: { token: b.access_token, until: until(b) } };
    this.folders.clear();
    const me = await this.graph('/me?$select=mail,userPrincipalName,displayName');
    let account = me.mail || me.userPrincipalName || '';
    if (o.expectAccount) {
      const want = o.expectAccount.toLowerCase();
      if (![me.mail, me.userPrincipalName].some((x) => String(x || '').toLowerCase() === want)) {
        this.cached = {}; // this token belongs to someone else
        throw new GraphError('You signed in as ' + account + ', not ' + o.expectAccount + '. Connect again with the right account.', 400, 'wrong_account');
      }
      account = o.expectAccount;
    }
    const old = await this.tokens.get();
    await this.tokens.set({
      refresh_token: b.refresh_token, account, name: me.displayName || '', connected_at: new Date().toISOString(),
      files: files || (!wantFiles && old?.files === true && old.account === account), // signing in for mail again keeps files
      files_error: ''
    });
    return { account, files };
  }

  async status(): Promise<{ connected: boolean; account: string; files_connected: boolean; problem: string }> {
    const t = await this.tokens.get();
    return { connected: !!t?.refresh_token, account: t?.account || '', files_connected: !!(t?.refresh_token && t.files), problem: t?.files_error || '' };
  }

  async disconnect(): Promise<void> { this.cached = {}; this.folders.clear(); await this.tokens.set(null); }

  private async accessToken(kind: Kind): Promise<string> {
    const c = this.cached[kind];
    if (c && Date.now() < c.until) return c.token;
    const t = await this.tokens.get();
    if (!t?.refresh_token) throw new NotConnectedError('Microsoft 365 is not connected. Connect it first.');
    if (kind === 'files' && !t.files) throw new NotConnectedError('SharePoint / OneDrive is not connected. Connect again with files access.');
    try {
      const b = await this.tokenCall({ refresh_token: t.refresh_token, grant_type: 'refresh_token', scope: SCOPES[kind] });
      if (b.refresh_token && b.refresh_token !== t.refresh_token) { // Microsoft rotates refresh tokens
        const now = await this.tokens.get();
        if (now) await this.tokens.set({ ...now, refresh_token: b.refresh_token });
      }
      this.cached[kind] = { token: b.access_token, until: until(b) };
      return b.access_token;
    } catch (e: any) {
      const consent = (e.codes || []).includes(65001) || e.code === 'consent_required' || e.code === 'interaction_required';
      if (kind === 'files' && (consent || e.code === 'invalid_scope')) { // keep the mail sign-in; only files are off
        const now = await this.tokens.get();
        if (now) await this.tokens.set({ ...now, files: false, files_error: 'Microsoft has not approved Files.ReadWrite.All for this app' });
        throw new NotConnectedError('SharePoint access is not approved (Files.ReadWrite.All). Connect again with files access, or ask IT to grant admin consent.');
      }
      if (e.code === 'invalid_grant' && !consent) {
        await this.tokens.set(null);
        throw new NotConnectedError('Microsoft 365 access was removed or has expired. Connect again.');
      }
      throw e;
    }
  }

  /** One Graph call. raw = body as a Buffer (null if larger than maxBytes, undefined on 404). */
  async graph(pathOrUrl: string, o: GraphOpts = {}): Promise<any> {
    const kind = o.kind || 'mail', method = o.method || 'GET';
    const headers: Record<string, string> = { authorization: 'Bearer ' + await this.accessToken(kind) };
    if (kind === 'mail') headers.prefer = 'IdType="ImmutableId"'; // immutable ids survive moving an email between folders
    if (o.body !== undefined) headers['content-type'] = o.type || 'application/json';
    const url = pathOrUrl.startsWith(this.cfg.graphBase + '/') ? pathOrUrl : this.cfg.graphBase + pathOrUrl;
    let r: Response;
    try {
      r = await fetch(url, {
        method, headers, signal: AbortSignal.timeout(kind === 'files' ? 120000 : 60000),
        body: o.body === undefined ? undefined : Buffer.isBuffer(o.body) ? new Uint8Array(o.body) : JSON.stringify(o.body)
      });
    } catch (e: any) { throw new GraphError('Could not reach Microsoft Graph: ' + e.message, 502, 'unreachable'); }
    if (o.raw && r.ok) {
      if (o.maxBytes && Number(r.headers.get('content-length')) > o.maxBytes) { r.body?.cancel().catch(() => {}); return null; }
      const buf = Buffer.from(await r.arrayBuffer());
      return o.maxBytes && buf.length > o.maxBytes ? null : buf;
    }
    const b: any = await r.json().catch(() => ({}));
    if (r.status === 404 && o.raw) return undefined;
    if (r.status === 404 && o.missing !== undefined) return o.missing;
    if (!r.ok) {
      const msg = b?.error?.message || 'HTTP ' + r.status;
      if (kind === 'files') throw new GraphError(r.status === 403 || r.status === 401
        ? 'SharePoint refused access (' + msg + '). Check that you can edit the folder, and that Files.ReadWrite.All is approved.'
        : 'SharePoint error ' + r.status + ': ' + msg, r.status, b?.error?.code || '');
      throw new GraphError(r.status === 403
        ? 'Microsoft 365 refused access to the mailbox (' + msg + '). Check that Mail.Read is granted and connect again.'
        : 'Outlook error ' + r.status + ': ' + msg, r.status, b?.error?.code || '');
    }
    return b;
  }

  // ---------- mail ----------
  async testMailbox(): Promise<{ account: string; emails: number }> {
    const me = await this.graph('/me?$select=mail,userPrincipalName');
    const inbox = await this.graph('/me/mailFolders/inbox?$select=totalItemCount');
    return { account: me.mail || me.userPrincipalName || '', emails: Number(inbox.totalItemCount) || 0 };
  }

  /** Inbox emails received on or after `since` (YYYY-MM-DD), oldest first. onlyBills leaves out emails that can't be a bill. */
  async listMessages(o: { since: string; max?: number; onlyBills?: boolean }): Promise<{ messages: MessageMeta[]; skipped_not_bills: number }> {
    const r = await this.findMessages({ since: o.since, max: o.max, keep: o.onlyBills === false ? undefined : mayBeBill, stopAtMax: true });
    return { messages: r.messages, skipped_not_bills: r.filtered };
  }

  /**
   * Emails in one folder (default Inbox), oldest first, received from `since` to the end of `until` (YYYY-MM-DD, UTC).
   * `filtered` counts the ones `keep` left out; `truncated` = there are more than were looked at or returned
   * (with stopAtMax it does not look further once it has `max`, so `truncated` only says more pages exist).
   */
  async findMessages(o: { since: string; until?: string; folder?: string; max?: number; keep?: (x: any) => boolean; stopAtMax?: boolean }): Promise<{ messages: MessageMeta[]; filtered: number; truncated: boolean }> {
    const max = o.max ?? 50;
    const messages: MessageMeta[] = []; let filtered = 0, listed = 0;
    const end = o.until ? ' and receivedDateTime lt ' + new Date(Date.parse(o.until + 'T00:00:00Z') + 86400_000).toISOString().slice(0, 10) + 'T00:00:00Z' : '';
    let next: string | null = '/me/mailFolders/' + await this.mailFolder(o.folder) + '/messages?' + new URLSearchParams({
      $filter: 'receivedDateTime ge ' + o.since + 'T00:00:00Z' + end, $orderby: 'receivedDateTime asc',
      $select: 'id,internetMessageId,receivedDateTime,subject,from,hasAttachments,bodyPreview', $top: '100'
    });
    while (next && listed < 5000 && !(o.stopAtMax && messages.length >= max)) {
      const page = await this.graph(next);
      for (const x of page.value || []) {
        listed++;
        if (o.keep && !o.keep(x)) { filtered++; continue; }
        if (messages.length >= max) return { messages, filtered, truncated: true };
        messages.push({
          id: x.id, key: 'ms:' + idKey(x.id), message_id: String(x.internetMessageId || '').replace(/\s+/g, ''),
          received_at: x.receivedDateTime || null, subject: x.subject || '', from: x.from?.emailAddress?.address || '', has_attachments: !!x.hasAttachments
        });
      }
      next = page['@odata.nextLink'] || null;
    }
    return { messages, filtered, truncated: !!next };
  }

  /** The id of a mail folder given as a path, e.g. "Inbox/Statements". "Inbox" works whatever the mailbox's language. */
  private async mailFolder(path = 'Inbox'): Promise<string> {
    const names = path.split('/').map((x) => x.trim()).filter(Boolean);
    let id = '';
    if (!names.length || /^inbox$/i.test(names[0])) { id = 'inbox'; names.shift(); }
    for (const name of names) {
      const r = await this.graph('/me/mailFolders' + (id ? '/' + encodeURIComponent(id) + '/childFolders' : '') + '?' +
        new URLSearchParams({ $filter: "displayName eq '" + name.replace(/'/g, "''") + "'", $select: 'id,displayName' }));
      id = r.value?.[0]?.id || '';
      if (!id) throw new GraphError('The mail folder "' + path + '" was not found.', 404, 'folder_not_found');
    }
    return encodeURIComponent(id);
  }

  /** One email as raw MIME; null if it is gone (or larger than maxBytes). */
  async getMessageMime(id: string, maxBytes?: number): Promise<Buffer | null> {
    const raw = await this.graph('/me/messages/' + encodeURIComponent(id) + '/$value', { raw: true, maxBytes });
    return raw || null;
  }

  // ---------- SharePoint / OneDrive ----------
  private async child(driveId: string, parentId: string, name: string) { // the sub-folder `name`, made if missing
    const get = () => this.graph(itemPath(driveId, parentId) + ':/' + encodeURIComponent(name) + '?$select=id,webUrl,folder', { kind: 'files', missing: null });
    let f = await get();
    if (!f) {
      try { f = await this.graph(itemPath(driveId, parentId) + '/children', { kind: 'files', method: 'POST', body: { name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' } }); }
      catch (e: any) { if (e.status !== 409) throw e; f = await get(); } // made at the same moment by another upload
    }
    if (!f || !f.folder) throw new GraphError('"' + name + '" is a file, not a folder.', 409, 'not_a_folder');
    return { driveId, id: f.id as string, link: (f.webUrl as string) || '' };
  }

  /** The folder <folderLink>/<path…>, or OneDrive/<rootFolder>/<path…> without a link. Folders are made if missing. */
  async folder(folderLink: string | undefined, path: string[]): Promise<{ driveId: string; id: string; link: string }> {
    const k = (folderLink || '') + '|' + path.join('/');
    const hit = this.folders.get(k); if (hit) return hit;
    let f: { driveId: string; id: string; link: string };
    if (folderLink) {
      const it = await this.graph('/shares/' + shareId(folderLink) + '/driveItem?$select=id,name,webUrl,folder,parentReference', { kind: 'files', missing: null });
      if (!it) throw new GraphError('The SharePoint folder was not found, or you cannot open it.', 404, 'folder_not_found');
      if (!it.folder) throw new GraphError('The folder link points to a file. Use the link to a folder.', 400, 'not_a_folder');
      f = { driveId: it.parentReference.driveId, id: it.id, link: it.webUrl || '' };
    } else {
      const root = await this.graph('/me/drive/root?$select=id,parentReference', { kind: 'files' });
      f = await this.child(root.parentReference.driveId, root.id, this.cfg.rootFolder);
    }
    for (const name of path) f = await this.child(f.driveId, f.id, name);
    this.folders.set(k, f);
    return f;
  }

  private async withFolder<T>(folderLink: string | undefined, path: string[], run: (f: { driveId: string; id: string; link: string }) => Promise<T>): Promise<T> {
    try { return await run(await this.folder(folderLink, path)); }
    catch (e: any) {
      if (e.status !== 404) throw e;
      this.folders.delete((folderLink || '') + '|' + path.join('/')); // deleted meanwhile: make it again
      return run(await this.folder(folderLink, path));
    }
  }

  /** Uploads a file (up to ~250 MB). A file with the same name gets a number added, so both are kept. */
  async upload(o: { folderLink?: string; path?: string[]; name: string; contentType?: string; data: Buffer }): Promise<DriveFile> {
    return this.withFolder(o.folderLink, o.path || [], async (f) => {
      const r = await this.graph(itemPath(f.driveId, f.id) + ':/' + encodeURIComponent(o.name) + ':/content?@microsoft.graph.conflictBehavior=rename',
        { kind: 'files', method: 'PUT', body: o.data, type: o.contentType || 'application/octet-stream' });
      return { id: r.id, drive_id: f.driveId, name: r.name || o.name, size: Number(r.size) || o.data.length, link: r.webUrl || '', folder_link: f.link, created_at: r.createdDateTime };
    });
  }

  /** The files in a folder, newest first. */
  async list(o: { folderLink?: string; path?: string[] }): Promise<{ folder_link: string; files: DriveFile[] }> {
    return this.withFolder(o.folderLink, o.path || [], async (f) => {
      const files: DriveFile[] = [];
      let next: string | null = itemPath(f.driveId, f.id) + '/children?$select=id,name,size,webUrl,file,createdDateTime&$top=200';
      while (next && files.length < 1000) {
        const p = await this.graph(next, { kind: 'files' });
        for (const x of p.value || []) if (x.file) files.push({ id: x.id, drive_id: f.driveId, name: x.name, size: x.size || 0, link: x.webUrl || '', folder_link: f.link, created_at: x.createdDateTime || '' });
        next = p['@odata.nextLink'] || null;
      }
      return { folder_link: f.link, files: files.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))) };
    });
  }

  /** One file's bytes, or null if it is gone. */
  async download(driveId: string, itemId: string): Promise<Buffer | null> {
    const b = await this.graph(itemPath(driveId, itemId) + '/content', { kind: 'files', raw: true });
    return b || null;
  }
}
