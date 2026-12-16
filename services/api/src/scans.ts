// Mailbox scans (POST /v1/documents/scan): find the emails, read each one's documents, keep the types asked for.
// Runs inside this process, one scan at a time per tenant. Progress is saved after every email, so after a restart a
// scan carries on where it stopped instead of reading (and paying for) the same emails again.
import crypto from 'node:crypto';
import type { z } from 'zod';
import type { DocumentScan, ScanSummary, ScannedEmail, ScanDocumentsRequest } from '@mysage/contracts';
import type { Store } from '@mysage/store';
import { parseMessage } from '@mysage/mime';
import { readDocuments, GeminiError } from '@mysage/doc-ai';
import { GraphError, NotConnectedError, fromSenders, mayHaveDocuments, type MicrosoftGraph } from '@mysage/microsoft-graph';
import { ApiError } from './http.ts';
import { geminiConfig, messageInput } from './routes/documents.ts';
import type { Tenant } from './tenants.ts';

type Request = z.output<typeof ScanDocumentsRequest>;
export interface ScanRecord extends Omit<DocumentScan, 'scan_id'> {
  id: string;
  tenant_id: string;
  request: Request;
  queue: ScannedEmail[] | null;   // emails to read, oldest first; null until the mailbox has been listed
}
export interface ScanDeps {
  store: Store;
  tenant: (id: string) => Tenant | undefined;
  mailbox: (t: Tenant, address: string) => Promise<MicrosoftGraph>;
  onFinished: (t: Tenant, r: ScanRecord) => void;
  log: (m: string) => void;
}

const C = 'document_scans';
const KEEP_DAYS = 7;
const MAX_ACTIVE = 5;               // queued or running, per tenant
const MAX_FAILURES_IN_A_ROW = 3;    // then something is wrong with the account, not the email
const MAX_MIME = 40 * 1024 * 1024;
const isActive = (r: ScanRecord) => r.status === 'queued' || r.status === 'running';

export function scanSummary(r: ScanRecord): ScanSummary {
  const { id, tenant_id, request, queue, documents, skipped, failed_emails, ...rest } = r;
  return { scan_id: id, ...rest };
}
export const publicScan = (r: ScanRecord): DocumentScan => ({ ...scanSummary(r), documents: r.documents, skipped: r.skipped, failed_emails: r.failed_emails });

export class ScanService {
  private d: ScanDeps;
  private working = new Set<string>();     // tenants with a scan running in this process
  private cancelled = new Set<string>();   // scans to drop: the worker must not save over the cancellation
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  constructor(d: ScanDeps) { this.d = d; }

  async create(t: Tenant, request: Request): Promise<ScanRecord> {
    geminiConfig(t);                                  // fails early with not_configured
    await this.d.mailbox(t, request.mailbox);         // likewise when the mailbox is not connected
    const today = new Date().toISOString().slice(0, 10);
    const until = request.until || today;
    if (until < request.since) throw new ApiError('validation_failed', 'since is in the future');
    const active = await this.d.store.list<ScanRecord>(C, (r) => r.tenant_id === t.id && isActive(r));
    if (active.length >= MAX_ACTIVE) throw new ApiError('rate_limited', 'At most ' + MAX_ACTIVE + ' scans can be waiting or running at once');
    const now = Date.now();
    const r: ScanRecord = {
      id: 'scan_' + crypto.randomBytes(16).toString('hex'), tenant_id: t.id, request, queue: null, status: 'queued',
      mailbox: request.mailbox, folder: request.folder, since: request.since, until, document_types: request.document_types, mode: request.mode,
      emails_found: 0, emails_scanned: 0, emails_failed: 0, emails_filtered: 0, documents_found: 0, truncated: false,
      created_at: new Date(now).toISOString(), finished_at: null, expires_at: new Date(now + KEEP_DAYS * 86400_000).toISOString(),
      documents: [], skipped: [], failed_emails: []
    };
    await this.d.store.put(C, r.id, r);
    this.kick(t.id);
    return r;
  }

  async get(t: Tenant, id: string): Promise<ScanRecord> {
    const r = await this.d.store.get<ScanRecord>(C, id);
    if (!r || r.tenant_id !== t.id || Date.parse(r.expires_at) <= Date.now()) throw new ApiError('not_found', 'No scan with this id (results are kept ' + KEEP_DAYS + ' days)');
    return r;
  }

  async cancel(t: Tenant, id: string): Promise<ScanRecord> {
    await this.get(t, id);                            // must be this tenant's
    this.cancelled.add(id);                           // from here the worker saves nothing more
    const r = await this.get(t, id);
    if (!isActive(r)) {
      this.cancelled.delete(id);
      throw new ApiError('conflict', 'This scan is already ' + r.status);
    }
    r.status = 'cancelled'; r.finished_at = new Date().toISOString(); r.queue = null;
    await this.d.store.put(C, r.id, r);
    return r;
  }

  /** Carries on with scans a restart interrupted, and deletes expired results about hourly. */
  start(): void {
    const sweep = async () => {
      for (const r of await this.d.store.list<ScanRecord>(C, (x) => Date.parse(x.expires_at) <= Date.now())) {
        this.cancelled.add(r.id);
        await this.d.store.delete(C, r.id);
      }
    };
    const run = () => { sweep().catch((e) => this.d.log('Scan clean-up error: ' + e.message)); };
    this.timer = setInterval(run, 3600_000); this.timer.unref();
    sweep().then(() => this.d.store.list<ScanRecord>(C, isActive))
      .then((all) => { for (const id of new Set(all.map((r) => r.tenant_id))) this.kick(id); })
      .catch((e) => this.d.log('Could not resume scans: ' + e.message));
  }
  stop(): void { this.stopped = true; if (this.timer) clearInterval(this.timer); this.timer = null; }

  private kick(tenantId: string): void {
    if (this.working.has(tenantId) || this.stopped) return;
    this.working.add(tenantId);
    let failed = false;
    (async () => {
      for (;;) {
        const waiting = (await this.d.store.list<ScanRecord>(C, (r) => r.tenant_id === tenantId && isActive(r) && !this.cancelled.has(r.id)))
          .sort((a, b) => a.created_at.localeCompare(b.created_at));
        if (!waiting.length || this.stopped) return;
        await this.run(waiting[0]);
      }
    })().catch((e) => { failed = true; this.d.log('[' + tenantId + '] scan worker stopped: ' + (e?.stack || e)); })
      .finally(async () => {
        this.working.delete(tenantId);
        if (failed || this.stopped) return;               // a storage error: wait for the next scan or restart
        // a scan created while the last check was running would otherwise wait for the next one
        const more = (await this.d.store.list<ScanRecord>(C, (r) => r.tenant_id === tenantId && r.status === 'queued' && !this.cancelled.has(r.id)).catch(() => [])).length > 0;
        if (more) this.kick(tenantId);
      });
  }

  /** Saves progress (also while stopping, so finished work is kept); false when the scan must not go on. */
  private async save(r: ScanRecord): Promise<boolean> {
    if (this.cancelled.has(r.id)) return false;
    await this.d.store.put(C, r.id, r);
    return !this.cancelled.has(r.id) && !this.stopped;
  }

  private async run(r: ScanRecord): Promise<void> {
    const finish = async (t: Tenant | undefined, status: 'done' | 'failed', error?: string) => {
      r.status = status; r.finished_at = new Date().toISOString(); r.queue = null;
      if (error) r.error = error;
      await this.save(r);
      if (t && !this.cancelled.has(r.id)) this.d.onFinished(t, r);
    };
    const t = this.d.tenant(r.tenant_id);
    if (!t) return finish(undefined, 'failed', 'This app is no longer set up');

    r.status = 'running';
    if (!(await this.save(r))) return;
    try {
      if (!r.queue) {
        const q = r.request;
        const found = await (await this.d.mailbox(t, r.mailbox)).findMessages({
          since: r.since, until: r.until, folder: r.folder, max: q.max_emails,
          keep: (x) => fromSenders(String(x.from?.emailAddress?.address || ''), q.senders) && mayHaveDocuments(x)
        });
        r.queue = found.messages.map((m) => ({ id: m.id, message_id: m.message_id, received_at: m.received_at, from: m.from, subject: m.subject }));
        r.emails_found = r.queue.length; r.emails_filtered = found.filtered; r.truncated = found.truncated;
        if (!(await this.save(r))) return;
      }
    } catch (e) { return finish(t, 'failed', this.reason(r, e)); }

    let inARow = 0;
    while (r.queue.length) {
      const email = r.queue[0];
      let fatal = '';
      try {
        await this.readEmail(t, r, email);
        inARow = 0;
      } catch (e) {
        const reason = this.reason(r, e);
        r.failed_emails.push({ email, reason }); r.emails_failed++;
        if (++inARow >= MAX_FAILURES_IN_A_ROW || e instanceof NotConnectedError || e instanceof ApiError) fatal = reason;
      }
      r.queue.shift(); r.emails_scanned++;
      if (fatal) return finish(t, 'failed', 'Stopped early: ' + fatal);
      if (!(await this.save(r))) return;
    }
    const allFailed = r.emails_failed > 0 && r.emails_failed === r.emails_scanned;
    return allFailed ? finish(t, 'failed', 'No email could be read: ' + r.failed_emails[0].reason) : finish(t, 'done');
  }

  private async readEmail(t: Tenant, r: ScanRecord, email: ScannedEmail): Promise<void> {
    // looked up for every email: the connected account can change during a long scan
    const raw = await (await this.d.mailbox(t, r.mailbox)).getMessageMime(email.id, MAX_MIME);
    if (!raw) throw new GraphError('This email is no longer in the mailbox, or it is larger than 40 MB', 404, 'gone');
    const q = r.request;
    const out = await readDocuments(geminiConfig(t), {
      ...messageInput(parseMessage(raw)), documentTypes: q.document_types, mode: q.mode, includeTransactions: q.include_transactions,
      knownVendors: q.known_vendors, categories: q.categories, billingTypes: q.billing_types, context: q.context
    });
    for (const d of out.documents) r.documents.push({ ...d, email });
    for (const s of out.skipped) r.skipped.push({ ...s, email });
    r.documents_found = r.documents.length;
  }

  /** What to tell the caller; anything unexpected is logged in full and kept vague. */
  private reason(r: ScanRecord, e: any): string {
    if (e instanceof GeminiError || e instanceof GraphError || e instanceof ApiError) return e.message;
    this.d.log('[' + r.tenant_id + '] ' + r.id + ': ' + (e?.stack || e));
    return 'Something went wrong on our side';
  }
}
