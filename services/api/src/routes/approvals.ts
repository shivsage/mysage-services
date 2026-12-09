// Approvals: POST /v1/approvals, GET /v1/approvals/{id}, POST /v1/approvals/{id}/cancel
import { CreateApprovalsRequest } from '@mysage/contracts';
import { approvalRequestEmail } from '@mysage/notify';
import { ApprovalError, publicApproval } from '@mysage/approvals';
import { ApiError, route, type Route } from '../http.ts';
import type { Services, StoredEmail } from '../services.ts';

const publicEmail = ({ tenant_id: _t, ...r }: StoredEmail) => r;
const mapErr = (e: unknown): never => {
  if (e instanceof ApprovalError) throw new ApiError(e.code, e.message);
  throw e;
};

export function approvalRoutes(s: Services): Route[] {
  return [
    route('POST', '/v1/approvals', async ({ json, tenant }) => {
      const r = await json(CreateApprovalsRequest);
      s.mailer(tenant); // fails early with not_configured
      const recs = await s.engine.create(tenant.id, r, s.publicUrl + '/a');
      const m = approvalRequestEmail(tenant.branding, {
        name: r.recipient.name, subject: r.email.subject, heading: r.email.heading, intro: r.email.intro,
        items: recs.map((x) => ({ title: x.item.title, amount_text: x.item.amount_text, detail: x.item.detail, question: x.item.question, note: x.item.note, url: x.url }))
      });
      const email = await s.sendEmail(tenant, { to: [r.recipient], subject: m.subject, html: m.html, text: m.text });
      if (email.status === 'failed') {
        for (const x of recs) await s.engine.cancel(tenant.id, x.id); // their links must not work: nobody got them
        throw new ApiError('upstream_error', 'The approval email could not be sent: ' + email.error, { email: publicEmail(email) });
      }
      return { status: 201, body: { approvals: recs.map(publicApproval), email: publicEmail(email) } };
    }),
    route('GET', '/v1/approvals/{id}', async ({ params, tenant }) => {
      const r = await s.engine.get(tenant.id, params.id).catch(mapErr);
      return { status: 200, body: publicApproval(r) };
    }),
    route('POST', '/v1/approvals/{id}/cancel', async ({ params, tenant }) => {
      const r = await s.engine.cancel(tenant.id, params.id).catch(mapErr);
      return { status: 200, body: publicApproval(r) };
    })
  ];
}
