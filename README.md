# WakeelBoost Work Desk

Internal Alternative Bank workbench for **WakeelBoost merchant stock financing**: mandatory SeedFi credit
check with Product Manager review, business endorsement, three credit routes, automatic Murabaha offer
letters, disbursement booking, closure with a per-facility ZIP archive, personal month-to-date dashboards
and God's Eye management oversight. See [docs/UPGRADE-2026-11.md](docs/UPGRADE-2026-11.md).
It includes OTP sign-in, case-scoped document access and an append-only audit trail.

Stack: **Next.js 15 (App Router) + TypeScript**, **PostgreSQL 16** (plain SQL migrations), private
encrypted object storage (local adapter for development, S3/SSE-KMS in production), and a durable
Postgres-backed **background worker** for email, schedules and quarantine scans. Workflow rules live in
the server-side domain module `src/server/domain/` (see [docs/WORKFLOW.md](docs/WORKFLOW.md)).

> All data in development is **synthetic**. No real customers, BVNs or staff.

## Quick start (development)

Non-developers: follow the step-by-step guide in [docs/LOCAL_SETUP.md](docs/LOCAL_SETUP.md).

Prerequisites: Node 20.11+ and PostgreSQL 16. You can start PostgreSQL with `docker compose up -d postgres`;
the compose file also creates `wakeel_test`.

```bash
cp .env.example .env          # development defaults
npm install
npm run db:reset              # migrate + seed real staff, groups and the offer template
npm run seed -- --with-demo   # add the synthetic demo staff and demo cases
npm run dev:all               # Next.js on :3000 + background worker
```

To run the two processes separately, use `npm run dev` and `npm run worker`.

Open http://localhost:3000, choose a sign-in option and enter a seeded email. The one-time code is
emailed to that address through Resend. Assignment, reminder, closure and digest emails are delivered
the same way once the worker sends them.

### Real accounts

`npm run seed` creates only the real Super Admins: `tomiwa.adebanjo@altbank.ng` and
`paul.toje@altbank.ng`. Run `npm run seed -- --with-demo` to also add the synthetic demo staff below.

### Demo accounts (all `@altbank.ng`, synthetic)

| Email | Roles |
|---|---|
| superadmin | Super Admin |
| reports | Reporting Admin |
| rm.ade | Relationship Manager (South) |
| anm.north / anm.south | Agent Network Manager (North / South) |
| mo.chi | Merchant Officer **and** RM (demonstrates workspace switching) |
| rbe.lagos / rbe.abuja | Regional Business Executive |
| mo.lead | Merchant Officer Lead |
| merchant.head | Merchant Head |
| anm.lead.north / anm.lead.south | North / South ANM Lead |
| co1 / co2 / co3 | Credit Officers 1–3 |
| lead1 / lead2 | Credit Leads 1–2 |
| unit.head / div.head | Unit Head / Divisional Head |
| do1 / do2 | Disbursement Officers 1–2 |
| legal.officer / shariah.officer | Legal / Shariah closure reviewers |
| pm | Product Manager (credit review queue) |

The seed adds five cases at different stages, from endorsement through a fully closed booking, so every
queue has work in it. `new.officer@altbank.ng` exists only in the bank directory, so you can use it to
try provisioning.

## Commands

| Command | Purpose |
|---|---|
| `npm run migrate` | Apply pending SQL migrations (`migrations/*.sql`) |
| `npm run db:reset` | Drop, migrate and seed the dev database (refused in production) |
| `npm run seed` | Seed real staff and reference data (`--with-demo` adds synthetic staff and demo cases; `--no-cases` skips cases) |
| `npm run demo:routes` | Drive one synthetic case through each credit route end to end and print every handoff |
| `npm test` | Vitest suite against `TEST_DATABASE_URL` (schema is recreated) |
| `npm run lint` / `npm run typecheck` / `npm run build` | ESLint, TypeScript, production build |
| `npm run worker` | Background worker (outbox, weekly/monthly schedules, quarantine rescans, retention) |
| `npm run mail:test -- you@example.com` | Send one test email through the configured transport |

The test suite has 321 tests, including 48 rows recalculated from the bank's APR workbook. It covers:

- **Routing:** boundary amounts, all three routes end to end, every endorsement path, random eligibility and separation of duties, and unstaffed stages with admin resolution.
- **Workflow rules:** correction and rejection routing, material-change invalidation, the three-report, APR and invoice gates, the production APR block, and the pack, insurance and CRMS gates.
- **Disbursement and closure:** duplicate-disbursement prevention, closure dedupe and retry, sale completion by the initiator and repayment prompts.
- **Documents and offers:** offer rendering for each entity type, APR fixtures and propagation into emails, and scoped document access with version retention.
- **Bank directory:** CSV/Excel parsing with header aliases, row validation, preview, merge vs full replace (deactivate, never delete) and admin-only, audited imports.
- **Platform:** OTP and idle expiry for every role (polling does not extend sessions), deep-link safety, report exports, audit metadata, reminders, and digest scheduling.

## Architecture

```
src/server/domain/   workflow rules (workflow.ts), routing, assignment/eligibility, access, documents,
                     assessment + apr/ (versioned calculators), offer templates, admin, views
src/server/auth/     OTP (hashed, rate limited, non-enumerating), DB sessions with 15-minute idle timeout
src/server/jobs/     outbox delivery with retries, weekly/monthly schedules, worker tick
src/server/storage/  private object store adapters + upload type sniffing + malware scanner adapters
src/app/             Next.js pages, server actions and route handlers (thin; call the domain module)
migrations/          SQL schema (append-only audit and immutable decisions enforced by triggers)
```

Key guarantees:

- **Transactions.** Each approval and the next task commit atomically. One open task per case is enforced by a unique index. Actions are guarded by idempotency keys, row locks and `lock_version`.
- **Assignment.** Random second-reviewer assignment uses a CSPRNG and is stored once, together with the eligible pool.
- **Money and time.** Money is integer kobo (BigInt where multiplied). Timestamps are UTC, displayed in Africa/Lagos.
- **Sensitive data.** BVN, NIN and TIN are AES-256-GCM encrypted and shown masked. Only the credit reviewers on a case can reveal the full BVN, TIN and NIN (audited). They never appear in emails, exports or audit payloads.
- **Documents.** Uploads are validated by content, quarantined and scanned. Every view or download needs a live session and a 5-minute HMAC link bound to user and session, and access is re-checked each time. Versions are never deleted.
- **Sessions.** The 15-minute inactivity timeout is enforced server-side for every user. Background polling (`/api/session/status`) and worker jobs never extend a session. On timeout the UI is hidden and a new OTP is required.

## Production configuration

Set `APP_ENV=production`. Then:

- **Development adapters are refused.** The local file store, test mailbox, dev scanner and published dev encryption keys all throw at use.
- **Secrets.** Generate `FIELD_ENCRYPTION_KEY`, `APP_HMAC_KEY` and `STORAGE_ENCRYPTION_KEY` with `openssl rand -base64 32` and keep them in the bank's secret manager. Rotating the field key requires re-encryption. Values are versioned (`v1:`).
- **Storage.** Use `STORAGE_DRIVER=s3` with a private bucket (block public access), `S3_KMS_KEY_ID` for SSE-KMS, and IAM limited to the bucket. Credentials are read from `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`. For S3-compatible providers that reject SSE headers (Supabase Storage, Cloudflare R2, some MinIO setups) set `S3_SERVER_SIDE_ENCRYPTION=none`.
- **Serverless hosting (Vercel, Render, Railway).** The local filesystem is read-only or ephemeral, so `STORAGE_DRIVER=local` (the default) makes every upload fail with a 500. Set `STORAGE_DRIVER=s3` and a real bucket before testing uploads. The `clamd` scanner also needs a reachable host; a local `CLAMD_HOST=127.0.0.1` will leave uploads stuck in quarantine.
- **Scanning.** On Vercel with S3, use `SCANNER_DRIVER=s3-guardduty`: AWS GuardDuty Malware Protection for S3 scans each upload in the bucket and the app reads the result tag (see docs/RELEASE-CHECKLIST.md). Elsewhere, use `SCANNER_DRIVER=clamd` (or replace the adapter with the bank's scanning service). If the web node cannot reach clamd (e.g. Vercel), set `SCANNER_DRIVER=defer` there: uploads are accepted into quarantine and a worker elsewhere scans them. The worker itself must use `clamd`, never `defer`. Run `npm run rescan` to retry documents left in quarantine.
- **Email.** Use `MAIL_DRIVER=smtp` with the bank-approved relay, or `MAIL_DRIVER=resend` with `RESEND_API_KEY` and a verified sending domain in `MAIL_FROM` (Resend and Cloudflare DNS steps in [docs/EMAIL.md](docs/EMAIL.md)). Set `CLOSURE_MAX_ATTACHMENT_BYTES` to the provider's limit; larger packs go out as an authenticated link.
- **Documents.** Stored in a private AWS S3 bucket (`STORAGE_DRIVER=s3`, SSE-KMS); bucket, IAM, lifecycle and cost-alert setup are in [docs/AWS_S3.md](docs/AWS_S3.md). SharePoint is also supported ([docs/SHAREPOINT.md](docs/SHAREPOINT.md)) for later.
- **Network.** Serve WakeelBoost only behind the bank's reverse proxy, and set `TRUSTED_PROXY_HOPS` to the number of proxies that append to `X-Forwarded-For` (at least 1; production refuses to start otherwise). The client IP used for rate limits and the audit is the entry the outermost trusted proxy appended; anything the client sends is ignored. Session cookies are always `Secure` in production.
- **Directory.** Upload the bank's staff export at **Administration → Bank directory** (Super Admin; .xlsx or .csv with Email and Full name, optionally Department, Group mailbox, Active). Preview first, then import as *Add and update* or *Full replace* (missing people are marked inactive, never deleted). For scripted loads of a CSV, `npm run directory:import -- <file.csv> [--dry-run]` also works. Provisioning and recipient groups validate against it. Then create the first Super Admin with a one-off SQL insert; there is no public registration.
- **Processes.** Run `npm run migrate`, then `npm run build && npm start`, and at least one `npm run worker`. Several workers are safe because they use `SKIP LOCKED` and advisory locks.
- **Retention.** `RETENTION_YEARS` sets `retention_until` on closure or rejection. `RETENTION_PURGE_ENABLED=true` lets the worker purge blobs after that date (the metadata and audit stay).

## Unavailable production inputs (development adapters in use)

| Input | Status in this build | To go live |
|---|---|---|
| **DSR and facility pricing** | **Implemented** as `wakeelboost-pricing@2026.1`, the default calculator (`src/server/domain/pricing.ts`).<br>Rates depend only on the period: **1–3 months 10%, 4–6 months 15%**, capped at 6 months. Rates and maximum tenor are set by the Super Admin; the 6-month ceiling is enforced in code and in the database.<br>The principal is capped at ₦50,000,000 (single obligation limit). It may differ from the requested amount within the same credit route.<br>Repayment is monthly, or weekly at 4 instalments a month. DSR always uses the monthly equivalent.<br>**Total DSR must be within 10% of turnover.** Above that, first-review approval needs a written justification plus uploaded evidence (e.g. a second bank statement); this is recorded and shown to later approvers.<br>All arithmetic is exact, in integer kobo. The bank's acceptance case is a regression test and seeded demo. APR is disclosed separately (bank workbook formula). | None outstanding. |
| **Offer letter templates** | **Implemented** from the bank's Murabaha Individual / Enterprise / Corporate letters (9-1-24). One Word template per applicant type, with an editable .docx generated per case plus a PDF copy for preview. The sample customer data and the scanned signatures were removed (see docs/OFFER_TEMPLATES.md). Seeded as **awaiting bank approval**: production offer generation is blocked until the Super Admin approves each template. | Review a generated letter of each type, then Super Admin → Offer templates → Approve for production. The second signatory (Omoseni Ademowo, Head, Payment & Collection) is set by migration 005 and can be changed on the same page. |
| **Brand / typeface** | Golden Yellow #FFC900 and Deep Graphite #1C1D20 tokens (`src/app/globals.css`), "Wakeel" text wordmark, dark theme by default. Century Gothic is used where installed; it is a licensed font and is not bundled. | Supply a licensed Century Gothic web font (add an `@font-face` in `globals.css`) and the approved logo asset if wanted. |
| **Merchant photograph** | Local copy of the image from the official Wakeel page (`public/images/wakeel-merchant-*.jpg`), taken from the accepted landing reference. | Confirm the bank's usage rights for internal use. |
| **Invoice portal, CRMS, core banking** | Staff attestations ("Logged invoice on invoice portal", "Logged CRMS") and recorded booking. **No funds are transferred.** | Integrate when the bank supplies approved APIs. |
| **Bank directory** | Seeded `bank_directory` table; Super Admin upload (Excel/CSV, preview, merge or full replace, audited) at Administration → Bank directory. | Upload the HR/AD export; a scheduled automatic import can be added when the bank supplies a feed. |
| **Email channel, malware scanning, object storage** | Resend email delivery, EICAR-only scanner, encrypted local files. | SMTP relay, AWS GuardDuty or clamd, S3/KMS (see above). |

## Interface

The UI follows the accepted landing reference and the UI handoff. It has:
- a full-bleed merchant photograph on the sign-in, OTP, expired-session and error screens, with the exact landing copy
- a compact side navigation scoped by role, with a mobile menu and a profile menu holding the workspace switcher and sign-out
- request pages with a progress timeline and Overview / Documents / Assessment / Activity tabs, and a sticky action panel showing each gate and the exact reason an action is blocked
- uploads with progress and retry, a confirmation summary before **Disbursed**, and Disbursed → Awaiting sale completion → Closed states
- tables that become cards on phones

The RM / ANM / Merchant Officer / Staff choice is on the OTP step ("Open workspace"), so the landing page keeps the reference's single email field.

## Design decisions to confirm with the product owner

- **Business endorsers** can also return a request for correction, in addition to endorse and reject.
- **Credit Officer 3 at pack review** can return the pack to the initiator.
- **Lead final review** (Routes 2 and 3) offers Proceed and Reject only, as specified.
- **Reminders** are allowed once an assignment is older than 6 hours, and at most once per 6 hours for the same assignment.
- **Weekly digest** reports the past week's disbursements and the coming Monday–Sunday repayments. It is skipped for initiators with nothing to report.
- **Material change** requires a fresh credit review and keeps the business endorsement. The second reviewer is kept if still eligible (no re-drawing).
- **Reporting Admins** with a state on their assignment see only that state. Monthly recipients holding only ANM Lead roles get summaries for the states in their zone.
