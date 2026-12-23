# Cashfree payment integration runbook

## Production-only checkout

Customer checkout uses `account_orders`, `account_order_items`, and the live
`cashfree_payment_attempts`, `cashfree_payment_transactions`, and
`cashfree_webhook_events` ledgers. The backend calculates the total and creates
one order before requesting a Cashfree session. Retries attach another attempt
to that order. All customers use the same production flow when
`CASHFREE_ENABLED=true` and valid production credentials are configured.

The release accepts only `CASHFREE_ENV=production` and calls
`https://api.cashfree.com/pg`. Sandbox credentials or a sandbox environment
value fail configuration validation. The browser receives only a payment
session ID; Cashfree credentials remain server-only. Refunds remain disabled.

## Environment variables

Set values in Hostinger's protected backend environment only. Do not put
Cashfree secrets in frontend variables, source control, logs, or `.env.example`.

| Variable | Production value |
| --- | --- |
| `CASHFREE_ENABLED` | `false` while configuring; `true` after verification |
| `CASHFREE_ENV` | `production` |
| `CASHFREE_CLIENT_ID` | Production App ID |
| `CASHFREE_CLIENT_SECRET` | Production secret key |
| `CASHFREE_WEBHOOK_SECRET` | Secret generated for the production webhook |
| `CASHFREE_API_VERSION` | `2025-01-01` |
| `CASHFREE_RETURN_URL` | `https://essrafoods.com/payments/return` |
| `CASHFREE_NOTIFY_URL` | `https://api.essrafoods.com/api/v1/payments/cashfree/webhook` |
| `CASHFREE_REFUNDS_ENABLED` | `false` |

The return URL must be exactly `/payments/return` on an origin listed in
`CORS_ORIGINS`, without a query string or fragment. Restart the backend after
changing Hostinger environment values. Verify readiness and
`/api/v1/account/payments/config` before enabling checkout.

## Sandbox data cleanup migration 030

Migrations 025-029 are immutable history. Migration 030 permanently deletes
only the explicitly sandbox-named tables created by prior releases, including
their archived test orders and payment/audit records. It preserves production
orders and the live Cashfree payment ledgers. This is destructive and
forward-only; take and verify a protected database backup before applying it.

From the backend deployment environment connected to the intended Hostinger
database, after backup and restore validation, run:

```powershell
npm run db:status
npm run db:migrate
npm run db:status
```

Confirm `030_remove_sandbox_payment_archives.sql` is pending before applying.
Afterward, confirm it is applied and the sandbox-named tables are absent while
`cashfree_payment_attempts`, `cashfree_payment_transactions`, and
`cashfree_webhook_events` remain. Do not manually drop tables or edit migration
ledger rows. The migration uses `DROP TABLE IF EXISTS` to safely account for
tables already removed by earlier releases.

## Webhook

Configure the production endpoint:

`https://api.essrafoods.com/api/v1/payments/cashfree/webhook`

Subscribe to successful payment, failed payment, and user-dropped payment
events. The backend verifies Cashfree's timestamp and exact raw request bytes
with a constant-time HMAC comparison, deduplicates events, and independently
checks payment status, amount, and currency with Cashfree before changing an
order. Keep signature verification enabled. A dashboard connectivity probe is
acknowledged without creating an order or financial record.

## Verification and rollback

Before enabling checkout, check the production environment selection, required
IDs/secrets, return and webhook URLs, and disabled refunds without printing
secret values. After enabling, confirm the customer payment configuration
reports production and enabled. A production payment can charge real funds;
use an authorized low-value order and reconcile the order, provider transaction,
webhook event, customer history, and admin order status. Do not fulfill until
server-side verification succeeds.

To pause new online checkout, set `CASHFREE_ENABLED=false` and restart the
backend. Migration 030 has no rollback that restores dropped tables. Restore
its pre-migration backup only through the verified database restoration
procedure and reconcile any writes accepted after that backup.
