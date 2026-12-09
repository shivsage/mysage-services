// The hosted pages the Verify button opens: /<base>/<token>, with /code, /verify and /signout. Plain HTML forms,
// no JavaScript, so they work in any mail app's browser. Codes are only sent after the person taps
// "Email me a code", so mail scanners that open links never trigger one. Answers are only saved by POST.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { esc, type Branding } from '@mysage/notify';
import { ApprovalsEngine, ApprovalError, CODE_MINUTES, SESSION_HOURS, type ApprovalRecord } from './engine.ts';

export interface PagesOptions {
  engine: ApprovalsEngine;
  branding: (tenantId: string) => Promise<Branding> | Branding;
  basePath?: string;    // default "/a"
  cookieName?: string;  // default "mysage_approver"
}

export function maskEmail(e: string): string {
  const [u = '', d = ''] = String(e).split('@');
  return (u.length <= 2 ? (u[0] || '') + '*' : u.slice(0, 2) + '*'.repeat(Math.min(6, u.length - 2))) + '@' + d;
}
const first = (r: ApprovalRecord) => esc(String(r.recipient.name || '').trim().split(/\s+/)[0] || 'there');
const hex = (c: string, f: string) => (/^#[0-9a-f]{3,8}$/i.test(c) ? c : f);

function page(b: Branding, title: string, body: string): string {
  const btn = hex(b.button_color, '#05164D'), acc = hex(b.accent_color, '#00648F');
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc(title) + '</title><meta name="robots" content="noindex"><style>' +
    'body{margin:0;background:#f3f4f6;font-family:Inter,"Open Sans",Arial,sans-serif;color:#0f172a}.wrap{max-width:460px;margin:0 auto;padding:20px 16px}' +
    '.bar{background:' + hex(b.header_color, '#8BC53D') + ';color:#fff;font-weight:700;font-size:18px;padding:14px 18px;border-radius:12px 12px 0 0}.card{background:#fff;border-radius:0 0 12px 12px;padding:22px 18px;box-shadow:0 8px 32px rgba(0,0,0,.05)}' +
    'h1{font-size:21px;margin:0 0 6px}.muted{color:#64748b;font-size:13px}.item{border:1px solid #e2e8f0;border-radius:10px;padding:14px;margin:16px 0}.row{display:flex;justify-content:space-between;gap:12px;font-weight:700;font-size:16px}' +
    '.acts{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:8px;margin-top:14px}label.opt{display:flex;align-items:center;justify-content:center;text-align:center;min-height:44px;border:2px solid #cbd5e1;border-radius:8px;padding:8px;font-weight:700;cursor:pointer}' +
    'input[type=radio]{position:absolute;opacity:0}.positive:checked+label{border-color:#49701C;background:rgba(73,112,28,.1);color:#49701C}.negative:checked+label{border-color:#C62026;background:rgba(198,32,38,.08);color:#C62026}.neutral:checked+label{border-color:#3F3F46;background:#F3F4F6;color:#3F3F46}' +
    'input[type=radio]:focus-visible+label{outline:2px solid ' + btn + ';outline-offset:2px}textarea{width:100%;box-sizing:border-box;margin-top:12px;border:1px solid #cbd5e1;border-radius:8px;padding:10px;font:inherit;font-size:14px}' +
    'button{width:100%;margin-top:14px;background:' + btn + ';color:#fff;border:0;border-radius:8px;padding:14px;font-size:15px;font-weight:700;cursor:pointer}button.link{width:auto;margin:0;padding:0;background:none;color:' + acc + ';font-size:13px;font-weight:600;text-decoration:underline}' +
    '.code{width:100%;box-sizing:border-box;margin-top:8px;padding:14px;border:1px solid transparent;border-radius:8px;background:#f3f4f6;font:inherit;font-size:24px;font-weight:700;letter-spacing:.4em;text-align:center}.code:focus{outline:none;box-shadow:0 0 0 2px ' + btn + '}' +
    '.note{margin:14px 0 0;padding:12px;border-radius:8px;font-size:13px;font-weight:600}.note.err{background:#fef2f2;border:1px solid #fee2e2;color:#dc2626}.note.ok{background:#f0f7e6;border:1px solid #d9ecc0;color:#3f6212}' +
    '.badge{display:inline-block;font-size:11px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;padding:4px 10px;border-radius:999px;border:1px solid currentColor}' +
    '.t-positive{color:#49701C}.t-negative{color:#C62026}.t-neutral{color:#3F3F46}a{color:' + acc + '}ul{padding-left:18px}li{margin:6px 0}.foot{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:18px}' +
    '</style></head><body><div class="wrap"><div class="bar">' + esc(b.product) + (b.product_suffix ? ' · ' + esc(b.product_suffix) : '') + '</div><div class="card">' + body + '</div></div></body></html>';
}
const itemBlock = (r: ApprovalRecord) => '<div class="item"><div class="row"><span>' + esc(r.item.title) + '</span><span>' + esc(r.item.amount_text) + '</span></div>' +
  (r.item.detail ? '<div class="muted">' + esc(r.item.detail) + '</div>' : '') + (r.item.note ? '<div class="muted" style="color:#845F00;margin-top:6px">Note: ' + esc(r.item.note) + '</div>' : '') + '</div>';
const badge = (r: ApprovalRecord) => {
  const c = r.choices.find((x) => x.value === r.answer?.value);
  return '<span class="badge t-' + (c?.tone || 'neutral') + '">' + esc(r.answer?.label) + '</span>';
};

export function createApprovalPages(o: PagesOptions) {
  const base = (o.basePath || '/a').replace(/\/+$/, '');
  const cookie = o.cookieName || 'mysage_approver';
  const route = new RegExp('^' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/([A-Za-z0-9_-]{20,64})(?:/(code|verify|signout))?/?$');
  const e = o.engine;

  const readCookie = (req: IncomingMessage) => {
    for (const part of String(req.headers.cookie || '').split(';')) {
      const i = part.indexOf('='); if (i > 0 && part.slice(0, i).trim() === cookie) return decodeURIComponent(part.slice(i + 1).trim());
    }
    return undefined;
  };
  const setCookie = (req: IncomingMessage, value: string, maxAge: number) => {
    const secure = req.headers['x-forwarded-proto'] === 'https' || !!(req.socket as { encrypted?: boolean }).encrypted;
    return cookie + '=' + value + '; Path=' + base + '; HttpOnly; SameSite=Lax; Max-Age=' + maxAge + (secure ? '; Secure' : '');
  };
  const form = (req: IncomingMessage) => new Promise<URLSearchParams>((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0;
    req.on('data', (c: Buffer) => { size += c.length; if (size > 10_000) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });

  const verifyPage = (b: Branding, r: ApprovalRecord, x: { sent?: boolean; error?: string } = {}) => {
    const link = base + '/' + esc(r.token);
    const intro = '<h1>Hi ' + first(r) + ', verify it\'s you</h1><p class="muted">Before you answer, confirm that you own the email address this was sent to: <b>' + esc(maskEmail(r.recipient.email)) + '</b>.</p>' + itemBlock(r);
    const err = x.error ? '<p class="note err" role="alert">' + esc(x.error) + '</p>' : '';
    if (!x.sent) return page(b, 'Verify it\'s you', intro + err + '<form method="post" action="' + link + '/code"><button type="submit">Email me a code</button></form>');
    return page(b, 'Enter your code', intro + '<p class="note ok">We emailed a 6-digit code to ' + esc(maskEmail(r.recipient.email)) + '. It works for ' + CODE_MINUTES + ' minutes.</p>' + err +
      '<form method="post" action="' + link + '/verify"><label class="muted" for="code" style="display:block;margin-top:16px">Verification code</label>' +
      '<input class="code" id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required autofocus placeholder="000000"><button type="submit">Verify</button></form>' +
      '<form method="post" action="' + link + '/code" class="foot"><span class="muted">No email? Check spam, or</span><button type="submit" class="link">send a new code</button></form>');
  };
  const signOutForm = (r: ApprovalRecord) => '<form method="post" action="' + base + '/' + esc(r.token) + '/signout" class="foot"><span class="muted">Verified as ' + esc(r.recipient.email) + '</span><button type="submit" class="link">Not you? Sign out</button></form>';
  const others = async (r: ApprovalRecord) => {
    const list = await e.otherPending(r);
    if (!list.length) return '';
    return '<p class="muted" style="margin-top:20px">Still waiting for your answer:</p><ul>' + list.map((x) => '<li><a href="' + base + '/' + esc(x.token) + '">' + esc(x.item.title) + (x.item.amount_text ? ', ' + esc(x.item.amount_text) : '') + '</a></li>').join('') + '</ul>';
  };
  const answerPage = (b: Branding, r: ApprovalRecord) => {
    const q = r.item.question;
    const opt = (c: ApprovalRecord['choices'][number]) => '<span><input type="radio" class="' + c.tone + '" id="c-' + esc(c.value) + '" name="choice" value="' + esc(c.value) + '" required><label class="opt" for="c-' + esc(c.value) + '">' + esc(c.label) + '</label></span>';
    return page(b, 'Answer: ' + r.item.title, '<h1>Hi ' + first(r) + ', ' + esc(q.charAt(0).toLowerCase() + q.slice(1)) + '</h1><div class="muted">Choose your answer.</div>' + itemBlock(r) +
      '<form method="post" action="' + base + '/' + esc(r.token) + '"><fieldset style="border:0;margin:0;padding:0"><legend class="muted">Your answer</legend><div class="acts">' + r.choices.map(opt).join('') + '</div></fieldset>' +
      (r.allow_note ? '<label class="muted" for="note" style="display:block;margin-top:12px">Anything we should know? (optional)</label><textarea id="note" name="note" rows="3" maxlength="500"></textarea>' : '') +
      '<button type="submit">Submit answer</button></form>' + signOutForm(r));
  };
  const gone = (b: Branding) => page(b, 'Link expired', '<h1>This link is no longer valid</h1><p class="muted">It may have expired or been withdrawn. Please use the latest email you received.</p>');
  const neutral: Branding = { product: 'mySage', product_suffix: '', header_color: '#8BC53D', button_color: '#05164D', accent_color: '#00648F', footer: '' };

  /** Handles the request if it is one of these pages; returns false otherwise. */
  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url || '/', 'http://local');
    const m = route.exec(url.pathname);
    if (!m) return false;
    const [, token, step] = m;
    const html = (code: number, body: string) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' }); res.end(body); return true; };
    const back = (q = '') => { res.writeHead(303, { location: base + '/' + token + q }); res.end(); return true; };

    const r = await e.byToken(token);
    if (!r) return html(404, gone(neutral));
    const b = await o.branding(r.tenant_id);
    const session = readCookie(req);
    const verified = await e.isVerified(r, session);

    if (step === 'code') {
      if (req.method !== 'POST') return back();
      const error = await e.requestCode(r);
      return error ? html(429, verifyPage(b, r, { sent: await e.hasCode(r), error })) : back('?sent=1');
    }
    if (step === 'verify') {
      if (req.method !== 'POST') return back();
      const out = await e.verifyCode(r, (await form(req)).get('code') || '');
      if ('error' in out) return html(400, verifyPage(b, r, { sent: out.resend, error: out.error }));
      res.setHeader('set-cookie', setCookie(req, out.session, SESSION_HOURS * 3600));
      return back();
    }
    if (step === 'signout') {
      await e.signOut(session);
      res.setHeader('set-cookie', setCookie(req, '', 0));
      return back();
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (!verified) return html(200, verifyPage(b, r, { sent: url.searchParams.get('sent') === '1' && await e.hasCode(r) }));
      if (r.answer) return html(200, page(b, 'Already answered', '<h1>Already answered</h1>' + itemBlock(r) + badge(r) +
        (r.answer.note ? '<p class="muted">Your note: ' + esc(r.answer.note) + '</p>' : '') + '<p class="muted">Need to change it? Reply to the email you received.</p>' + await others(r) + signOutForm(r)));
      return html(200, answerPage(b, r));
    }
    if (req.method !== 'POST') return html(405, gone(b));
    if (!verified || r.answer) return back();
    const f = await form(req);
    const value = f.get('choice') || '';
    if (!r.choices.some((c) => c.value === value)) return html(400, answerPage(b, r));
    let done: ApprovalRecord;
    try { done = await e.answer(r, session, value, f.get('note') || ''); }
    catch (err) { if (err instanceof ApprovalError) return back(); throw err; }
    return html(200, page(b, 'Thank you', '<h1>Thanks, ' + first(done) + '!</h1>' + itemBlock(done) + badge(done) +
      '<p class="muted">Your answer has been sent.</p>' + await others(done) + signOutForm(done)));
  };
}
