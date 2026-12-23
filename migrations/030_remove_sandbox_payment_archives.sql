-- Permanently remove isolated Cashfree sandbox tables and archived sandbox
-- orders/payment records. Production payment/order tables are intentionally
-- retained. Take and verify a protected database backup before applying.
-- IF EXISTS also handles tables already removed in an earlier environment.
DROP TABLE IF EXISTS cashfree_sandbox_payment_transactions;
DROP TABLE IF EXISTS cashfree_sandbox_payment_attempts;
DROP TABLE IF EXISTS cashfree_sandbox_webhook_events;
DROP TABLE IF EXISTS cashfree_sandbox_orders;

DROP TABLE IF EXISTS cashfree_payment_transactions_sandbox_archive;
DROP TABLE IF EXISTS cashfree_payment_attempts_sandbox_archive;
DROP TABLE IF EXISTS cashfree_webhook_events_sandbox_archive;
DROP TABLE IF EXISTS cashfree_legacy_sandbox_transactions_archive;
DROP TABLE IF EXISTS cashfree_legacy_sandbox_attempts_archive;
DROP TABLE IF EXISTS cashfree_legacy_sandbox_webhook_events_archive;
DROP TABLE IF EXISTS cashfree_legacy_sandbox_orders_archive;

DROP TABLE IF EXISTS order_financial_audit_sandbox_archive;
DROP TABLE IF EXISTS order_financial_reconciliations_sandbox_archive;
DROP TABLE IF EXISTS order_financial_records_sandbox_archive;
DROP TABLE IF EXISTS coupon_redemptions_sandbox_archive;
DROP TABLE IF EXISTS customer_product_issues_sandbox_archive;
DROP TABLE IF EXISTS account_order_items_sandbox_archive;
DROP TABLE IF EXISTS account_orders_sandbox_archive;
