# Reading documents by type: `POST /v1/extract/documents`

One email can carry several kinds of documents, for example an invoice and a bank statement. This endpoint finds out what each document is, then returns only the types you ask for. In `extract` mode it also reads their fields. Documents of other types are not read, so you don't pay for reading them.

It sits next to `POST /v1/extract/invoices`, which is unchanged.

## How it works

```
email + attachments
  │
  ├─ files Gemini cannot read (e.g. .docx, .xlsx) ──► skipped: unsupported_type
  ├─ more than ~14 MB of files in total ───────────► skipped: too_large
  │
  ▼
1. Classify (one Gemini call, small answer)
   every readable file gets one document_type; the email text gets one too
   if it is a document itself (e.g. a receipt written in the body)
  │
  ├─ type not in document_types ──────────────────► skipped: type_not_requested (with the type found)
  │
  ▼
2. Extract (one Gemini call, only in extract mode, only if something matched)
   only the matching files are sent again; the fields asked for depend on the type
```

Nothing matched → no second call. Nothing readable and no email → no call at all.

## Request

| Parameter | Type | Default | Notes |
|---|---|---|---|
| `email` | `{ from, to, subject, date, text }` | – | The email as fields |
| `raw_email_base64` | string | – | Or the whole raw email; its PDF/image attachments are added to `files` |
| `files` | `[{ name, content_type?, content_base64 }]` | `[]` | Up to 20 |
| `document_types` | array of types (see below) | every type except `other` | **Only these types are returned, and read** |
| `mode` | `classify` or `extract` | `extract` | `classify` only says what each document is (one Gemini call) |
| `include_transactions` | boolean | `false` | Statements: also list each transaction line (up to 200) |
| `known_vendors` | string[] | `[]` | The AI reuses these spellings for `issuer` |
| `categories` | string[] | Software and SaaS, Telecom, Utilities, Rent, Other | Invoices and receipts: the only categories allowed |
| `billing_types` | string[] | Subscription, Usage-based, Fixed commitment, One-time | Invoices and receipts: the only billing types allowed |
| `context` | string | – | e.g. "the accounts mailbox of a company in India" |

You must send at least one of `email`, `raw_email_base64` or `files`.

### Document types

| Type | Meaning | Fields read |
|---|---|---|
| `invoice` | A bill or invoice asking for payment | common + `bill` |
| `receipt` | Proof of a payment already made | common + `bill` |
| `credit_note` | A credit or refund note | common + `bill` |
| `bank_statement` | Bank account transactions and balances for a period | common + `bank_statement` |
| `credit_card_statement` | Total due, minimum due and due date | common + `card_statement` |
| `purchase_order` | A purchase order | common |
| `tax_document` | GST, TDS certificate, Form 16, VAT return, 1099… | common |
| `payslip` | Salary slip or pay stub | common |
| `contract` | Contract, agreement, quotation or proposal | common |
| `other` | Anything else: newsletters, logos, signatures, photos | common |

## Response

```json
{
  "model": "gemini-3-flash",
  "summary": "HDFC statement for November and a Zoom invoice",
  "documents": [
    {
      "source": "file",
      "source_name": "HDFC statement Nov.pdf",
      "document_type": "bank_statement",
      "confidence": 0.96,
      "reason": "shows opening and closing balance",
      "data": {
        "issuer": "HDFC Bank",
        "document_date": "2026-11-30",
        "reference_number": "ST-11",
        "currency": "INR",
        "notes": "",
        "bill": null,
        "bank_statement": {
          "account_holder": "Acme Pvt Ltd",
          "account_last4": "5678",
          "period_start": "2026-11-01",
          "period_end": "2026-11-30",
          "opening_balance": 0,
          "closing_balance": 152340.5,
          "total_credits": 200000,
          "total_debits": 47659.5,
          "transactions": []
        },
        "card_statement": null
      }
    }
  ],
  "skipped": [
    { "name": "INV-77.pdf", "reason": "type_not_requested", "document_type": "invoice" },
    { "name": "notes.docx", "reason": "unsupported_type" }
  ],
  "files_read": ["INV-77.pdf", "HDFC statement Nov.pdf"]
}
```

- `data` is `null` in `classify` mode. It is also `null` if Gemini classified a document but then returned nothing for it.
- A file holding several documents (two invoices in one PDF) gives several entries with the same `source_name`.

### Field groups

**Common (every type):** `issuer`, `document_date`, `reference_number`, `currency` (ISO 4217 or `""`), `notes`.

**`bill`** (invoice, receipt, credit_note):
- `amount`: total including tax.
- `tax_amount`, `due_date`, `billing_period`.
- `billing_type`: one of your `billing_types`, or `null`.
- `category`: one of your `categories`, otherwise `Other`.
- `line_items`: up to 5.

**`bank_statement`:**
- `account_holder`, `account_last4`.
- `period_start`, `period_end`.
- `opening_balance`, `closing_balance`, `total_credits`, `total_debits`.
- `transactions`.

**`card_statement`:**
- `card_last4`.
- `period_start`, `period_end`.
- `total_due`, `minimum_due`, `due_date`.
- `credit_limit`, `available_credit`.
- `transactions`.

**Transaction:** `{ date, description, amount, balance }`. A positive `amount` means money in or a payment received; a negative one means money out or a charge.

All dates are `YYYY-MM-DD` or `null`, and all amounts are numbers or `null`. Fields belonging to another group are always `null`, so a bank statement never has `bill` filled in.

## Protecting account numbers

- Account and card numbers are cut to their **last 4 digits** (`account_last4`, `card_last4`) by the service, not by the AI. So a full number never appears in the response, even if Gemini returns one.
- Any run of 8 or more digits inside `description`, `notes` and `reference_number` is replaced with `****` plus its last 4 digits.
- Nothing is stored: the service reads the files, answers and keeps no copy.

## Errors

| Code | HTTP | When |
|---|---|---|
| `validation_failed` | 422 | Unknown document type, no input, a limit exceeded, or bad base64 |
| `not_configured` | 409 | This app has no Gemini key |
| `rate_limited` | 429 | Gemini quota reached |
| `upstream_error` | 502 | Any other Gemini error |

## Examples

```ts
// Only bank and credit card statements, with transaction lines.
const out = await client.extract.documents({
  raw_email_base64,
  document_types: ['bank_statement', 'credit_card_statement'],
  include_transactions: true
});

// Just sort the attachments, without reading them (one cheap call).
const sorted = await client.extract.documents({ files, mode: 'classify' });
```

## Not done yet (later steps)

1. **Scanning a mailbox in one call.** `POST /v1/documents/scan` with `mailbox`, `since`, `until`, `senders` and `document_types`, run as a background job with `scan_id`. Today the caller lists emails (`GET /v1/mailboxes/microsoft/messages`), fetches each one and sends it here.
2. **More than one mailbox per app.** Today an app connects one Microsoft mailbox.
3. **A keyword pre-filter by type** before any AI call (sender, subject, file name), and remembering which email and file pairs have already been read.
4. **Password-protected PDFs.** Bank statements often have one; they are not unlocked yet.
