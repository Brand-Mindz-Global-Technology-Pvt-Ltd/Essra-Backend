# Section 2 — Website Customer Details and Flow

Local implementation only. No staging, commits, pushes, deployment, production DB connections, production migrations, environment/credential changes or service restarts were performed. Section 3 and Customer Master are excluded. The pre-existing uncommitted cart design is preserved separately.

## Requirement status vocabulary

- **Completed and verified locally**: implementation exercised by automated local/unit/disposable-database tests.
- **Implemented – external/manual verification pending**: implementation exists; genuine service delivery or authorised browser acceptance needs manual evidence.
- **Not applicable under existing configuration**: unsupported feature remains disabled rather than simulated.
- **Blocked**: an independently implementable requirement could not be completed. No such code blocker is claimed resolved by a mock service.

## 2.1 Registration / login checklist

| Requirement | Status | Evidence / policy |
|---|---|---|
| Full name, mobile, email, password and confirmation | Completed and verified locally | Existing forms/validators retained; new Google registrations collect name/mobile, validated on server. International number required unless an explicit country is supplied. |
| Country-aware normalization and email validation | Completed and verified locally | Shared libphonenumber validation, E.164 canonical unique index, existing email validation. |
| Duplicate prevention and canonical identity | Completed and verified locally | Same users table, unique indexes and locked verification; no second customer database. Public signup initiation sends a real email challenge without disclosing identity conflicts; conflicts are rejected after email ownership verification. |
| Terms and privacy acceptance | Completed and verified locally | Required affirmative consent for new password registrations and new Google-created records; server timestamp and policy version retained in customer_consents. Pending email challenge records acceptance before consumption. No historical backfill. |
| Terms/privacy links | Completed and verified locally | Existing /terms-and-conditions and /privacy-policy routes; links open separately without abandoning signup. |
| Password hashing, email OTP, Google validation and admin-created linking | Completed and verified locally | Existing scrypt, verified claims, email code expiry/limits/replay and Admin linking reused; existing customer classification/IDs/relationships retained. |
| Inactive/revoked sessions and deactivation races | Completed and verified locally | Existing login/checkout locking retained; account changes additionally recheck customer/session/CSRF inside transaction. |
| Genuine website registrations classified Online / Website | Completed and verified locally | Existing source-derived customer type; Admin-origin customer remains Offline / Admin even when ordering online. |
| Real Google browser, SMTP inbox delivery and policy/legal acceptance review | Implemented – external/manual verification pending | No real credentials or unauthorised messages used. Verify published policy text corresponds to the release consent version. |

The consent identifier `terms-privacy-2026-12` identifies this initial consent-capture release; it does not assert a historical policy acceptance or rewrite policy content. New Google registration stores consent with the new record. Existing Google logins do not fabricate consent.

## 2.2 Customer account checklist

| Requirement | Status | Evidence / policy |
|---|---|---|
| View name/mobile/email; edit permitted profile fields | Completed and verified locally | Name/validated avatar changes retained. Mobile is read-only in ordinary profile edits; email remains read-only. ID/source/type/status/admin notes cannot be client-edited. |
| Verified mobile change | Implemented – external/manual verification pending | Complete provider-ready flow and isolated SMS fixture tests. Disabled with clear feedback and 503 until a reviewed SMS adapter is configured. No email-code substitute or fixed production OTP. |
| Sensitive-change reauthentication | Completed and verified locally | Current password or fresh validated linked Google subject; identity material rechecked under customer lock. |
| Challenge expiry/attempts/resend/replay/concurrency | Completed and verified locally | Ten-minute original expiry, 60-second resend cooldown, five sends/hour, five wrong guesses, keyed OTP digest, session binding, old-number consistency, single consumption, existing unique mobile index. Resend replaces the code without extending expiry or resetting attempts. Successful change revokes other customer sessions. |
| Provider failure/unconfigured delivery | Completed and verified locally | No success or number change on failure. Capability endpoint advertises disabled state. Raw provider errors/codes are not logged/returned. |
| Saved Billing/Shipping addresses | Completed and verified locally | Add/edit/delete/default, landmark and contact fields; shared country/phone/postal validation; separate defaults protected by customer lock and existing unique generated key. |
| Historical unclassified addresses/default deletion | Completed and verified locally | Existing type stays null until explicitly changed; reassignment/deletion promotes one remaining default per group. No automatic historical type inference. |
| Ownership and historical snapshots | Completed and verified locally | Customer-bound SQL, transactional writes and immutable historical order address snapshots. Admin sees canonical updates. |
| Order history/details | Completed and verified locally | Existing DB pagination, purchased item snapshots, quantities, currency/amount, payment/order status and customer ownership. Legacy test orders excluded from eligible customer history. No private notes/financial audit data returned. |
| Invoice PDF and printing | Completed and verified locally | Existing PDF/print utilities reuse authoritative order/item amounts, currency/tax/discount fields; no lookup of current catalog prices for historical money. Test orders are ineligible. |
| Shipment tracking | Completed and verified locally | Recorded tracking number and shipment/delivery dates; status derives only from actual records. Provider is unavailable because no provider field/logistics integration exists. No guessed tracking URLs. |
| Product-issue reporting | Completed and verified locally | Customer chooses an item in an owned non-test order; report persists with support reference, ownership checks, idempotency/conflict checks, duplicate suppression and five reports/hour. Genuine failures never become success. |
| Authorised report receipt/review | Completed and verified locally | Admin-only paginated /admin/product-issues endpoint plus reports shown in existing admin order details. Manual review only; no invented return period or automatic refund/replacement. |
| Logout/private state | Completed and verified locally | Existing server session deletion/customer cookie clearing preserved; admin cookie separate. Checkout remounts by customer ID and aborts stale requests; protected profile keyed to active customer. |
| Real handset receipt and final browser acceptance | Implemented – external/manual verification pending | External SMS provider and authorised users required. |

### SMS adapter contract and exact dependency

`createApp({pool, config, sms})` accepts a reviewed `sms` adapter:

- `configured: true` only when authorised provider credentials/delivery configuration are valid.
- `sendCode({to, code, expiresAt, idempotencyKey})` resolves only after provider acceptance; throws on rejection/timeout. It must use authenticated TLS, bounded timeouts, redact secrets and include the actual expiry/timezone in the message.
- The application generates/hashes/verifies the OTP. A provider must not silently substitute an unrelated code or claim delivery on failure.
- The normal server supplies no adapter: capability false; SMS mutations fail closed. No paid provider or credentials were introduced. A supported provider must be selected/authorised and its adapter wired before real mobile changes can be enabled.
- Mobile challenges are indexed by expiry and limited to one per customer. Start requests and the existing hourly server cleanup perform bounded cleanup of challenges expired for over an hour, preserving live send-limit windows. No completed SMS is inferred from a configured flag alone.

Recorded mobile consistency in the existing Admin Google activation flow remains a consistency check, not evidence of mobile ownership.

## 2.3 Website customer flow checklist

| Requirement | Status | Evidence / policy |
|---|---|---|
| Product selection/cart/quantity/removal/totals | Completed and verified locally | Existing authenticated cart plus preserved local cart redesign; session checks, catalog fixtures and homepage checkout tests. |
| Checkout authentication and continuation | Completed and verified locally | Guest checkout stays disabled. Login/signup/Google completion accept only allowlisted local redirects (/profile, /?view=checkout, /?view=cart); no external redirect input. |
| Saved/default shipping address selection | Completed and verified locally | Only Shipping addresses offered; default preselected; new address entry available. Late fetch cannot overwrite manual input. Billing/unclassified addresses are not guessed to be shipping. |
| Delivery review and snapshot | Completed and verified locally | Existing review screen; server country/phone/postal validation; order stores an independent address snapshot. |
| Existing supported payment | Completed and verified locally | COD only, unpaid at creation. Existing verified financial ledger/reconciliation retained; no payment row fabricated on COD confirmation. |
| Online payment gateway/guest checkout | Not applicable under existing configuration | Neither enabled nor added. |
| Server pricing/availability/quantity/amount validation | Completed and verified locally | Authoritative product locks, safe integer cents, bounded order totals; no trusted client price/customer ID/channel. Manipulation/rollback tests retained. |
| Duplicate submission/atomic order/customer linkage | Completed and verified locally | Existing customer-scoped idempotent request UUID, transaction and session recheck; order/items/reconciliation all commit or roll back. |
| Online order source for admin-created customer | Completed and verified locally | Workflow sets Online / Website independently of Offline / Admin customer origin; immutable order channel retained. |
| Admin reflection and shared financial summaries | Completed and verified locally | Same tables; customer/profile/order list, Online count and reports tested through admin API. Verified gross minus completed refunds per currency; incomplete history stays unknown. |
| Genuine browser checkout/confirmation | Implemented – external/manual verification pending | Use authorised test procedure; no unintended production orders or money movement performed here. |

## Existing functionality reused

Canonical users/sessions/admin accounts, scrypt, verified Google identities, Admin Google linking, email OTP engine and mailer; customer normalization/address validation; order snapshots/transactions/idempotency; admin list/profile/export; per-currency verified financial ledger; invoice PDF/print tools; tracking fields, contact page, brand styles and protected account shell. No new gateway, support-ticket platform or separate customer/order/address store.

## API changes

All account mutations require active customer authentication and CSRF; sensitive writes recheck both inside the transaction.

- POST /api/v1/auth/signup: `consentAccepted: true` required. Duplicate initiation follows the same email verification response; no unauthorized account merge.
- POST /api/v1/auth/google: existing credential login preserved; new records require `phone` and `consentAccepted: true`, and accept `name`. Existing identities are not reclassified.
- PATCH /api/v1/account: name edit; optional unchanged phone accepted for compatibility, changed phone rejected with MOBILE_VERIFICATION_REQUIRED. Email/admin fields rejected.
- GET /api/v1/account/mobile/capabilities.
- POST /api/v1/account/mobile/start: phone, optional phoneCountry, current password OR fresh linked Google credential.
- POST /api/v1/account/mobile/resend: challengeId.
- POST /api/v1/account/mobile/verify: challengeId and six-digit otp.
- POST/PATCH /api/v1/account/addresses[/:id]: adds addressType and landmark; existing fields preserved. Delete/default behaviour retained.
- POST /api/v1/account/orders/:id/issues: requestId, owned itemId, issueType, description. Returns persisted reference and manual-review disclaimer.
- GET /api/v1/admin/product-issues?page=1&pageSize=20: authorised staff review only.
- Admin order detail includes productIssues; customer order detail excludes reports/audit evidence.
- Existing order creation adds delivery validation and supported monetary-bound checks; endpoint/payment scope unchanged.

## Database and migration safety

019_website_customer_flow.sql is additive: nullable consent fields on signup_verifications; customer_consents; mobile_change_challenges; customer_product_issues. FK/index/check/unique constraints are included. No historical DML/backfill or existing ID/financial/address relationship change. 001–018 are unchanged. Existing migration runner writes durable attempt marker before DDL and blocks interrupted retries; local recovery-marker tests included. No runner bypass or production recovery operation performed.

Schema guard requires an exact migration inventory. A bare schema-018 application is not a safe cold-start rollback against schema 019. Local rollback sources retain exact 019 and include a maintenance guard that pauses registration/Google entry and account writes other than locked checkout, preventing the older unverified-mobile edit path from returning. Other Section 1 financial code remains the previous verified implementation.

Rollback artifact manifest (ignored local output):
`tmp/section2-rollback/8c6e97f8-edec-43ee-8072-b08e494ca33c/manifest.json`.
Its archive hashes and isolated rehearsal record are retained; no .env/dependencies/customer dumps are included. A normal dependency installation/build is required before using source archives.

## Testing and fixes investigated

See final verification section for completed suite counts. New tests cover disabled/failing SMS, fresh linked Google reauthentication, SMS digest/scoping/expiry/cooldown/caps/replay/concurrency/unique assignments, default types/ownership/snapshots, consent/duplicate-safe activation, support persistence/privacy, admin reflection, migration safeguard and frontend failure states. Existing Section 1, Google linking, finance, checkout, notes, exports and invoice suites run unchanged except fixtures adapted to explicit consent, country-valid postal input and transaction-session mocks.

Initial regression failures were traced to the new required consent checkbox/payload, stricter postal validation and stale mocks, rather than weakened validations. A new fixture continued using a revoked session after signup deliberately rotated it; the fixture now establishes its own disposable session before later tests. No security limit or test timeout was raised. Startup duration is reported from the final backend log; recurring failure must not be hidden.

## Manual acceptance checklist

- Desktop/tablet/phone/keyboard: signup consent links/errors, OTP expiry/resend/loading, password login and allowlisted checkout redirect.
- Real Google: new registration, repeat login, admin-created activation, wrong account/conflicts; original ID/source/order/address retained.
- SMTP: correct recipient, inbox delivery, expiry/retry/failure feedback; never share codes/tokens/log credentials.
- With authorised SMS adapter: correct new handset receipt; wrong/expired/replayed codes, cooldown/caps; old phone unchanged until success; current-password and linked-Google paths; missing provider remains disabled.
- Profile name/readonly email/mobile, avatar, logout/back navigation and cross-account privacy.
- Billing/shipping create/edit/delete/default; unclassified retention; international phone and postal/no-postal countries.
- Saved shipping/default checkout, manual address edit during slow load, COD confirmation once, order/history/admin linkage and invoice PDF/print.
- Tracking available/missing; product report failures/retries/reference; authorised staff sees report in order details; no financial promise.
- Confirm Section 1 list/search/filter/export/editor/profile/notes and verified gross/refund/net displays under real authorised browser session.

## Deployment / rollback plan — requires separate approval

1. Approve this local release, manual/service checks and exact files; preserve unrelated cart changes according to their separate release scope. Commit/push only after approval.
2. Verify production release and existing ledger without modifying historical checksums; fresh verified backup plus isolated restore rehearsal; review permissions, FK/DDL compatibility and archive hashes.
3. Coordinate a maintenance window that pauses affected registration/profile/mobile writes. Do not restart a schema018-only release after schema019 is applied.
4. Run the existing migration runner for 019 only; stop on checksum/DDL/recovery warning. Never retry partial DDL blindly or edit ledger to bypass validation.
5. Deploy matching backend; health/readiness/auth/CSRF and authorised non-destructive checks first. Wire SMS only after provider authorization and real delivery verification; otherwise keep it unavailable.
6. Deploy matching frontend, verify production asset hashes/API and manual checklist; resume affected writes only after checks pass.
7. On failure, pause affected writes and stop release. Roll frontend back, then use the rehearsed schema019-compatible guarded backend. Preserve consent/report/challenge/financial data, IDs, relationships and ledger. Do not drop new tables or automatically restore a whole production DB over newer activity.
8. Migration failure requires inspected operator recovery using the existing safeguards and separate production authorization, not automated down migrations.

Final assessment is conditional on automated verification below: locally implemented with explicit SMS delivery/configuration and authorised browser/email checks pending. No production readiness claim substitutes for those checks.


## Final verification and complete changed-file inventory

Final automated results: **42 backend + 87 isolated database + 50 frontend = 179 passed**, zero failures, skips or cancellations. Backend syntax, frontend lint/build, Python rollback tool syntax and Git whitespace checks passed. Local disposable DBs removed and loopback MariaDB stopped.

Startup timing: the parallel suite hit the unchanged 3000ms limit once (3078.95ms termination). Three isolated probes passed at 1655.33/1392.22/1300.80ms. Backend npm test now uses --test-concurrency=1; the final complete run passed the same probe at 1618.59ms. No skipped cases or increased timeout. Evidence is consistent with parallel process contention, not a DB/SMTP startup wait; this is a test scheduling correction, not production load certification.

001-018 match their committed canonical contents; 019 SHA-256: `897f3bd4cfc7baae3eb59451106a108cb4da44fd76ace6e3123ffbaf528678d1`. Retained rollback migration and archive hashes match their rehearsed manifest.

Backend files (Section 2):

- `docs/API.md`
- `package.json`
- `src/adminOrderDetails.js`
- `src/app.js`
- `src/routes/account.routes.js`
- `src/routes/admin.routes.js`
- `src/routes/auth.routes.js`
- `src/routes/order.routes.js`
- `src/server.js`
- `src/signupVerification.js`
- `tests/account.test.js`
- `tests/integration/customer-editing.local.test.js`
- `tests/integration/customer-finance.local.test.js`
- `tests/integration/customer-list.local.test.js`
- `tests/integration/google-customer-link.local.test.js`
- `tests/integration/mysql.test.js`
- `tests/order.test.js`
- `tests/signup-otp.test.js`
- `docs/SECTION2_WEBSITE_CUSTOMER_IMPLEMENTATION.md`
- `migrations/019_website_customer_flow.sql`
- `scripts/prepare-website-rollback.py`
- `scripts/verify-website-rollback.js`
- `src/routes/mobileChange.routes.js`
- `tests/integration/website-customer.local.test.js`
- `tests/mobile-change.test.js`

Frontend files (Section 2):

- `src/components/admin/AdminOrderDetails.jsx`
- `src/components/common/CheckoutPanel.jsx`
- `src/lib/http/accountClient.js`
- `src/lib/http/authClient.js`
- `src/pages/Auth/AuthPage.jsx`
- `src/pages/Profile/OrderDetails.jsx`
- `src/pages/Profile/ProfilePage.jsx`
- `tests/auth-pages.test.js`
- `tests/signup-otp.test.js`
- `src/pages/Auth/GoogleRegistration.jsx`
- `src/pages/Profile/MobileChange.jsx`
- `src/pages/Profile/ProductIssueForm.jsx`
- `tests/website-customer.test.js`

Pre-existing cart work preserved (outside Section 2 changes):

- `src/components/common/ShopPanels.jsx`
- `tests/homepage.test.js`
- `src/components/common/CartSidebar.css`
- `src/components/common/CartSidebar.jsx`
- `tests/cart-sidebar.test.js`

Legacy JSON-only orders without relational item IDs use the existing Contact Support route for manual enquiries; the structured product-report endpoint requires an owned relational item. No fabricated line-item identity is introduced. Shipping provider/URL remain unavailable where fulfillment data does not supply them.

**Final assessment: Section 2 Completed Locally - Ready for Manual Review.** SMS provider authorization/wiring and real handset delivery, SMTP inbox delivery, Google browser acceptance and the manual checklist remain pending. This does not claim external services have been verified or approve production deployment. All Section 1 regression suites passed. Nothing staged, committed, pushed or deployed; production DB, environment, credentials and services untouched.


Final recheck: Google new-account full names are validated rather than inferred from an email handle. Backend 42/42 and isolated DB 87/87 passed again after this correction; unchanged frontend remains 50/50. Latest startup probe: 1121.2945ms (unchanged 3000ms limit). Rollback guard also pauses address/avatar writes from older code; normal locked checkout remains available. The enhanced rollback package passed its rehearsal. Two disposable schemas left by interrupted tooling were removed after verifying they had no active connections; all local test schemas are removed and loopback MariaDB is stopped.


## Approved deployment verification - 11 December 2026

The exact cart-excluded release passed 43 backend, 87 isolated MariaDB 12.3.4 integration and 49 frontend tests, with zero failures, cancellations or skips. Frontend lint/build and backend syntax passed. The frontend navigation fixture now waits for rendered state; SSR-only fixtures disable unnecessary dependency discovery, eliminating shutdown scan warnings. Five unrelated cart files remain excluded and preserved.

The unchanged production backup SHA-256 d9135a2bc30922d374ca802381550235df7d5e5a54e8ad48ea28645de9a36730 restored on matching MariaDB 12.3.4: 16 tables, 58 indexes, 20 foreign keys and the immutable order-channel trigger; all dumped record counts and relationships verified. Repeated per-table foreign-key names are supported starting MariaDB 12.1, explaining the 10.11 restore error. No constraint renames or integrity bypass were introduced. Migration 019 preserved original record snapshots.

MariaDB 12 snapshot conflicts (ER_CHECKREAD) now use the existing bounded whole-transaction rollback/retry mechanism, covered by success and exhaustion regression tests. The guarded rollback package includes this exact one-line compatibility override and passes readiness, protected endpoints, consent preservation, legacy COD insertion/status and financial evidence checks against schema 019. Its guard also passed against the restored production backup.

Additional approved files: backend src/db.js and tests/security.test.js; frontend tests/customer-list.test.js, tests/cart-auth.test.js and tests/contact.test.js. Historical migrations 001-018 remain unchanged; 019 remains 897f3bd4cfc7baae3eb59451106a108cb4da44fd76ace6e3123ffbaf528678d1. Production deployment is separately authorized in the current task; authenticated Google, SMTP, handset and browser checks remain manual. SMS remains disabled.
