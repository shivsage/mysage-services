// The v1 API contract of mySage services. Every endpoint's input and output is defined here once:
// the API validates against these schemas, the client SDK is typed from them, and openapi.json is generated
// from them. Changing a field in a way that breaks callers means a new version (/v2), never an edit here.
import { z } from 'zod';

export const API_VERSION = 'v1';

// ---------- shared ----------
export const ErrorCode = z.enum([
  'unauthorized', 'forbidden', 'not_found', 'validation_failed', 'conflict', 'rate_limited',
  'payload_too_large', 'not_configured', 'upstream_error', 'internal_error'
]);
export const ApiErrorBody = z.object({
  error: z.object({
    code: ErrorCode,
    message: z.string(),
    details: z.unknown().optional()
  })
}).meta({ id: 'ApiError' });

export const Recipient = z.object({
  email: z.email(),
  name: z.string().trim().max(120).optional()
}).meta({ id: 'Recipient' });

export const FileContent = z.object({
  name: z.string().trim().min(1).max(200),
  content_type: z.string().max(120).optional(),
  content_base64: z.string().min(1)
}).meta({ id: 'FileContent' });

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

// ---------- Notification: POST /v1/emails, GET /v1/emails/{id}, POST /v1/emails/{id}/cancel ----------
// Everything after `attachments` was added later and is optional, so callers written for the first version keep working.
// Send the header "Idempotency-Key: <your id>" to make retries safe: the same key within 24 hours returns the first result.
export const EmailTemplate = z.enum(['verification-code', 'approval-request', 'notice']);
export const EmailStream = z.enum(['transactional', 'broadcast']); // broadcast = newsletters/announcements: needs list_unsubscribe
export const EmailPriority = z.enum(['high', 'normal', 'low']);

// Headers the service writes itself (or that have their own field) cannot be set through `headers`.
const RESERVED_HEADERS = /^(from|sender|to|cc|bcc|reply-to|subject|date|message-id|mime-version|content-.*|in-reply-to|references|list-unsubscribe(-post)?|importance|priority|x-priority|dkim-signature|received|return-path|x-mysage-.*)$/i;
export const EmailAttachment = FileContent.extend({
  disposition: z.enum(['attachment', 'inline']).default('attachment'),
  content_id: z.string().regex(/^[A-Za-z0-9._@-]{1,78}$/, 'Letters, digits, . _ @ - (max 78)').optional() // for <img src="cid:...">
}).refine((a) => a.disposition !== 'inline' || !!a.content_id, { message: 'An inline attachment needs a content_id' })
  .meta({ id: 'EmailAttachment' });
export const EmailTag = z.object({
  name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'Letters, digits, _ and - (max 64)'),
  value: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/, 'Letters, digits, _ and - (max 256)')
}).meta({ id: 'EmailTag' });
export const ListUnsubscribe = z.object({
  url: z.url({ protocol: /^https$/ }).max(2000),   // must identify the recipient and list; answer POSTs without cookies or redirects
  mailto: z.email().optional(),
  one_click: z.boolean().default(true)              // adds List-Unsubscribe-Post (RFC 8058), required by Gmail/Yahoo for bulk mail
}).meta({ id: 'ListUnsubscribe' });

export const SendEmailRequest = z.object({
  to: z.array(Recipient).min(1).max(50),
  cc: z.array(Recipient).max(50).optional(),
  bcc: z.array(Recipient).max(50).optional(),
  reply_to: Recipient.optional(),
  // Either a template (the service builds a branded email from `variables`) or your own subject and body.
  template: EmailTemplate.optional(),
  variables: z.record(z.string(), z.unknown()).optional(),
  subject: z.string().trim().min(1).max(250).optional(),
  html: z.string().max(1_000_000).optional(),
  text: z.string().max(500_000).optional(),
  attachments: z.array(EmailAttachment).max(10).optional(),
  // --- added in BOA-39 (all optional) ---
  from: Recipient.optional(),                        // must be one of the tenant's allowed senders; default: the tenant's sender
  stream: EmailStream.default('transactional'),
  priority: EmailPriority.default('normal'),
  headers: z.record(z.string().regex(/^X-[A-Za-z0-9-]{1,60}$/i, 'Custom headers must start with X-'), z.string().max(995)).optional()
    .refine((h) => !h || Object.keys(h).length <= 20, { message: 'At most 20 headers' })
    .refine((h) => !h || Object.keys(h).every((k) => !RESERVED_HEADERS.test(k)), { message: 'X-MySage-* headers are reserved' }),
  tags: z.array(EmailTag).max(10).optional(),         // for filtering and statistics; no personal data
  metadata: z.record(z.string().regex(/^[A-Za-z0-9_.-]{1,40}$/), z.string().max(500)).optional()
    .refine((m) => !m || Object.keys(m).length <= 20, { message: 'At most 20 metadata keys' }), // echoed back on the record
  scheduled_at: z.iso.datetime({ offset: true }).optional(), // send later: up to 30 days ahead
  list_unsubscribe: ListUnsubscribe.optional(),
  in_reply_to: z.string().regex(/^<[^<>\s]{3,250}>$/, 'A Message-ID in angle brackets').optional(), // threading
  references: z.array(z.string().regex(/^<[^<>\s]{3,250}>$/)).max(20).optional()
}).refine((r) => r.template || (r.subject && (r.html || r.text)), {
  message: 'Give a template, or a subject with html or text'
}).refine((r) => r.to.length + (r.cc?.length || 0) + (r.bcc?.length || 0) <= 50, {
  message: 'At most 50 recipients in to, cc and bcc together (the limit of SES, Postmark and Resend)', path: ['to']
}).refine((r) => r.stream !== 'broadcast' || !!r.list_unsubscribe, {
  message: 'Broadcast emails need list_unsubscribe', path: ['list_unsubscribe']
}).refine((r) => !r.scheduled_at || (Date.parse(r.scheduled_at) <= Date.now() + 30 * 86400_000), {
  message: 'scheduled_at can be at most 30 days ahead', path: ['scheduled_at']
}).meta({ id: 'SendEmailRequest' });

// logged = test transport, nothing left the server; suppressed = not sent because every recipient is on the suppression list
export const EmailStatus = z.enum(['scheduled', 'sent', 'failed', 'logged', 'cancelled', 'suppressed']);
export const EmailRecord = z.object({
  id: z.string(),
  status: EmailStatus,
  to: z.array(Recipient),
  subject: z.string(),
  message_id: z.string().optional(),
  error: z.string().optional(),
  created_at: z.string(),
  stream: EmailStream.optional(),
  scheduled_at: z.string().optional(),
  sent_at: z.string().optional(),
  suppressed: z.array(z.string()).optional(),          // recipients left out because they are suppressed
  tags: z.array(EmailTag).optional(),
  metadata: z.record(z.string(), z.string()).optional()
}).meta({ id: 'EmailRecord' });

// ---------- Suppressions: /v1/suppressions ----------
// Addresses this tenant must not email: added by hand, or automatically after a hard bounce, complaint or unsubscribe.
export const SuppressionReason = z.enum(['manual', 'hard_bounce', 'complaint', 'unsubscribe']);
export const Suppression = z.object({
  email: z.string(),
  reason: SuppressionReason,
  stream: z.enum(['all', 'transactional', 'broadcast']),
  note: z.string().optional(),
  created_at: z.string()
}).meta({ id: 'Suppression' });
export const AddSuppressionRequest = z.object({
  email: z.email(),
  reason: SuppressionReason.default('manual'),
  stream: z.enum(['all', 'transactional', 'broadcast']).default('all'),
  note: z.string().max(200).optional()
}).meta({ id: 'AddSuppressionRequest' });
export const ListSuppressionsResponse = z.object({ suppressions: z.array(Suppression) }).meta({ id: 'ListSuppressionsResponse' });

// ---------- MIME: POST /v1/mime/parse ----------
export const ParseEmailRequest = z.object({
  raw_base64: z.string().min(1),
  include_attachment_content: z.boolean().default(true)
}).meta({ id: 'ParseEmailRequest' });
export const ParsedAttachment = z.object({
  filename: z.string(),
  content_type: z.string(),
  size: z.number().int(),
  inline: z.boolean(),
  content_base64: z.string().optional()
}).meta({ id: 'ParsedAttachment' });
export const ParsedEmail = z.object({
  from: z.string(),
  to: z.string(),
  subject: z.string(),
  date: z.string().nullable(),
  message_id: z.string(),
  text: z.string(),
  attachments: z.array(ParsedAttachment)
}).meta({ id: 'ParsedEmail' });

// ---------- Document AI: POST /v1/extract/invoices ----------
export const DEFAULT_BILLING_TYPES = ['Subscription', 'Usage-based', 'Fixed commitment', 'One-time'] as const;
// What to read: an email (fields, or the raw MIME), and/or files such as PDF or image documents.
const documentInput = {
  email: z.object({
    from: z.string().default(''),
    to: z.string().default(''),
    subject: z.string().default(''),
    date: z.string().nullable().default(null),
    text: z.string().default('')
  }).optional(),
  raw_email_base64: z.string().optional(),
  files: z.array(FileContent).max(20).default([])
};
// Hints that make the answers match your platform's own lists.
const readingHints = {
  known_vendors: z.array(z.string().max(80)).max(300).default([]),
  categories: z.array(z.string().max(60)).max(50).default(['Software and SaaS', 'Telecom', 'Utilities', 'Rent', 'Other']),
  billing_types: z.array(z.string().max(40)).min(1).max(20).default([...DEFAULT_BILLING_TYPES]),
  context: z.string().max(300).optional() // e.g. "the accounts mailbox of a company in India"
};
const hasInput = (r: { email?: unknown; raw_email_base64?: string; files: unknown[] }) => !!(r.email || r.raw_email_base64 || r.files.length > 0);
export const ExtractInvoicesRequest = z.object({
  ...documentInput,
  ...readingHints
}).refine(hasInput, { message: 'Give an email, raw_email_base64 or at least one file' }).meta({ id: 'ExtractInvoicesRequest' });

export const ExtractedInvoice = z.object({
  source: z.enum(['file', 'email']),
  source_name: z.string(),
  vendor: z.string(),
  amount: z.number().nullable(),
  currency: z.string(),
  invoice_number: z.string(),
  invoice_date: z.string().nullable(), // YYYY-MM-DD
  billing_period: z.string(),
  billing_type: z.string().nullable(),
  category: z.string(),
  line_items: z.array(z.object({ description: z.string(), amount: z.string() })),
  confidence: z.number().min(0).max(1),
  notes: z.string()
}).meta({ id: 'ExtractedInvoice' });
export const ExtractInvoicesResponse = z.object({
  model: z.string(),
  is_invoice_email: z.boolean(),
  summary: z.string(),
  invoices: z.array(ExtractedInvoice),
  files_read: z.array(z.string()),
  files_skipped: z.array(z.object({ name: z.string(), reason: z.string() }))
}).meta({ id: 'ExtractInvoicesResponse' });

// ---------- Document AI: POST /v1/extract/documents ----------
// Classifies every document in an email (each attachment, and the email text if it is a document itself), then
// returns only the types asked for. In extract mode only those documents are read, with fields that suit their type.
export const DOCUMENT_TYPES = ['invoice', 'receipt', 'credit_note', 'bank_statement', 'credit_card_statement',
  'purchase_order', 'tax_document', 'payslip', 'contract', 'other'] as const;
export const DocumentType = z.enum(DOCUMENT_TYPES).meta({ id: 'DocumentType' });
export const ExtractDocumentsRequest = z.object({
  ...documentInput,
  // Only documents of these types are returned (and read). Default: every type except "other".
  document_types: z.array(DocumentType).min(1).max(DOCUMENT_TYPES.length).default(DOCUMENT_TYPES.filter((t) => t !== 'other')),
  mode: z.enum(['classify', 'extract']).default('extract'), // classify = only say what each document is
  include_transactions: z.boolean().default(false),         // statements: also list the transaction lines (up to 200)
  ...readingHints
}).refine(hasInput, { message: 'Give an email, raw_email_base64 or at least one file' }).meta({ id: 'ExtractDocumentsRequest' });

const isoDayOrNull = z.string().nullable(); // YYYY-MM-DD
const Transaction = z.object({
  date: isoDayOrNull,
  description: z.string(),         // long card and account numbers are cut to their last 4 digits
  amount: z.number().nullable(),   // positive = money in or a payment received, negative = money out or a charge
  balance: z.number().nullable()
}).meta({ id: 'Transaction' });
export const DocumentData = z.object({
  issuer: z.string(),              // vendor, bank, card issuer, employer
  document_date: isoDayOrNull,
  reference_number: z.string(),    // invoice, statement or PO number
  currency: z.string(),            // ISO 4217, or ''
  notes: z.string(),
  bill: z.object({                 // invoice, receipt, credit_note
    amount: z.number().nullable(),
    tax_amount: z.number().nullable(),
    due_date: isoDayOrNull,
    billing_period: z.string(),
    billing_type: z.string().nullable(),
    category: z.string(),
    line_items: z.array(z.object({ description: z.string(), amount: z.string() }))
  }).nullable(),
  bank_statement: z.object({
    account_holder: z.string(),
    account_last4: z.string(),     // never the full number
    period_start: isoDayOrNull,
    period_end: isoDayOrNull,
    opening_balance: z.number().nullable(),
    closing_balance: z.number().nullable(),
    total_credits: z.number().nullable(),
    total_debits: z.number().nullable(),
    transactions: z.array(Transaction)
  }).nullable(),
  card_statement: z.object({
    card_last4: z.string(),        // never the full number
    period_start: isoDayOrNull,
    period_end: isoDayOrNull,
    total_due: z.number().nullable(),
    minimum_due: z.number().nullable(),
    due_date: isoDayOrNull,
    credit_limit: z.number().nullable(),
    available_credit: z.number().nullable(),
    transactions: z.array(Transaction)
  }).nullable()
}).meta({ id: 'DocumentData' });
export const ExtractedDocument = z.object({
  source: z.enum(['file', 'email']),
  source_name: z.string(),         // the file name, or "email"
  document_type: DocumentType,
  confidence: z.number().min(0).max(1),
  reason: z.string(),              // why it was given this type
  data: DocumentData.nullable()    // null in classify mode
}).meta({ id: 'ExtractedDocument' });
export const ExtractDocumentsResponse = z.object({
  model: z.string(),
  summary: z.string(),
  documents: z.array(ExtractedDocument),
  skipped: z.array(z.object({
    name: z.string(),
    reason: z.enum(['unsupported_type', 'too_large', 'type_not_requested']),
    document_type: DocumentType.optional() // set for type_not_requested
  })),
  files_read: z.array(z.string())
}).meta({ id: 'ExtractDocumentsResponse' });

// ---------- Mailbox scans: POST /v1/documents/scan, GET /v1/documents/scans/{id}, POST /v1/documents/scans/{id}/cancel ----------
// Reads the documents of the types asked for out of a connected mailbox. Runs in the background: the POST answers 202
// with a scan_id, GET gives progress and results (kept 7 days), and callback_url is told when the scan has finished.
const realDate = isoDate.refine((v) => { const d = new Date(v + 'T00:00:00Z'); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v; }, 'Not a real date');
export const ScanDocumentsRequest = z.object({
  mailbox: z.email(),                                                   // a connected mailbox, see GET /v1/mailboxes
  document_types: z.array(DocumentType).min(1).max(DOCUMENT_TYPES.length),
  since: realDate,                                                      // whole days, UTC
  until: realDate.optional(),                                           // included; default today
  senders: z.array(z.string().trim().max(254).regex(/^[^@\s]*@[^@\s]+$/, 'An address, or @domain (subdomains included)')).max(50).default([]),
  folder: z.string().trim().min(1).max(300).default('Inbox'),           // a path, e.g. "Inbox/Statements" or "Finance"; sub-folders are not included
  max_emails: z.number().int().min(1).max(500).default(200),
  mode: z.enum(['classify', 'extract']).default('extract'),
  include_transactions: z.boolean().default(false),
  ...readingHints,
  callback_url: z.url().optional()
}).refine((r) => !r.until || r.until >= r.since, { message: 'until is before since', path: ['until'] }).meta({ id: 'ScanDocumentsRequest' });

export const ScanStatus = z.enum(['queued', 'running', 'done', 'failed', 'cancelled']);
export const ScannedEmail = z.object({
  id: z.string(),                       // Microsoft Graph id, for GET /v1/mailboxes/microsoft/messages/{id}
  message_id: z.string(),               // the Message-ID header
  received_at: z.string().nullable(),
  from: z.string(),
  subject: z.string()
}).meta({ id: 'ScannedEmail' });
export const ScanSummary = z.object({
  scan_id: z.string(),
  status: ScanStatus,
  error: z.string().optional(),         // why it failed; results found before that are kept
  mailbox: z.string(),
  folder: z.string(),
  since: z.string(),
  until: z.string(),
  document_types: z.array(DocumentType),
  mode: z.enum(['classify', 'extract']),
  emails_found: z.number().int(),       // emails to read, after the filters
  emails_scanned: z.number().int(),     // read so far, including failed ones
  emails_failed: z.number().int(),
  emails_filtered: z.number().int(),    // left out without AI: other senders, or no attachment and no sign of a document
  documents_found: z.number().int(),
  truncated: z.boolean(),               // more emails matched than max_emails; scan again from the last received_at
  created_at: z.string(),
  finished_at: z.string().nullable(),
  expires_at: z.string()                // results are deleted after this
}).meta({ id: 'ScanSummary' });
export const DocumentScan = ScanSummary.extend({
  documents: z.array(ExtractedDocument.extend({ email: ScannedEmail })),
  skipped: z.array(z.object({
    email: ScannedEmail,
    name: z.string(),
    reason: z.enum(['unsupported_type', 'too_large', 'type_not_requested']),
    document_type: DocumentType.optional()
  })),
  failed_emails: z.array(z.object({ email: ScannedEmail, reason: z.string() }))
}).meta({ id: 'DocumentScan' });
// Webhook POSTed to callback_url when a scan is done or failed (signed like ApprovalWebhook). It carries no document
// data: fetch the results with GET /v1/documents/scans/{id}.
export const ScanWebhook = z.object({
  event: z.enum(['scan.finished']),
  sent_at: z.string(),
  scan: ScanSummary
}).meta({ id: 'ScanWebhook' });

// ---------- Approvals: POST /v1/approvals, GET /v1/approvals/{id}, POST /v1/approvals/{id}/cancel ----------
// The service emails the recipient one Verify button per item. They prove they own the address with a one-time
// code, then pick a choice on a page the service hosts. The answer comes back by webhook and GET.
export const ApprovalChoice = z.object({
  value: z.string().regex(/^[a-z0-9_-]{1,32}$/),
  label: z.string().trim().min(1).max(40),
  tone: z.enum(['positive', 'negative', 'neutral']).default('neutral')
}).meta({ id: 'ApprovalChoice' });
export const DEFAULT_CHOICES = [
  { value: 'accept', label: 'Accept', tone: 'positive' },
  { value: 'reject', label: 'Reject', tone: 'negative' },
  { value: 'not_mine', label: 'Not mine', tone: 'neutral' }
] as const;
export const ApprovalItem = z.object({
  reference: z.string().trim().min(1).max(120), // your own id for the thing being approved, e.g. an invoice id
  title: z.string().trim().min(1).max(120),     // e.g. vendor name
  amount_text: z.string().max(40).optional(),   // shown as given, e.g. "₹14,160"
  detail: z.string().max(200).optional(),       // e.g. "Subscription · Pro, 2 licences · monthly"
  question: z.string().trim().min(1).max(120),  // e.g. "Still using this?"
  note: z.string().max(300).optional()          // a note from the sender, shown in the email and on the page
}).meta({ id: 'ApprovalItem' });
export const CreateApprovalsRequest = z.object({
  recipient: Recipient,
  items: z.array(ApprovalItem).min(1).max(20),
  choices: z.array(ApprovalChoice).min(2).max(5).default(DEFAULT_CHOICES.map((c) => ({ ...c }))),
  email: z.object({
    subject: z.string().trim().max(200).optional(),
    heading: z.string().trim().max(120).optional(),
    intro: z.string().trim().max(600).optional()
  }).default({}),
  allow_note: z.boolean().default(true),
  expires_in_days: z.number().int().min(1).max(90).default(30),
  callback_url: z.url().optional(),
  metadata: z.record(z.string(), z.string().max(500)).optional()
}).refine((r) => new Set(r.choices.map((c) => c.value)).size === r.choices.length, { message: 'Choice values must be different' })
  .meta({ id: 'CreateApprovalsRequest' });

export const ApprovalStatus = z.enum(['pending', 'answered', 'cancelled', 'expired']);
export const Approval = z.object({
  id: z.string(),
  reference: z.string(),
  status: ApprovalStatus,
  recipient: Recipient,
  item: ApprovalItem,
  choices: z.array(ApprovalChoice),
  answer: z.object({
    value: z.string(),
    label: z.string(),
    note: z.string().optional(),
    verified_email: z.string(),
    answered_at: z.string()
  }).nullable(),
  url: z.string(), // the page the Verify button opens
  metadata: z.record(z.string(), z.string()).optional(),
  created_at: z.string(),
  expires_at: z.string()
}).meta({ id: 'Approval' });
export const CreateApprovalsResponse = z.object({
  approvals: z.array(Approval),
  email: EmailRecord
}).meta({ id: 'CreateApprovalsResponse' });

// Webhook POSTed to callback_url. Header X-MySage-Signature: sha256=<hex HMAC of the raw body with your webhook secret>.
export const ApprovalWebhook = z.object({
  event: z.enum(['approval.answered']),
  sent_at: z.string(),
  approval: Approval
}).meta({ id: 'ApprovalWebhook' });

// ---------- Microsoft 365 mailbox: /v1/mailboxes/microsoft ----------
export const MailboxStatus = z.object({
  configured: z.boolean(),
  connected: z.boolean(),
  account: z.string(),
  files_connected: z.boolean(),
  problem: z.string()
}).meta({ id: 'MailboxStatus' });
export const ConnectMailboxRequest = z.object({
  files: z.boolean().default(false), // also ask for SharePoint / OneDrive access (Files.ReadWrite.All)
  return_url: z.url().optional(),    // where the browser goes after signing in
  mailbox: z.email().optional()      // connect this address as an additional mailbox; omitted = the default mailbox
}).meta({ id: 'ConnectMailboxRequest' });
export const ConnectMailboxResponse = z.object({ auth_url: z.string() }).meta({ id: 'ConnectMailboxResponse' });
export const ConnectedMailbox = z.object({
  address: z.string(),
  provider: z.enum(['microsoft']),
  default: z.boolean(),              // the one the /v1/mailboxes/microsoft and /v1/files endpoints use
  files_connected: z.boolean()
}).meta({ id: 'ConnectedMailbox' });
export const ListMailboxesResponse = z.object({ mailboxes: z.array(ConnectedMailbox) }).meta({ id: 'ListMailboxesResponse' });
export const ListMessagesQuery = z.object({
  since: isoDate,
  max: z.coerce.number().int().min(1).max(200).default(50),
  only_bills: z.enum(['true', 'false']).default('true').transform((v) => v === 'true')
});
export const MailboxMessage = z.object({
  id: z.string(),          // Microsoft Graph immutable id, for GET .../messages/{id}
  key: z.string(),         // short stable key, good for "already read?" checks
  message_id: z.string(),  // the email's Message-ID header
  received_at: z.string().nullable(),
  subject: z.string(),
  from: z.string(),
  has_attachments: z.boolean()
}).meta({ id: 'MailboxMessage' });
export const ListMessagesResponse = z.object({
  messages: z.array(MailboxMessage),
  skipped_not_bills: z.number().int()
}).meta({ id: 'ListMessagesResponse' });

// ---------- Files (SharePoint / OneDrive): /v1/files ----------
export const UploadFileRequest = z.object({
  folder_link: z.string().max(2000).optional(), // a SharePoint folder link; omitted = the signed-in OneDrive
  path: z.array(z.string().trim().min(1).max(120).regex(/^[^\\/:*?"<>|]+$/, 'No \\ / : * ? " < > | in folder names')).max(5).default([]),
  file: FileContent
}).meta({ id: 'UploadFileRequest' });
export const StoredFile = z.object({
  id: z.string(),
  drive_id: z.string(),
  name: z.string(),
  size: z.number().int(),
  link: z.string(),
  folder_link: z.string(),
  created_at: z.string().optional()
}).meta({ id: 'StoredFile' });
export const ListFilesQuery = z.object({
  folder_link: z.string().max(2000).optional(),
  path: z.string().max(600).default(''), // sub-folders joined with "/"
});
export const ListFilesResponse = z.object({ folder_link: z.string(), files: z.array(StoredFile) }).meta({ id: 'ListFilesResponse' });

// ---------- types ----------
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;
export type Recipient = z.infer<typeof Recipient>;
export type FileContent = z.infer<typeof FileContent>;
export type SendEmailRequest = z.input<typeof SendEmailRequest>;
export type EmailRecord = z.infer<typeof EmailRecord>;
export type Suppression = z.infer<typeof Suppression>;
export type AddSuppressionRequest = z.input<typeof AddSuppressionRequest>;
export type ListSuppressionsResponse = z.infer<typeof ListSuppressionsResponse>;
export type ParseEmailRequest = z.input<typeof ParseEmailRequest>;
export type ParsedEmail = z.infer<typeof ParsedEmail>;
export type ExtractInvoicesRequest = z.input<typeof ExtractInvoicesRequest>;
export type ExtractedInvoice = z.infer<typeof ExtractedInvoice>;
export type ExtractInvoicesResponse = z.infer<typeof ExtractInvoicesResponse>;
export type DocumentType = z.infer<typeof DocumentType>;
export type ExtractDocumentsRequest = z.input<typeof ExtractDocumentsRequest>;
export type DocumentData = z.infer<typeof DocumentData>;
export type ExtractedDocument = z.infer<typeof ExtractedDocument>;
export type ExtractDocumentsResponse = z.infer<typeof ExtractDocumentsResponse>;
export type ScanDocumentsRequest = z.input<typeof ScanDocumentsRequest>;
export type ScannedEmail = z.infer<typeof ScannedEmail>;
export type ScanSummary = z.infer<typeof ScanSummary>;
export type DocumentScan = z.infer<typeof DocumentScan>;
export type ScanWebhook = z.infer<typeof ScanWebhook>;
export type ListMailboxesResponse = z.infer<typeof ListMailboxesResponse>;
export type ApprovalChoice = z.infer<typeof ApprovalChoice>;
export type ApprovalItem = z.infer<typeof ApprovalItem>;
export type CreateApprovalsRequest = z.input<typeof CreateApprovalsRequest>;
export type Approval = z.infer<typeof Approval>;
export type CreateApprovalsResponse = z.infer<typeof CreateApprovalsResponse>;
export type ApprovalWebhook = z.infer<typeof ApprovalWebhook>;
export type MailboxStatus = z.infer<typeof MailboxStatus>;
export type ConnectMailboxRequest = z.input<typeof ConnectMailboxRequest>;
export type ListMessagesQuery = z.input<typeof ListMessagesQuery>;
export type MailboxMessage = z.infer<typeof MailboxMessage>;
export type ListMessagesResponse = z.infer<typeof ListMessagesResponse>;
export type UploadFileRequest = z.input<typeof UploadFileRequest>;
export type StoredFile = z.infer<typeof StoredFile>;
export type ListFilesQuery = z.input<typeof ListFilesQuery>;
export type ListFilesResponse = z.infer<typeof ListFilesResponse>;

// Every endpoint, for documentation and the OpenAPI file.
export const ENDPOINTS = [
  { method: 'post', path: '/v1/emails', summary: 'Send or schedule an email (template or your own content). Optional Idempotency-Key header.', body: SendEmailRequest, response: EmailRecord, status: 201 },
  { method: 'get', path: '/v1/emails/{id}', summary: 'Look up a sent email', response: EmailRecord, status: 200 },
  { method: 'post', path: '/v1/emails/{id}/cancel', summary: 'Cancel a scheduled email', response: EmailRecord, status: 200 },
  { method: 'get', path: '/v1/suppressions', summary: 'List suppressed addresses (query: email)', response: ListSuppressionsResponse, status: 200 },
  { method: 'post', path: '/v1/suppressions', summary: 'Stop emailing an address', body: AddSuppressionRequest, response: Suppression, status: 201 },
  { method: 'delete', path: '/v1/suppressions/{email}', summary: 'Allow emailing an address again', status: 204 },
  { method: 'post', path: '/v1/mime/parse', summary: 'Parse a raw email (MIME) into text and attachments', body: ParseEmailRequest, response: ParsedEmail, status: 200 },
  { method: 'post', path: '/v1/extract/invoices', summary: 'Read invoices from an email and/or files with AI', body: ExtractInvoicesRequest, response: ExtractInvoicesResponse, status: 200 },
  { method: 'post', path: '/v1/extract/documents', summary: 'Classify the documents in an email and/or files, and read only the types asked for', body: ExtractDocumentsRequest, response: ExtractDocumentsResponse, status: 200 },
  { method: 'post', path: '/v1/documents/scan', summary: 'Scan a connected mailbox for documents of the types asked for (runs in the background)', body: ScanDocumentsRequest, response: ScanSummary, status: 202 },
  { method: 'get', path: '/v1/documents/scans/{id}', summary: 'Progress and results of a mailbox scan', response: DocumentScan, status: 200 },
  { method: 'post', path: '/v1/documents/scans/{id}/cancel', summary: 'Stop a mailbox scan; what it found so far is kept', response: ScanSummary, status: 200 },
  { method: 'get', path: '/v1/mailboxes', summary: 'List the connected mailboxes', response: ListMailboxesResponse, status: 200 },
  { method: 'post', path: '/v1/approvals', summary: 'Ask someone to verify and answer one or more items by email', body: CreateApprovalsRequest, response: CreateApprovalsResponse, status: 201 },
  { method: 'get', path: '/v1/approvals/{id}', summary: 'Look up an approval and its answer', response: Approval, status: 200 },
  { method: 'post', path: '/v1/approvals/{id}/cancel', summary: 'Cancel a pending approval (its link stops working)', response: Approval, status: 200 },
  { method: 'get', path: '/v1/mailboxes/microsoft', summary: 'Microsoft 365 connection status', response: MailboxStatus, status: 200 },
  { method: 'post', path: '/v1/mailboxes/microsoft/connect', summary: 'Start the Microsoft 365 sign-in; open auth_url in a browser', body: ConnectMailboxRequest, response: ConnectMailboxResponse, status: 200 },
  { method: 'get', path: '/v1/mailboxes/microsoft/messages', summary: 'List Inbox emails since a date (query: since, max, only_bills)', response: ListMessagesResponse, status: 200 },
  { method: 'get', path: '/v1/mailboxes/microsoft/messages/{id}', summary: 'One email, parsed', response: ParsedEmail, status: 200 },
  { method: 'post', path: '/v1/files', summary: 'Upload a file to SharePoint or OneDrive', body: UploadFileRequest, response: StoredFile, status: 201 },
  { method: 'get', path: '/v1/files', summary: 'List the files in a SharePoint or OneDrive folder (query: folder_link, path)', response: ListFilesResponse, status: 200 },
  { method: 'get', path: '/v1/files/{drive_id}/{id}/content', summary: 'Download a file (raw bytes)', status: 200 }
] as const;
