# Cashfree payment integration runbook

## Architecture

Customer Cashfree checkout uses the regular signed-in checkout, `account_orders`, `account_order_items`, `cashfree_payment_attempts`, `cashfree_payment_transactions`, and `cashfree_webhook_events` in both Cashfree environments. The backend calculates the order total and creates one order before requesting a Cashfree session. Retries attach another attempt to that order.

Sandbox checkout is available to any authenticated customer when the backend is configured with sandbox credentials and `CASHFREE_ENABLED=true`. Every sandbox order remains marked test-only and is excluded from fulfillment and real financial totals. Production mode uses the same code and permits all signed-in customers when `CASHFREE_ENABLED=true`. The browser receives only a Cashfree session ID and the selected mode. Client ID, API secret and webhook secret remain server-only.

Sandbox payment attempts and customer orders persist `payment_environment='sandbox'`. A verified sandbox success sets the order payment status to `test_paid` and leaves the order unconfirmed. It does not redeem coupons, create an invoice, enter revenue/customer spend totals, or mark the order for shipment. Admin and customer order views show a Test Payment indicator. Test payment transaction rows remain in the shared payment ledger for audit and are excluded from real financial totals.

Legacy isolated admin sandbox tables are copied to `cashfree_legacy_sandbox_*_archive` tables by migration 026 and then removed. Archives remain for audit/rollback. Migration 025 is immutable once applied; migration 026 is forward-only.

## Environment variables

Set these in Hostinger's protected backend environment only. Keep `.env.example` placeholders. Never set Cashfree secrets as `VITE_*` variables.

| Variable | Sandbox test | Production |
| --- | --- | --- |
| `CASHFREE_ENABLED` | `true` for approved tester checkout; otherwise `false` | `true` only after live-payment approval |
| `CASHFREE_ENV` | `sandbox` | `production` |
| `CASHFREE_CLIENT_ID` | Cashfree sandbox App ID | Cashfree production App ID |
| `CASHFREE_CLIENT_SECRET` | Sandbox secret | Production secret |
| `CASHFREE_WEBHOOK_SECRET` | Secret generated for the sandbox webhook endpoint | Secret generated for the production webhook endpoint |
| `CASHFREE_API_VERSION` | `2025-01-01` | `2025-01-01` |
| `CASHFREE_RETURN_URL` | `https://essrafoods.com/payments/return` | Same |
| `CASHFREE_NOTIFY_URL` | `https://api.essrafoods.com/api/v1/payments/cashfree/webhook` | Same |
| `CASHFREE_REFUNDS_ENABLED` | `false` | `false` until refund workflow approval |

The backend selects `https://sandbox.cashfree.com/pg` or `https://api.cashfree.com/pg` from `CASHFREE_ENV`. No frontend rebuild is needed when switching environments. Follow Cashfree's current hosted checkout flow: create the order server-side, use the returned payment session ID with Cashfree JS SDK v3, then verify through the server-side order/payments APIs. The configured API version is `2025-01-01`, used in Cashfree's current official hosted checkout examples.

## Database release safety

1. Confirm which migrations are applied on the target database. Do not edit the contents/checksum of migration 025 after it has been recorded.
2. Resolve any existing migration attempt marker using `docs/MIGRATION_RECOVERY.md`; do not rerun a partially applied migration blindly.
3. Take a current database backup outside the application database and verify that it can be restored to a compatible MariaDB/MySQL version. Keep the backup private.
4. Review counts and dependencies for `cashfree_sandbox_orders`, `cashfree_sandbox_payment_attempts`, `cashfree_sandbox_payment_transactions`, and `cashfree_sandbox_webhook_events`. Migration 026 archives all rows before dropping these old tables. Verify archive counts after migration.
5. Run the migration only after backup and recovery checks:

```powershell
npm run db:status
npm run db:migrate
npm run db:status
```

6. Verify the migration ledger shows 026, the archive row counts match the pre-migration counts, and shared checkout/COD reads work. Migration 026 adds payment environment markers and archives legacy isolated admin sandbox data; it does not remove customer, product, order or financial rows.

Do not run database migrations against production from a developer workstation without the reviewed backup/restore rehearsal and the approved Hostinger database connection.

## Cashfree webhook

Configure the endpoint in the matching Cashfree dashboard environment:

`https://api.essrafoods.com/api/v1/payments/cashfree/webhook`

Subscribe to successful payment, failed payment and user-dropped payment events. Use the secret displayed for that endpoint as `CASHFREE_WEBHOOK_SECRET`. The API preserves the exact raw JSON request body, verifies Cashfree's timestamp + raw-body HMAC using a constant-time comparison, deduplicates events, and independently checks order/payment state, amount and currency with Cashfree before updating an order. Do not disable signature verification. The exact dashboard connectivity probe is acknowledged as a non-payment probe only; it does not write an order or financial record.

## Verification

On the sandbox environment, sign in with an allowlisted test customer, use the normal cart/checkout, and confirm that a regular order appears in customer/admin orders before Cashfree opens. Verify success, failed, user-dropped, retry and duplicate event handling. A success must be displayed as a test payment and remain unshipped/uninvoiced. Check admin revenue, customer spend and invoice paths exclude it. Test COD separately.

Before switching to production, reconcile or close outstanding sandbox attempts, take a backup, replace the Cashfree App ID, API secret and endpoint webhook secret with production values, set `CASHFREE_ENV=production`, and use `CASHFREE_ENABLED=true` only after explicit live-payment approval. Historical sandbox rows retain their environment marker and cannot be reinterpreted as production payment records. Keep refunds disabled.

## Rollback

Set `CASHFREE_ENABLED=false` and restart the backend to hide online checkout while preserving COD. For a code rollback after migration 026, deploy code compatible with the new `payment_environment` columns; do not restore migration 025 code that still queries dropped sandbox tables. Keep the archived sandbox tables and database backup. Restore the complete backup only through the verified restoration procedure; do not delete new payment/order rows to simulate rollback.
