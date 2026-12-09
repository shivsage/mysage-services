// What the routes share: storage, per-tenant mailers and Microsoft clients, the approvals engine, email records
// and signed webhooks.
import crypto from 'node:crypto';
import type { Store } from '@mysage/store';
import { Mailer, verificationCodeEmail } from '@mysage/notify';
import type { MailMessage, Address, MailAttachment } from '@mysage/smtp';
import { MicrosoftGraph, type TokenRecord } from '@mysage/microsoft-graph';
import { ApprovalsEngine, publicApproval, type ApprovalRecord } from '@mysage/approvals';
import { signWebhook } from '@mysage/client';
import type { EmailRecord } from '@mysage/contracts';
import { ApiError } from './http.ts';
import type { Tenant, Tenants } from './tenants.ts';

export interface ServiceOptions {
  store: Store;
  tenants: Tenants;
  publicUrl: string;                                   // where this service is reachable, e.g. https://services.example.com
  log?: (msg: string) => void;
  /** With the log transport, every email is handed here instead of being sent (default: printed to the log). */
  onMailLog?: (tenantId: string, m: MailMessage) => void;
  webhookRetryDelaysMs?: number[];                     // default [5 s, 60 s, 10 min]
  fetch?: typeof fetch;                                // for webhooks; tests replace it
}

export interface StoredEmail extends EmailRecord { tenant_id: string }

export class Services {
  readonly o: ServiceOptions;
  readonly store: Store;
  readonly tenants: Tenants;
  readonly engine: ApprovalsEngine;
  private graphs = new Map<string, MicrosoftGraph>();
  constructor(o: ServiceOptions) {
    this.o = o; this.store = o.store; this.tenants = o.tenants;
    this.engine = new ApprovalsEngine({
      store: o.store,
      log: this.log,
      sendCode: async (r, code) => {
        const t = this.tenant(r.tenant_id);
        const m = verificationCodeEmail(t.branding, { name: r.recipient.name, code, minutes: 10 });
        const rec = await this.sendEmail(t, { to: [r.recipient], subject: m.subject, html: m.html, text: m.text });
        if (rec.status === 'failed') throw new Error(rec.error || 'send failed');
      },
      onAnswered: (r) => this.webhook(r)
    });
  }
  get publicUrl() { return this.o.publicUrl.replace(/\/+$/, ''); }
  log = (msg: string) => (this.o.log || ((m: string) => console.log(new Date().toISOString() + ' ' + m)))(msg);

  tenant(id: string): Tenant {
    const t = this.tenants.get(id);
    if (!t) throw new ApiError('not_found', 'Unknown tenant');
    return t;
  }

  mailer(t: Tenant): Mailer {
    if (!t.email) throw new ApiError('not_configured', 'Email is not set up for this tenant (email in tenants.json)');
    const from: Address = { email: t.email.from.email, name: t.email.from.name || t.name };
    if (t.email.transport === 'smtp' && t.email.smtp) return new Mailer({ kind: 'smtp', from, smtp: t.email.smtp });
    return new Mailer({
      kind: 'log', from,
      onLog: (m) => this.o.onMailLog ? this.o.onMailLog(t.id, m)
        : this.log('[' + t.id + '] email not sent (log transport) to ' + m.to.map((a) => a.email).join(', ') + ': ' + m.subject + '\n' + (m.text || ''))
    });
  }

  /** Sends one email and keeps a record of it. Never throws for a failed send: the record says failed. */
  async sendEmail(t: Tenant, m: { to: Address[]; cc?: Address[]; bcc?: Address[]; replyTo?: Address; subject: string; html?: string; text?: string; attachments?: MailAttachment[] }): Promise<StoredEmail> {
    const mailer = this.mailer(t);
    const rec: StoredEmail = { id: 'eml_' + crypto.randomBytes(12).toString('hex'), tenant_id: t.id, status: 'failed', to: m.to.map((a) => ({ email: a.email, ...(a.name ? { name: a.name } : {}) })), subject: m.subject, created_at: new Date().toISOString() };
    try {
      const d = await mailer.send(m);
      rec.status = d.status; rec.message_id = d.messageId;
    } catch (e: any) {
      rec.error = e.message;
      this.log('[' + t.id + '] email to ' + m.to.map((a) => a.email).join(', ') + ' failed: ' + e.message);
    }
    await this.store.put('emails', rec.id, rec);
    return rec;
  }

  graph(t: Tenant): MicrosoftGraph {
    if (!t.microsoft) throw new ApiError('not_configured', 'Microsoft 365 is not set up for this tenant (microsoft in tenants.json)');
    let g = this.graphs.get(t.id);
    if (!g) {
      const key = t.id;
      g = new MicrosoftGraph({
        tenantId: t.microsoft.tenant_id, clientId: t.microsoft.client_id, clientSecret: t.microsoft.client_secret,
        redirectUri: this.publicUrl + '/oauth/microsoft/callback',
        loginBase: t.microsoft.login_base, graphBase: t.microsoft.graph_base, rootFolder: t.microsoft.root_folder
      }, {
        get: async () => (await this.store.get<TokenRecord & { id: string }>('ms_tokens', key)),
        set: async (v) => v ? this.store.put('ms_tokens', key, { id: key, ...v }) : this.store.delete('ms_tokens', key)
      });
      this.graphs.set(t.id, g);
    }
    return g;
  }

  /** POSTs approval.answered to the approval's callback_url, signed with the tenant's webhook secret; retried on failure. */
  async webhook(r: ApprovalRecord): Promise<void> {
    if (!r.callback_url) return;
    const t = this.tenants.get(r.tenant_id); if (!t) return;
    const body = JSON.stringify({ event: 'approval.answered', sent_at: new Date().toISOString(), approval: publicApproval(r) });
    const headers = { 'content-type': 'application/json', 'user-agent': 'mysage-services/1', 'x-mysage-event': 'approval.answered', 'x-mysage-signature': signWebhook(t.webhook_secret, body) };
    const delays = this.o.webhookRetryDelaysMs || [5_000, 60_000, 600_000];
    const f = this.o.fetch || fetch;
    for (let attempt = 0; ; attempt++) {
      let why = '';
      try {
        const res = await f(r.callback_url, { method: 'POST', headers, body, signal: AbortSignal.timeout(15_000) });
        if (res.ok) return;
        why = 'HTTP ' + res.status;
      } catch (e: any) { why = e.message; }
      if (attempt >= delays.length) { this.log('[' + t.id + '] webhook for ' + r.id + ' gave up after ' + (attempt + 1) + ' tries: ' + why); return; }
      await new Promise((ok) => setTimeout(ok, delays[attempt]).unref?.());
    }
  }
}
