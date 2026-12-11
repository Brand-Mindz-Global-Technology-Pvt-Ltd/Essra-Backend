# Section 1 financial completion ? local implementation

This follow-up completes only Total Purchase Amount, Total Spend and Refunded
Amount. Previous customer management, Google linking and Order Channel Tracking
are preserved. No production connection, migration, deployment, gateway, real
payment/refund initiation, offline order creation or Customer Master work occurs.

## Root cause and authoritative evidence

Order totals and payment/refund status labels were previously the only financial
metadata. They contain no authoritative collected/refunded amounts. A paid label,
COD payment method, cancellation or refund label cannot prove any money moved.
Migration 018 introduces a narrow verified-record mechanism rather than inventing
historical captures or adding a payment/refund processing system.

The available authoritative source is an existing authorised administrator's
attestation against real payment/COD/bank/refund evidence. The backend fixes source
AdminVerified, attributes each action to the authenticated admin, requires a stable
transaction reference, actual amount/currency/date and evidence reference, and
rechecks the live admin session/CSRF inside the write transaction. The UI explicitly
records existing transactions only. It never invokes a gateway or moves money.
Accuracy of human-attested receipts still depends on authorised finance review.
There is no public callback endpoint or new provider integration.

## Data model ? additive migration 018

- order_financial_records: order FK, unique (source,reference), Payment/Refund,
  Pending/Completed/Failed, positive DECIMAL(14,2) amount, exact order currency,
  transaction date, evidence, creator/updater admin FKs and timestamps.
- order_financial_reconciliations: order FK, complete/incomplete history, trusted
  source, evidence, verifying actor (nullable for server-owned checkout), timestamps.
- order_financial_audit: append-only through the API, order/record/admin FKs,
  action and previous/recorded snapshots, timestamp. Record and audit commit together.

Migrations 001?017 are unchanged. 018 adds no historical financial records or
reconciliation declarations and does not rewrite orders, customers or invoices.
Appropriate reference/order-status/audit indexes, FK restrictions and allowed-value,
positive-amount/currency checks are present. DDL may commit partially; the existing
runner's attempt marker blocks automatic retry and needs separately reviewed
recovery. Isolated upgrade from 017, repeat execution/schema validation, audit
rollback and recovery-marker handling were tested.

No financial record deletion or monetary-identity editing endpoint is provided.
A Pending record can transition once to Completed or Failed, with audit attribution.
Terminal records are immutable through the API. Actual receipt mistakes require a
separately reviewed correction procedure; do not fabricate an offsetting refund.

## Financial definitions and precision

For each customer and currency, excluding legacy test-status orders:
- Gross Paid Amount = sum of verified Completed Payment records.
- Refunded Amount = sum of verified Completed Refund records.
- Net Spend = Gross Paid Amount minus Refunded Amount.
- Total Purchase Amount (list/CSV) and Total Spend (profile) use the same Net Spend.

Unpaid means no completed collected-payment record; pending/failed transactions
never enter these sums. Cancellation does not erase collected money and does not
create a refund. Completed refunds remain included for cancelled orders. Partial,
full and multiple refunds are deducted exactly once. A repeated stable reference
with the same details is idempotent; different details/order reuse is a conflict.
Pending completion retries do not add a second deduction or duplicate audit event.

Writes lock current admin/session, then the order, then referenced records. Pending
and completed refunds cannot exceed collected money remaining after completed
refunds. Completion revalidates the remaining budget, so concurrent completions
cannot overspend it. Failed refund attempts never move money. Payment records
represent actual collected amounts; overpayment is not silently capped to an order
price. Currency mismatches, zero/negative/excess-precision/exponent values, forged
source/actor fields and invalid/future transaction times are rejected.

Amounts enter the API as decimal strings. SQL DECIMAL performs sums, BigInt minor
units perform subtraction/budget checks, and the frontend formats decimal strings
without Number/parseFloat or floating-point arithmetic. The existing order schema
and this implementation use two decimal places; currencies are never converted
or combined. Legacy checkout/invoice pricing behaviour is outside this follow-up.

Original order payment-status labels, last-purchase-date policy, order counts,
channel counts, invoice amount snapshots and tracking remain unchanged. A legacy
label may differ from verified evidence; it is not the source of these totals.
New verified records do not automatically rewrite historical status labels.

## Historical completeness and known zero

A currency is financially complete only if every non-test order in that customer/
currency has a complete reconciliation declaration. Otherwise the main amount,
grossPaidAmount, refundedAmount and netSpend are null, with incomplete-order count
and a clear limitation. verifiedGrossPaidAmount/verifiedRefundedAmount/verifiedNetSpend
are labelled record subtotals only, not a claim of complete historical totals.

Historical orders have no declaration and remain incomplete even if status says
paid/refunded. An administrator can record verified history and explicitly attest
that no transactions are missing, or mark history incomplete again; both are
audited. An explicit evidence-backed empty history is a verified zero, not an
inference from missing records. No-order customers return an empty currency list.

Website COD checkout atomically records complete initial history with source
WebsiteCheckout and its checkout request reference: that workflow collected no
money. No fake payment row is created. Actual subsequent COD collection/refund
must be recorded through the authorised mechanism. Idempotent retries of legacy
orders do not silently create a declaration for their historical finances.

## APIs ? existing admin authorization and CSRF boundaries

- GET /api/v1/admin/orders/:id/financial-records returns records, exact totals and
  reconciliation/source/verifier information. This is admin-only; private evidence
  is not added to customer-facing APIs.
- POST same path: {reference,kind,status,amount,currency,transactionAt,evidenceReference}.
  source and audit actor are assigned on the backend. New returns 201; exact repeat
  returns 200; conflicting reference returns 409.
- PATCH /api/v1/admin/orders/:id/financial-records/:recordId accepts only
  {status:Completed|Failed,transactionAt,evidenceReference} for Pending records.
- PUT /api/v1/admin/orders/:id/financial-reconciliation accepts
  {complete:boolean,evidenceReference}; history attestation/revocation is audited.
- Existing list/profile/CSV purchaseTotals entries now expose Net Spend in amount,
  plus grossPaidAmount/refundedAmount/netSpend, financialDataComplete, incompleteOrders,
  verified record subtotals and limitation. Profile refundedAmounts is per currency.

Only exact same financial reference/source identifies a repeated transaction;
operators must use the original stable receipt/provider reference. Future provider
callbacks, if separately approved, must use a canonical source/reference namespace
and this validation/locking contract rather than creating parallel duplicate records.
References are case-sensitive. Financial bodies, tokens and evidence are not logged.

## Frontend changes

The customer list's existing Total Purchase Amount and CSV use shared net values.
Profile now shows Total Spend, Gross Paid Amount and Refunded Amount, with currency-
specific incomplete-history messages. Existing count/history/address/notes layouts
remain. A small collapsible section inside existing order details retrieves records,
records existing evidence, finalises Pending records and reconciles history. Amounts
and currency/reference identity cannot be edited after recording. Transaction time
is explicitly UTC. Success states say that no payment/refund was initiated.
A financial update refreshes list/profile summaries without resetting dirty notes.
No separate financial dashboard or offline-order interface was added.

## Local review checklist

1. Use an isolated database/API and explicit loopback frontend configuration.
2. Check a historical paid/refunded-labelled order: totals stay incomplete until
   actual evidence and a complete reconciliation declaration are recorded.
3. Place a new website COD order: channel Online, initial net/gross/refund known zero,
   no payment record. Record its actual test collection; net equals verified payment.
4. Record partial/full/multiple refunds and retry the same reference; no duplicate
   deduction. Try an excessive refund, currency mismatch and conflicting reference.
5. Record Pending/Failed refunds; net does not change. Finalise a Pending record
   once and retry; verify exact net, audit attribution and immutable terminal record.
6. Cancel an order with collected payments; money remains. Record a completed
   refund on the cancelled order; it is still deducted.
7. Compare profile net/refund/gross and list/CSV net per currency. Mixed incomplete
   history remains visibly unavailable, with labelled verified record subtotals.
8. Verify required evidence/reference/date, CSRF, signed-out/inactive admin rejection,
   cross-order record scoping, customer inability to use financial admin endpoints,
   customer notes/evidence privacy, invoice/tracking and all channel counts.
9. Use only synthetic local receipts in local tests. No real charges/refunds are
   initiated here; any real reconciliation requires an authorised finance reviewer.

## Deployment and rollback ? separate approval required

Do not deploy automatically. Verify backup restore, exact historical checksums,
DDL/FK privileges and pending 017 trigger privileges on a supported engine. Coordinate
cutover because the schema guard requires an exact file/ledger set. Apply only pending
017 then 018 with the existing runner; stop on any recovery warning. Deploy the
matching backend first, verify readiness/auth, then frontend and authorised manual
receipt/reconciliation checks. Never backfill money from status labels.

Original schema-017 rollback package remains unchanged. A separate source package
covering 017 and 018 is generated with scripts/prepare-financial-rollback.py using
explicit previous backend/frontend refs. ZIPs exclude .env/private data/dependencies
and live only in ignored tmp/section1-financial-rollback. The old application code is
packaged with exact 017/018 migration files to pass original schema validation.
Verify with scripts/verify-financial-rollback.js against disposable loopback schema:
readiness, legacy inserts, preserved financial evidence, unchanged status-update
compatibility and unauthenticated API rejection are rehearsed. Normal dependency
installation/build is required for these source archives; no hosting release is made.

If a separately approved deployment fails, stop; roll frontend back first, then the
reviewed schema-018-compatible backend. Retain schemas, financial records/audit,
channel values, Google identities and migration ledger. Legacy rollback code cannot
operate/report the new financial ledger: pause financial recording/reporting until
forward recovery. It inserts new legacy orders as financially unverified. Never drop
financial tables or automatically restore the entire database over newer activity.

## Consolidated Section 1 status

- 1.1: existing eleven list fields, actions, search/filter/pagination/export preserved;
  Total Purchase Amount now uses verified per-currency Net Spend.
- 1.2: existing customer creation/editing/duplicate prevention, typed addresses,
  status/audit/notes and Google linking preserved; no additional creation module.
- 1.3: information/addresses/counts/history/invoices/tracking/private notes preserved;
  Total Spend/Gross Paid/Refunded Amount now use the verified financial ledger.
- Historical reconciliation and authorised manual release verification remain
  operational requirements, not fabricated seed data or missing calculation code.

Final assessment after successful tests: Section 1 Completed locally, with explicit
historical incompleteness and manual finance-attestation limitations. No deployment,
actual money movement, new gateway, other section or Customer Master is included.

## Final verification

- Complete backend: 40 passed, zero failures/skips. Unchanged startup limit passed
  in about 1.63 seconds; no timing failure recurred in the final run.
- Complete isolated database integration: 68 passed, zero failures/skips.
- Complete serial frontend: 48 passed, zero failures/skips.
- Frontend lint and production build, backend syntax, Python tool syntax and Git
  whitespace checks passed. Initial targeted lint/placeholder wiring failures were
  corrected before these complete runs; no tests were skipped or timeouts extended.
- New financial recording/display/transport tests, exact large-decimal tests,
  upgrade preservation, audit rollback, idempotency, concurrency, cancellation and
  coverage/recovery checks passed. Original checkout, customer management,
  Google linking, notes privacy, invoices, tracking and channel regressions passed.
- Disposable local databases removed and local MariaDB stopped. No production
  database, SMTP, Google credentials, environment or live service was touched.

Migration 018 canonical checksum:
`300040e32086760688fe57b13c12c972739da4002fc89ac0460a63d294de1e3d`.
Migrations 001?016 match committed content under Git line-ending normalization;
017 retains `b78fa9e3f94b0894a797da15c6e058702a367a4a38d5f58fddf455e0e329f513`.
Original schema-017 rollback manifest and ZIP hashes were verified unchanged.

Final schema-018 rollback manifest:
`tmp/section1-financial-rollback/fdccb0c0-d5b4-42d2-b3cc-695a9ddd1b18/manifest.json`.
It records ZIP hashes, original application refs, exact migration 017/018 checksums
and successful local schema-018 readiness/legacy insert/status update/auth rejection
and financial-evidence preservation rehearsal. Artifacts remain ignored, not in Git.

## Complete local pending-file inventory

Includes preserved Order Channel Tracking and earlier Section 1 review changes.

### Backend

- Modified: `docs/API.md`
- Modified: `src/adminOrderDetails.js`
- Modified: `src/customerPurchases.js`
- Modified: `src/routes/account.routes.js`
- Modified: `src/routes/admin.routes.js`
- Modified: `src/routes/customer.routes.js`
- Modified: `src/routes/customerProfile.routes.js`
- Modified: `src/routes/order.routes.js`
- Modified: `tests/integration/customer-list.local.test.js`
- Modified: `tests/integration/customer-profile.local.test.js`
- Modified: `tests/order.test.js`
- New: `docs/ORDER_CHANNEL_TRACKING.md`
- New: `docs/SECTION1_COMPLETION_REVIEW.md`
- New: `docs/SECTION1_FINANCIAL_IMPLEMENTATION.md`
- New: `migrations/017_order_channel.sql`
- New: `migrations/018_order_financial_records.sql`
- New: `scripts/prepare-financial-rollback.py`
- New: `scripts/prepare-section1-rollback.py`
- New: `scripts/verify-financial-rollback.js`
- New: `scripts/verify-section1-rollback.js`
- New: `src/financialAmounts.js`
- New: `src/orderChannel.js`
- New: `src/routes/orderFinancial.routes.js`
- New: `tests/financial-amounts.test.js`
- New: `tests/integration/customer-finance.local.test.js`
- New: `tests/integration/order-channel.local.test.js`
- New: `tests/order-channel.test.js`

### Frontend

- Modified: `src/components/admin/AdminOrderDetails.jsx`
- Modified: `src/data/adminResources.js`
- Modified: `src/lib/http/adminClient.js`
- Modified: `src/pages/admin/CustomerProfile.jsx`
- Modified: `src/pages/admin/Customers.jsx`
- Modified: `src/pages/admin/ResourcePage.jsx`
- Modified: `src/utils/customerList.js`
- Modified: `tests/admin.test.js`
- Modified: `tests/customer-profile.test.js`
- New: `src/components/admin/OrderFinancialRecords.jsx`
- New: `tests/financial-api.test.js`
- New: `tests/order-financial-records.test.js`
