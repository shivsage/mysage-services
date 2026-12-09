// HTTP plumbing: errors in one shape, JSON bodies with size limits, schema validation, and a tiny router.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { z } from 'zod';
import type { Tenant } from './tenants.ts';

export type ErrorCode = 'unauthorized' | 'forbidden' | 'not_found' | 'validation_failed' | 'conflict' | 'rate_limited' |
  'payload_too_large' | 'not_configured' | 'upstream_error' | 'internal_error';
const STATUS: Record<ErrorCode, number> = {
  unauthorized: 401, forbidden: 403, not_found: 404, validation_failed: 422, conflict: 409, rate_limited: 429,
  payload_too_large: 413, not_configured: 409, upstream_error: 502, internal_error: 500
};

export class ApiError extends Error {
  code: ErrorCode; status: number; details?: unknown;
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message); this.name = 'ApiError'; this.code = code; this.status = STATUS[code]; this.details = details;
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
export function sendError(res: ServerResponse, e: ApiError): void {
  sendJson(res, e.status, { error: { code: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) } });
}

export function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (declared > limit) { reject(new ApiError('payload_too_large', 'The request body is larger than ' + Math.round(limit / 1048576) + ' MB')); req.resume(); return; }
    const chunks: Buffer[] = []; let size = 0; let over = false;
    req.on('data', (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > limit) { over = true; reject(new ApiError('payload_too_large', 'The request body is larger than ' + Math.round(limit / 1048576) + ' MB')); }
      else chunks.push(c);
    });
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks)); });
    req.on('error', reject);
  });
}

/** Validates against a contract schema; a bad request becomes 422 validation_failed listing each problem. */
export function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const details = r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
  throw new ApiError('validation_failed', 'The request is not valid: ' + details.map((d) => (d.path ? d.path + ': ' : '') + d.message).join('; '), details);
}

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  tenant: Tenant;
  json: <S extends z.ZodType>(schema: S, limitBytes?: number) => Promise<z.output<S>>;
  /** Like json, and also the raw body text (for idempotency). */
  jsonRaw: <S extends z.ZodType>(schema: S, limitBytes?: number) => Promise<{ data: z.output<S>; raw: string }>;
  query: <S extends z.ZodType>(schema: S) => z.output<S>;
}
export type Handler = (ctx: Ctx) => Promise<{ status: number; body?: unknown; headers?: Record<string, string> } | void>;
export interface Route { method: string; pattern: RegExp; keys: string[]; handler: Handler }

/** route('GET', '/v1/emails/{id}', handler) */
export function route(method: string, path: string, handler: Handler): Route {
  const keys: string[] = [];
  const pattern = new RegExp('^' + path.replace(/\{(\w+)\}/g, (_, k: string) => { keys.push(k); return '([^/]+)'; }) + '$');
  return { method, pattern, keys, handler };
}
export function match(routes: Route[], method: string, pathname: string): { route: Route; params: Record<string, string> } | 'method' | null {
  let pathMatched = false;
  for (const r of routes) {
    const m = r.pattern.exec(pathname);
    if (!m) continue;
    pathMatched = true;
    if (r.method !== method) continue;
    const params: Record<string, string> = {};
    r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
    return { route: r, params };
  }
  return pathMatched ? 'method' : null;
}

export const DEFAULT_JSON_LIMIT = 2 * 1024 * 1024;
export const FILE_JSON_LIMIT = 40 * 1024 * 1024; // routes that take base64 files

/** Base64 to bytes, refusing text that is not base64. */
export function fromBase64(s: string, what: string): Buffer {
  const clean = s.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(clean)) throw new ApiError('validation_failed', what + ' is not base64');
  return Buffer.from(clean, clean.includes('-') || clean.includes('_') ? 'base64url' : 'base64');
}
