# Product review approval workflow (local implementation)

Customers submit product-specific reviews from the product details page. Submissions enter Pending status and are not visible publicly. Admin Products has a review icon per row opening a compact moderation dialog with Pending, Approved, Rejected and All filters, pagination, refresh and Approve/Reject actions. No email notification is sent: the admin approval queue is the destination.

## API

- GET /api/v1/catalog/products/:idOrSlug/reviews?page=1&pageSize=10: public, approved records only, aggregate score/distribution/verified count across all approved records, bounded pagination. No user ID, email, moderation status or session data is returned. Inactive products and categories are unavailable. Cache-Control is no-store.
- POST /api/v1/account/products/:idOrSlug/reviews: existing customer session and CSRF required. Payload contains only numeric rating (1-5) and trimmed comment (10-2000 characters). Status, author and verified-buyer claims cannot be supplied. Returns 201 Pending; duplicate customer/product reviews return 409 REVIEW_EXISTS. Ten attempts per customer per hour; excess returns JSON 429.
- GET /api/v1/admin/products/:productId/reviews?status=Pending&page=1&pageSize=10: existing authorized admin session required; bounded pagination and status filters.
- PATCH /api/v1/admin/products/:productId/reviews/:reviewId: authorized admin and CSRF required; {status: Approved|Rejected, expectedRevision: integer}. Product/review ownership is checked, stale revisions return 409 REVIEW_CHANGED, and decisions are recorded transactionally.

Product-detail responses now include approved review rating and reviewCount. The website review summary uses global aggregates, not just the currently displayed page. Refresh and window focus fetch fresh approved records and update the overview rating. Guests clicking Write a Review go to login with a return URL. Successful submission confirms approval is pending without inserting the review into the public list.

## Security and identity

Customer/session status and CSRF are rechecked while holding the existing active-customer/session transaction locks. Moderation rechecks the active allowed admin and unexpired CSRF-bound admin session inside the transaction. One review per customer per product is enforced with a database unique key, including concurrent submissions. Moderation uses row locking and a revision check; status update and audit insertion commit together.

Verified Buyer is established only by a delivered order owned by the submitting customer with a relational item matching the exact product ID. Pending/cancelled/unrelated orders do not qualify; the client/admin cannot set the badge. Only the customer first name is stored for public display; email-like legacy names fall back to Customer. React renders review text as text on website/admin; SQL uses bound parameters. Application request logs do not include review content, cookies or tokens.

Rejected reviews remain private. Admin can reject a previously approved review to remove it from public results. Customer edits/resubmission of an existing review are intentionally not implemented; duplicate submissions receive the existing-review message.

## Database and deployment

New additive migration: migrations/020_product_reviews.sql. It creates product_reviews and product_review_events, rating/comment/status constraints, customer-product uniqueness, pagination and aggregate indexes, foreign keys and an audit history. It does not update historical customer/product/order rows or create sample reviews. Migrations 001-019 remain unchanged.

Local verification uses a disposable loopback MariaDB 10.11.16 instance. Production uses a newer MariaDB release; production migration/release checks remain a separate deployment step. Do not point local tests at production.

Deployment has NOT been performed. For a separately approved release: take and verify a fresh backup; rehearse 020 against a matching isolated production database engine; check the migration ledger/recovery markers and unchanged historical checksums; prepare a schema-020-compatible rollback release; use a controlled deployment window; apply only pending 020 using the existing runner, deploy matching backend, verify readiness and access controls, then deploy frontend. Keep environment variables/OAuth/SMTP settings unchanged. Do not seed reviews or infer reviews from orders. Do not revert to a bare schema-019 backend after 020 because exact-schema readiness would reject it; retain 020 and its records during a compatible rollback. Do not edit the ledger or run down migrations.

Manual acceptance: signed-out Write a Review redirects to login; an authorized customer submits for approval; pending review is visible only in that product's admin dialog; Approve publishes it and updates only that product's aggregate; Reject hides it; verified badge matches delivered ownership; a duplicate, inactive session and missing CSRF are rejected. Use authorized accounts and controlled fixtures, never genuine customer mutations as a smoke test.

## Local verification results

44 backend tests, 94 isolated database tests and 54 frontend tests passed with no skips. Final dedicated database recheck: 7 passed, including the All/Pending filter distinction, concurrency, rate limiting, privacy and database constraints. Frontend lint, production build and backend syntax checks passed. Migration 020 SHA-256: `ef00f2aa62b39b33b792683292ecbcf91d6a11e6a6748badb30bb0f75fc7d621`. Temporary database schemas/server/data were removed; logs are Git-ignored. No production migration, deployment, commit or push was performed.

The regression run exposed an obsolete admin-preview text expectation (updated to the approved 10 MIN/ONE POT design), and a Google verification fixture clicking resend before the zero-cooldown state settled. That fixture now waits for rendered conditions using a monotonic deadline, retains all assertions and does not change authentication application logic. The final complete frontend run passed.
