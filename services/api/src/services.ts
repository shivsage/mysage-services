// What the routes share: storage, per-tenant mailers and Microsoft clients, the approvals engine, email records
// and signed webhooks.
import crypto from 'node:crypto';
import type { Store } from '@mysage/store';
import type { ListMailboxesResponse } from '@mysage/contracts';
import { Mailer, verificationCodeEmail } from '@mysage/notify';
import type { MailMessage, Address } from '@mysage/smtp';
import { MicrosoftGraph, type TokenRecord } from '@mysage/microsoft-graph';
import { ApprovalsEngine, publicApproval, type ApprovalRecord } from '@mysage/approvals';
import { signWebhook } from '@mysage/client';
import { ScanService, scanSummary } from './scans.ts';
import { EmailService, type OutgoingEmail, type StoredEmail } from './email.ts';
import { ApiError } from './http.ts';
import type { Tenant, Tenants } from './tenants.ts';

export interface ServiceOptions {
  store: Store;
  tenants: Tenants;
  publicUrl: string;                                   // where this service is reachable, e.g. https://services.example.com
  log?: (msg: string) => void;
  /** With the log transport, every email is handed here instead of being sent (default: printed to the log). */
  onMailLog?: (tenantId: string, m: MailMessage) => void;
  schedulerIntervalMs?: number;                        // how often scheduled emails are checked; 0 = never (tests)
  webhookRetryDelaysMs?: number[];                     // default [5 s, 60 s, 10 min]
  fetch?: typeof fetch;                                // for webhooks; tests replace it
}

export type { StoredEmail } from './email.ts';

export class Services {
  readonly o: ServiceOptions;
  readonly store: Store;
  readonly tenants: Tenants;
  readonly engine: ApprovalsEngine;
  readonly emails: EmailService;
  readonly scans: ScanService;
  private graphs = new Map<string, MicrosoftGraph>();
  constructor(o: ServiceOptions) {
    this.o = o; this.store = o.store; this.tenants = o.tenants;
    this.emails = new EmailService({ store: o.store, mailer: (t) => this.mailer(t), tenant: (id) => this.tenants.get(id), log: (m) => this.log(m) });
    this.scans = new ScanService({
      store: o.store, tenant: (id) => this.tenants.get(id), mailbox: (t, address) => this.mailbox(t, address), log: (m) => this.log(m),
      onFinished: (t, r) => {
        if (!r.request.callback_url) return;
        this.deliver(t, r.request.callback_url, 'scan.finished', { scan: scanSummary(r) }, r.id).catch((e) => this.log('Webhook error: ' + e.message));
      }
    });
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

  /** Sends one email now and keeps a record of it (same path as POST /v1/emails). Never throws for a failed send. */
  sendEmail(t: Tenant, m: OutgoingEmail): Promise<StoredEmail> { return this.emails.send(t, m); }

  /** The tenant's default mailbox (and its files), or with `address` the client of an additional mailbox. */
  graph(t: Tenant, address?: string): MicrosoftGraph {
    if (!t.microsoft) throw new ApiError('not_configured', 'Microsoft 365 is not set up for this tenant (microsoft in tenants.json)');
    const key = t.id + (address ? '|' + address.toLowerCase() : '');   // tenant ids never contain "|"
    let g = this.graphs.get(key);
    if (!g) {
      g = new MicrosoftGraph({
        tenantId: t.microsoft.tenant_id, clientId: t.microsoft.client_id, clientSecret: t.microsoft.client_secret,
        redirectUri: this.publicUrl + '/oauth/microsoft/callback',
        loginBase: t.microsoft.login_base, graphBase: t.microsoft.graph_base, rootFolder: t.microsoft.root_folder
      }, {
        get: async () => (await this.store.get<TokenRecord & { id: string }>('ms_tokens', key)),
        set: async (v) => v ? this.store.put('ms_tokens', key, { id: key, ...v }) : this.store.delete('ms_tokens', key)
      });
      this.graphs.set(key, g);
    }
    return g;
  }

  /** The client that holds (or, when connecting, will hold) the sign-in of `address`: the default one if it is that account. */
  async graphFor(t: Tenant, address: string): Promise<MicrosoftGraph> {
    const main = this.graph(t);
    return (await main.status()).account.toLowerCase() === address.toLowerCase() ? main : this.graph(t, address);
  }
  /** Like graphFor, but the mailbox must be connected. */
  async mailbox(t: Tenant, address: string): Promise<MicrosoftGraph> {
    const g = await this.graphFor(t, address);
    if (!(await g.status()).connected) throw new ApiError('not_configured', address + ' is not connected. Connect it with POST /v1/mailboxes/microsoft/connect and "mailbox".');
    return g;
  }
  async mailboxes(t: Tenant): Promise<ListMailboxesResponse['mailboxes']> {
    const all = await this.store.list<TokenRecord & { id: string }>('ms_tokens', (r) => r.id === t.id || r.id.startsWith(t.id + '|'));
    const main = all.find((r) => r.id === t.id);
    return all.filter((r) => r === main || r.account.toLowerCase() !== main?.account.toLowerCase())
      .map((r) => ({ address: r.account, provider: 'microsoft' as const, default: r === main, files_connected: r.files }))
      .sort((a, b) => Number(b.default) - Number(a.default) || a.address.localeCompare(b.address));
  }

  /** POSTs approval.answered to the approval's callback_url. */
  async webhook(r: ApprovalRecord): Promise<void> {
    if (!r.callback_url) return;
    const t = this.tenants.get(r.tenant_id); if (!t) return;
    await this.deliver(t, r.callback_url, 'approval.answered', { approval: publicApproval(r) }, r.id);
  }

  /** POSTs one event to a callback_url, signed with the tenant's webhook secret; retried on failure. */
  private async deliver(t: Tenant, url: string, event: string, data: object, about: string): Promise<void> {
    const body = JSON.stringify({ event, sent_at: new Date().toISOString(), ...data });
    const headers = { 'content-type': 'application/json', 'user-agent': 'mysage-services/1', 'x-mysage-event': event, 'x-mysage-signature': signWebhook(t.webhook_secret, body) };
    const delays = this.o.webhookRetryDelaysMs || [5_000, 60_000, 600_000];
    const f = this.o.fetch || fetch;
    for (let attempt = 0; ; attempt++) {
      let why = '';
      try {
        const res = await f(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(15_000) });
        if (res.ok) return;
        why = 'HTTP ' + res.status;
      } catch (e: any) { why = e.message; }
      if (attempt >= delays.length) { this.log('[' + t.id + '] webhook for ' + about + ' gave up after ' + (attempt + 1) + ' tries: ' + why); return; }
      await new Promise((ok) => setTimeout(ok, delays[attempt]).unref?.());
    }
  }
}
