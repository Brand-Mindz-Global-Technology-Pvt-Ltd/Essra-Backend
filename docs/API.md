# Authentication API

Base URL: `/api/v1/auth`. Requests use JSON (maximum 100 KB). Unknown body fields are rejected. Successful responses use `{ "data": ... }`; errors use `{ "error": { "code", "message", "details"?, "requestId" } }`.

## POST /signup

```json
{
  "name": "Test Customer",
  "phone": "+49 151 1234567",
  "email": "customer@example.com",
  "password": "a-long-unique-passphrase",
  "confirmPassword": "a-long-unique-passphrase"
}
```

Optional `username`: 3-40 lowercase letters, numbers, `.`, `_` or `-`. If omitted, one is generated. Password length: 12-128 characters. Phone: 7-15 digits, allowing international formatting. Password confirmation must match; it is never stored.

Returns 202 after the email provider accepts the verification email:

```json
{ "data": { "verificationRequired": true, "challengeId": "uuid", "email": "customer@example.com", "expiresAt": "ISO-8601 timestamp", "resendAfterSeconds": 60 } }
```

No user or session is created at this stage. The pending password is hashed; the six-digit code is stored as a keyed HMAC, never plaintext. Missing SMTP configuration or failed delivery returns 503 without pretending that email was sent.

## POST /signup/verify

Accepts `{ "challengeId": "uuid", "otp": "123456" }`. The code expires after 10 minutes, permits five failed guesses, and is consumed exactly once. Successful verification returns 201 with an HttpOnly session cookie and `{ data: { user: { id, name, username, email, phone }, csrfToken, expiresAt } }`. User insertion, email verification, code consumption and session creation are atomic. Wrong codes return 400, expired/consumed challenges return 410, and exhausted attempts return 429.

## POST /signup/resend

Accepts `{ "challengeId": "uuid" }`. Returns 202 with the same challenge response after successful mail delivery. Only the newest code works. There is a 60-second cooldown and a five-emails-per-hour limit per pending email, in addition to per-IP authentication limits. Resend resets the expiry and wrong-guess count. Starting signup again for the same email shares the same send budget.

## POST /login

```json
{ "username": "customer@example.com", "password": "a-long-unique-passphrase" }
```

`username` accepts the actual username or email address. Returns 200 with the same session response shape as signup verification and rotates the current cookie. Incorrect credentials return generic 401 `INVALID_CREDENTIALS`.

## POST /google

```json
{ "credential": "Google-issued-web-ID-token" }
```

Requires `GOOGLE_CLIENT_ID`. Returns the same user/session response. Creates a Google account on first sign-in; future logins use Google's subject identifier. Returns 409 `ACCOUNT_LINK_REQUIRED` when a separate password account already has that email, or 503 `GOOGLE_NOT_CONFIGURED` if setup is missing. Google accounts can have a null phone number because Google does not necessarily provide one.

## GET /me

Requires the session cookie. Returns `{ "data": { "user": { ... }, "csrfToken": "..." } }`. Expired/missing sessions return 401. Use `credentials: 'include'` in browser requests.

## POST /logout

Requires the session cookie and `X-CSRF-Token` header from signup/login/me. Send `{}` as the JSON body. Revokes the current session and clears its cookie; returns 204. Other sessions are not affected.

## Status codes

- 200: successful login/session lookup; 201: verified account created; 202: verification email accepted; 204: logged out.
- 400: malformed JSON; 401: invalid credentials or expired session.
- 403: invalid CSRF token or untrusted browser origin; 404: endpoint not found.
- 409: duplicate account identity or explicit Google linking required.
- 413: body too large; 415: wrong content type; 422: invalid fields.
- 429: rate limit; 503: unavailable database or Google configuration.

Operational checks are `/health/live` and `/health/ready`, outside the API prefix. Customer account and admin customer-list contracts are documented below; this document is not a complete inventory of the other service routes.

## Section 1.1 customer list (local implementation, not deployed)

Section 1.2 below now enables Add/Edit; View and Order History remain pending.

This section supersedes the old customer-list contract. Both endpoints require
the existing authenticated, active, allowlisted admin session. Customer sessions
cannot access them. No Add/Edit/View/Order History endpoints are implemented by
this stage.

- `GET /api/v1/admin/customers`: `page` (1+), `pageSize` (1-100), `search`
  (0-100 characters), `status` (Active/Inactive), `customerType`
  (Online/Offline/Unverified), `registrationSource` (Website/Admin/Unverified).
  Empty filters are allowed. Search includes ID, name, phone and email; numeric
  phone searches also ignore formatting. Filters combine with AND.
- `GET /api/v1/admin/customers/export`: the same search/type/source/status
  filters, **without page/pageSize**. Returns UTF-8 CSV with a BOM, all eleven
  required fields and Purchase Calculation Notes. Exports every matching row in
  read-only consistent-snapshot batches. CSV cells are quoted and formula-like
  leading text is escaped. No password, username, session or Google identity
  fields are exported. An interrupted export fails rather than reporting success.

List rows contain `id`, `name`, `phone`, `email`, `customerType`,
`registrationSource`, `totalOrders`, `purchaseTotals`, `lastOrderAt`, `createdAt`,
`status`, and `unknownPaymentOrders`. Each purchase total has `currency`, decimal
string `amount` (or null), and `limitation`. The response also includes total,
page/pageSize, filter options, limitations and disabled future-action capabilities.

Total Orders and Last Order Date include saved unpaid/cancelled orders, excluding
legacy test orders. Purchase amounts include only recorded paid, non-cancelled
orders. Currencies are never added together; missing payment states are excluded.
There is no verified refund ledger. These are recorded paid amounts, not verified
net receipts. A currency with refund-marked orders and no refund amount returns
null rather than an invented net amount. No paid purchases is distinct from a
known zero-value paid purchase. Dates are displayed/exported in UTC.

Migration `013_customer_registration_source.sql` adds a nullable constrained
registration source and listing indexes. It does not backfill existing rows.
New verified website signups and new Google accounts persist Website; Online is
derived from Website. `customerRegistrationFor('admin')` prepares Admin/Offline
metadata for the future admin creation service. Source/type are not accepted in
public signup/profile bodies. Existing login/linking/order paths do not rewrite
the original source. Unknown legacy source stays null/Unverified until evidence
is independently reviewed. No production migration has been run for this stage.

Local verification (no `.env` loaded): on an isolated MariaDB 10.6+ instance at
127.0.0.1:33317 with the disposable test credentials documented in the integration
test, set `$env:ESSRA_LOCAL_CUSTOMER_TEST='1'`, then run
`node --test tests/integration/customer-list.local.test.js`.
The test creates a uniquely named `essra_customer_list_test_*` database, applies
the existing migrations plus 013 there, tests persisted records, and removes only
that database. It cannot use DB_* or remote production connection settings.
The normal `npm run test:integration` command loads `.env`; **do not use that
command for this local-only review**.

## Section 1.2 Add/Edit Customer (local only, not committed or deployed)

All routes below remain behind the existing allowlisted admin session. Every
mutation requires the existing admin CSRF token. No public admin registration,
guest-checkout or login-method configuration is changed.

| Route | Purpose |
| --- | --- |
| `POST /api/v1/admin/customers` | Transactionally create an Admin/Offline customer, optional email and addresses |
| `GET /api/v1/admin/customers/lookup?phone=&country=&excludeId=` | Normalize mobile, find an existing customer; exclude the edited customer |
| `GET /api/v1/admin/customers/:id` | Retrieve editor data, notes, address and read-only audit metadata |
| `PATCH /api/v1/admin/customers/:id` | Update basic fields, notes and supplied address changes |
| `PATCH /api/v1/admin/customers/:id/status` | Change status; inactive revokes customer sessions and pending activation challenges |
| `PATCH /api/v1/admin/customers/:id/notes` | Update admin-only notes and note author/time |
| `POST /api/v1/admin/customers/:id/addresses` | Add address; choose/repair per-type default |
| `PATCH /api/v1/admin/customers/:id/addresses/:addressId` | Edit an owned address/default |

Create/edit body: `name`, `phone`, optional `phoneCountry`, nullable `email`,
optional `alternatePhone`, `status` (Active default), `notes`, optional `addresses`.
Edits require `expectedRevision` from the GET response. Status/notes bodies contain
their named value and expectedRevision. Standalone address writes contain
`{address,expectedRevision}`. Stale edits return 409. User IDs, source/type,
credential fields, actor IDs, timestamps and revision values to assign are not
accepted in request bodies. Source remains the original Section 1.1 field;
customer type is derived, not duplicated.

Each address accepts optional owned `id`, `addressType` Billing/Shipping,
`recipient`, `phone`, `line1`, `line2`, `landmark`, `city`, `region`, `postalCode`,
`country`, `isDefault`. Existing unclassified addresses can retain null type;
new addresses require a type. A save upserts only supplied addresses and never
deletes omitted addresses. One default per populated type is maintained under
the customer row lock and a unique generated-key index. Legacy untyped defaults
are preserved unless explicitly edited. Website address writes preserve existing
types, create Shipping addresses and do not clear Billing defaults. Customer
revision changes on website profile/address writes to prevent stale admin edits.

Phone validation uses libphonenumber-js metadata and canonical E.164 storage.
National numbers require an explicit country; no default country is guessed.
Postal syntax uses postal-codes-js country metadata, allowing blank postal codes
for countries without postal formats. These are format checks, not proof that a
number belongs to a person or that an address is deliverable.

New offline records have nullable email/username and **no generated credentials**.
They cannot log in by password or automatically link through Google. The existing
email-OTP signup can activate an offline record only if its recorded email and
normalized primary mobile match, it is active, and it has no prior login
credentials. The challenge stores a target customer ID and rechecks identity and
state under lock after OTP verification. It adds the chosen password/website
username to the same ID, preserving Admin/Offline source, addresses and orders.
Incorrect/replayed/expired OTPs cannot activate records. Changing email/mobile or
deactivating invalidates pending activation challenges. Email-less records first
need an email recorded by an authorized admin; unknown legacy origins and merges
of already separate website identities are not silently inferred or merged.
The login email of an already linked website account is read-only in this editor;
changing it needs a separate verified process, rather than weakening account
ownership here.

Notes and note audit metadata are selected only for admin editing. Customer/auth
responses and the Section 1.1 export use explicit public-field serializers and
never include notes or credential/audit fields.

### Local migrations and verification

Historical migrations 001-013 are unchanged by Section 1.2. New migration 014
allows nullable offline email/username; adds normalized/alternate mobile,
read-only admin audit/notes/revision fields; extends user_addresses with nullable
type, landmark, update time and a per-type default constraint; adds a verified
signup link target. It does not classify historical addresses or change IDs.
Migration 015 adds normalized-mobile uniqueness and requires canonical metadata
for every non-null primary mobile.

Use the migration runner, not raw SQL alone: before 014/015 it checks every
existing phone. Duplicates, invalid phones and national numbers without verified
country context block the migration and report customer IDs. It never merges or
deletes conflicts. After a clean preflight it fills canonical metadata using
explicit international numbers/country evidence, preserving original phone text
and last-update time. No production data was inspected in this stage; production
conflicts remain unassessed until a separately approved preflight.

Only disposable loopback MariaDB has been tested. With its isolated instance at
127.0.0.1:33317 running, use a process-local ESSRA_LOCAL_CUSTOMER_TEST=1 and run:
`node --test --test-concurrency=1 tests/integration/customer-editing.local.test.js
tests/integration/customer-list.local.test.js`. Neither test loads `.env`; each
creates and drops only its own uniquely named test database. Do not run the
production-connected `npm run test:integration` command during local review.

## User account API

All `/api/v1/account` routes require the existing HttpOnly session cookie. Writes also require `X-CSRF-Token` from `/auth/me`. User IDs are always taken from the session; passing another user's ID never grants access. Responses are not cached.

- `GET /account`: returns `{ data: { user: { id, name, username, email, phone, createdAt, avatar }, addresses: [] } }`. Avatar is a JPEG data URL or null; password hashes are never returned.
- `PATCH /account`: accepts `{ name, phone }`. Email and username remain read-only.
- `PUT /account/avatar`: accepts `{ image: "data:image/jpeg;base64,..." }`. Maximum decoded size is 64 KiB and maximum dimensions are 1024 by 1024. Browser uploads accept JPEG/PNG/WebP up to 5 MiB, resize to 320 pixels and re-encode to JPEG. SVG uploads are rejected. Returns `{ data: { saved: true } }`.
- `DELETE /account/avatar`: removes the signed-in user's photo; returns 204.
- `POST /account/addresses`: accepts `{ label, recipient, phone, line1, line2?, city, region, postalCode, country, isDefault? }`; returns `{ data: { id } }` with 201.
- `PATCH /account/addresses/:id`: same body; updates only an address belonging to the signed-in user. Returns 404 for another user's address.
- `DELETE /account/addresses/:id`: removes only an owned address and returns 204. If necessary, the next remaining address becomes the default.
- `GET /account/orders?page=1`: returns `{ data: { items: [{ id, number, status, currency, total, items, createdAt }], total, page, pageSize: 10 } }`. Results are scoped to the signed-in user and sorted newest first. New accounts get an empty list. No order-creation endpoint or fictional order history is supplied.
- `GET /account/orders/:id`: returns only an owned order, with `subtotal`, `shipping`, `tax`, `discount`, `paymentStatus`, `paymentMethod`, `shippingAddress`, `trackingNumber`, `shippedAt`, `deliveredAt` and purchased `items`. Line items include name, SKU, quantity, stored unit price and database-generated line total. Missing and other users' orders both return 404. Payment method contains a descriptive label only, never card data.

`003_order_details.sql` extends account_orders and creates account_order_items. Item names/prices and delivery addresses are order-time snapshots; historical orders do not depend on a current product catalogue or an editable saved address. The legacy items JSON column remains a read fallback for older records. New order writers should store an empty array in the legacy column and use account_order_items. Missing historical breakdown/payment/delivery fields are returned as null, not invented zeros. No order-creation or payment processing is added by this migration.

Each account can have up to 10 addresses. Default-address changes are serialized in a transaction. The first address becomes the default automatically; select another address as default to change it.


## Customer Profile ? Section 1.3 (local review only)

All routes below are under `/api/v1/admin/customers`, behind existing admin
session/allowlist authorization. Writes require the existing admin CSRF token.
UUIDs are validated and missing customers return 404; a customer session cannot
access these endpoints.

| Method / path | Contract |
| --- | --- |
| `GET /:id` (reused) | Existing customer detail, addresses, notes, revision and audit DTO. No credentials. |
| `GET /:id/summary` (new) | Customer ID, totalOrders, cancelledOrders, lastPurchaseAt, purchaseTotals by currency, unknownPaymentOrders and explicit limitations. |
| `GET /:id/orders?page=1&pageSize=20` (new) | Customer-scoped non-test order history, total/page/pageSize, stored products, decimal-string totals, recorded statuses, tracking and invoice reference. Page size 1?100; newest first. |
| `GET /:id/orders/:orderId` (new) | Existing admin order/invoice DTO with an additional SQL customer ownership condition. Wrong-customer orders return 404. |
| `PATCH /:id/notes` (reused) | `{notes,expectedRevision}`. Existing transactional revision check and admin author/date metadata. Stale revisions return 409. |

The list, full CSV export and profile now share `src/customerPurchases.js`.
Order counts include unpaid/cancelled records, excluding legacy test orders.
Purchase amounts and Last Purchase Date use recorded paid, non-cancelled,
non-refunded purchases. Decimal sums remain strings and currencies are never
combined. Refund-marked currencies have unavailable totals because verified
refund amounts are absent. Online/offline order counts and refund amounts are
null with availability flags and explanatory text; COD and registration source
are never used to infer channel. Offline order creation remains outside 1.3.
Historical JSON line items remain a fallback, not new fabricated catalogue data.

No migration is added by 1.3. Migrations 013?015 remain unchanged. Customer,
address, notes and order structures are reused. No payment/refund module is added.
The global admin order detail route uses the same extracted DTO function as the
customer-scoped route, preserving existing order views and invoice behavior.

Isolated integration verification: with the disposable loopback MariaDB on
127.0.0.1:33317, set `ESSRA_LOCAL_CUSTOMER_TEST=1` and run
`node --test --test-concurrency=1 tests/integration/customer-list.local.test.js tests/integration/customer-editing.local.test.js tests/integration/customer-profile.local.test.js`.
These tests never load `.env`; each creates and removes only its own test database.
Do not use the production-connected integration script for local review.


## Local security hotfix (pending review; not deployed)

Customer session creation locks `users` and revalidates its current active status
inside the transaction shared by password login, Google sign-in and verified
signup/offline activation. An inactive or missing customer receives 401 before
session mutation or cookie issuance.

Checkout now locks in this order: customer, authenticated session, sorted product
rows. It rechecks active status, the session token hash/customer relationship,
expiry and current CSRF token before even reading an idempotent existing order or
product prices. Revoked/expired/missing sessions return 401; changed CSRF returns
403. Rejection rolls back before order/item writes. Admin deactivation uses the
same customer-before-sessions order. Logout may wait for an already locked session;
a checkout that commits before deactivation takes effect is valid. Existing bounded
transaction retry remains available for unrelated deadlocks/timeouts.

No API payload changes, new auth methods, payment features or application schema
migration are introduced. See `docs/MIGRATION_RECOVERY.md` for runner attempt
metadata and explicit recovery. Applied migrations 013-015 remain byte-for-byte
unchanged. Run all DB integration suites with `node scripts/test-local-integration.js`,
never an environment-loading npm integration command during local-only QA.


## Local Google activation enhancement (not deployed)

A matching credential-free Admin customer can now activate through Google without
new signup/password details. Initial Google sign-in returns a typed 202 google-link
challenge; recorded-mobile confirmation plus an emailed code completes linking and
session creation atomically. Already linked subjects and new Website Google signup
retain their existing flows. See [Google customer linking](GOOGLE_CUSTOMER_LINK.md)
for policy, endpoints, data preservation, migration 016 and local test instructions.
No previous migration or OAuth credential is changed.


## Local Order Channel Tracking (pending review)

Migration 017 adds immutable persisted order channels. Website checkout writes
Online / Website regardless of payment method or customer source. Historical
records remain Unverified; no automatic provenance backfill is justified.
Admin order reads accept `channel=Online|Offline|Unverified` and return channel,
orderSource and channelLabel. Customer summaries return database-backed Online,
Offline and Unverified counts using the existing total-order policy. No offline
order creation or channel-edit endpoint is added.
See [ORDER_CHANNEL_TRACKING.md](ORDER_CHANNEL_TRACKING.md) for contract, migration,
recovery/rollback limitations and manual verification. Local only; not deployed.


## Local Section 1 verified financial records (migration 018; not deployed)

This supersedes the earlier unavailable-refund/status-based purchase contract.
Total Purchase Amount / Total Spend uses verified Net Spend per currency:
Completed Payment amounts minus Completed Refund amounts. Status labels and
cancellation alone do not create financial evidence. Pending/Failed records are
excluded; completed refunds on cancelled orders remain included.

Existing purchaseTotals entries now include amount (net), grossPaidAmount,
refundedAmount, netSpend, financialDataComplete, incompleteOrders and labelled
verified-record subtotals. Missing historical reconciliation means main totals
are null, not zero. Customer Profile refundedAmounts is a per-currency array.
Customer counts, channels, addresses, notes, invoices and tracking are preserved.

Admin-only endpoints under the existing authenticated/CSRF boundary:
- GET/POST /api/v1/admin/orders/:id/financial-records
- PATCH /api/v1/admin/orders/:id/financial-records/:recordId (Pending to final)
- PUT /api/v1/admin/orders/:id/financial-reconciliation

POST accepts reference, kind, status, decimal-string amount, currency,
transactionAt and evidenceReference. Source/actor are backend-owned. Matching
reference retries are idempotent; conflicting reuse is 409. Final records cannot
be edited/deleted, and completed refunds cannot exceed verified collections.
This records existing evidence only and initiates no payment or refund.
See SECTION1_FINANCIAL_IMPLEMENTATION.md for definitions, trust/completeness,
limits, API/frontend details, tests, manual review and schema-018 rollback.

## Section 2 website account extension

See SECTION2_WEBSITE_CUSTOMER_IMPLEMENTATION.md for consent, mobile verification,
address type/landmark, customer-owned product reports, staff review, new API bodies,
SMS fail-closed provider contract and schema019 deployment/rollback constraints.
Customer order responses exclude internal notes, product support reports and
financial audit evidence. Existing website payment scope remains unpaid COD.
