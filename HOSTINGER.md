# Hostinger Node deployment

Deploy the backend directory containing this package.json. For a backend-only
repository, use root `./`; for the combined project, use `Essra-Backend`.
Use Node 22.13 or newer and start with `npm start` (never `npm run dev`).
In Deployments > Build settings, explicitly set **Entry file** to
`src/server.js`. Do not select `src/app.js`: it exports the application factory
for tests and intentionally does not open a listener. The package main entry
also points to `src/server.js`; an existing hPanel entry setting must still be
corrected manually. This Express backend has no frontend build or dist output.

In hPanel Environment variables, set:

```dotenv
NODE_ENV=production
HOST=0.0.0.0
PORT=3000
CORS_ORIGINS=https://essrafoods.com,https://www.essrafoods.com
ADMIN_GOOGLE_CLIENT_ID=
```

Hostinger documents port 3000 for this managed Node hosting. If the platform
supplies its own PORT, preserve that assigned value. Production defaults are
0.0.0.0:3000, but explicit variables override them. Remove stale HOST=127.0.0.1
or PORT=4000 values in hPanel. Do not put the API hostname in HOST: HOST is the
listener interface, not the public domain.

Keep DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD, DB_SSL, SMTP_HOST,
SMTP_PORT, SMTP_USER, SMTP_PASSWORD, SMTP_FROM and OTP_SECRET configured in the
private hosting environment. Ignored local .env files are not deployed through
Git. Preserve existing secrets, especially OTP_SECRET; do not regenerate them on
each deploy. Use the database host and TLS settings appropriate to your database.
Set TRUST_PROXY_HOPS only to the verified number of trusted proxies.

For production Cashfree, set `CASHFREE_RETURN_URL` exactly to
`https://essrafoods.com/payments/return` and include `https://essrafoods.com` in
`CORS_ORIGINS` (the sample above includes it). Do not add a query string or
fragment to the configured return URL. A malformed optional Cashfree URL disables
online checkout and emits a sanitized `cashfree_configuration_invalid` log; it
must not take the storefront API offline.

Save the variables and redeploy the updated backend. Check Runtime logs for
`ESSRA API listening on 0.0.0.0:3000` (or the platform-assigned port).

Verify:

- `/health/live`: HTTP 200 proves the Node process is reachable.
- `/health/ready`: HTTP 200 also verifies database/schema access.
- `/api/v1/auth/me`: HTTP 401 is expected when signed out.

A Hostinger HTML 503 can mean the Node process is unreachable or has crashed.
An API JSON 503 with DATABASE_NOT_READY is a separate database/schema problem.
Runtime logs identify startup configuration errors by variable name without
printing secrets. Deployment success alone does not prove runtime health.

## Admin dashboard and customers

Admin accounts are stored separately in `admin`; their sessions use
`admin_sessions` and a separate HttpOnly cookie. Customer sessions never authorize
admin requests. There is no public admin signup or password login. Only manually
provisioned active admins can use email OTP sign-in or configured Google sign-in.

Migration 007 and the manual record for essrafoods@gmail.com were applied to the
configured database during implementation. To provision another approved admin:

```sh
npm run db:migrate
npm run admin:provision -- --email essrafoods@gmail.com --name "Administrator"
```

Provisioning an existing account preserves its status and linked Google identity.
No customer accounts are copied, deleted, or promoted. ADMIN_EMAILS is obsolete
and can be removed from hPanel; it no longer grants access.

The login screen is at `/admin` or `/admin/login`. Email sign-in is available now
using the existing private SMTP settings and OTP_SECRET. Enter
`essrafoods@gmail.com`, request a code, and verify it to open an admin session.
Entering an email address alone never authorizes access. Codes expire after ten
minutes, are hashed in the admin row, allow five incorrect attempts, and cannot
be reused. Resends require 60 seconds and are limited to five per hour. Migration
008 adds these fields to admin without adding another table; it has been applied
to the configured database. Deploy backend and frontend together.

With ADMIN_GOOGLE_CLIENT_ID unset, the separate Google button remains disabled.
Email login works without a Google Client ID. To enable Google later,
create a Google OAuth Web Client ID with the actual storefront HTTPS origins,
set ADMIN_GOOGLE_CLIENT_ID in hPanel and restart Node. No client secret is used
or exposed to the browser. The backend verifies Google's ID token and binds its
stable subject to the manually approved admin on first successful sign-in.

GET `/api/v1/admin/auth/config` returns only the public Google client ID or null.
POST `/api/v1/admin/auth/email/request` accepts `{ "email": "..." }` and returns
a generic challenge (including when the email is not provisioned). POST
`/api/v1/admin/auth/email/verify` accepts `{ "challengeId": "...", "otp": "123456" }`.
Only successful verification creates the eight-hour HttpOnly admin session.
POST `/api/v1/admin/auth/google` accepts a verified Google credential. GET
`/api/v1/admin/auth/me` checks the separate admin session; POST
`/api/v1/admin/auth/logout` requires its admin CSRF token. No tokens are stored in
browser localStorage. Admin logout does not log out the customer account.

- GET `/api/v1/admin/dashboard?days=30` supports 7, 30 or 90 day sales windows.
  Customer and order totals are all-time. Revenue excludes cancelled orders;
  multiple currencies are not added together. Product count stays unavailable
  until a database catalogue exists.
- GET `/api/v1/admin/customers?page=1&pageSize=20&search=&status=` reads users,
  supports Active/Inactive filters, and returns no passwords or session tokens.
  Customer mutations are not enabled by these read-only endpoints.

Deploy both the backend and rebuilt frontend with migration 007 applied.

## Categories and subcategories

Migration `006_category.sql` creates only one table, `category`. A NULL parent_id
identifies a category; a parent reference identifies its subcategory. The API
supports two levels and blocks cycles and deletion of parents with children.
Unique slugs are lowercase, globally unique, and contain letters, digits and hyphens.

Admin-only endpoints are GET/POST `/api/v1/admin/categories` and PATCH/DELETE
`/api/v1/admin/categories/:id`. Writes require the existing session and CSRF token.
The complete save payload contains name, slug, image, parentId (empty for root),
status (Active/Inactive), and sortOrder. Images are HTTPS URLs or validated small
JPEG/PNG/WebP data URLs; the browser resizes uploads, which are stored in the same
category row. No separate image or subcategory table is used.

Apply migrations before restarting the matching backend release. Migration 006
was applied to the configured database during implementation; running the
migration command against that database again skips it. Deploy the new frontend
to enable image upload and parent selection. No sample categories are seeded.

Reference: https://www.hostinger.com/support/fix-failed-to-build-application-error-hostinger-node-js/

## Google sign-in configuration

Set both `GOOGLE_CLIENT_ID` (customers) and `ADMIN_GOOGLE_CLIENT_ID` (admins) to
`453236612707-qkfgle38r1e72tdlmkfjoaom4o08u7hc.apps.googleusercontent.com` in hPanel,
then restart the backend and deploy the updated frontend. The ignored local .env
is configured. Public `/api/v1/auth/config` and `/api/v1/admin/auth/config` expose
only the client ID. This Google Identity Services ID-token flow does not use a
client secret; do not put one in frontend code or Vite variables.

In Google Cloud Console, add `https://essrafoods.com`,
`https://www.essrafoods.com`, `http://localhost`, and `http://localhost:5173` as
Authorized JavaScript origins. For local Google testing, use localhost rather
than a numeric loopback address. If the consent screen is in testing mode, add
the intended test accounts. No redirect URI is required for this JavaScript
callback flow. After server-side Google token verification, an existing email-verified Gmail
customer account can link to its Google subject without creating a duplicate user.
Unverified local accounts, third-party email claims and conflicting Google
identities still require the existing password sign-in.
Admins must still have an active record in the separate admin table.

## Contact enquiries

POST `/api/v1/contact` accepts name, email, phone, optional orderId, an active
database-backed `departmentId`, message, and an optional PDF/JPEG/PNG/WebP
attachment (up to 2 MB, base64 with filename and contentType). It stores the
enquiry and attachment in the database before attempting an email notification.
The admin inbox reads these records through authenticated admin endpoints. A mail
delivery failure is recorded and does not discard the submitted enquiry. Five
requests per IP per 15 minutes are allowed.

Migration `023_contact_enquiries.sql` is required for this backend release. Keep
the running API, migration files and database schema on matching releases:
`/health/ready` intentionally returns 503 if a migration is pending, has a
different checksum, or is newer than the running API. For a single-instance
Hostinger deployment, schedule a maintenance window and take a verified backup.
Stop the API, deploy the matching backend files, then run `npm run db:status`.
Before migration, it should list only 023 as pending; any checksum mismatch,
unknown migration, or other pending file is a stop condition. Apply the pending
SQL using `npm run db:migrate`, rerun `npm run db:status` and confirm a zero exit
code, restart Node, then confirm `/health/ready` before reopening traffic. If the
backend is already serving traffic while the database is advanced, the old
backend will correctly fail closed until the matching release is deployed. Do
not run migrations from application startup or bypass the ledger/checksum
checks.

Set `CONTACT_TO` with the existing SMTP settings if email notifications are
desired. If CONTACT_TO is absent, SMTP_FROM is used. Customer email is Reply-To,
never the delivery recipient. No enquiry emails were sent during local tests.

## Google session troubleshooting

Deploy the frontend including public/.htaccess to retain SPA routes and the
Cross-Origin-Opener-Policy: same-origin-allow-popups header. Google sign-in
confirms /api/v1/auth/me using the new session cookie before redirecting.
An unauthenticated /me before sign-in is expected; inspect the POST
/api/v1/auth/google response to identify a failed login. No credentials or
ID tokens should be pasted into logs or support messages.

## Sole administrator

Only essrafoods@gmail.com is permitted by the backend admin access policy.
Google ID-token verification and a matching active admin record are required;
customer sessions cannot authorize admin requests. Email OTP fallback is also
restricted to this mailbox. Other admin records and existing sessions are denied
on every protected request, even if a record is accidentally marked active.
The database was checked and the ESSRA mailbox is provisioned. No additional
tables or migrations are required.
