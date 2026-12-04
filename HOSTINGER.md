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
ADMIN_EMAILS=steve.code03@gmail.com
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

The allowlisted email must be a registered user and sign in through the normal
account login. No admin password is hardcoded or exposed in frontend settings.
Requests require the existing HttpOnly session; other users receive 403.

- GET `/api/v1/admin/dashboard?days=30` supports 7, 30 or 90 day sales windows.
  Customer and order totals are all-time. Revenue excludes cancelled orders;
  multiple currencies are not added together. Product count stays unavailable
  until a database catalogue exists.
- GET `/api/v1/admin/customers?page=1&pageSize=20&search=&status=` reads users,
  supports Active/Inactive filters, and returns no passwords or session tokens.
  Customer mutations are not enabled by these read-only endpoints.

These endpoints use existing tables and require no new migrations. Deploy both
the backend and rebuilt frontend; set ADMIN_EMAILS in hPanel and restart Node.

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
