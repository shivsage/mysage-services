// The HTTP server: API-key auth, the /v1 routes, the hosted approval pages (/a/…) and the Microsoft callback.
import http from 'node:http';
import crypto from 'node:crypto';
import { createApprovalPages } from '@mysage/approvals';
import { ApiError, DEFAULT_JSON_LIMIT, match, parse, readBody, sendError, sendJson, type Route } from './http.ts';
import { Services, type ServiceOptions } from './services.ts';
import { emailRoutes } from './routes/emails.ts';
import { documentRoutes } from './routes/documents.ts';
import { approvalRoutes } from './routes/approvals.ts';
import { microsoftRoutes, microsoftCallback } from './routes/microsoft.ts';
import { buildOpenApi } from './openapi.ts';

export function createApp(o: ServiceOptions) {
  const s = new Services(o);
  const routes: Route[] = [...emailRoutes(s), ...documentRoutes(s), ...approvalRoutes(s), ...microsoftRoutes(s)];
  const pages = createApprovalPages({ engine: s.engine, branding: (id) => s.tenant(id).branding, basePath: '/a' });
  let openapi: string | null = null;

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', 'http://local');
    const method = req.method || 'GET';

    if (url.pathname === '/healthz') return sendJson(res, 200, { ok: true });
    if (url.pathname === '/openapi.json' && method === 'GET') {
      openapi ??= JSON.stringify(buildOpenApi(s.publicUrl), null, 2);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }); res.end(openapi); return;
    }
    if (url.pathname === '/oauth/microsoft/callback' && method === 'GET') return microsoftCallback(s, req, res, url);
    if (await pages(req, res)) return;
    if (!url.pathname.startsWith('/v1/')) throw new ApiError('not_found', 'Not found');

    const auth = String(req.headers.authorization || '');
    const key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : String(req.headers['x-api-key'] || '');
    const tenant = key ? s.tenants.byApiKey(key) : undefined;
    if (!tenant) throw new ApiError('unauthorized', key ? 'This API key is not valid' : 'Send your API key as "Authorization: Bearer msk_…"');

    const m = match(routes, method, url.pathname);
    if (m === 'method') throw new ApiError('not_found', method + ' is not supported on ' + url.pathname);
    if (!m) throw new ApiError('not_found', 'No endpoint ' + method + ' ' + url.pathname);

    const out = await m.route.handler({
      req, res, url, params: m.params, tenant,
      json: async (schema, limit = DEFAULT_JSON_LIMIT) => {
        if (!/^application\/json\b/i.test(String(req.headers['content-type'] || '')) && Number(req.headers['content-length'] || 0) > 0) {
          throw new ApiError('validation_failed', 'Send the body as JSON (content-type: application/json)');
        }
        const raw = (await readBody(req, limit)).toString('utf8');
        let body: unknown = {};
        if (raw.trim()) { try { body = JSON.parse(raw); } catch { throw new ApiError('validation_failed', 'The body is not valid JSON'); } }
        return parse(schema, body);
      },
      query: (schema) => parse(schema, Object.fromEntries(url.searchParams))
    });
    if (out) sendJson(res, out.status, out.body);
  }

  const server = http.createServer((req, res) => {
    const started = Date.now();
    res.setHeader('x-request-id', crypto.randomBytes(8).toString('hex'));
    handle(req, res).catch((e) => {
      const err = e instanceof ApiError ? e : new ApiError('internal_error', 'Something went wrong on our side');
      if (!(e instanceof ApiError)) s.log('Error on ' + req.method + ' ' + req.url + ': ' + (e?.stack || e));
      if (res.headersSent) { res.destroy(); return; }
      sendError(res, err);
    }).finally(() => {
      if (process.env.LOG_REQUESTS === '1') s.log(req.method + ' ' + (req.url || '').split('?')[0] + ' ' + res.statusCode + ' ' + (Date.now() - started) + 'ms');
    });
  });
  server.requestTimeout = 5 * 60_000; // extraction of large files can take a while
  return { server, services: s };
}
