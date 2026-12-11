> Financial follow-up: see [SECTION1_FINANCIAL_IMPLEMENTATION.md](SECTION1_FINANCIAL_IMPLEMENTATION.md).
> The approved local migration-018 implementation adds the previously missing
> verified financial records and calculations. The audit below is retained as
> the historical pre-018 assessment; its financial blocker is no longer a missing
> implementation, while historical data still requires evidence-backed reconciliation.

# Section 1 ? consolidated local completion review

Scope: 1.1 Customer List, 1.2 Add/Edit Customer, 1.3 Customer Profile and the
existing local Order Channel Tracking implementation. No production connection,
new refund processing, payment gateway, offline order creation, Sections 2/3 or
Customer Master implementation is included. Local migration 017 is preserved.

## Requirement checklist and evidence

| Area | Requirement | Result / regression coverage |
| --- | --- | --- |
| 1.1 | Customer ID/name/mobile/email | Existing database list; nullable email displays honestly; customer-list.local.test.js, customer-list.test.js |
| 1.1 | Customer type/source | Trusted creation workflow; historical Unverified retained; list/editing/Google-link DB suites |
| 1.1 | Total orders and last order date | Shared aggregation; unpaid/cancelled included, legacy test excluded; list/profile/finance DB suites |
| 1.1 | Purchase amount | Same currency-specific recorded-paid policy as profile and CSV; qualified financial result, see blocker below |
| 1.1 | Registration date/status | Real creation date and active status; list/editor/status tests |
| 1.1 | Add/View/Edit/Order History | Existing editor/profile/customer-scoped history; customer-list/editor/profile frontend suites |
| 1.1 | Search/filter/pagination/export | ID/name/email/normalized mobile; status/type/source; complete filtered CSV with snapshot and formula protection |
| 1.2 | Automatic ID/source/status defaults | Backend UUID, source Admin, Active default; authorized status changes only; no customer-provided audit/source fields |
| 1.2 | Name/mobile, optional offline email, alternate mobile | Existing strict validation, E.164 uniqueness/lookup and DB unique constraint |
| 1.2 | Billing/shipping and contact details | Typed addresses, recipient/contact phone, full fields/landmark/country/postal validation, default per type and ownership |
| 1.2 | Notes/created/updated/created by | Existing persisted admin-only notes and audit metadata, optimistic revisions, unsaved navigation protection |
| 1.2 | Duplicate prevention | Normalized lookup plus unique mobile index and transactional conflicts, concurrency regression |
| 1.2 | Google activation | Existing mobile consistency + email OTP first-link, same ID and preserved Admin/Offline source; repeated Google sign-in and deactivation tests |
| 1.3 | Customer information | ID/name/mobile/email/source/date/status plus existing audit metadata |
| 1.3 | Saved addresses | Billing/shipping/defaults; legacy unclassified addresses not guessed |
| 1.3 | Order/channel/cancelled counts and last purchase | Database-backed; Online + Offline + Unverified = total; paid-only last purchase preserved |
| 1.3 | Total spend/refunded amount | NOT financially complete: no authoritative refund amounts or capture ledger. UI/API disclose Unavailable, never invented zero |
| 1.3 | History fields | ID/date/channel/products/amount/payment/order status, scoped invoice and recorded tracking; profile/order-channel suites |
| 1.3 | Notes/audit/privacy | Notes text/updated by/date, admin-only authorization and no customer API disclosure |

All previously completed customer functionality is reused. The new work in this
review adds financial evidence/regression verification, rollback tooling/artifacts
and this consolidated checklist. No production financial formulas or authentication
handlers were changed to manufacture completion.

## Financial evidence and remaining approval-dependent requirements

Review of migrations 001?017, the existing financial read model and a freshly
migrated isolated DB shows: account_orders stores total/subtotal/shipping/tax/
discount, payment_status and payment_method; account_order_items stores immutable
line snapshots. There is NO refund amount/currency/completion/transaction record,
verified capture amount or authoritative settlement feed. Status words alone
cannot establish whether money was returned, its amount or completion time.
No production records/backups were inspected in this task.

Current shared Customer List/Profile/CSV policy:
- Decimal amounts remain separated by currency; no conversion or JavaScript sum.
- Only recorded paid, non-cancelled/non-refunded/non-test purchases enter the
  recorded purchase subtotal. Unpaid, failed and missing payment states are excluded.
- Pending/failed refund order labels do not become completed refunds and do not
  reduce a recorded-paid order merely because of that label.
- Full/partial refund labels with no amounts make the affected currency unavailable,
  rather than subtracting a guessed amount or returning zero.
- Refunded Amount remains null/unavailable globally. No-order customers have zero
  order counts but no fabricated confirmed refund total.
- Cancelled orders count in history/cancelled totals but are excluded from the
  current non-cancelled purchase subtotal. This subtotal is NOT verified net cash.

Minimum separately approved data/backend work to finish the financial fields:
1. Add a narrow order financial-entry table (not a refund-processing UI): order FK,
   capture/refund kind, exact decimal amount/currency, completion status/time,
   original capture reference for refunds, unique source/transaction/idempotency
   reference, source/evidence, verification author/time and audit trail.
2. Record per-order reconciliation coverage (complete/unverified and verified-at).
   Absence of a refund row is not evidence of zero refunds; historical coverage
   must remain unknown until verified. Never backfill amounts from status labels.
3. Populate/reconcile only from an authoritative approved payment/finance source,
   through a backend-only verified import or narrow audited ingestion path. Reject
   client-authoritative money, duplicate transactions, currency/order mismatches,
   negative values and completed refunds exceeding verified captures.
4. Extend the existing shared purchase read model: completed captures are gross,
   completed verified refunds are deducted ONCE, pending/failed refunds excluded;
   net = gross minus verified completed refunds per currency. Incomplete evidence
   keeps the affected currency unknown. Both list and profile use the same model.
5. Approve labels/business policy for non-cancelled purchase value versus actual
   net collected spend: cancellation must not imply that money was returned.
   Historical discrepancies require finance reconciliation, not automatic repair.

6. Return explicit currency-specific gross/refunded/net DTOs plus evidence coverage;
   replace the profile's current unavailable-refund placeholder only when verified
   data is supplied, and update the shared list/export/profile labels together.

No migration 018, financial table, ingestion endpoint, payment gateway or full
refund management module is implemented. Final Section 1 assessment is Requires
Further Changes solely for authoritative Refunded Amount / verified net-spend data.

## Migration 017 and prepared rollback package

See ORDER_CHANNEL_TRACKING.md. The additive column, CHECK, two indexes and immutable
channel trigger passed isolated upgrade and regression tests. Historical rows remain
Unverified; COD, customer type/source and order prefixes are not origin evidence.

A future production deploy needs verified ALTER/INDEX/TRIGGER privileges and a
supported MySQL/MariaDB version. Local trigger creation is NOT proof of production
privileges. The runner's durable attempt markers prevent unsafe retries after
partial DDL. Stop on any checksum/recovery warning, never edit ledger/checksums.

The original schema guard requires EXACT migration/ledger matching. A plain old
migration-016-only rollback release fails readiness on DB schema 017. Therefore:
- scripts/prepare-section1-rollback.py packages the existing committed backend
  application plus the exact pending 017 SQL file, and the committed frontend.
- ZIP files and extracted review copies live only in ignored tmp/section1-rollback/.
  No .env, private credentials, node_modules, build cache or customer data is included.
- scripts/verify-section1-rollback.js checks archive hashes and exercises original
  backend schema readiness, legacy order insertion, lifecycle status update, and
  unauthenticated API rejection on a disposable loopback schema 017.
- manifest.json records base commits, ZIP/migration hashes and rehearsal results.
  Rollback code inserts Unverified orders and has the previous unavailable-channel
  UI; that conservative limitation is explicit. Source archives require the normal
  dependency installation/build workflow; they are not a live hosting release.

Safe future deployment plan (separate approval required):
1. Resolve financial data decisions or explicitly approve a financially limited
   release. Complete local manual review; verify backup restore and target privileges.
2. Preserve release refs, artifact hashes and rollback packages; recheck unchanged
   migrations 001?016 and approved 017 hash. No unrelated code or tmp in Git.
3. Coordinate maintenance/cutover: existing initialized app can continue, but an
   old process restarted after adding ledger 017 would fail exact-schema readiness.
4. Apply only pending 017 through the runner, verify ledger, constraint/index/trigger
   and customer/order preservation; deploy matching backend, verify readiness/auth,
   then frontend. Do not weaken schema validation or execute blind recovery.
5. Roll back frontend first if necessary, then the prepared schema-017-compatible
   backend artifact. Retain 017 column/trigger/ledger and all identities/data. Never
   automatically restore the whole DB or discard legitimate new activity.

## Manual verification checklist (local/staging only after appropriate approval)

1. List all eleven required customer columns. Search ID/name/mobile/email and
   combine status/type/source filters; paginate and export all filtered customers.
2. Add offline customers with and without email. Verify automatic ID/source/default
   status, required fields, alternate phone and duplicate formatting/concurrent save
   rejection. Edit, inspect audit dates/author and stale-edit conflict.
3. Save billing/shipping contact names/mobiles and complete addresses. Verify one
   default per type, address ownership and preservation after editing/profile access.
4. View customer/profile/order history from list. Confirm scoped products, statuses,
   invoice download/print and tracking; cross-customer orders remain inaccessible.
5. Verify website COD as an Admin/Offline customer is Online, unknown history is
   Unverified, filters/CSV work, and channel counts sum to total order count.
6. Review financial fixtures in INR/EUR/etc; unpaid/cancelled exclusions, unknown
   full/partial refund amounts, pending/failed refund handling and matching list,
   profile and CSV. Do not accept displayed subtotals as verified net cash.
7. Edit internal notes and inspect author/date. Test unsaved navigation protection,
   customer API privacy, admin authorization, inactive/expired/revoked sessions.
8. Recheck admin-customer Google first-link/repeat login with an authorized local
   test account and SMTP setup. Previous production manual signoff is preserved;
   no production login/email was attempted here.

No staged files, commits, pushes, deployments, production DB connections,
production migration 017, production environment edits or service restarts are
permitted by this task. Stop at the Section 1 review report.

## Complete pending-file inventory

Includes preserved local Order Channel Tracking changes plus this review.
Rollback ZIPs, extracted review copies and manifest remain ignored under tmp/.

### Backend

- Modified: `docs/API.md`
- Modified: `src/adminOrderDetails.js`
- Modified: `src/customerPurchases.js`
- Modified: `src/routes/account.routes.js`
- Modified: `src/routes/admin.routes.js`
- Modified: `src/routes/customerProfile.routes.js`
- Modified: `src/routes/order.routes.js`
- Modified: `tests/integration/customer-profile.local.test.js`
- Modified: `tests/order.test.js`
- New: `docs/ORDER_CHANNEL_TRACKING.md`
- New: `docs/SECTION1_COMPLETION_REVIEW.md`
- New: `migrations/017_order_channel.sql`
- New: `scripts/prepare-section1-rollback.py`
- New: `scripts/verify-section1-rollback.js`
- New: `src/orderChannel.js`
- New: `tests/integration/customer-finance.local.test.js`
- New: `tests/integration/order-channel.local.test.js`
- New: `tests/order-channel.test.js`

### Frontend

- Modified: `src/components/admin/AdminOrderDetails.jsx`
- Modified: `src/data/adminResources.js`
- Modified: `src/pages/admin/CustomerProfile.jsx`
- Modified: `src/pages/admin/ResourcePage.jsx`
- Modified: `tests/admin.test.js`
- Modified: `tests/customer-profile.test.js`

Prepared rollback manifest: `tmp/section1-rollback/7f77441b-1e5a-4b3c-8f2a-b6d1a2b77ed3/manifest.json`.
Both archive hashes and local schema-017 rehearsal are recorded there.

## Final local verification results

- Backend complete suite: 39 passed, zero failures/skips.
- Isolated MariaDB integration complete suite: 61 passed, zero failures/skips.
- Frontend complete serial suite: 45 passed, zero failures/skips.
- Frontend lint and production build: passed.
- Backend JavaScript and Python rollback-tool syntax: passed.
- Git diff whitespace checks: passed; no staged files; HEAD commits unchanged.
- Migrations 001?016 match committed content under Git line-ending normalization.
- Migration 017 canonical SHA-256 remains
  b78fa9e3f94b0894a797da15c6e058702a367a4a38d5f58fddf455e0e329f513.
- Rollback ZIP integrity, original backend schema-017 readiness, legacy insertion,
  status-update compatibility and unauthenticated API protection: passed locally.
- All disposable test databases removed and the local MariaDB service stopped.
- Earlier parallel signup resend-label timing flakiness did not recur in this
  serial frontend run. Backend startup passed the unchanged three-second limit
  (about 1.72 seconds). No test timeout was increased or failing test skipped.

Final assessment: Requires Further Changes for authoritative refund/net-spend
financial data and its approved backend integration. Non-financial Section 1 and
local Order Channel Tracking are verified; manual release checks remain required.
No production operations or additional modules were performed.
