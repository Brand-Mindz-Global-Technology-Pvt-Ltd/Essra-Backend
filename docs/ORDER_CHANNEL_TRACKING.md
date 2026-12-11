# Order Channel Tracking ? local implementation

## Existing implementation and scope
Orders use account_orders and account_order_items. Website checkout creates COD
orders using server product prices, transactional writes, customer/session locks
and idempotent order numbers. Admin orders are read-only. Customer purchase amounts
have a shared paid/non-cancelled, currency-separated policy; refunds have no verified
ledger. Those calculations, auth and account-linking protections are unchanged.
Previously there was no persisted channel and customer profile counts were unavailable.

## Classification and historical evidence
The trusted website-checkout handler writes Online; the read-only API presents
Online / Website. The internal admin-order classification helper returns Offline
(Offline / Admin) for a future trusted admin creation workflow. No admin creation
endpoint or offline order editor is implemented. Frontend fields cannot select or
change a channel; unknown checkout fields are rejected by strict validation.

Customer registration source/type, COD payment method, paid status, timestamps,
Google activation and order-number prefixes are not evidence of order origin.
The repository has no historical per-order provenance log permitting reliable
classification. No production database or prior production backup was accessed
for this local task. Migration 017 therefore leaves EVERY pre-existing order
Unverified, including ESSRA-prefixed historical orders. No inferred Online/Offline
backfill occurs. Future evidence-based reconciliation would need separately reviewed
schema/trigger handling; this stage exposes no reclassification API.

## Migration 017
017_order_channel.sql adds order_channel to the existing account_orders table:
- ASCII case-sensitive VARCHAR(10), NOT NULL, default Unverified.
- CHECK permits exactly Online, Offline or Unverified.
- (order_channel,created_at,id) supports filtered listing and pagination.
- (user_id,order_channel) supports customer counts.
- BEFORE UPDATE trigger rejects any change of channel while allowing status,
  payment, address and tracking updates that leave the channel unchanged.

The migration is additive and preserves IDs, foreign keys, monetary fields,
order items, payments and invoice numbers. No new tables, seeds, deletes or
financial backfills. Migrations 001?016 are unchanged. The existing runner records
DDL attempt markers before execution and blocks retries after incomplete work;
MySQL/MariaDB DDL is not transactional. Do not blindly rerun a failed migration.

Before any separately approved deployment, verify backup restoration and all
historical checksums, confirm ALTER/INDEX/TRIGGER privileges on the target DB,
and test on a supported MySQL/MariaDB version. Apply 017 before the backend and
frontend; only skip already-applied migrations through the normal runner.
Older application SQL still inserts Unverified by default and can update
status/payment without changing the channel. However, ensureSchema requires an
EXACT migration-file/ledger set: a migration-016-only application artifact will
fail readiness if restarted against schema 017. A future coordinated release must
prepare a reviewed rollback artifact retaining the exact 017 migration file with
the previous compatible application code. Do not weaken schema validation. Retain
the column, constraints, trigger and ledger. Never drop data or alter checksums.
Migration 017 has been executed only on disposable local MariaDB schemas.

## API contract
- POST /api/v1/account/orders: unchanged strict request. Backend assigns Online
  and adds channel, orderSource and channelLabel to the response. Idempotent retries
  return the saved channel, including Unverified for a pre-existing order number.
- GET /api/v1/admin/orders: optional channel=Online|Offline|Unverified alongside
  existing search/status/page/pageSize; invalid channel returns 422. Listing/detail
  DTOs add channel, orderSource (Website|Admin|null), channelLabel.
- GET /api/v1/admin/orders/:id and customer-scoped detail: same channel DTO, existing
  customer scope and invoice behaviour retained.
- GET /api/v1/admin/customers/:id/summary: onlineOrders, offlineOrders,
  unverifiedOrders are database counts; orderChannelAvailable=true. All three sum
  to totalOrders under the existing exclusion of legacy test-status orders.
  Unpaid/cancelled orders still count; purchase amounts/refund limitations unchanged.
- Customer-scoped history and authenticated website order reads include the channel
  DTO. Existing ownership, pagination and private-notes boundaries remain.

Admin listing displays and filters channel. Existing Export page includes the
channel column for the currently loaded filtered page (no new all-orders export).
Admin order details and customer history display channel. Customer profile displays
actual zero/nonzero Online, Offline and Unverified counts. Channel is never editable.

## Local and manual verification
Use node --test --test-concurrency=1 tests/*.test.js and
node scripts/test-local-integration.js with the explicit loopback-only disposable
DB server at 127.0.0.1:33317. Do not load .env for integration tests.

Manual review on a separately approved local/staging environment:
1. Apply migrations to a local copy with historical orders; compare IDs, items,
   financial snapshots and invoice numbers. Historical channels must be Unverified.
2. Place a website COD order as an Admin/Offline customer; expect Online / Website,
   unchanged customer type/source, and the original channel on an idempotent retry.
3. Try supplying channel/order_channel/orderSource in checkout; expect 422.
4. Filter admin orders by each channel together with search/status and paginate.
   Export the current page and verify the channel column.
5. Open global and customer-scoped order details; verify channel, prices, invoice
   download/printing, and cross-customer denial.
6. Check each customer's Online + Offline + Unverified equals total orders,
   including zero-order customers, cancelled/unpaid and excluded test fixtures.
7. Use isolated fixture Offline records for filter review; no offline creation UI
   or production fixture insertion is authorised by this implementation.
8. Confirm inactive/session-revoked checkout and existing Google/password login.

No staging, commits, pushes, deployments, production queries or production migrations
are part of this task. Offline order creation, refund management and Customer Master
remain out of scope.
