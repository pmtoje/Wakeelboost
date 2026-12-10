# WakeelBoost workflow state map

**Before the facility application (new requests):** customer identification and consent → SeedFi
Seed Score → acceptable: facility application opens · adverse: `CREDIT_REVIEW` (Product Manager:
clear to proceed / request clarification → `CREDIT_CLARIFICATION` (initiator responds) / decline →
REJECTED) · technical failure: credit check unavailable, retry. Clearance permits origination only.
After `DIVISIONAL_HEAD_REVIEW` approval the Murabaha offer letter is generated automatically; after
`VENDOR_CONFIRMATION` the facility ZIP archive is generated automatically. See docs/UPGRADE-2026-11.md.

All transitions live in `src/server/domain/workflow.ts`. Each one runs in a single PostgreSQL
transaction that claims an idempotency key, locks the application and its open task, checks that the
actor is the assignee **and** still holds the task's role, records the decision against the exact
application version and document pack reviewed, completes the task, opens the next task (assignment
stored once, here), and writes the audit events and outbox emails. A unique index allows one open task
per case.

```
DRAFT ──submit──▶ BUSINESS_ENDORSEMENT ──endorse──▶ FIRST_CREDIT_REVIEW ──approve──▶ SECOND_CREDIT_REVIEW
                    │ RM → selected RBE                │ R1 CO1 / R2 CO2 / R3 CO3      │ R1 CO2|CO3 (approve/reject/return)
                    │ MO → MO Lead                     │ gates: 3 credit reports,      │ R2 Lead1|Lead2|CO3 (proceed/reject)
                    │ MO Lead → Merchant Head          │ APR+DSR on current version,   │ R3 Lead1|Lead2 (proceed/reject)
                    │ Merchant Head → Divisional Head  │ "Logged invoice" + dialog     ▼
                    │ ANM → North/South ANM Lead       │                         UNIT_HEAD_REVIEW ─▶ DIVISIONAL_HEAD_REVIEW
                    ▼ return                           ▼ return                        │ return ▼             │ approve
             INITIATOR_CORRECTION ◀────────────── (first reviewer)         CREDIT_CORRECTION (first reviewer) │
                    │ resubmit: non-material → stage that asked             │ resubmit → originating stage     │
                    │           material → FIRST_CREDIT_REVIEW              │ reassessed → FIRST_CREDIT_REVIEW │
                    │           (route recalculated, approvals invalidated) │ request docs → INITIATOR_CORRECTION
                                                                                                             ▼
OFFER_PREPARATION (initiator: generate offer, upload signed offer, KYC, pre-disbursement, GSI, signed insurance)
   ──submit pack──▶ CO3_PACK_REVIEW (Credit Officer 3, any route; uploads insurance evidence; may return pack)
   ↺ pack return: goes back to the case's original first reviewer, then original second reviewer (fresh
     credit review; Unit/Divisional Head are not repeated), then to CO3 (pack already submitted) or to
     OFFER_PREPARATION (pack to be re-prepared) before returning to CO3
   ──forward──▶ DISBURSEMENT_CHECK (DO1: "Logged CRMS" + Okay) ──send for correction──▶ DISBURSEMENT_CORRECTION (CO3) ──resubmit──▶ same DO1
   ──okay──▶ DISBURSEMENT_BOOKING (DO2: amount, date, ref, schedule → Disbursed; status BOOKED; CO3 + initiator notified)
   ──▶ COMPLETION (CO3: Complete Process → customer file emailed to the initiator, cc Unit Head + both credit reviewers; initiator forwards to Legal + Shariah)
   ──▶ VENDOR_CONFIRMATION (initiator) ──confirm──▶ CLOSED (repayment prompts active)

Any approval stage ──reject (reason)──▶ REJECTED (initiator notified)
```

| Stage | Assignee | Actions | Reason required |
|---|---|---|---|
| BUSINESS_ENDORSEMENT | RBE (RM), Merchant Officer Lead (MO), Merchant Head (MO Lead), Divisional Head (Merchant Head), or regional ANM Lead (ANM) | Endorse, Reject, Return | Reject, Return |
| FIRST_CREDIT_REVIEW | CO1 / CO2 / CO3 by route | Approve, Reject, Return | Reject, Return |
| SECOND_CREDIT_REVIEW | Random eligible (see table) | R1: Approve/Reject/Return; R2–3: Proceed/Reject | Reject, Return |
| UNIT_HEAD_REVIEW, DIVISIONAL_HEAD_REVIEW | Unit Head, Divisional Head | Approve, Reject, Return | Reject, Return |
| CREDIT_CORRECTION | Assigned first reviewer | Resubmit, Request documents from initiator | Request |
| INITIATOR_CORRECTION | Initiator | Resubmit | — |
| OFFER_PREPARATION | Initiator | Submit pack | — |
| CO3_PACK_REVIEW | Credit Officer 3 | Forward, Return | Return |
| FIRST/SECOND_CREDIT_REVIEW (after a pack return) | The case's original first and second reviewers | Approve/Proceed, Reject, Return | Reject, Return |
| DISBURSEMENT_CHECK | DO1 | Okay (CRMS gate), Send for Correction | Send for Correction |
| DISBURSEMENT_CORRECTION | CO3 | Resubmit (to same DO1) | — |
| DISBURSEMENT_BOOKING | DO2 | Disbursed | — |
| COMPLETION | CO3 | Complete Process | — |
| VENDOR_CONFIRMATION | Initiator | Forward the customer file to Legal and Shariah, then confirm the sale is completed (customer has signed the Murabaha sale contract) and end the process; no CAD confirmation needed | Signed sale contract (Individual, Enterprise). Automatic reminder email to the initiator every 2 days while waiting, copying their line manager (business endorser) after a week; listed in the weekly summary |

**Bulk approval (Unit Head, Divisional Head).** My Action Queue shows a "Bulk approval" panel listing
every Unit Head / Divisional Head approval waiting for the officer (up to 100), all ticked by default.
The officer unticks any to leave out, confirms they reviewed the selection (the confirmation shows
the count and total amount) and approves. Each request goes through the normal approval one by one,
with the same checks, decision record (reason "Bulk approval from the action queue"), audit entry,
next assignment and email; a request that changed after the queue was shown, or is no longer theirs,
is skipped and listed, never approved. A `BULK_APPROVAL` audit entry summarises the batch. To return
or reject a request, open it.

**Queue emails.** Whenever a task lands in someone's queue (new step, return, correction, Super Admin
reassignment) they are emailed the request ID, customer, amount, required action and a direct link
to it. Emails are sent as soon as the action that queued them has finished (also on serverless
hosting, where no worker may be running); the worker retries any that fail and still sends the
scheduled reminders and reports (on Vercel, a scheduled run every 15 minutes at `/api/cron/worker` does this
work). The link uses `APP_URL`, which production now requires to be the
public https address.

**Separation of duties.** Credit and approval stages exclude the initiator, the endorser and anyone who
already decided on the case. DO1 excludes the pack CO3; DO2 excludes DO1. Super Admins cannot assign
tasks to themselves or edit their own roles. A Super Admin may hand an open credit-review task to any
active credit reviewer (CO1–3 or Credit Lead); separation of duties still applies, and automatic routing
continues to follow the route table. When nobody is eligible the task opens **unassigned**, the
Super Admin is emailed, and it appears under *Assignment exceptions*. Stages are never skipped.

**Material fields** (fresh credit review): applicant type, names, registration number, amount, tenor,
items, asset cost, supplier, invoice reference, BVN, NIN, TIN, directors (with any NIN). Contacts, DAO code, POS serial,
rental dates and RBE selection are non-material. Endorsement remains valid after a material change.
