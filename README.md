# ESSRA account backend

Node.js/Express and MySQL backend for customer and admin authentication, sessions, profiles, addresses, product/category management, the public catalogue, cash-on-delivery orders, order details and contact enquiry management. All API handlers, database queries, server validation and private credentials belong in this backend. Online payment processing is not implemented.

## API ownership

The frontend calls the live HTTPS API directly, including local development.
`LOCAL_BROWSER_ORIGINS` defaults to `http://127.0.0.1:5173,http://localhost:5173`;
set it to an empty string to disable local browser access. The separate loopback
allowlist rejects other ports, LAN addresses and wildcard origins. Normal
production CORS origins still require HTTPS. Local sign-ins use separate
`__Host-essra_local_session` and `__Host-essra_local_admin_session` cookies with
HttpOnly, Secure, SameSite=None and Partitioned. Live storefront sessions keep
their existing names and SameSite=Lax. Session and CSRF checks apply to both.
Switching from the old Vite proxy requires signing in again.

`src/app.js` mounts the API routes. Implement or change endpoints in `src/routes/`:

| API area | Backend file |
| --- | --- |
| Customer sign-in and sessions | `src/routes/auth.routes.js` |
| Account, addresses and customer orders | `src/routes/account.routes.js` |
| Admin authentication | `src/routes/adminAuth.routes.js` |
| Admin dashboard, customers and order details | `src/routes/admin.routes.js` |
| Admin categories | `src/routes/category.routes.js` |
| Admin offers and checkout coupons | `src/routes/coupon.routes.js`, `src/coupons.js` |
| Admin products and public catalogue | `src/routes/product.routes.js` |
| Cash-on-delivery order creation | `src/routes/order.routes.js` |
| Contact enquiries | `src/routes/contact.routes.js`, `src/routes/enquiry.routes.js` |

The separate frontend contains browser HTTP clients that call these endpoints; they do not implement or host APIs. Keep them with the browser application so the two repositories can be built and deployed independently. Never import backend source, database drivers, email transports or private credentials into the browser build.

## Setup

Requires Node.js 22.13+ (24 recommended), MySQL 8.0.16+ or MariaDB 10.6+. The existing migration uses utf8mb4_unicode_ci, compatible with Hostinger databases.

From this directory in PowerShell:

```powershell
Copy-Item .env.example .env
# Set your MySQL credentials and exact browser origins in .env.
npm ci
npm run db:migrate
npm run dev
```

Create the database before running migrations, using utf8mb4 and utf8mb4_unicode_ci. Use a migration user with schema permissions; the runtime user needs SELECT, INSERT, UPDATE and DELETE on account tables, with SELECT on schema_migrations. Do not use a MySQL root account for the application.

Default address: http://127.0.0.1:4000. `/health/live` checks the process; `/health/ready` checks database version, migration checksums and connectivity. In local development the API can run without database credentials, returning 503 for account requests until configured. Production refuses missing credentials. Restart after changing .env, and run the migration before testing accounts.

## SQL scope

`migrations/001_accounts.sql` creates:

- `users`: account details and password/Google identity information.
- `sessions`: expiring account sessions and CSRF tokens.

`migrations/002_user_profile.sql` adds nullable profile-photo columns to users, plus user_addresses and account_orders for the requested profile page. Photos are normalized to small JPEGs in the browser and validated before database storage. Order history is read-only; this backend does not create orders or take payments. It contains no sample orders.

`migrations/003_order_details.sql` extends account_orders with totals, payment/delivery metadata and a delivery-address snapshot, and creates account_order_items with purchased product/price snapshots and generated line totals. Authenticated users can fetch their own order details. It does not recreate the removed legacy customers/orders tables.

`migrations/004_signup_otp.sql` adds pending email-verification storage and email_verified_at. Signup sends a six-digit email code but creates no user/session yet. Verification creates the user, consumes the code and creates a session in one transaction. Configure SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD, SMTP_FROM and a random OTP_SECRET in the ignored backend .env. Without email configuration, signup returns 503; it never skips verification. No OTPs or SMTP credentials are logged or sent to the browser. Pending records are cleaned up after expiry.

SMTP uses certificate-verified TLS. Port 465 uses implicit TLS; other configured ports must support STARTTLS. The sender must be authorized by the mailbox provider. The transport uses the operating system DNS resolver and verifies the original SMTP hostname, without pinned IP addresses or insecure TLS settings.

The migration runner maintains schema_migrations for version/checksum tracking. No sample-data SQL files, product tables, database reset or destructive down command are provided. Existing migration history must not be rewritten. Migration status exits non-zero when any migration is pending or the database contains a migration unknown to this backend version; do not treat printed `Pending:` lines as a successful release check.

```powershell
npm run db:status
npm run db:migrate
```

Applied migrations are checksum-protected. Do not edit them once deployed; make a new migration only for an explicitly requested schema change. MySQL DDL implicitly commits, so inspect any partially failed migration before retrying it.

## API

See [docs/API.md](docs/API.md) for payloads and responses.

Server route handlers live in `src/routes/auth.routes.js` and `src/routes/account.routes.js`. They are registered by `src/app.js` and run only in this Node.js backend. Database access, input validation, session authentication and migrations remain here. The frontend's `src/lib/http/*Client.js` files only send browser HTTP requests; they contain no Express routes, SQL or database credentials and are not imported by the backend.

Run `npm start` from `Essra-Backend`. The API listens on `http://127.0.0.1:4000`; the Vite frontend proxies `/api` to this server during development.

| Method | Endpoint              | Purpose                                        |
| ------ | --------------------- | ---------------------------------------------- |
| POST   | `/api/v1/auth/signup` | Create an account and session.                 |
| POST   | `/api/v1/auth/login`  | Log in using username or email and password.   |
| POST   | `/api/v1/auth/google` | Verify a Google ID token and create a session. |
| GET    | `/api/v1/auth/me`     | Restore the current user and CSRF token.       |
| POST   | `/api/v1/auth/logout` | Revoke the current session.                    |

Signup matches the requested fields: name, phone, email, password and confirmPassword. An optional username is accepted; otherwise one is generated, and the customer can log in with email.

## Authentication security

- Passwords are salted and hashed with scrypt (N=32768, r=8, p=3). Passwords and hashes are never returned to clients.
- Only a SHA-256 digest of the random session cookie is stored in MySQL.
- Cookies are HttpOnly and SameSite=Lax; production adds Secure and the `__Host-` prefix.
- Send browser requests with `credentials: 'include'`. Login/signup return the CSRF token; GET `/auth/me` restores it after reload. Send it as `X-CSRF-Token` when logging out.
- Configure exact `CORS_ORIGINS`; credentials cannot use a wildcard origin. Untrusted origins are rejected.
- Use the same hostname for frontend and API in local development. Production cookie authentication requires the same site, ideally with `/api` reverse-proxied from the web origin.
- Login/signup/Google attempts are rate limited. Sessions expire after `SESSION_DAYS`, capped at 30 days; each account has at most ten sessions.
- Logs exclude passwords, cookies, request bodies and full SQL errors. HTTPS, trusted proxy configuration and managed secrets are required in production.
- Rate limits are per process; multiple replicas require a shared rate-limit store or gateway enforcement.

## Google sign-in

Set `GOOGLE_CLIENT_ID` to your Google Identity Services web client ID. Send the Google-issued ID token to `/auth/google` as `credential`. The official Google library verifies its signature, audience, expiration and verified email. A matching email does not silently link an existing password account. If not configured, the endpoint returns 503 `GOOGLE_NOT_CONFIGURED`.

## Verification

```powershell
npm run check
npm test
npm audit --omit=dev
```

To verify actual MySQL signup/login/logout, create a separate disposable database ending in `_test`, set `TEST_DB_NAME` and run:

```powershell
npm run test:integration
```

This applies the migration to the test database and leaves generated test accounts for inspection. Without the test database configuration, the integration suite explicitly skips. Unit/HTTP tests do not claim to verify live SQL execution.

The frontend is unchanged and must be connected to these HTTP endpoints separately. No extra features should be added unless requested.

## Hostinger connection

Hostinger web/cloud plans use MariaDB behind their MySQL service: https://www.hostinger.com/support/1583226-which-database-management-system-is-used-at-hostinger/

Set DB_HOST to the hostname supplied in hPanel, DB_PORT to 3306, and DB_NAME/DB_USER to the full prefixed names. Store DB_PASSWORD only in the ignored .env file. Allow this computer/server IP through Hostinger Remote MySQL access: https://www.hostinger.com/support/1583546-how-to-set-up-remote-mysql-access-in-hostinger/

Then run npm run db:migrate and restart npm start. No database credentials belong in frontend VITE_ variables.
# Essra-Backend



### Database product catalogue

Admin `/api/v1/admin/products` supports authenticated, CSRF-protected product creation, editing and deletion. Product images use the existing validated image uploader; prices are INR with two decimal places. Best Sellers, Customer Favorites and New Arrivals are independent selections. Public `/api/v1/catalog/products` returns paginated active products in active categories; out-of-stock items remain visible but cannot be ordered. Historical order line names and prices remain unchanged when products are edited or deleted.

Deployment: apply `npm run db:migrate`, then run `npm run db:import-products` once to preserve the four products previously displayed in the site. The importer skips existing IDs/slugs and never overwrites admin edits. Deploy the matching backend and frontend versions together; this version requires migration `009_products.sql`. COD checkout reads product prices and availability from the database and rejects a changed total for customer review.

### Product details and package families

Migration `010_product_details.sql` adds a six-photo gallery, package family, preparation time, recipe badge, price note and delivery estimate. Admin Add/Edit Product manages these fields. Gallery uploads are compressed in the browser and validated on the backend (JPEG/PNG/WebP, 160 KB per photo, six photos maximum); admin product request bodies are limited to 2 MB. The separate card image keeps its existing smaller limit.

Public `GET /api/v1/catalog/products/:slug` returns the selected product, gallery and active package records in its family. Catalogue listings exclude gallery payloads. Admin `GET /api/v1/admin/products/:id` returns the full editable record so existing galleries are preserved during edits. To offer 200g and 400g packs, create two products with unique slugs and their own prices/availability, using the same package-family slug. A family cannot contain duplicate pack weights. Historical order lines remain unchanged.

### Admin product-page display guide

The Add/Edit Product form is grouped by the actual storefront locations and includes a live preview of the preparation/recipe cards. `preparationLabel` controls the first card heading; `preparationMinutes=10` displays `Approx. 10 mins`; `recipeLabel` controls the cooking-pot card. Blank minutes/recipe text hide the corresponding card. `deliveryText` and `shippingText` are optional product-managed messages; no shipping offer is invented when blank. The main page heading, gallery, description, prices, pack family and price/tax note are also explained beside their admin fields. Apply migration `011_product_display_text.sql` before deploying this API version.
