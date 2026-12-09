// Notification: POST /v1/emails, GET /v1/emails/{id}, POST /v1/emails/{id}/cancel,
// and the suppression list: GET/POST /v1/suppressions, DELETE /v1/suppressions/{email}
import { SendEmailRequest, AddSuppressionRequest } from '@mysage/contracts';
import { renderTemplate, TemplateError } from '@mysage/notify';
import { ApiError, FILE_JSON_LIMIT, fromBase64, route, type Route } from '../http.ts';
import { publicEmail, type OutgoingEmail } from '../email.ts';
import type { Services } from '../services.ts';

const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024; // total, before base64: what Gmail accepts

export function emailRoutes(s: Services): Route[] {
  return [
    route('POST', '/v1/emails', async ({ jsonRaw, tenant, req }) => {
      const { data: r, raw } = await jsonRaw(SendEmailRequest, FILE_JSON_LIMIT);
      const key = req.headers['idempotency-key'];
      const out = await s.emails.idempotent(tenant, Array.isArray(key) ? key[0] : key, raw, async () => {
        let subject = r.subject || '', html = r.html, text = r.text;
        if (r.template) {
          try { ({ subject, html, text } = renderTemplate(r.template, tenant.branding, r.variables || {})); }
          catch (e) { if (e instanceof TemplateError) throw new ApiError('validation_failed', e.message); throw e; }
          if (r.subject) subject = r.subject; // your subject wins over the template's
        }
        const attachments = (r.attachments || []).map((a, i) => ({
          filename: a.name, contentType: a.content_type, content: fromBase64(a.content_base64, 'attachments.' + i + '.content_base64'),
          inline: a.disposition === 'inline', contentId: a.content_id
        }));
        if (attachments.reduce((n, a) => n + a.content.length, 0) > MAX_ATTACHMENT_BYTES) throw new ApiError('payload_too_large', 'Attachments may total at most 25 MB');
        const m: OutgoingEmail = {
          to: r.to, cc: r.cc, bcc: r.bcc, replyTo: r.reply_to, subject, html, text, attachments,
          from: s.emails.resolveFrom(tenant, r.from), stream: r.stream, priority: r.priority, headers: r.headers,
          inReplyTo: r.in_reply_to, references: r.references, tags: r.tags, metadata: r.metadata,
          listUnsubscribe: r.list_unsubscribe && { url: r.list_unsubscribe.url, mailto: r.list_unsubscribe.mailto, oneClick: r.list_unsubscribe.one_click }
        };
        if (r.scheduled_at && Date.parse(r.scheduled_at) > Date.now() + 5_000) {
          return { status: 202, body: publicEmail(await s.emails.schedule(tenant, m, r.scheduled_at)) };
        }
        const rec = await s.emails.send(tenant, m);
        if (rec.status === 'failed') throw new ApiError('upstream_error', 'The email could not be sent: ' + rec.error, { email: publicEmail(rec) });
        return { status: 201, body: publicEmail(rec) };
      });
      return { status: out.status, body: out.body, headers: out.replayed ? { 'idempotent-replayed': 'true' } : undefined };
    }),
    route('GET', '/v1/emails/{id}', async ({ params, tenant }) => ({ status: 200, body: publicEmail(await s.emails.get(tenant, params.id)) })),
    route('POST', '/v1/emails/{id}/cancel', async ({ params, tenant }) => ({ status: 200, body: publicEmail(await s.emails.cancel(tenant, params.id)) })),

    route('GET', '/v1/suppressions', async ({ tenant, url }) => ({ status: 200, body: { suppressions: await s.emails.listSuppressions(tenant, url.searchParams.get('email') || undefined) } })),
    route('POST', '/v1/suppressions', async ({ json, tenant }) => ({ status: 201, body: await s.emails.addSuppression(tenant, await json(AddSuppressionRequest)) })),
    route('DELETE', '/v1/suppressions/{email}', async ({ params, tenant }) => {
      if (!(await s.emails.removeSuppression(tenant, params.email))) throw new ApiError('not_found', 'This address is not suppressed');
      return { status: 204 };
    })
  ];
}
