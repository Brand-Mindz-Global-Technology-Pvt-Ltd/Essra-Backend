# Offers and coupons

Admin > Offers uses the existing listing/editor layout. Create or edit percentage and fixed INR coupons, apply them to all products or selected product IDs, and configure minimum cart subtotal, maximum discount, UTC validity dates and total/per-customer limits. Leave optional limits/dates empty for no limit. Codes are uppercase, unique, immutable and 3-32 ASCII characters. Disable an offer instead of deleting its redemption history. Concurrent rule edits require the latest revision.

Customers sign in, enter a code in the cart and select Apply. Only server-priced eligible product lines enter the discount. The minimum is measured against the complete product subtotal, before discount. Shipping and tax are not discounted. Percentage discounts round down to the nearest paise. Fixed discounts and caps cannot exceed the eligible subtotal. One coupon applies per order. Changing quantities or catalogue prices invalidates the quote: reapply or remove the coupon before checkout. Coupon state is cleared on account changes and is not persisted in browser storage.

POST /api/v1/account/orders/quote accepts items and an optional couponCode. It requires an active customer/session and valid CSRF token, has a per-customer request limit, and does not reserve or consume coupon usage. Checkout accepts couponCode, recalculates prices/eligibility/limits under locks, and checks expectedTotal before writing. Revocation, expiry, unavailable products and rule changes fail closed.

Order creation, the discount/code snapshot, redemption and coupon counter commit or roll back together. The coupon row serializes usage checks; the global counter is a current locking read and does not rely on a stale repeatable-read snapshot. Customer-scoped request IDs make retries return the same order without consuming another use. Cancellation or refund does not automatically restore coupon eligibility. Historical order amounts and invoices retain the applied discount even if the offer rules later change.

The order total is net of the coupon. Product snapshots retain their original unit/line prices; the price breakdown carries the explicit discount. Both customer/admin order details and printed/PDF invoices include the saved coupon code. Existing financial summaries therefore use recorded payments/refunds for the discounted order, not hypothetical savings.

## Release requirement

Local implementation only. No production database, deployment, credential or environment change is authorized by this module work.

New migration: 022_coupons.sql. Migrations 001-021 must remain unchanged. Before a separately approved deployment, verify checksums, take and verify a fresh backup, rehearse 022 against the matching database version, apply 022 once through the existing guarded migration runner, and then deploy the matching backend and frontend. Check readiness before exposing the new frontend. Do not deploy a backend that expects 022 against the older database. Preserve the previous application release and backup; do not drop coupon/order data for an application rollback. A backend rollback must retain migration 022 in its verified migration inventory: an older backend expecting only 21 migrations will fail readiness against the 22-migration database. Prefer disabling offers and deploying a schema-compatible fix. The older frontend can still use the backend without submitting a coupon.

Manual QA: all-products and selected-product offers, percentage and fixed discounts, UTC start/expiry, limits, cart quantity changes, expired/revoked codes during checkout, repeated submit, customer/admin invoice download, mobile multiselect/keyboard usability, and role/session boundaries.
