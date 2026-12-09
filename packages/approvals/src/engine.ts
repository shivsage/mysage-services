// The approval flow, from SaaS-Recon's owner pages (/r/<token>): every item gets a secret link. Opening it asks the
// person to prove they own the address it was sent to with a 6-digit emailed code. A right code starts a session for
// that address; then they pick one of the choices. Codes are stored hashed, expire, and are rate limited.
import crypto from 'node:crypto';
import type { Store } from '@mysage/store';
import type { Approval, ApprovalChoice, ApprovalItem } from '@mysage/contracts';

export const CODE_MINUTES = 10, CODE_TRIES = 5, CODE_GAP_MS = 60_000, CODES_PER_HOUR = 5, SESSION_HOURS = 12;

/** What is stored: the public Approval plus what only the service sees. */
export interface ApprovalRecord extends Approval {
  tenant_id: string;
  token: string;
  allow_note: boolean;
  callback_url?: string;
}
export interface NewApprovals {
  recipient: { email: string; name?: string };
  items: ApprovalItem[];
  choices: ApprovalChoice[];
  allow_note: boolean;
  expires_in_days: number;
  callback_url?: string;
  metadata?: Record<string, string>;
}
export interface EngineDeps {
  store: Store;
  /** Emails the code. Throw if it could not be sent. */
  sendCode: (rec: ApprovalRecord, code: string) => Promise<void>;
  /** Called once an answer is saved (send the webhook here). Errors are logged, not shown to the person. */
  onAnswered?: (rec: ApprovalRecord) => Promise<void>;
  now?: () => number;
  log?: (msg: string) => void;
}
interface CodeRecord { id: string; hash: string; email: string; expires: number; tries: number; sent_at: number }
interface SessionRecord { id: string; tenant_id: string; email: string; expires: number }
interface SendLog { id: string; times: number[] }

const A = 'approvals', C = 'approval_codes', S = 'approval_sessions', L = 'approval_code_sends';
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const same = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const lower = (e: string) => String(e || '').trim().toLowerCase();

export class ApprovalError extends Error {
  code: 'not_found' | 'conflict';
  constructor(code: ApprovalError['code'], m: string) { super(m); this.code = code; this.name = 'ApprovalError'; }
}

/** The public shape (what GET /v1/approvals/{id} and webhooks return). */
export function publicApproval(r: ApprovalRecord): Approval {
  const { tenant_id: _t, token: _k, allow_note: _n, callback_url: _c, ...pub } = r;
  return pub;
}

export class ApprovalsEngine {
  private d: EngineDeps;
  constructor(deps: EngineDeps) { this.d = deps; }
  private now() { return this.d.now ? this.d.now() : Date.now(); }
  private iso() { return new Date(this.now()).toISOString(); }

  /** Marks a pending approval past its date as expired (on read). */
  private async fresh(r: ApprovalRecord | null): Promise<ApprovalRecord | null> {
    if (r && r.status === 'pending' && Date.parse(r.expires_at) < this.now()) {
      r.status = 'expired'; await this.d.store.put(A, r.id, r);
    }
    return r;
  }

  async create(tenantId: string, n: NewApprovals, pageBase: string): Promise<ApprovalRecord[]> {
    const created = this.iso();
    const expires = new Date(this.now() + n.expires_in_days * 86400_000).toISOString();
    const out: ApprovalRecord[] = [];
    for (const item of n.items) {
      const token = crypto.randomBytes(24).toString('base64url');
      const r: ApprovalRecord = {
        id: 'apr_' + crypto.randomBytes(12).toString('hex'), reference: item.reference, status: 'pending',
        recipient: { email: lower(n.recipient.email), ...(n.recipient.name ? { name: n.recipient.name } : {}) },
        item, choices: n.choices, answer: null, url: pageBase.replace(/\/+$/, '') + '/' + token,
        ...(n.metadata ? { metadata: n.metadata } : {}), created_at: created, expires_at: expires,
        tenant_id: tenantId, token, allow_note: n.allow_note, ...(n.callback_url ? { callback_url: n.callback_url } : {})
      };
      await this.d.store.put(A, r.id, r);
      out.push(r);
    }
    return out;
  }

  async get(tenantId: string, id: string): Promise<ApprovalRecord> {
    const r = await this.fresh(await this.d.store.get<ApprovalRecord>(A, id));
    if (!r || r.tenant_id !== tenantId) throw new ApprovalError('not_found', 'No approval with this id');
    return r;
  }

  async cancel(tenantId: string, id: string): Promise<ApprovalRecord> {
    const r = await this.get(tenantId, id);
    if (r.status === 'answered') throw new ApprovalError('conflict', 'This approval is already answered');
    if (r.status === 'pending') { r.status = 'cancelled'; await this.d.store.put(A, r.id, r); }
    return r;
  }

  /** The approval behind a link, or null if the link is unknown, cancelled or expired. */
  async byToken(token: string): Promise<ApprovalRecord | null> {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
    const [r] = await this.d.store.list<ApprovalRecord>(A, (x) => x.token === token);
    const f = await this.fresh(r || null);
    return f && (f.status === 'pending' || f.status === 'answered') ? f : null;
  }

  /** Other unanswered items for the same person (shown as links after answering). */
  async otherPending(r: ApprovalRecord): Promise<ApprovalRecord[]> {
    const now = this.now();
    return this.d.store.list<ApprovalRecord>(A, (x) => x.id !== r.id && x.tenant_id === r.tenant_id && x.status === 'pending' &&
      x.recipient.email === r.recipient.email && Date.parse(x.expires_at) >= now);
  }

  /** Emails a new code. Returns an error message for the person, or '' when sent. */
  async requestCode(r: ApprovalRecord): Promise<string> {
    const now = this.now();
    const prev = await this.d.store.get<CodeRecord>(C, r.id);
    if (prev && now - prev.sent_at < CODE_GAP_MS) return 'A code was just sent. Wait a minute before asking for another.';
    const key = sha(r.tenant_id + '|' + r.recipient.email);
    const sends = await this.d.store.get<SendLog>(L, key);
    const times = (sends?.times || []).filter((t) => now - t < 3600_000);
    if (times.length >= CODES_PER_HOUR) return 'Too many codes asked for this hour. Try again later.';
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    try { await this.d.sendCode(r, code); }
    catch (e: any) { this.d.log?.('Could not email a code for ' + r.id + ': ' + e.message); return 'The code could not be emailed. Try again in a few minutes.'; }
    times.push(now);
    await this.d.store.put<SendLog>(L, key, { id: key, times });
    await this.d.store.put<CodeRecord>(C, r.id, { id: r.id, hash: sha(code), email: r.recipient.email, expires: now + CODE_MINUTES * 60_000, tries: 0, sent_at: now });
    return '';
  }

  async hasCode(r: ApprovalRecord): Promise<boolean> { return !!(await this.d.store.get<CodeRecord>(C, r.id)); }

  /** Checks a code. Right: returns a new session id (put it in a cookie). Wrong: an error message. */
  async verifyCode(r: ApprovalRecord, input: string): Promise<{ session: string } | { error: string; resend: boolean }> {
    const now = this.now();
    const code = String(input || '').replace(/\D/g, '');
    const k = await this.d.store.get<CodeRecord>(C, r.id);
    if (!k || k.email !== r.recipient.email || now > k.expires) { await this.d.store.delete(C, r.id); return { error: 'That code has expired. Ask for a new one.', resend: false }; }
    if (k.tries >= CODE_TRIES) { await this.d.store.delete(C, r.id); return { error: 'Too many wrong codes. Ask for a new one.', resend: false }; }
    if (!same(sha(code), k.hash)) {
      k.tries++; await this.d.store.put(C, r.id, k);
      return { error: 'That code is not right. ' + (CODE_TRIES - k.tries) + ' tries left.', resend: true };
    }
    await this.d.store.delete(C, r.id);
    const session = crypto.randomBytes(32).toString('base64url');
    await this.d.store.put<SessionRecord>(S, sha(session), { id: sha(session), tenant_id: r.tenant_id, email: r.recipient.email, expires: now + SESSION_HOURS * 3600_000 });
    return { session };
  }

  /** True when the session belongs to the person this approval was sent to. */
  async isVerified(r: ApprovalRecord, session: string | undefined): Promise<boolean> {
    if (!session) return false;
    const s = await this.d.store.get<SessionRecord>(S, sha(session));
    if (!s) return false;
    if (this.now() > s.expires) { await this.d.store.delete(S, s.id); return false; }
    return s.tenant_id === r.tenant_id && s.email === r.recipient.email;
  }

  async signOut(session: string | undefined): Promise<void> { if (session) await this.d.store.delete(S, sha(session)); }

  /** Saves the answer (only for a verified session). */
  async answer(r: ApprovalRecord, session: string | undefined, value: string, note: string): Promise<ApprovalRecord> {
    if (!(await this.isVerified(r, session))) throw new ApprovalError('conflict', 'Not verified');
    const cur = await this.fresh(await this.d.store.get<ApprovalRecord>(A, r.id));
    if (!cur || cur.status !== 'pending') throw new ApprovalError('conflict', 'This item can no longer be answered');
    const choice = cur.choices.find((c) => c.value === value);
    if (!choice) throw new ApprovalError('conflict', 'Unknown choice');
    const clean = cur.allow_note ? String(note || '').trim().slice(0, 500) : '';
    cur.status = 'answered';
    cur.answer = { value: choice.value, label: choice.label, ...(clean ? { note: clean } : {}), verified_email: cur.recipient.email, answered_at: this.iso() };
    await this.d.store.put(A, cur.id, cur);
    if (this.d.onAnswered) this.d.onAnswered(cur).catch((e) => this.d.log?.('After-answer hook failed for ' + cur.id + ': ' + e.message));
    return cur;
  }
}
