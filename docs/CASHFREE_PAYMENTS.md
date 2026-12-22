# Cashfree payment integration runbook

## Architecture

Customer Cashfree checkout uses the regular signed-in checkout, `account_orders`, `account_order_items`, `cashfree_payment_attempts`, `cashfree_payment_transactions`, and `cashfree_webhook_events`. The backend calculates the order total and creates one order before requesting a Cashfree session. Retries attach another attempt to that order.

Production checkout is available to any authenticated customer when the backend is configured with production credentials and `CASHFREE_ENABLED=true`. The browser receives only a Cashfree payment session ID. Client ID, API secret and webhook secret remain server-only. Historical sandbox orders remain marked test-only and excluded from fulfillment and real financial totals.

Sandbox payment attempts and customer orders persist `payment_environment='sandbox'`. A verified sandbox success sets the order payment status to `test_paid` and leaves the order unconfirmed. It does not redeem coupons, create an invoice, enter revenue/customer spend totals, or mark the order for shipment. Admin and customer order views show a Test Payment indicator. Test payment transaction rows remain in the shared payment ledger for audit and are excluded from real financial totals.

Legacy isolated admin sandbox tables are copied to `cashfree_legacy_sandbox_*_archive` tables by migration 026 and then removed. Customer sandbox orders and their dependent payment/audit rows are copied into `*_sandbox_archive` tables and removed from live application tables by migration 027. These archives remain for audit; they are not exposed by customer or admin APIs. Migration 025 is immutable once applied; migrations 026 and 027 are forward-only.

## Environment variables

Set these in Hostinger's protected backend environment only. Keep `.env.example` placeholders. Never set Cashfree secrets as `VITE_*` variables or commit a real `.env` file.

| Variable | Production value |
| --- | --- |
| `CASHFREE_ENABLED` | `false` while configuring; set `true` only after the production settings are verified |
| `CASHFREE_ENV` | `production` |
| `CASHFREE_CLIENT_ID` | Cashfree production App ID |
| `CASHFREE_CLIENT_SECRET` | Cashfree production secret key |
| `CASHFREE_WEBHOOK_SECRET` | Secret generated for the production webhook endpoint |
| `CASHFREE_API_VERSION` | `2025-01-01` |
| `CASHFREE_RETURN_URL` | `https://essrafoods.com/payments/return` |
| `CASHFREE_NOTIFY_URL` | `https://api.essrafoods.com/api/v1/payments/cashfree/webhook` |
| `CASHFREE_REFUNDS_ENABLED` | `false` |

`CASHFREE_RETURN_URL` must be exactly the `/payments/return` route on an origin
listed in `CORS_ORIGINS`; for the primary storefront use
`https://essrafoods.com/payments/return`. Do not include a query string or
fragment. If this optional payment configuration is invalid, online checkout
fails closed and the API logs only an allowlisted error code. Other storefront
and admin API routes remain available. After editing the Hostinger environment,
restart the Node app and verify `/health/live`, `/health/ready`, and the customer
payment configuration endpoint before enabling checkout.

The production backend uses `https://api.cashfree.com/pg`. No frontend rebuild is needed for production credentials. Follow Cashfree's hosted checkout flow: create the order server-side, use the returned payment session ID with Cashfree JS SDK v3, then verify through the server-side order/payments APIs. The configured API version is `2025-01-01`.

## Database release safety

1. Confirm which migrations are applied on the target database. Do not edit the contents/checksum of migration 025 after it has been recorded.
2. Resolve any existing migration attempt marker using `docs/MIGRATION_RECOVERY.md`; do not rerun a partially applied migration blindly.
3. Take a current database backup outside the application database and verify that it can be restored to a compatible MariaDB/MySQL version. Keep the backup private.
4. Review counts and dependencies for legacy sandbox tables and customer orders with `payment_environment='sandbox'`. Migration 026 archives the old isolated admin test rows; migration 027 archives customer test orders plus their items, payment attempts, transactions, webhook events, coupon references, support issues and financial audit records before removing them from active tables. Verify archive counts after migration.
5. Run the migration only after backup and recovery checks:

```powershell
npm run db:status
npm run db:migrate
npm run db:status
```

For migration 027 specifically, the status output must show `027_archive_customer_sandbox_orders.sql` as pending before the apply command. Run these commands from the backend directory connected to the intended Hostinger database only after taking the verified backup; do not run them from a developer workstation whose `.env` may point elsewhere.

6. Verify the migration ledger shows 027, active customer/admin order and payment lists no longer include sandbox rows, and the archive row counts match pre-migration counts. Migration 027 does not remove production orders or their financial records.

Do not run database migrations against production from a developer workstation without the reviewed backup/restore rehearsal and the approved Hostinger database connection.

## Cashfree webhook

Configure the endpoint in the matching Cashfree dashboard environment:

`https://api.essrafoods.com/api/v1/payments/cashfree/webhook`

Subscribe to successful payment, failed payment and user-dropped payment events. Use the secret displayed for that endpoint as `CASHFREE_WEBHOOK_SECRET`. The API preserves the exact raw JSON request body, verifies Cashfree's timestamp + raw-body HMAC using a constant-time comparison, deduplicates events, and independently checks order/payment state, amount and currency with Cashfree before updating an order. Do not disable signature verification. The exact dashboard connectivity probe is acknowledged as a non-payment probe only; it does not write an order or financial record.

## Production verification

Before enabling production, verify the current Hostinger settings without printing secret values: the environment is `production`, all three production secrets/IDs are present, the return and webhook URLs match this document, and refunds remain disabled. After enabling, verify `/api/v1/account/payments/config` reports `cashfreeEnabled: true` and `environment: "production"` for an authenticated customer. A real production payment can charge a real card/bank account; use an authorized low-value order and do not test success/failure controls as if this were sandbox. Reconcile the resulting order, Cashfree transaction, webhook event, customer history and admin payment record. Do not report fulfillment until server-side payment verification succeeds.

Historical sandbox rows retain their environment marker and cannot be reinterpreted as production payment records. Keep refunds disabled until an approved refund workflow is available.

## Rollback

Set `CASHFREE_ENABLED=false` and restart the backend to stop new online checkout. For a code rollback after migration 027, deploy code compatible with the payment environment columns and archive migration; do not restore migration 025 code that still queries dropped tables. Keep the archived test records and database backup under restricted access. Restore the complete backup only through the verified restoration procedure; do not delete new production payment/order rows to simulate rollback.
