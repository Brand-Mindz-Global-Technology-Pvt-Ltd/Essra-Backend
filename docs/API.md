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

Operational checks are `/health/live` and `/health/ready`, outside the API prefix. No catalogue, cart, admin, content, order-creation or payment APIs exist.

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
