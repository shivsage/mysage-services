// Branded emails and a mailer. The templates come from SaaS-Recon server.js (buildOwnerEmail, buildCodeEmail),
// generalised: any product name and colours, any list of items, any wording. HTML is table-based so it renders
// the same in Gmail, Outlook and Apple Mail.
import { send as smtpSend, type SmtpConfig, type MailMessage, type Address } from '@mysage/smtp';

export interface Branding {
  product: string;        // "mySage"
  product_suffix: string; // "Recon Portal", shown smaller next to the product
  header_color: string;   // top bar
  button_color: string;   // buttons and the code
  accent_color: string;   // small highlights
  footer: string;         // small print under every email
}
export const DEFAULT_BRANDING: Branding = {
  product: 'mySage', product_suffix: '', header_color: '#8BC53D', button_color: '#05164D', accent_color: '#00648F',
  footer: 'Sent by mySage.'
};
export interface RenderedEmail { subject: string; html: string; text: string }

export const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
const firstName = (name?: string) => String(name || '').trim().split(/\s+/)[0] || 'there';
const color = (c: string, fallback: string) => (/^#[0-9a-f]{3,8}$/i.test(c) ? c : fallback);

/** A "bulletproof" button: a table cell with a link. */
export function emailButton(href: string, label: string, bg: string): string {
  return '<td align="center" bgcolor="' + color(bg, '#05164D') + '" style="border-radius:6px;"><a href="' + esc(href) + '" target="_blank" style="display:block;padding:12px 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:6px;">' + esc(label) + '</a></td>';
}

/** The shared frame: coloured bar with the product name, white card, footer. */
export function layout(b: Branding, title: string, inner: string, width = 520): string {
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc(title) + '</title></head>' +
    '<body style="margin:0;padding:0;background:#f3f4f6;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#f3f4f6"><tr><td align="center" style="padding:24px 12px;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:' + width + 'px;background:#ffffff;border-radius:12px;overflow:hidden;">' +
    '<tr><td bgcolor="' + color(b.header_color, '#8BC53D') + '" style="padding:16px 24px;font-family:Arial,Helvetica,sans-serif;font-size:20px;font-weight:bold;color:#ffffff;">' + esc(b.product) +
    (b.product_suffix ? ' <span style="font-weight:normal;font-size:14px;">' + esc(b.product_suffix) + '</span>' : '') + '</td></tr>' + inner +
    (b.footer ? '<tr><td style="padding:8px 24px 24px 24px;font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#94a3b8;line-height:1.5;">' + esc(b.footer) + '</td></tr>' : '') +
    '</table></td></tr></table></body></html>';
}

// ---------- approval-request ----------
export interface ApprovalEmailItem { title: string; amount_text?: string; detail?: string; question: string; note?: string; url: string; button_label?: string }
export interface ApprovalEmailVars { name?: string; subject?: string; heading?: string; intro?: string; items: ApprovalEmailItem[] }
export function approvalRequestEmail(b: Branding, v: ApprovalEmailVars): RenderedEmail {
  const n = v.items.length;
  const subject = v.subject || 'Please check ' + n + ' item' + (n > 1 ? 's' : '');
  const heading = v.heading || 'Hi ' + firstName(v.name) + ', please check ' + (n > 1 ? 'these' : 'this');
  const intro = v.intro || 'Tap Verify on an item: we email you a 6-digit code to confirm it is you, then you can give your answer.';
  const cards = v.items.map((it) => '<tr><td style="padding:0 0 14px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e2e8f0;border-radius:10px;">' +
    '<tr><td style="padding:16px 16px 4px 16px;font-family:Arial,Helvetica,sans-serif;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="font-size:16px;font-weight:bold;color:#0f172a;">' + esc(it.title) + '</td><td align="right" style="font-size:16px;font-weight:bold;color:#0f172a;">' + esc(it.amount_text) + '</td></tr></table>' +
    (it.detail ? '<div style="font-size:13px;color:#64748b;margin-top:4px;">' + esc(it.detail) + '</div>' : '') +
    (it.note ? '<div style="font-size:12px;color:#845F00;margin-top:6px;">Note: ' + esc(it.note) + '</div>' : '') +
    '<div style="font-size:14px;font-weight:bold;color:#0f172a;margin:12px 0 10px 0;">' + esc(it.question) + '</div></td></tr>' +
    '<tr><td style="padding:0 16px 16px 16px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>' +
    emailButton(it.url, it.button_label || 'Verify', b.button_color) + '</tr></table></td></tr></table></td></tr>').join('');
  const html = layout(b, subject,
    '<tr><td style="padding:24px 24px 8px 24px;font-family:Arial,Helvetica,sans-serif;"><div style="font-size:22px;font-weight:bold;color:#0f172a;line-height:1.3;">' + esc(heading) + '</div>' +
    '<div style="font-size:14px;color:#475569;line-height:1.5;margin:10px 0 20px 0;">' + esc(intro) + '</div></td></tr>' +
    '<tr><td style="padding:0 24px 8px 24px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">' + cards + '</table></td></tr>');
  const text = [heading, '', intro, '', ...v.items.map((it) => it.title + (it.amount_text ? ' – ' + it.amount_text : '') + (it.detail ? ' (' + it.detail + ')' : '') +
    '\n  ' + it.question + (it.note ? '\n  Note: ' + it.note : '') + '\n  ' + (it.button_label || 'Verify') + ': ' + it.url + '\n')].join('\n');
  return { subject, html, text };
}

// ---------- verification-code ----------
export interface CodeEmailVars { name?: string; code: string; minutes: number; where?: string }
export function verificationCodeEmail(b: Branding, v: CodeEmailVars): RenderedEmail {
  const subject = 'Your ' + b.product + ' verification code';
  const where = v.where || 'the page you opened from the email';
  const html = layout(b, subject,
    '<tr><td style="padding:24px;font-family:Arial,Helvetica,sans-serif;color:#0f172a;"><div style="font-size:16px;">Hi ' + esc(firstName(v.name)) + ', your verification code is:</div>' +
    '<div style="font-size:34px;font-weight:bold;letter-spacing:8px;margin:16px 0;color:' + color(b.button_color, '#05164D') + ';">' + esc(v.code) + '</div>' +
    '<div style="font-size:13px;color:#64748b;line-height:1.5;">Enter it on ' + esc(where) + '. It works for ' + v.minutes + ' minutes. If you did not ask for a code, you can ignore this email.</div></td></tr>', 480);
  const text = 'Hi ' + firstName(v.name) + ', your ' + b.product + ' verification code is ' + v.code + '. It works for ' + v.minutes + ' minutes. If you did not ask for it, ignore this email.';
  return { subject, html, text };
}

// ---------- notice ----------
export interface NoticeEmailVars { subject: string; heading?: string; body: string; button?: { label: string; url: string } }
export function noticeEmail(b: Branding, v: NoticeEmailVars): RenderedEmail {
  const paras = String(v.body).split(/\n{2,}/).map((p) => '<p style="margin:0 0 12px 0;">' + esc(p).replace(/\n/g, '<br>') + '</p>').join('');
  const html = layout(b, v.subject,
    '<tr><td style="padding:24px 24px 8px 24px;font-family:Arial,Helvetica,sans-serif;color:#0f172a;">' +
    (v.heading ? '<div style="font-size:22px;font-weight:bold;line-height:1.3;margin-bottom:12px;">' + esc(v.heading) + '</div>' : '') +
    '<div style="font-size:14px;color:#475569;line-height:1.5;">' + paras + '</div>' +
    (v.button ? '<table role="presentation" width="220" cellpadding="0" cellspacing="0" style="margin:8px 0 16px 0;"><tr>' + emailButton(v.button.url, v.button.label, b.button_color) + '</tr></table>' : '') +
    '</td></tr>');
  const text = [v.heading, v.body, v.button ? v.button.label + ': ' + v.button.url : ''].filter(Boolean).join('\n\n');
  return { subject: v.subject, html, text };
}

export type TemplateName = 'approval-request' | 'verification-code' | 'notice';
export class TemplateError extends Error { constructor(m: string) { super(m); this.name = 'TemplateError'; } }

/** Renders a template by name from loosely typed variables (as they arrive in an API call), checking what it needs. */
export function renderTemplate(name: TemplateName, b: Branding, vars: Record<string, unknown> = {}): RenderedEmail {
  const s = (k: string) => (typeof vars[k] === 'string' ? (vars[k] as string) : undefined);
  if (name === 'verification-code') {
    const code = s('code'); if (!code || !/^[0-9A-Za-z]{4,10}$/.test(code)) throw new TemplateError('verification-code needs variables.code (4–10 letters or digits)');
    return verificationCodeEmail(b, { name: s('name'), code, minutes: Number(vars.minutes) || 10, where: s('where') });
  }
  if (name === 'notice') {
    const subject = s('subject'), body = s('body');
    if (!subject || !body) throw new TemplateError('notice needs variables.subject and variables.body');
    const btn = vars.button as { label?: unknown; url?: unknown } | undefined;
    const button = btn && typeof btn.label === 'string' && typeof btn.url === 'string' && /^https?:\/\//.test(btn.url) ? { label: btn.label, url: btn.url } : undefined;
    return noticeEmail(b, { subject, heading: s('heading'), body, button });
  }
  const items = Array.isArray(vars.items) ? vars.items : [];
  const ok = items.length > 0 && items.every((it: any) => it && typeof it.title === 'string' && typeof it.question === 'string' && typeof it.url === 'string' && /^https?:\/\//.test(it.url));
  if (!ok) throw new TemplateError('approval-request needs variables.items: [{ title, question, url (http/https), amount_text?, detail?, note? }]');
  return approvalRequestEmail(b, { name: s('name'), subject: s('subject'), heading: s('heading'), intro: s('intro'), items: items as ApprovalEmailItem[] });
}

// ---------- sending ----------
/** 'smtp' sends; 'log' only records the email (local development and tests: nothing leaves the server). */
export type Transport =
  | { kind: 'smtp'; smtp: SmtpConfig; from: Address }
  | { kind: 'log'; from: Address; onLog?: (m: MailMessage) => void };

export interface Delivery { status: 'sent' | 'logged'; messageId: string }

export class Mailer {
  private t: Transport;
  constructor(t: Transport) { this.t = t; }
  get from(): Address { return this.t.from; }
  async send(m: Omit<MailMessage, 'from'> & { from?: Address }): Promise<Delivery> {
    const msg: MailMessage = { ...m, from: m.from || this.t.from };
    if (this.t.kind === 'log') {
      this.t.onLog?.(msg);
      return { status: 'logged', messageId: '<logged-' + Date.now().toString(36) + '@localhost>' };
    }
    const r = await smtpSend(this.t.smtp, msg);
    return { status: 'sent', messageId: r.messageId };
  }
}
