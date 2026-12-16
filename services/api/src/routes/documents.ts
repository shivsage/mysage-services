// MIME and Document AI: POST /v1/mime/parse, POST /v1/extract/invoices, POST /v1/extract/documents
import type { z } from 'zod';
import { ParseEmailRequest, ExtractInvoicesRequest, ExtractDocumentsRequest, type ParsedEmail } from '@mysage/contracts';
import { parseMessage, documentAttachments, type ParsedMessage } from '@mysage/mime';
import { readInvoices, readDocuments, GeminiError, type FileInput, type EmailInput, type GeminiConfig } from '@mysage/doc-ai';
import { ApiError, FILE_JSON_LIMIT, fromBase64, route, type Route } from '../http.ts';
import type { Services } from '../services.ts';
import type { Tenant } from '../tenants.ts';

/** This tenant's Gemini settings, or not_configured. */
export function geminiConfig(tenant: Tenant): GeminiConfig {
  if (!tenant.gemini) throw new ApiError('not_configured', 'Gemini is not set up for this tenant (gemini in tenants.json)');
  return { apiKey: tenant.gemini.api_key, model: tenant.gemini.model, apiBase: tenant.gemini.api_base, timeoutMs: tenant.gemini.timeout_ms, thinkingLevel: tenant.gemini.thinking_level };
}

/** A parsed email as the document readers take it: its fields, and its attached documents. */
export function messageInput(m: ParsedMessage): { email: EmailInput; files: FileInput[] } {
  return {
    email: { from: m.from, to: m.to, subject: m.subject, date: m.date, text: m.text },
    files: numberDuplicates(documentAttachments(m.attachments).map((a) => ({ name: a.filename, contentType: a.contentType, data: a.data })))
  };
}
/** Two files with the same name would be ambiguous in the answer: number them. */
function numberDuplicates(files: FileInput[]): FileInput[] {
  const seen = new Map<string, number>();
  for (const f of files) {
    const k = f.name.toLowerCase(); const n = (seen.get(k) || 0) + 1; seen.set(k, n);
    if (n > 1) f.name = f.name.replace(/(\.[^.]*)?$/, ' (' + n + ')$1');
  }
  return files;
}

/** The email and files to read: the email's fields (given, or from the raw MIME), the files given, plus the raw email's documents. */
function documentInput(r: z.output<typeof ExtractInvoicesRequest> | z.output<typeof ExtractDocumentsRequest>): { email?: EmailInput; files: FileInput[] } {
  let email = r.email;
  const files: FileInput[] = r.files.map((f, i) => ({ name: f.name, contentType: f.content_type, data: fromBase64(f.content_base64, 'files.' + i + '.content_base64') }));
  if (r.raw_email_base64) {
    const m = parseMessage(fromBase64(r.raw_email_base64, 'raw_email_base64'));
    email = email || { from: m.from, to: m.to, subject: m.subject, date: m.date, text: m.text };
    for (const a of documentAttachments(m.attachments)) files.push({ name: a.filename, contentType: a.contentType, data: a.data });
  }
  return { email, files: numberDuplicates(files) };
}

const geminiErrors = (e: unknown): never => {
  if (e instanceof GeminiError) throw new ApiError(e.status === 429 ? 'rate_limited' : 'upstream_error', e.message);
  throw e;
};

/** The contract shape of a parsed email. */
export function toParsedEmail(m: ParsedMessage, withContent: boolean): ParsedEmail {
  return {
    from: m.from, to: m.to, subject: m.subject, date: m.date, message_id: m.messageId, text: m.text,
    attachments: m.attachments.map((a) => ({
      filename: a.filename, content_type: a.contentType, size: a.data.length, inline: a.inline,
      ...(withContent ? { content_base64: a.data.toString('base64') } : {})
    }))
  };
}

export function documentRoutes(s: Services): Route[] {
  return [
    route('POST', '/v1/mime/parse', async ({ json }) => {
      const r = await json(ParseEmailRequest, FILE_JSON_LIMIT);
      const raw = fromBase64(r.raw_base64, 'raw_base64');
      return { status: 200, body: toParsedEmail(parseMessage(raw), r.include_attachment_content) };
    }),

    route('POST', '/v1/extract/invoices', async ({ json, tenant }) => {
      const cfg = geminiConfig(tenant);
      const r = await json(ExtractInvoicesRequest, FILE_JSON_LIMIT);
      const { email, files } = documentInput(r);
      const out = await readInvoices(cfg, { email, files, knownVendors: r.known_vendors, categories: r.categories, billingTypes: r.billing_types, context: r.context })
        .catch(geminiErrors);
      return { status: 200, body: out };
    }),

    route('POST', '/v1/extract/documents', async ({ json, tenant }) => {
      const cfg = geminiConfig(tenant);
      const r = await json(ExtractDocumentsRequest, FILE_JSON_LIMIT);
      const { email, files } = documentInput(r);
      const out = await readDocuments(cfg, {
        email, files, documentTypes: r.document_types, mode: r.mode, includeTransactions: r.include_transactions,
        knownVendors: r.known_vendors, categories: r.categories, billingTypes: r.billing_types, context: r.context
      }).catch(geminiErrors);
      return { status: 200, body: out };
    })
  ];
}
