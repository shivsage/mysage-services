// Notification: POST /v1/emails, GET /v1/emails/{id}
import { SendEmailRequest } from '@mysage/contracts';
import { renderTemplate, TemplateError } from '@mysage/notify';
import { ApiError, FILE_JSON_LIMIT, fromBase64, route, type Route } from '../http.ts';
import type { Services, StoredEmail } from '../services.ts';

const publicEmail = ({ tenant_id: _t, ...r }: StoredEmail) => r;

export function emailRoutes(s: Services): Route[] {
  return [
    route('POST', '/v1/emails', async ({ json, tenant }) => {
      const r = await json(SendEmailRequest, FILE_JSON_LIMIT);
      let subject = r.subject || '', html = r.html, text = r.text;
      if (r.template) {
        try { ({ subject, html, text } = renderTemplate(r.template, tenant.branding, r.variables || {})); }
        catch (e) { if (e instanceof TemplateError) throw new ApiError('validation_failed', e.message); throw e; }
        if (r.subject) subject = r.subject; // your subject wins over the template's
      }
      const attachments = (r.attachments || []).map((a, i) => ({ filename: a.name, contentType: a.content_type, content: fromBase64(a.content_base64, 'attachments.' + i + '.content_base64') }));
      const rec = await s.sendEmail(tenant, { to: r.to, cc: r.cc, bcc: r.bcc, replyTo: r.reply_to, subject, html, text, attachments });
      if (rec.status === 'failed') throw new ApiError('upstream_error', 'The email could not be sent: ' + rec.error, { email: publicEmail(rec) });
      return { status: 201, body: publicEmail(rec) };
    }),
    route('GET', '/v1/emails/{id}', async ({ params, tenant }) => {
      const rec = await s.store.get<StoredEmail>('emails', params.id);
      if (!rec || rec.tenant_id !== tenant.id) throw new ApiError('not_found', 'No email with this id');
      return { status: 200, body: publicEmail(rec) };
    })
  ];
}
