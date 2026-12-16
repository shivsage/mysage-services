# mySage services

Reusable services extracted from the SaaS-Recon portal: sending email, approvals with email verification, reading invoices with AI, MIME parsing, and Microsoft 365 mail and SharePoint files. Each one is:

- **a package** you can import directly (`packages/*`), and
- **a fixed HTTP API** (`services/api`, `/v1/...`) that any platform can call with an API key, whatever language it is written in.

There is one contract for every endpoint: the Zod schemas in [`packages/contracts`](packages/contracts/src/index.ts). The API validates requests against them, the client SDK takes its types from them, and `openapi.json` is generated from them. To change a contract in a way that breaks existing callers, add `/v2`. Never edit v1 in a breaking way.

## Layout

| Package | What it does | Comes from (SaaS-Recon) |
|---|---|---|
| `@mysage/contracts` | Request and response schemas for every endpoint, plus the endpoint list | (new) |
| `@mysage/smtp` | SMTP client: TLS on 465 or STARTTLS on 587, AUTH PLAIN, HTML and text, **attachments, cc, bcc, reply-to** | `smtp.js` |
| `@mysage/mime` | Reads a raw email: headers, text, attachments, forwarded emails | `mail.js` (MIME part) |
| `@mysage/doc-ai` | Gemini invoice extraction plus `normalizeInvoice`, and **document reading by type** (`readDocuments`: invoices, receipts, bank and credit card statements and more); model, categories, billing types and context are configurable | `mail.js` (Gemini), `cleanInvoice` |
| `@mysage/microsoft-graph` | `MicrosoftGraph` class: sign-in, the bill filter, MIME download, SharePoint or OneDrive upload, list and download, with a pluggable token store | `outlook.js` |
| `@mysage/notify` | Branded email templates (`approval-request`, `verification-code`, `notice`) and a `Mailer` with `smtp` and `log` transports | `buildOwnerEmail`, `buildCodeEmail` |
| `@mysage/approvals` | Approval engine (links, 6-digit codes, sessions, answers, expiry, cancel) and the hosted pages | `/r/<token>` owner pages |
| `@mysage/store` | `Store` interface with `MemoryStore` and `JsonFileStore`; Postgres can be added later | (new) |
| `@mysage/client` | Typed SDK: `createClient({ baseUrl, apiKey })`, plus `verifyWebhook()` | (new) |
| `services/api` | One HTTP server for all of the above: tenants, API keys, webhooks, OpenAPI | (new) |

## The API (v1)

Every `/v1` call needs `Authorization: Bearer msk_…`. Errors always have this shape: `{ "error": { "code", "message", "details?" } }`.

| Method | Path | What it does |
|---|---|---|
| POST | `/v1/emails` | Send (201) or schedule (202) an email: a template with `variables`, or your own `subject` with `html`/`text`. Optional fields: `from`, cc/bcc, attachments (including inline images), `stream`, `priority`, `headers`, `tags`, `metadata`, `scheduled_at`, `list_unsubscribe`, `in_reply_to`/`references`, and the `Idempotency-Key` header. See [docs/email-service-parameters.md](docs/email-service-parameters.md). |
| GET | `/v1/emails/{id}` | Look up an email and its status |
| POST | `/v1/emails/{id}/cancel` | Cancel a scheduled email |
| GET / POST | `/v1/suppressions` | List the addresses this tenant must not email, or add one |
| DELETE | `/v1/suppressions/{email}` | Allow emailing an address again |
| POST | `/v1/mime/parse` | Raw email (base64) → headers, text, attachments |
| POST | `/v1/extract/invoices` | An email (fields or raw) and/or PDF or image files → invoices |
| POST | `/v1/extract/documents` | Same input, plus `document_types`: classifies every attachment (invoice, receipt, bank statement, credit card statement…) and returns, and reads, only the types asked for. See [docs/document-type-scanning.md](docs/document-type-scanning.md). |
| POST | `/v1/documents/scan` | Scan a connected mailbox for documents of the types asked for. Runs in the background: answers 202 with a `scan_id`. See [docs/document-type-scanning.md](docs/document-type-scanning.md#scanning-a-mailbox) |
| GET | `/v1/documents/scans/{id}` | A scan's progress and results (kept 7 days) |
| POST | `/v1/documents/scans/{id}/cancel` | Stop a scan; what it found so far is kept |
| GET | `/v1/mailboxes` | The connected mailboxes |
| POST | `/v1/approvals` | Email someone a Verify button per item; they confirm with a code, then answer |
| GET | `/v1/approvals/{id}` | Status and answer |
| POST | `/v1/approvals/{id}/cancel` | Withdraw a pending approval (its link stops working) |
| GET | `/v1/mailboxes/microsoft` | Microsoft 365 connection status |
| POST | `/v1/mailboxes/microsoft/connect` | Get the Microsoft sign-in URL (`files: true` adds SharePoint access; `mailbox` connects an additional mailbox) |
| GET | `/v1/mailboxes/microsoft/messages?since=YYYY-MM-DD&max=50&only_bills=true` | List Inbox emails |
| GET | `/v1/mailboxes/microsoft/messages/{id}` | One email, parsed |
| POST | `/v1/files` | Upload to a SharePoint folder link, or to OneDrive, under `path` |
| GET | `/v1/files?folder_link=…&path=2026-11` | List the files in a folder |
| GET | `/v1/files/{drive_id}/{id}/content` | Download a file's bytes |

Public routes (no API key):

- `/healthz`
- `/openapi.json`
- `/a/{token}`: the hosted approval pages
- `/oauth/microsoft/callback`

**Webhooks.** When someone answers, the service POSTs `{ event: "approval.answered", sent_at, approval }` to the approval's `callback_url`:

- The `X-MySage-Signature` header holds `sha256=<HMAC of the raw body with the tenant's webhook secret>`.
- Check it with `verifyWebhook(secret, rawBody, signature)`.
- A failed delivery is retried after 5 s, 60 s and 10 min.

## Error codes

| Code | HTTP | When |
|---|---|---|
| `unauthorized` | 401 | Missing or wrong API key |
| `validation_failed` | 422 | The body or query does not match the contract; `details` lists each `{ path, message }` |
| `not_found` | 404 | Unknown id, or the id belongs to another tenant |
| `conflict` | 409 | For example, cancelling an approval that is already answered |
| `not_configured` | 409 | This tenant has no SMTP, Gemini or Microsoft settings, or Microsoft is not connected yet |
| `payload_too_large` | 413 | Body over 2 MB (or 40 MB on routes that take files) |
| `rate_limited` | 429 | Gemini or Microsoft asked us to slow down |
| `upstream_error` | 502 | SMTP, Gemini or Microsoft failed; the message says why |

## Run it

Needs Node 22.18 or later, which runs TypeScript directly, so there is no build step.

```bash
npm install
npm run tenant:add -- --id saas-recon --name "SaaS Recon" --from finance-bot@example.com
#   prints the API key and webhook secret once
npm start            # http://localhost:4000 (PORT, PUBLIC_URL, DATA_DIR, TENANTS_FILE)
npm test             # 38 tests: packages and the API end to end, no network
npm run typecheck
npm run openapi      # writes openapi.json
```

### Tenants

Tenants are the apps that call the service. They live in `config/tenants.json`, which is gitignored; see [`config/tenants.example.json`](config/tenants.example.json).

- Each tenant has its own API key (only its SHA-256 is stored), webhook secret and branding.
- Each tenant also has its own email, Gemini and Microsoft settings. Any secret can be written as `"env:VARIABLE_NAME"` so the value is read from the environment.
- With `email.transport: "log"`, no email is sent: each one is written to the server log, verification codes included. Use this for local development.
- To use Microsoft, register `PUBLIC_URL/oauth/microsoft/callback` as the redirect URI in Azure.

## Calling it from an app

```ts
import { createClient, verifyWebhook } from '@mysage/client';
const mysage = createClient({ baseUrl: process.env.MYSAGE_URL!, apiKey: process.env.MYSAGE_KEY! });

// SaaS-Recon "Email owners":
const { approvals } = await mysage.approvals.create({
  recipient: { email: 'owner@company.com', name: 'Asha Rao' },
  items: [{ reference: invoice.id, title: 'Zoom', amount_text: '₹14,160', detail: 'Subscription · monthly', question: 'Still using this?' }],
  email: { subject: 'Please check 1 charge billed to you – November 2026' },
  callback_url: 'https://recon.example.com/hooks/approvals'
});

// In the webhook handler:
const event = verifyWebhook(process.env.MYSAGE_WEBHOOK_SECRET!, rawBody, req.headers['x-mysage-signature']);
if (!event) return res.status(401).end();
// event.approval.reference === invoice.id, event.approval.answer.value === 'accept' | 'reject' | 'not_mine'
```

## How SaaS-Recon maps onto this

| SaaS-Recon today | With the services |
|---|---|
| `emailOwners` with `buildOwnerEmail` and `smtp.send` | `POST /v1/approvals` (one call per owner) |
| `/r/<token>`, `/code`, `/verify` and the owner session | Hosted at `/a/<token>` by the service |
| `actions.answer_confirmation` after an owner answers | Your webhook handler; it updates the invoice status |
| `mail.readEmail` and `cleanInvoice` | `POST /v1/extract/invoices` (or `POST /v1/extract/documents` with `document_types: ["invoice", "receipt"]`) |
| `outlook.fetchNew` and `fetchOne` | `GET /v1/mailboxes/microsoft/messages` and `…/messages/{id}` |
| `outlook.upload`, `list`, `download` | `POST /v1/files`, `GET /v1/files`, `GET /v1/files/{drive}/{id}/content` |

Apps keep their own business data and rules: invoices, owners, statuses and audit. The service only does the shared work.

## Not done yet

- Postgres store and a job queue. The JSON file store suits one server process only.
- Per-tenant rate limits on the API itself. Code sending is already limited: one code per minute per item, five per hour per address.
- Shared mailboxes that nobody signs in to. A mailbox is connected by signing in as it (delegated `Mail.Read`).
- Remembering, between scans, which emails were already read. Scanning the same dates again reads them again.
- Password-protected PDFs (common for bank statements) are not unlocked; the service has no way to take a password yet.
- Gmail mailbox support. SaaS-Recon removed it, so it is not ported.
- An admin UI for tenants. For now use `npm run tenant:add` (and `--rotate-key`).
