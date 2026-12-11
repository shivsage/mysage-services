// The Gemini plumbing shared by the invoice reader and the document reader: REST calls with retries, model choice,
// which files Gemini can read, and one structured-JSON request.
import path from 'node:path';

export const GEMINI_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.heic': 'image/heic', '.heif': 'image/heif'
};
const MIME_TO_EXT: Record<string, string> = Object.fromEntries(Object.entries(GEMINI_TYPES).map(([e, m]) => [m, e]));
/** Gemini's limit is 20 MB per request; 14 MB of files leaves room for base64. */
export const MAX_INLINE_BYTES = 14 * 1024 * 1024;

export interface GeminiConfig {
  apiKey: string;
  model?: string;          // empty = newest stable gemini-X-flash the key can use
  apiBase?: string;        // default https://generativelanguage.googleapis.com (tests point this at a fake)
  timeoutMs?: number;      // default 60 s per call
  thinkingLevel?: string;  // 'low' | 'medium' | 'high' on Gemini 3 and later
}
export interface EmailInput { from: string; to: string; subject: string; date: string | null; text: string }
export interface FileInput { name: string; contentType?: string; data: Buffer }
export interface SkippedFile { name: string; reason: string }

export class GeminiError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; this.name = 'GeminiError'; }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const base = (c: GeminiConfig) => (c.apiBase || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');

function geminiError(status: number, body: any): GeminiError {
  const msg = body?.error?.message || 'HTTP ' + status;
  if (status === 400 && /api key/i.test(msg)) return new GeminiError(status, 'Gemini did not accept the API key.');
  if (status === 403) return new GeminiError(status, 'Gemini refused the request: ' + msg);
  if (status === 404) return new GeminiError(status, 'Gemini model not found (' + msg + ').');
  if (status === 429) return new GeminiError(status, 'Gemini quota or rate limit reached. Try again in a minute.');
  return new GeminiError(status, 'Gemini error ' + status + ': ' + msg);
}

/** One Gemini REST call, retried twice on 429/500/503. */
export async function gemini(cfg: GeminiConfig, method: 'GET' | 'POST', pathName: string, payload?: unknown): Promise<any> {
  const ms = cfg.timeoutMs || 60000;
  for (let attempt = 0; ; attempt++) {
    let res: Response; let body: any = null;
    try {
      res = await fetch(base(cfg) + pathName, {
        method, headers: { 'content-type': 'application/json', 'x-goog-api-key': cfg.apiKey },
        body: payload ? JSON.stringify(payload) : undefined, signal: AbortSignal.timeout(ms)
      });
    } catch (e: any) {
      throw new GeminiError(0, 'Could not reach Gemini: ' + (e.name === 'TimeoutError' ? 'no answer after ' + Math.round(ms / 1000) + ' seconds' : e.message));
    }
    try { body = await res.json(); } catch { /* not JSON */ }
    if (res.ok) return body;
    if ([429, 500, 503].includes(res.status) && attempt < 2) { await sleep(attempt ? 6000 : 2000); continue; }
    throw geminiError(res.status, body);
  }
}

const modelCache = new Map<string, string>();
/** The newest stable "gemini-X-flash" this key can use (cached per key and API base). */
export async function pickModel(cfg: GeminiConfig): Promise<string> {
  if (cfg.model) return cfg.model;
  const k = base(cfg) + '|' + cfg.apiKey;
  const hit = modelCache.get(k); if (hit) return hit;
  const body = await gemini(cfg, 'GET', '/v1beta/models?pageSize=1000');
  const names: string[] = (body?.models || [])
    .filter((m: any) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m: any) => String(m.name).replace(/^models\//, ''));
  const ver = (n: string) => Number((/^gemini-(\d+(?:\.\d+)?)-flash$/.exec(n) || [])[1] || 0);
  const best = names.filter((n) => ver(n) > 0).sort((a, b) => ver(b) - ver(a))[0] || 'gemini-2.5-flash';
  modelCache.set(k, best);
  return best;
}

/** Checks the key and model; resolves with the model name. */
export async function testGemini(cfg: GeminiConfig): Promise<string> {
  const m = await pickModel(cfg);
  await gemini(cfg, 'GET', '/v1beta/models/' + encodeURIComponent(m));
  return m;
}

/** The content type Gemini should get for a file, or '' if Gemini cannot read it. */
export function readableType(f: { name: string; contentType?: string }): string {
  const ct = (f.contentType || '').toLowerCase().split(';')[0].trim();
  if (MIME_TO_EXT[ct]) return ct;
  return GEMINI_TYPES[path.extname(f.name).toLowerCase()] || '';
}

export type ReadableFile = FileInput & { mime: string };
/** Splits files into the ones Gemini can read (within the size budget) and the ones it cannot; `listed` describes all of them for the prompt. */
export function prepareFiles(files: FileInput[]): { send: ReadableFile[]; skipped: SkippedFile[]; listed: string[] } {
  const send: ReadableFile[] = []; const skipped: SkippedFile[] = [];
  let budget = MAX_INLINE_BYTES;
  const listed = files.map((f) => {
    const mime = readableType(f);
    let note = '';
    if (!mime) { note = ' (this file type cannot be read here)'; skipped.push({ name: f.name, reason: 'unsupported_type' }); }
    else if (f.data.length > budget) { note = ' (too large to read here)'; skipped.push({ name: f.name, reason: 'too_large' }); }
    else { budget -= f.data.length; send.push({ ...f, mime }); }
    return '- ' + f.name + note;
  });
  return { send, skipped, listed };
}

/** The prompt lines that describe an email: its headers, and (if withText) its text, fenced as data. */
export function emailLines(e: EmailInput | undefined, withText = true): string[] {
  if (!e) return ['No email, only files.'];
  return [
    'Email received: ' + (e.date || 'unknown'), 'From: ' + e.from, 'To: ' + e.to, 'Subject: ' + (e.subject || '(no subject)'),
    ...(withText ? ['', 'Email text:', '<<<', (e.text || '(empty)').slice(0, 12000), '>>>'] : [])
  ];
}

/** Gemini content parts: the intro text, then each file as "File: name" followed by its bytes. */
export function contentParts(intro: string, files: ReadableFile[]): any[] {
  const parts: any[] = [{ text: intro }];
  for (const f of files) { parts.push({ text: 'File: ' + f.name }); parts.push({ inlineData: { mimeType: f.mime, data: f.data.toString('base64') } }); }
  return parts;
}

/** One generateContent call that must answer with JSON matching `schema`. */
export async function generateJson(cfg: GeminiConfig, system: string, parts: any[], schema: object): Promise<{ model: string; out: any }> {
  const model = await pickModel(cfg);
  const thinking = cfg.thinkingLevel && !/^gemini-[12]\./.test(model) ? { thinkingConfig: { thinkingLevel: cfg.thinkingLevel.toLowerCase() } } : {};
  const body = await gemini(cfg, 'POST', '/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: schema, ...thinking }
  });
  const cand = body?.candidates?.[0];
  if (!cand) throw new GeminiError(502, 'Gemini returned no answer' + (body?.promptFeedback?.blockReason ? ' (blocked: ' + body.promptFeedback.blockReason + ')' : ''));
  const text = (cand.content?.parts || []).filter((p: any) => !p.thought && p.text).map((p: any) => p.text).join('');
  try { return { model, out: JSON.parse(text) }; } catch {
    throw new GeminiError(502, "Gemini's answer could not be read" + (cand.finishReason && cand.finishReason !== 'STOP' ? ' (' + cand.finishReason + ')' : ''));
  }
}

/** Text from the model, whitespace collapsed and cut to max characters ('' for null). */
export const clean = (v: unknown, max = 120): string => (v == null ? '' : String(v)).replace(/\s+/g, ' ').trim().slice(0, max);
/** A positive amount rounded to 2 decimals, or null. */
export const money = (v: unknown, allowNegative = false): number | null => {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || (!allowNegative && n <= 0)) return null;
  return Math.round(n * 100) / 100;
};
/** YYYY-MM-DD or null. */
export const isoDay = (v: unknown): string | null => { const m = /^\d{4}-\d{2}-\d{2}$/.exec(clean(v, 20)); return m ? m[0] : null; };
/** An ISO 4217 code or ''. */
export const currencyCode = (v: unknown): string => { const c = clean(v, 10).toUpperCase(); return /^[A-Z]{3}$/.test(c) ? c : ''; };
/** A 0–1 confidence. */
export const unit = (v: unknown): number => Math.max(0, Math.min(1, Number(v) || 0));
/** Only the last 4 digits of an account or card number, or ''. Never more, whatever the model returned. */
export const last4 = (v: unknown): string => { const d = clean(v, 60).replace(/\D/g, ''); return d.length >= 4 ? d.slice(-4) : ''; };
/** Matches a source the model named to one of the files sent, or "email". */
export function matchSource(v: unknown, fileNames: string[]): { source: 'file' | 'email'; source_name: string } {
  const s = clean(v, 200).toLowerCase();
  const file = fileNames.find((n) => n.toLowerCase() === s) || (s !== 'email' && fileNames.length === 1 ? fileNames[0] : null);
  return file ? { source: 'file', source_name: file } : { source: 'email', source_name: 'email' };
}
