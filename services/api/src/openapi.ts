// openapi.json, built from the same Zod schemas the API validates with, so the document can't drift from the code.
import { z } from 'zod';
import { ENDPOINTS, API_VERSION } from '@mysage/contracts';

export function buildOpenApi(serverUrl = 'http://localhost:4000'): Record<string, unknown> {
  // Every schema with .meta({ id }) becomes a component; request shapes are documented as callers send them.
  const { schemas } = z.toJSONSchema(z.globalRegistry, { io: 'input', unrepresentable: 'any', uri: (id) => '#/components/schemas/' + id }) as { schemas: Record<string, any> };
  for (const s of Object.values(schemas)) { delete s.$schema; delete s.$id; }
  const ref = (schema: unknown) => {
    const id = z.globalRegistry.get(schema as z.ZodType)?.id;
    return id ? { $ref: '#/components/schemas/' + id } : {};
  };
  const errorResponse = { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } };
  const paths: Record<string, Record<string, unknown>> = {};
  for (const e of ENDPOINTS) {
    const params = [...e.path.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    const op: Record<string, unknown> = {
      summary: e.summary,
      operationId: e.method + e.path.replace(/\/v1/, '').replace(/[{}]/g, '').split('/').filter(Boolean).map((x) => x[0].toUpperCase() + x.slice(1)).join(''),
      security: [{ apiKey: [] }],
      ...(params.length || (e.method === 'post' && e.path === '/v1/emails') ? { parameters: [...params,
        ...(e.path === '/v1/emails' ? [{ name: 'Idempotency-Key', in: 'header', required: false, description: 'Same key within 24 h returns the first result instead of sending again', schema: { type: 'string', maxLength: 256 } }] : [])] } : {}),
      ...('body' in e && e.body ? { requestBody: { required: true, content: { 'application/json': { schema: ref(e.body) } } } } : {}),
      responses: {
        [String(e.status)]: e.status === 204 ? { description: 'Done (no content)' } : 'response' in e && e.response
          ? { description: 'OK', content: { 'application/json': { schema: ref(e.response) } } }
          : { description: 'File bytes', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } },
        default: errorResponse
      }
    };
    (paths[e.path] ??= {})[e.method] = op;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'mySage services', version: API_VERSION,
      description: 'Shared services for mySage platforms: email, MIME parsing, invoice extraction, approvals by email, Microsoft 365 mail and files. ' +
        'Authenticate with "Authorization: Bearer msk_…". Approval answers and finished mailbox scans are POSTed to your callback_url, signed with X-MySage-Signature: sha256=HMAC(body, webhook secret).'
    },
    servers: [{ url: serverUrl }],
    components: { securitySchemes: { apiKey: { type: 'http', scheme: 'bearer' } }, schemas },
    paths
  };
}
