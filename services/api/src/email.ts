// Email delivery for the API: allowed senders, suppression list, scheduling, cancel and idempotency.
// Kept apart from the routes so the approvals flow sends through exactly the same path.
import crypto from 'node:crypto';
import type { Store } from '@mysage/store';
import type { Mailer } from '@mysage/notify';
import type { Address, MailAttachment, MailMessage } from '@mysage/smtp';
import type { EmailRecord, Suppression } from '@mysage/contracts';
import { ApiError } from './http.ts';
import type { Tenant } from './tenants.ts';

export interface StoredEmail extends EmailRecord { tenant_id: string }
export type Stream = 'transactional' | 'broadcast';
/** Everything needed to send: the message (without `from` unless the caller chose one) plus record fields. */
export interface OutgoingEmail extends Omit<MailMessage, 'from'> {
  from?: Address;
  stream?: Stream;
  tags?: { name: string; value: string }[];
  metadata?: Record<string, string>;
}
interface StoredSuppression extends Suppression { id: string; tenant_id: string }
interface Payload { id: string; tenant_id: string; message: Omit<OutgoingEmail, 'attachments'> & { attachments?: (Omit<MailAttachment, 'content'> & { content_base64: string })[] } }
interface IdemRecord { id: string; body_hash: string; state: 'in_progress' | 'done'; status?: number; body?: unknown; expires: number }

const E = 'emails', P = 'email_payloads', SUP = 'suppressions', IDEM = 'idempotency_keys';
const IDEM_HOURS = 24;
const lower = (e: string) => String(e || '').trim().toLowerCase();
const supKey = (tenant: string, email: string) => tenant + ':' + lower(email);

export function publicEmail({ tenant_id: _t, ...r }: StoredEmail): EmailRecord { return r; }

export class EmailService {
  private store: Store;
  private mailer: (t: Tenant) => Mailer;
  private tenantById: (id: string) => Tenant | undefined;
  private log: (m: string) => void;
  private running = new Set<string>();
  private inFlight = new Set<string>();
  private timer: NodeJS.Timeout | null = null;

  constructor(o: { store: Store; mailer: (t: Tenant) => Mailer; tenant: (id: string) => Tenant | undefined; log: (m: string) => void }) {
    this.store = o.store; this.mailer = o.mailer; this.tenantById = o.tenant; this.log = o.log;
  }

  // ---------- senders ----------
  /** The From address: the tenant's own, or one it is allowed to use (email.allowed_from: addresses or "@domain"). */
  resolveFrom(t: Tenant, from?: Address): Address | undefined {
    if (!from) return undefined;
    const email = lower(from.email);
    const allowed = [t.email?.from.email || '', ...(t.email?.allowed_from || [])].map(lower).filter(Boolean);
    const ok = allowed.some((a) => a.startsWith('@') ? email.endsWith(a) : a === email);
    if (!ok) throw new ApiError('forbidden', 'This tenant may not send from ' + from.email + '. Add it (or "@domain") to email.allowed_from.');
    return { email, ...(from.name ? { name: from.name } : {}) };
  }

  // ---------- suppressions ----------
  async suppressed(t: Tenant, stream: Stream, emails: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    for (const e of emails) {
      const s = await this.store.get<StoredSuppression>(SUP, supKey(t.id, e));
      if (s && (s.stream === 'all' || s.stream === stream)) out.add(lower(e));
    }
    return out;
  }
  async addSuppression(t: Tenant, s: { email: string; reason: Suppression['reason']; stream: Suppression['stream']; note?: string }): Promise<Suppression> {
    const rec: StoredSuppression = { id: supKey(t.id, s.email), tenant_id: t.id, email: lower(s.email), reason: s.reason, stream: s.stream, ...(s.note ? { note: s.note } : {}), created_at: new Date().toISOString() };
    await this.store.put(SUP, rec.id, rec);
    const { id: _i, tenant_id: _t, ...pub } = rec;
    return pub;
  }
  async listSuppressions(t: Tenant, email?: string): Promise<Suppression[]> {
    const all = await this.store.list<StoredSuppression>(SUP, (x) => x.tenant_id === t.id && (!email || x.email === lower(email)));
    return all.sort((a, b) => b.created_at.localeCompare(a.created_at)).map(({ id: _i, tenant_id: _t, ...pub }) => pub);
  }
  async removeSuppression(t: Tenant, email: string): Promise<boolean> {
    const k = supKey(t.id, email);
    if (!(await this.store.get(SUP, k))) return false;
    await this.store.delete(SUP, k);
    return true;
  }

  // ---------- sending ----------
  private newRecord(t: Tenant, m: OutgoingEmail): StoredEmail {
    return {
      id: 'eml_' + crypto.randomBytes(12).toString('hex'), tenant_id: t.id, status: 'failed',
      to: m.to.map((a) => ({ email: a.email, ...(a.name ? { name: a.name } : {}) })), subject: m.subject, created_at: new Date().toISOString(),
      stream: m.stream || 'transactional', ...(m.tags?.length ? { tags: m.tags } : {}), ...(m.metadata ? { metadata: m.metadata } : {})
    };
  }

  /** Sends now and keeps a record. Never throws for a failed send: the record says failed. */
  async send(t: Tenant, m: OutgoingEmail, existing?: StoredEmail): Promise<StoredEmail> {
    const mailer = this.mailer(t);
    const rec = existing || this.newRecord(t, m);
    const stream = m.stream || 'transactional';
    const blocked = await this.suppressed(t, stream, [...m.to, ...(m.cc || []), ...(m.bcc || [])].map((a) => a.email));
    const keep = (list?: Address[]) => list?.filter((a) => !blocked.has(lower(a.email)));
    const to = keep(m.to)!;
    if (blocked.size) rec.suppressed = [...blocked];
    if (!to.length) {
      rec.status = 'suppressed';
      rec.error = 'Every "to" recipient is on the suppression list';
    } else {
      const { stream: _s, tags: _t, metadata: _m, from, ...msg } = m;
      try {
        const d = await mailer.send({ ...msg, to, cc: keep(m.cc), bcc: keep(m.bcc), ...(from ? { from: { ...from, name: from.name || mailer.from.name } } : {}) });
        rec.status = d.status; rec.message_id = d.messageId; rec.sent_at = new Date().toISOString(); delete rec.error;
      } catch (e: any) {
        rec.status = 'failed'; rec.error = e.message;
        this.log('[' + t.id + '] email ' + rec.id + ' failed: ' + e.message);
      }
    }
    await this.store.put(E, rec.id, rec);
    return rec;
  }

  /** Keeps the message and sends it at `at` (the scheduler checks every few seconds). */
  async schedule(t: Tenant, m: OutgoingEmail, at: string): Promise<StoredEmail> {
    this.mailer(t); // not_configured now rather than at send time
    const rec = this.newRecord(t, m);
    rec.status = 'scheduled'; rec.scheduled_at = new Date(at).toISOString();
    const message = { ...m, attachments: m.attachments?.map(({ content, ...a }) => ({ ...a, content_base64: content.toString('base64') })) };
    await this.store.put<Payload>(P, rec.id, { id: rec.id, tenant_id: t.id, message });
    await this.store.put(E, rec.id, rec);
    return rec;
  }

  async get(t: Tenant, id: string): Promise<StoredEmail> {
    const rec = await this.store.get<StoredEmail>(E, id);
    if (!rec || rec.tenant_id !== t.id) throw new ApiError('not_found', 'No email with this id');
    return rec;
  }

  async cancel(t: Tenant, id: string): Promise<StoredEmail> {
    const rec = await this.get(t, id);
    if (rec.status === 'cancelled') return rec;
    if (rec.status !== 'scheduled' || this.running.has(id)) throw new ApiError('conflict', 'Only a scheduled email that has not started sending can be cancelled');
    rec.status = 'cancelled';
    await this.store.put(E, id, rec);
    await this.store.delete(P, id); // the content is not needed any more
    return rec;
  }

  /** Sends every scheduled email that is due. Returns how many were sent or failed. */
  async runDue(now = Date.now()): Promise<number> {
    const due = await this.store.list<StoredEmail>(E, (r) => r.status === 'scheduled' && !!r.scheduled_at && Date.parse(r.scheduled_at) <= now && !this.running.has(r.id));
    let n = 0;
    for (const rec of due) {
      this.running.add(rec.id);
      try {
        const p = await this.store.get<Payload>(P, rec.id);
        const t = this.tenantById(rec.tenant_id);
        if (!p || !t) { rec.status = 'failed'; rec.error = !p ? 'The scheduled content was lost' : 'The tenant no longer exists'; await this.store.put(E, rec.id, rec); continue; }
        const m: OutgoingEmail = { ...p.message, attachments: p.message.attachments?.map(({ content_base64, ...a }) => ({ ...a, content: Buffer.from(content_base64, 'base64') })) };
        await this.send(t, m, rec);
        await this.store.delete(P, rec.id);
        n++;
      } finally { this.running.delete(rec.id); }
    }
    return n;
  }

  startScheduler(everyMs = 10_000): void {
    if (this.timer) return;
    let ticks = 0;
    const tick = () => {
      this.runDue().catch((e) => this.log('Scheduler error: ' + e.message));
      if (ticks++ % 360 === 0) this.sweep().catch(() => {}); // about hourly: forget expired idempotency keys
    };
    this.timer = setInterval(tick, everyMs); this.timer.unref();
    tick();
  }
  stopScheduler(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  // ---------- idempotency (Idempotency-Key header, IETF draft-ietf-httpapi-idempotency-key-header) ----------
  /**
   * Runs `work` once per (tenant, key) for 24 hours. The same key with the same body returns the first response
   * (replayed: true); with a different body it is refused (422); while the first call is still running, 409.
   * Only successful responses are kept, so a failed call can be retried with the same key.
   */
  async idempotent(t: Tenant, key: string | undefined, rawBody: string, work: () => Promise<{ status: number; body: unknown }>): Promise<{ status: number; body: unknown; replayed: boolean }> {
    if (key === undefined) return { ...(await work()), replayed: false };
    if (!/^[\x21-\x7e]{1,256}$/.test(key)) throw new ApiError('validation_failed', 'Idempotency-Key must be 1–256 visible ASCII characters');
    const id = crypto.createHash('sha256').update(t.id + '\n' + key).digest('hex');
    const hash = crypto.createHash('sha256').update(rawBody).digest('hex');
    const now = Date.now();
    if (this.inFlight.has(id)) throw new ApiError('conflict', 'A request with this Idempotency-Key is still being processed');
    const prev = await this.store.get<IdemRecord>(IDEM, id);
    if (prev && prev.expires > now) {
      if (prev.body_hash !== hash) throw new ApiError('validation_failed', 'This Idempotency-Key was already used with a different request body');
      if (prev.state === 'done') return { status: prev.status!, body: prev.body, replayed: true };
      throw new ApiError('conflict', 'A request with this Idempotency-Key is still being processed');
    }
    this.inFlight.add(id);
    try {
      await this.store.put<IdemRecord>(IDEM, id, { id, body_hash: hash, state: 'in_progress', expires: now + IDEM_HOURS * 3600_000 });
      let out: { status: number; body: unknown };
      try { out = await work(); }
      catch (e) { await this.store.delete(IDEM, id); throw e; }
      if (out.status < 300) await this.store.put<IdemRecord>(IDEM, id, { id, body_hash: hash, state: 'done', status: out.status, body: out.body, expires: now + IDEM_HOURS * 3600_000 });
      else await this.store.delete(IDEM, id);
      return { ...out, replayed: false };
    } finally { this.inFlight.delete(id); }
  }

  /** Drops expired idempotency keys (called by the scheduler tick's owner occasionally). */
  async sweep(now = Date.now()): Promise<void> {
    for (const r of await this.store.list<IdemRecord>(IDEM, (x) => x.expires <= now)) await this.store.delete(IDEM, r.id);
  }
}
