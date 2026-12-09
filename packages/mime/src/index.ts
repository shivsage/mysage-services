// Reading an email (MIME). From SaaS-Recon mail.js. Handles base64 and quoted-printable bodies, any charset,
// encoded header words (=?UTF-8?B?...?=), RFC 2231 file names, HTML-only emails and forwarded emails
// (message/rfc822 parts). No dependencies: Buffer and TextDecoder only.

export interface Attachment {
  filename: string;
  contentType: string;
  data: Buffer;
  inline: boolean; // shown inside the email (logos, signatures) rather than attached
}
export interface ParsedMessage {
  from: string;
  to: string;
  subject: string;
  date: string | null; // ISO
  messageId: string;
  text: string;        // plain text, or the HTML turned into text when that is longer
  attachments: Attachment[];
}

type Headers = Record<string, string>;

function decodeCharset(bytes: Uint8Array, charset?: string): string {
  let cs = String(charset || 'utf-8').trim().toLowerCase().replace(/^"|"$/g, '');
  if (cs === 'utf8' || cs === 'us-ascii' || cs === 'ascii') cs = 'utf-8';
  if (cs === 'ks_c_5601-1987') cs = 'euc-kr';
  try { return new TextDecoder(cs).decode(bytes); } catch { return new TextDecoder('utf-8').decode(bytes); }
}
function qpBytes(input: string, underscoreIsSpace: boolean): Buffer {
  let s = underscoreIsSpace ? input.replace(/_/g, ' ') : input;
  s = s.replace(/=\r?\n/g, '');
  const out = Buffer.alloc(s.length); let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 61 && /^[0-9A-Fa-f]{2}$/.test(s.substr(i + 1, 2))) { out[n++] = parseInt(s.substr(i + 1, 2), 16); i += 2; }
    else out[n++] = c & 0xff;
  }
  return out.subarray(0, n);
}
// "=?UTF-8?B?...?=" words in headers; adjacent words are joined before decoding so split characters survive
export function decodeWords(input: string): string {
  const s = String(input || '');
  const re = /=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g;
  let out = '', last = 0, m: RegExpExecArray | null;
  let pending: { cs: string; bytes: Buffer[] } | null = null;
  const flush = () => { if (pending) { out += decodeCharset(Buffer.concat(pending.bytes), pending.cs); pending = null; } };
  while ((m = re.exec(s))) {
    const gap = s.slice(last, m.index);
    if (!(pending && /^\s*$/.test(gap))) { flush(); out += gap; }
    const cs = m[1].split('*')[0].toLowerCase();
    let bytes: Buffer;
    try { bytes = m[2].toUpperCase() === 'B' ? Buffer.from(m[3], 'base64') : qpBytes(m[3], true); } catch { bytes = Buffer.from(m[0], 'latin1'); }
    if (pending && (pending as { cs: string }).cs !== cs) flush();
    if (!pending) pending = { cs, bytes: [] };
    (pending as { bytes: Buffer[] }).bytes.push(bytes);
    last = re.lastIndex;
  }
  flush();
  return out + s.slice(last);
}
function splitHead(buf: Buffer): { headers: Headers; body: Buffer } {
  let i = buf.indexOf('\r\n\r\n'), skip = 4; const j = buf.indexOf('\n\n');
  if (j >= 0 && (i < 0 || j < i)) { i = j; skip = 2; }
  if (buf[0] === 0x0d && buf[1] === 0x0a) { i = 0; skip = 2; } else if (buf[0] === 0x0a) { i = 0; skip = 1; }
  const headText = i < 0 ? buf.toString('latin1') : buf.subarray(0, i).toString('latin1');
  const body = i < 0 ? Buffer.alloc(0) : buf.subarray(i + skip);
  const headers: Headers = {};
  for (const line of headText.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const c = line.indexOf(':'); if (c <= 0) continue;
    const k = line.slice(0, c).trim().toLowerCase(); if (!(k in headers)) headers[k] = line.slice(c + 1).trim();
  }
  return { headers, body };
}
// "text/plain; charset=utf-8; name*=UTF-8''%E2%82%B9.pdf" -> { value, params }
export function parseHeaderValue(v: string): { value: string; params: Record<string, string> } {
  const pieces: string[] = []; let cur = '', q = false;
  for (let i = 0; i < v.length; i++) { const ch = v[i]; if (ch === '"' && v[i - 1] !== '\\') q = !q; if (ch === ';' && !q) { pieces.push(cur); cur = ''; } else cur += ch; }
  pieces.push(cur);
  const value = (pieces.shift() || '').trim().toLowerCase();
  const params: Record<string, string> = {};
  const ext: Record<string, { n: number; enc: boolean; val: string }[]> = {};
  for (const p of pieces) {
    const eq = p.indexOf('='); if (eq < 0) continue;
    let k = p.slice(0, eq).trim().toLowerCase(); let val = p.slice(eq + 1).trim();
    if (val.startsWith('"')) val = val.slice(1, val.endsWith('"') && val.length > 1 ? -1 : undefined).replace(/\\(.)/g, '$1');
    let enc = false; if (k.endsWith('*')) { enc = true; k = k.slice(0, -1); }
    const cm = /^(.+)\*(\d+)$/.exec(k);
    if (cm || enc) { const key = cm ? cm[1] : k; (ext[key] = ext[key] || []).push({ n: cm ? Number(cm[2]) : 0, enc, val }); }
    else params[k] = val;
  }
  for (const k in ext) { // RFC 2231 (long or non-ASCII file names)
    const list = ext[k].sort((a, b) => a.n - b.n); let charset = 'utf-8'; const bytes: Buffer[] = [];
    list.forEach((x, idx) => {
      let val = x.val;
      if (x.enc && idx === 0) { const m = /^([^']*)'[^']*'(.*)$/.exec(val); if (m) { charset = m[1] || charset; val = m[2]; } }
      bytes.push(x.enc ? Buffer.from(val.replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1') : Buffer.from(val, 'latin1'));
    });
    params[k] = decodeCharset(Buffer.concat(bytes), charset);
  }
  return { value, params };
}
function splitMultipart(body: Buffer, boundary: string): Buffer[] {
  const delim = Buffer.from('--' + boundary, 'latin1'); const parts: Buffer[] = [];
  let pos = 0, start = -1;
  for (;;) {
    const i = body.indexOf(delim, pos); if (i < 0) break;
    const after = i + delim.length; const next = body[after];
    const atLineStart = i === 0 || body[i - 1] === 0x0a;
    const endsOk = next === undefined || next === 0x0d || next === 0x0a || next === 0x2d || next === 0x20 || next === 0x09;
    if (!atLineStart || !endsOk) { pos = after; continue; }
    if (start >= 0) { let end = i; if (end > start && body[end - 1] === 0x0a) end--; if (end > start && body[end - 1] === 0x0d) end--; parts.push(body.subarray(start, end)); }
    if (next === 0x2d && body[after + 1] === 0x2d) { start = -1; break; }
    const nl = body.indexOf(0x0a, after); if (nl < 0) { start = -1; break; }
    start = nl + 1; pos = start;
  }
  if (start >= 0 && start < body.length) parts.push(body.subarray(start));
  return parts;
}
function decodeBody(body: Buffer, cte?: string): Buffer {
  const enc = String(cte || '').trim().toLowerCase();
  if (enc === 'base64') return Buffer.from(body.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  if (enc === 'quoted-printable') return qpBytes(body.toString('latin1'), false);
  return body;
}
const ENT: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…', copy: '©', reg: '®', trade: '™', bull: '•', middot: '·', euro: '€', pound: '£', yen: '¥', times: '×', zwnj: '', zwj: '' };
export function htmlToText(h: string): string {
  return h.replace(/<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h[1-6]|table|section|header|footer)\s*>/gi, '\n').replace(/<\/(td|th)\s*>/gi, '\t')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (all, e: string) => {
      if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); try { return String.fromCodePoint(n); } catch { return ''; } }
      const v = ENT[e.toLowerCase()]; return v === undefined ? all : v;
    })
    .replace(/[ \t ​]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

interface Walk { text: string[]; html: string[]; attachments: Attachment[] }
const MAX_DEPTH = 12;
function walk(buf: Buffer, out: Walk, depth: number): void {
  const { headers, body } = splitHead(buf);
  const ct = parseHeaderValue(headers['content-type'] || 'text/plain');
  if (ct.value.startsWith('multipart/') && ct.params.boundary && depth < MAX_DEPTH) { for (const p of splitMultipart(body, ct.params.boundary)) walk(p, out, depth + 1); return; }
  const cd = headers['content-disposition'] ? parseHeaderValue(headers['content-disposition']) : null;
  const data = decodeBody(body, headers['content-transfer-encoding']);
  const filename = decodeWords((cd && cd.params.filename) || ct.params.name || '').replace(/[\r\n]+/g, ' ').trim();
  const disposition = cd ? cd.value : '';
  if (ct.value === 'message/rfc822' && depth < MAX_DEPTH) { // a forwarded email attached whole
    const inner = parse(data, depth + 1);
    out.text.push('\n---------- Attached email ----------\nFrom: ' + inner.from + '\nDate: ' + (inner.date || '') + '\nSubject: ' + inner.subject + '\n\n' + inner.text);
    out.attachments.push(...inner.attachments); return;
  }
  if (disposition !== 'attachment' && !filename && (ct.value === 'text/plain' || ct.value === 'text/html')) {
    (ct.value === 'text/html' ? out.html : out.text).push(decodeCharset(data, ct.params.charset)); return;
  }
  if (ct.value.startsWith('multipart/')) return;
  out.attachments.push({ filename, contentType: ct.value, data, inline: disposition !== 'attachment' && !!headers['content-id'] });
}
function parse(raw: Buffer, depth: number): ParsedMessage {
  const { headers } = splitHead(raw);
  const out: Walk = { text: [], html: [], attachments: [] };
  walk(raw, out, depth);
  const plain = out.text.join('\n\n').trim(); const fromHtml = htmlToText(out.html.join('\n'));
  const hdr = (k: string) => { const v = headers[k] || ''; const u = Buffer.from(v, 'latin1').toString('utf8'); return decodeWords(u.includes('�') ? v : u).trim(); };
  const date = Date.parse(headers.date || '');
  return {
    from: hdr('from'), to: hdr('to'), subject: hdr('subject'), date: isNaN(date) ? null : new Date(date).toISOString(),
    messageId: (headers['message-id'] || '').replace(/\s+/g, ''),
    text: fromHtml.length > plain.length ? fromHtml : plain, attachments: out.attachments
  };
}

/** Reads one raw email (the full MIME source, as downloaded from IMAP or Microsoft Graph). */
export function parseMessage(raw: Uint8Array | string): ParsedMessage {
  return parse(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array), 0);
}

const EXT_BY_TYPE: Record<string, string> = { 'application/pdf': '.pdf', 'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/heic': '.heic', 'text/plain': '.txt', 'text/csv': '.csv', 'application/zip': '.zip' };
/**
 * The attachments worth keeping as documents: drops pictures shown inside the email (logos, signatures) but keeps
 * inline PDFs, and gives every file a name with an extension ("attachment-2.pdf" when the email has none).
 */
export function documentAttachments(attachments: Attachment[]): Attachment[] {
  const out: Attachment[] = [];
  attachments.forEach((a, i) => {
    const hasExt = /\.[a-z0-9]{1,5}$/i.test(a.filename);
    const isPdf = /\.pdf$/i.test(a.filename) || a.contentType === 'application/pdf';
    if (a.inline && !isPdf) return;
    let filename = a.filename || 'attachment-' + (i + 1);
    if (!hasExt) filename += EXT_BY_TYPE[a.contentType] || '';
    out.push({ ...a, filename });
  });
  return out;
}
