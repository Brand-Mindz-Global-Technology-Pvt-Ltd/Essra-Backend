# Cashfree payments: implementation and release runbook

## Current release state

Online checkout is disabled by default (`CASHFREE_ENABLED=false`). Migration 025 and the payment changes are local and have not been deployed. The current environment examples use placeholders; Cashfree values existed in an earlier tracked sample and must be revoked/rotated. Removing them from the current tree does not erase them from Git history. No real payment, refund, database migration or deployment was performed. Refund execution is intentionally disabled in the API and admin UI.

## Configuration

For isolated local backend tests, use the ignored file `Essra-Backend/.env.test` (not the existing `.env`, which may contain remote service configuration). Copy `.env.test.example` as the starting point. The guarded `db:test:migrate` and `db:test:status` commands load only `.env.test` and refuse a non-loopback DB host, non-test database name, or non-test `NODE_ENV`. `cashfree:test:auth` also loads only `.env.test` and prints only a generic HTTP result. The frontend's ignored `Essra-Frontend/.env.local` uses the centralized live API URLs in `Essra-Frontend/docs/live-api.md`; no local backend is required for frontend development.

Sandbox mode stores simulation state in separate `cashfree_sandbox_*` tables introduced by migration 025. It does not create `account_orders`, call fulfilment or inventory code, or enter customer financial totals or the production payment ledger. Admin tests remain restricted by the admin allowlist. A separate `CASHFREE_SANDBOX_CHECKOUT_ENABLED=true` flag exposes a clearly labelled test option to signed-in storefront customers; those attempts still use only the sandbox API and separate test tables. Keep both sandbox flags off outside a controlled test window. The admin return URL is `CASHFREE_SANDBOX_RETURN_URL` (`/admin?view=payments`); customer test checkouts use `CASHFREE_RETURN_URL` with a sandbox attempt ID. `CASHFREE_NOTIFY_URL` must point to the backend webhook.

Never paste credentials into chat, source files, `.env.example`, terminal commands, or issue logs. Enter them directly in the ignored `.env.test` file. If a credential was placed in a tracked sample or otherwise shared, revoke/rotate it in the Cashfree dashboard before use.

Set the following only in the target environment's secret manager or environment configuration:

| Variable | Purpose |
| --- | --- |
| `CASHFREE_ENABLED` | `false` until sandbox validation and release approval; use `true` to expose online checkout. |
| `CASHFREE_ENV` | `sandbox` for certification; `production` only for approved go-live. Selects a hard-coded Cashfree API origin. |
| `CASHFREE_CLIENT_ID` / `CASHFREE_CLIENT_SECRET` | Server-only API credentials for the selected Cashfree environment. |
| `CASHFREE_WEBHOOK_SECRET` | Endpoint-specific secret displayed by Cashfree when configuring this webhook. Used for webhook signature verification; if blank, the API client secret is used for compatibility. |
| `CASHFREE_API_VERSION` | Pinned Cashfree Payments API version (default `2026-01-01`). |
| `CASHFREE_RETURN_URL` | HTTPS customer return route, for example `https://essrafoods.com/payments/return`. The backend appends `orderId`. |
| `CASHFREE_NOTIFY_URL` | HTTPS backend webhook URL, for example `https://api.essrafoods.com/api/v1/payments/cashfree/webhook`. |
| `CASHFREE_SANDBOX_RETURN_URL` | Approved storefront admin URL ending `/admin?view=payments`; required for restricted sandbox testing. |
| `CASHFREE_SANDBOX_TESTING_ENABLED` | Explicitly enables admin sandbox testing when sandbox credentials and the administrator allowlist are configured. |
| `CASHFREE_SANDBOX_CHECKOUT_ENABLED` | Optional storefront test checkout. It is available to signed-in customers only while the sandbox prerequisites and `CASHFREE_ENV=sandbox` hold. It never creates real customer orders or fulfillment. |
| `CASHFREE_REFUNDS_ENABLED` | Must remain `false`; refund route is fail-closed pending a separately approved refund workflow. |

Full backend Cashfree environment reference (secrets belong only in Hostinger's protected backend Environment variables screen):

| Variable | Required / expected value |
| --- | --- |
| `CASHFREE_ENV` | Required for intended mode: `sandbox`; switch to `production` only after separate live-payment approval. |
| `CASHFREE_CLIENT_ID` | Required non-empty rotated sandbox App ID for sandbox mode. |
| `CASHFREE_CLIENT_SECRET` | Required rotated sandbox secret; never expose to browser/Git/logs. |
| `CASHFREE_WEBHOOK_SECRET` | Required rotated secret from the webhook endpoint summary; store only in the protected Hostinger backend environment. |
| `CASHFREE_API_VERSION` | Optional schema default `2026-01-01`; this matches Cashfree's current v6 Payments API reference. |
| `CASHFREE_RETURN_URL` | Required non-empty HTTPS customer route: `https://essrafoods.com/payments/return`. |
| `CASHFREE_NOTIFY_URL` | Required non-empty HTTPS webhook: `https://api.essrafoods.com/api/v1/payments/cashfree/webhook`. |
| `CASHFREE_SANDBOX_RETURN_URL` | Required for restricted mode: `https://essrafoods.com/admin?view=payments`. |
| `CASHFREE_ENABLED` | Keep `false`; this is the public customer online-payment switch. |
| `CASHFREE_SANDBOX_TESTING_ENABLED` | `true` only for the limited test window after migration and rotation. Defaults `false`. |
| `CASHFREE_SANDBOX_CHECKOUT_ENABLED` | `true` only when storefront customer test attempts are needed; defaults `false` and is ineffective outside sandbox mode. |
| `CASHFREE_SANDBOX_TESTER_ADMINS` | Comma-separated exact admin email allowlist; required for restricted mode and must not be empty. |
| `CASHFREE_REFUNDS_ENABLED` | Keep `false`; defaults `false`, and refund execution remains fail-closed. |
| `CASHFREE_SANDBOX_TEST_CUSTOMER_NAME` | Optional synthetic name; default `ESSRA Sandbox Tester`. |
| `CASHFREE_SANDBOX_TEST_CUSTOMER_EMAIL` | Optional syntactically valid synthetic email; default uses the reserved `.invalid` domain. |
| `CASHFREE_SANDBOX_TEST_CUSTOMER_PHONE` | Optional synthetic phone; default `+919999999999`. |
| `CASHFREE_SANDBOX_TEST_AMOUNT` | Optional fixed sandbox amount in INR; default `1.00`. |

The runtime config also requires the existing production database and CORS variables. Do not add Cashfree secrets as `VITE_*` variables: the browser receives only Cashfree's payment session ID and selected environment.

Cashfree servers cannot deliver webhook requests to `localhost`/`127.0.0.1`. The authorized deployment brief selects the live HTTPS domains for sandbox webhook delivery; sandbox events are signed with sandbox credentials and are routed only to the dedicated sandbox event and attempt tables. When changing `CASHFREE_ENV`, drain/reconcile sandbox attempts first. The webhook handler selects its ledger by the active server environment, so a sandbox order ID cannot match a production attempt.

Never put credentials in frontend variables, browser storage, logs, or source control. Sandbox and production credentials, webhook secrets, URLs, and dashboard settings must not be mixed.

## Cashfree sandbox dashboard setup

1. In the Cashfree Merchant Dashboard, switch to the Test/Sandbox environment and open Payment Gateway → Developers → API Keys. Use the rotated test App ID and Secret only in the Hostinger backend environment.
2. Open Payment Gateway → Developers → Webhooks and add `https://api.essrafoods.com/api/v1/payments/cashfree/webhook`. Select the current webhook version, test the endpoint if the dashboard offers it, and subscribe to Success Payment, Failed Payment, and User Dropped Payment events. Keep the retry policy enabled. The handler verifies signatures over the raw body before processing.
3. Configure the return URL in Hostinger as `https://essrafoods.com/admin?view=payments`; the app appends its sandbox attempt ID to that URL.
4. Cashfree's published merchant guidance mentions Developers → Whitelisting before live use, but does not clearly specify whether hosted sandbox checkout also requires a domain entry. Check the Test/Sandbox dashboard for a domain rejection or requirement; add `essrafoods.com` under Developers → Whitelisting if requested. Do not enable production checkout as part of sandbox testing.

## API flow

1. Authenticated customer submits the existing server-priced checkout with `paymentMethod: "cashfree"`.
2. Backend creates an internal payment attempt and idempotency key before contacting Cashfree. A timeout leaves an `Unknown` attempt for reconciliation; it must not silently create another provider order.
3. Backend returns Cashfree's `payment_session_id`; frontend loads the Cashfree hosted checkout and does not collect card/bank credentials itself.
4. Cashfree returns to `/payments/return?orderId=...`. The page asks the authenticated API to fetch the provider order and its payments.
5. The signed webhook is an additional signal. Its exact request bytes are verified using Cashfree's timestamp + raw-body HMAC before any event is acted on. Replayed events are deduplicated.
6. Only provider-confirmed successful captured payments matching the server order's INR amount are recorded in the payment ledger. Mismatches, late captures, or duplicate captures are flagged for review; they do not auto-fulfill a cancelled order.

Customer endpoints are mounted under `/api/v1/account/payments`. Admin endpoints are mounted under `/api/v1/admin/payments` and require existing admin auth and CSRF protection. Admin recheck/reconcile actions only query provider status. No browser-supplied amount or payment status is trusted.

## Reconciliation and refunds

Use the admin Payments page's “Reconcile pending” action to inspect at most 10 oldest candidates per run (API hard cap: 25). Schedule an operator review cadence after launch; do not schedule automatic retries or fulfillment. Investigate `Unknown`, `Review`, duplicate, stale and late-paid attempts with provider order/payment IDs and the order audit trail. Never tell a customer to pay again while an attempt is `Unknown` or `Review`.

Refund execution is disabled. A future refund workflow must use explicit admin authorization, reason, amount validation against captured minus refunded total, an idempotency key, provider refund reconciliation, audit records, and tests before `CASHFREE_REFUNDS_ENABLED` can be considered. The present flag does not enable refund writes.

## Migration and deployment sequence

1. Back up the production database and verify the backup can be restored. Preserve the current application and environment configuration for rollback.
2. Rehearse migration `025_cashfree_payments.sql` against a recent production-like copy using the same MySQL/MariaDB major version. Check table/index/FK creation and read-only finance summaries.
3. Deploy only the backend/frontend code with Cashfree disabled. Verify readiness, auth, COD checkout, account summaries, admin orders and migration status.
4. Apply migration 025 through the approved migration runner, then verify `db:status` reports it applied and inspect the three new table definitions. Do not run destructive DDL or edit migration history manually.
5. Configure rotated Cashfree sandbox credentials and dashboard return/webhook URLs. Keep `CASHFREE_ENABLED=false`; enable `CASHFREE_SANDBOX_TESTING_ENABLED` and list the administrator allowlist. To test storefront checkout, separately enable `CASHFREE_SANDBOX_CHECKOUT_ENABLED`; signed-in customer attempts remain test-only and isolated from real orders and fulfillment. Verify signature delivery, timeouts, duplicate webhooks, failed/pending/success/late payment scenarios, currency/amount mismatch handling, refunds disabled, admin access, and return status.
6. Obtain merchant certification and an explicit go-live approval. Only then configure production credentials/dashboard and enable `CASHFREE_ENABLED=true` in a controlled release.
7. Monitor provider/API error rates, pending attempts, webhook retries, reconciliation review counts, and order fulfillment. Do not log credentials, payment session IDs, card/bank data, or raw webhook bodies.

For rollback, set `CASHFREE_SANDBOX_CHECKOUT_ENABLED=false` to hide storefront test checkout, or `CASHFREE_ENABLED=false` to hide production checkout, then deploy the previous application while keeping the additive ledger tables. Do not drop payment tables while they contain attempts or transactions. Reconcile all in-flight payments with Cashfree before any later schema cleanup.

## Local verification completed/required

Mocked unit tests and project checks can run without credentials. Live-domain sandbox verification requires rotated sandbox credentials, migration 025, an approved HTTPS storefront return URL, and an approved public HTTPS API webhook endpoint. A production credential/domain switch must be a server environment change followed by a backend restart; the SDK selects sandbox/production from the response environment in the public checkout and remains sandbox in the restricted admin test panel. Do not set public payment enablement during sandbox mode.
