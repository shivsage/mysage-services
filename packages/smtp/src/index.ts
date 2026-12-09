// Sending mail over SMTP. From SaaS-Recon smtp.js, extended with cc, bcc, reply-to and attachments.
// Port 465 uses TLS from the start (Gmail's default); 587 upgrades with STARTTLS. No dependencies.
import tls from 'node:tls';
import net from 'node:net';
import crypto from 'node:crypto';

export interface SmtpConfig {
  host: string;
  port?: number;      // default 465
  secure?: boolean;   // TLS from the start; default: port === 465
  user: string;
  pass: string;
  timeoutMs?: number; // default 30 s
}
export interface Address { email: string; name?: string }
export interface MailAttachment { filename: string; contentType?: string; content: Buffer; inline?: boolean; contentId?: string }
export interface MailMessage {
  from: Address;
  to: Address[];
  cc?: Address[];
  bcc?: Address[];
  replyTo?: Address;
  subject: string;
  text?: string;
  html?: string;
  attachments?: MailAttachment[];
  headers?: Record<string, string>;   // extra headers, written as given (the caller checks names)
  priority?: 'high' | 'normal' | 'low';
  inReplyTo?: string;                 // <message-id>
  references?: string[];
  listUnsubscribe?: { url: string; mailto?: string; oneClick?: boolean };
}
export interface SendResult { messageId: string; accepted: string[] }

export class SmtpError extends Error {
  code: 'auth' | 'connect' | 'recipient' | 'protocol';
  constructor(code: SmtpError['code'], message: string) { super(message); this.code = code; this.name = 'SmtpError'; }
}

interface Reply { code: number; text: string }
interface Waiter { resolve: (r: Reply) => void; reject: (e: Error) => void }

class Session {
  private buf = ''; private lines: string[] = []; private replies: Reply[] = []; private waiters: Waiter[] = []; private error: Error | null = null;
  sock!: net.Socket;
  private timeoutMs: number;
  constructor(timeoutMs: number) { this.timeoutMs = timeoutMs; }
  use(sock: net.Socket): void {
    this.sock = sock;
    sock.on('data', (d: Buffer) => this.onData(d));
    sock.on('error', (e: NodeJS.ErrnoException) => this.fail(friendlyNetError(e)));
    sock.on('close', () => this.fail(new SmtpError('connect', 'The mail server closed the connection')));
    sock.setTimeout(this.timeoutMs, () => { this.fail(new SmtpError('connect', 'The mail server stopped responding')); sock.destroy(); });
  }
  // Before STARTTLS: stop listening on the plain socket so the TLS socket gets the bytes.
  release(): net.Socket { const s = this.sock; s.removeAllListeners('data'); s.removeAllListeners('error'); s.removeAllListeners('close'); s.setTimeout(0); return s; }
  private onData(d: Buffer): void {
    this.buf += d.toString('utf8');
    let i: number;
    while ((i = this.buf.indexOf('\r\n')) >= 0) {
      const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 2);
      this.lines.push(line);
      if (/^\d{3}(?: |$)/.test(line)) { // last line of a reply: "250 OK" (earlier lines are "250-...")
        const reply = { code: Number(line.slice(0, 3)), text: this.lines.map((l) => l.slice(4)).join(' ') };
        this.lines = [];
        const w = this.waiters.shift();
        if (w) w.resolve(reply); else this.replies.push(reply);
      }
    }
  }
  private fail(e: Error): void { if (!this.error) this.error = e; let w; while ((w = this.waiters.shift())) w.reject(this.error); }
  private reply(): Promise<Reply> {
    const r = this.replies.shift();
    if (r) return Promise.resolve(r);
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }
  async cmd(line: string | null, ok: number[], what: string): Promise<Reply> {
    if (line !== null) this.sock.write(line + '\r\n');
    const r = await this.reply();
    if (!ok.includes(r.code)) throw smtpError(r, what);
    return r;
  }
}

function friendlyNetError(e: NodeJS.ErrnoException & { hostname?: string }): Error {
  if (e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN') return new SmtpError('connect', 'Could not find the mail server ' + (e.hostname || '') + '. Check the SMTP host and the internet connection.');
  if (e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') return new SmtpError('connect', 'Could not connect to the mail server. Check the SMTP host and port (Gmail: smtp.gmail.com, 465).');
  return new SmtpError('connect', 'Mail server connection failed: ' + e.message);
}
function smtpError(r: Reply, what: string): Error {
  if (r.code === 535 || r.code === 534) return new SmtpError('auth', 'The mail server did not accept the SMTP user and password. For Gmail, use a 16-character app password; Workspace admins can block app passwords.');
  if (what.startsWith('Recipient')) return new SmtpError('recipient', what + ' was refused: ' + r.code + ' ' + r.text);
  return new SmtpError('protocol', what + ' failed: ' + r.code + ' ' + r.text);
}

const clean = (s: unknown) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim(); // no header injection
const isAscii = (s: string) => /^[\x20-\x7e]*$/.test(s);
const word = (s: string) => isAscii(s) ? s : '=?UTF-8?B?' + Buffer.from(s, 'utf8').toString('base64') + '?=';
const addr = (a: Address) => { const n = clean(a.name); return (n ? (isAscii(n) ? '"' + n.replace(/["\\]/g, '\\$&') + '"' : word(n)) + ' ' : '') + '<' + clean(a.email) + '>'; };
const b64 = (b: Buffer) => b.toString('base64').replace(/.{76}/g, '$&\r\n');
const fileParam = (name: string) => isAscii(name) ? 'filename="' + name.replace(/["\\]/g, '_') + '"' : "filename*=UTF-8''" + encodeURIComponent(name);

/** Builds the raw message (RFC 5322 with MIME). Exported for previews and tests. */
export function buildMessage(m: MailMessage): { raw: string; messageId: string } {
  const boundary = () => 'b_' + crypto.randomBytes(12).toString('hex');
  const domain = clean(m.from.email).split('@')[1] || 'localhost';
  const messageId = '<' + crypto.randomUUID() + '@' + domain + '>';
  const head = ['From: ' + addr(m.from), 'To: ' + m.to.map(addr).join(', ')];
  if (m.cc?.length) head.push('Cc: ' + m.cc.map(addr).join(', '));
  if (m.replyTo) head.push('Reply-To: ' + addr(m.replyTo));
  head.push('Subject: ' + word(clean(m.subject)), 'Date: ' + new Date().toUTCString().replace('GMT', '+0000'), 'Message-ID: ' + messageId, 'MIME-Version: 1.0');
  if (m.inReplyTo) head.push('In-Reply-To: ' + clean(m.inReplyTo));
  if (m.references?.length) head.push('References: ' + m.references.map(clean).join(' '));
  if (m.priority === 'high') head.push('Importance: high', 'X-Priority: 1');
  if (m.priority === 'low') head.push('Importance: low', 'X-Priority: 5');
  if (m.listUnsubscribe) { // RFC 2369 + RFC 8058 one-click
    const u = m.listUnsubscribe;
    head.push('List-Unsubscribe: <' + clean(u.url) + '>' + (u.mailto ? ', <mailto:' + clean(u.mailto) + '>' : ''));
    if (u.oneClick !== false) head.push('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
  }
  for (const [k, v] of Object.entries(m.headers || {})) if (/^[A-Za-z0-9-]+$/.test(k)) head.push(k + ': ' + clean(v));

  // Structure: mixed( related( alternative(text, html), inline images ), attachments ); levels without parts are left out.
  const part = (type: string, data: Buffer, extra: string[] = []) => ['Content-Type: ' + type, 'Content-Transfer-Encoding: base64', ...extra, '', b64(data)];
  const multipart = (sub: string, parts: string[][]) => {
    const b = boundary();
    return ['Content-Type: multipart/' + sub + '; boundary="' + b + '"', '', ...parts.flatMap((p) => ['--' + b, ...p]), '--' + b + '--'];
  };
  let body: string[] = multipart('alternative', [
    part('text/plain; charset=utf-8', Buffer.from(m.text || '', 'utf8')),
    ...(m.html ? [part('text/html; charset=utf-8', Buffer.from(m.html, 'utf8'))] : [])
  ]);
  const file = (a: MailAttachment) => part(clean(a.contentType) || 'application/octet-stream', a.content,
    [(a.inline ? 'Content-Disposition: inline; ' : 'Content-Disposition: attachment; ') + fileParam(clean(a.filename) || 'attachment'),
      ...(a.contentId ? ['Content-ID: <' + clean(a.contentId).replace(/[<>]/g, '') + '>'] : [])]);
  const inline = (m.attachments || []).filter((a) => a.inline && a.contentId);
  const attached = (m.attachments || []).filter((a) => !(a.inline && a.contentId));
  if (inline.length) body = multipart('related', [body, ...inline.map(file)]);
  if (attached.length) body = multipart('mixed', [body, ...attached.map(file)]);
  return { raw: [...head, ...body, ''].join('\r\n'), messageId };
}

/** Sends one message. Resolves with its Message-ID; rejects with an SmtpError that is safe to show to a user. */
export async function send(cfg: SmtpConfig, m: MailMessage): Promise<SendResult> {
  const all = [...m.to, ...(m.cc || []), ...(m.bcc || [])].map((a) => clean(a.email));
  if (!all.length) throw new SmtpError('recipient', 'No recipients');
  const s = new Session(cfg.timeoutMs || 30000);
  const host = cfg.host, port = Number(cfg.port) || 465;
  const servername = net.isIP(host) ? undefined : host;
  const secure = cfg.secure == null ? port === 465 : !!cfg.secure;
  s.use(secure ? tls.connect({ host, port, servername }) : net.connect({ host, port }));
  try {
    await s.cmd(null, [220], 'Connecting');
    const ehlo = await s.cmd('EHLO localhost', [250], 'EHLO');
    if (!secure) {
      if (!/STARTTLS/i.test(ehlo.text)) throw new SmtpError('protocol', 'The mail server on port ' + port + ' does not offer STARTTLS. Use port 465, or set secure to true.');
      await s.cmd('STARTTLS', [220], 'STARTTLS');
      const plain = s.release();
      const upgraded = tls.connect({ socket: plain, servername });
      await new Promise<void>((resolve, reject) => { upgraded.once('secureConnect', () => resolve()); upgraded.once('error', (e) => reject(friendlyNetError(e))); });
      s.use(upgraded);
      await s.cmd('EHLO localhost', [250], 'EHLO');
    }
    await s.cmd('AUTH PLAIN ' + Buffer.from('\0' + cfg.user + '\0' + cfg.pass, 'utf8').toString('base64'), [235], 'Sign-in');
    const { raw, messageId } = buildMessage(m);
    await s.cmd('MAIL FROM:<' + clean(m.from.email) + '>', [250], 'Sender');
    for (const r of all) await s.cmd('RCPT TO:<' + r + '>', [250, 251], 'Recipient ' + r);
    await s.cmd('DATA', [354], 'DATA');
    await s.cmd(raw.replace(/^\./gm, '..') + '\r\n.', [250], 'Sending the message');
    s.sock.write('QUIT\r\n');
    return { messageId, accepted: all };
  } finally {
    setTimeout(() => s.sock.destroy(), 1000).unref();
  }
}
