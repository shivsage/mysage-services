// The one way apps should call mySage services. Every method maps to one fixed /v1 endpoint, with types from
// @mysage/contracts. Errors come back as MySageApiError with the API's code and message.
import crypto from 'node:crypto';
import type {
  SendEmailRequest, EmailRecord, Suppression, AddSuppressionRequest, ListSuppressionsResponse, ParseEmailRequest, ParsedEmail, ExtractInvoicesRequest, ExtractInvoicesResponse, ExtractDocumentsRequest, ExtractDocumentsResponse,
  ScanDocumentsRequest, ScanSummary, DocumentScan, ListMailboxesResponse,
  CreateApprovalsRequest, CreateApprovalsResponse, Approval, ApprovalWebhook, MailboxStatus, ConnectMailboxRequest,
  ListMessagesQuery, ListMessagesResponse, UploadFileRequest, StoredFile, ListFilesQuery, ListFilesResponse
} from '@mysage/contracts';

export interface ClientOptions {
  baseUrl: string;            // e.g. https://services.mysage.example
  apiKey: string;             // msk_… from the service admin
  fetch?: typeof fetch;       // for tests
  timeoutMs?: number;         // default 120 s (extraction can be slow)
}

export class MySageApiError extends Error {
  status: number; code: string; details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message); this.name = 'MySageApiError'; this.status = status; this.code = code; this.details = details;
  }
}

export function createClient(o: ClientOptions) {
  const base = o.baseUrl.replace(/\/+$/, '');
  const f = o.fetch || fetch;
  const q = (p: Record<string, unknown>) => {
    const s = new URLSearchParams();
    for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== null) s.set(k, String(v));
    const t = s.toString(); return t ? '?' + t : '';
  };
  async function call<T>(method: string, path: string, body?: unknown, raw = false, extra: Record<string, string> = {}): Promise<T> {
    let r: Response;
    try {
      r = await f(base + path, {
        method, signal: AbortSignal.timeout(o.timeoutMs || 120_000),
        headers: { authorization: 'Bearer ' + o.apiKey, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...extra },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch (e: any) { throw new MySageApiError(0, 'unreachable', 'Could not reach mySage services: ' + e.message); }
    if (r.ok && raw) return Buffer.from(await r.arrayBuffer()) as T;
    const b: any = await r.json().catch(() => null);
    if (!r.ok) throw new MySageApiError(r.status, b?.error?.code || 'http_' + r.status, b?.error?.message || 'HTTP ' + r.status, b?.error?.details);
    return b as T;
  }
  const id = encodeURIComponent;
  return {
    emails: {
      /** Sends (201) or schedules (202, with scheduled_at). Pass idempotencyKey to make retries safe for 24 hours. */
      send: (req: SendEmailRequest, opts: { idempotencyKey?: string } = {}) =>
        call<EmailRecord>('POST', '/v1/emails', req, false, opts.idempotencyKey ? { 'idempotency-key': opts.idempotencyKey } : {}),
      get: (emailId: string) => call<EmailRecord>('GET', '/v1/emails/' + id(emailId)),
      cancel: (emailId: string) => call<EmailRecord>('POST', '/v1/emails/' + id(emailId) + '/cancel')
    },
    suppressions: {
      list: (email?: string) => call<ListSuppressionsResponse>('GET', '/v1/suppressions' + q({ email })),
      add: (req: AddSuppressionRequest) => call<Suppression>('POST', '/v1/suppressions', req),
      remove: (email: string) => call<null>('DELETE', '/v1/suppressions/' + id(email))
    },
    mime: {
      parse: (req: ParseEmailRequest) => call<ParsedEmail>('POST', '/v1/mime/parse', req)
    },
    extract: {
      invoices: (req: ExtractInvoicesRequest) => call<ExtractInvoicesResponse>('POST', '/v1/extract/invoices', req),
      documents: (req: ExtractDocumentsRequest) => call<ExtractDocumentsResponse>('POST', '/v1/extract/documents', req)
    },
    scans: {
      /** Starts a background scan of a connected mailbox; poll get() or wait for the scan.finished webhook. */
      start: (req: ScanDocumentsRequest) => call<ScanSummary>('POST', '/v1/documents/scan', req),
      get: (scanId: string) => call<DocumentScan>('GET', '/v1/documents/scans/' + id(scanId)),
      cancel: (scanId: string) => call<ScanSummary>('POST', '/v1/documents/scans/' + id(scanId) + '/cancel')
    },
    approvals: {
      create: (req: CreateApprovalsRequest) => call<CreateApprovalsResponse>('POST', '/v1/approvals', req),
      get: (approvalId: string) => call<Approval>('GET', '/v1/approvals/' + id(approvalId)),
      cancel: (approvalId: string) => call<Approval>('POST', '/v1/approvals/' + id(approvalId) + '/cancel')
    },
    mailboxes: {
      list: () => call<ListMailboxesResponse>('GET', '/v1/mailboxes'),
      microsoft: {
        status: () => call<MailboxStatus>('GET', '/v1/mailboxes/microsoft'),
        connect: (req: ConnectMailboxRequest = {}) => call<{ auth_url: string }>('POST', '/v1/mailboxes/microsoft/connect', req),
        listMessages: (query: ListMessagesQuery) => call<ListMessagesResponse>('GET', '/v1/mailboxes/microsoft/messages' + q(query)),
        getMessage: (messageId: string) => call<ParsedEmail>('GET', '/v1/mailboxes/microsoft/messages/' + id(messageId))
      }
    },
    files: {
      upload: (req: UploadFileRequest) => call<StoredFile>('POST', '/v1/files', req),
      list: (query: ListFilesQuery = {}) => call<ListFilesResponse>('GET', '/v1/files' + q(query)),
      download: (driveId: string, fileId: string) => call<Buffer>('GET', '/v1/files/' + id(driveId) + '/' + id(fileId) + '/content', undefined, true)
    }
  };
}
export type MySageClient = ReturnType<typeof createClient>;

/** Signs a webhook body (used by the service; exported so both sides agree). */
export function signWebhook(secret: string, body: string): string {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}
/**
 * Checks the X-MySage-Signature header of a webhook against the raw request body, and parses it.
 * Returns null when the signature is wrong (answer 401 and ignore the request).
 * For scans use verifyWebhook<ScanWebhook>(…), or check `event` when one URL receives both kinds.
 */
export function verifyWebhook<T = ApprovalWebhook>(secret: string, rawBody: string | Buffer, signature: string | undefined | null): T | null {
  if (!signature) return null;
  const want = Buffer.from(signWebhook(secret, rawBody.toString()));
  const got = Buffer.from(String(signature));
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  try { return JSON.parse(rawBody.toString()) as T; } catch { return null; }
}
