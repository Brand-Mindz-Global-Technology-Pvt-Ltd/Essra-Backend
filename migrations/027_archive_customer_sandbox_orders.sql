-- Remove customer sandbox orders and their dependent payment/audit rows from
-- active application tables. Preserve an audit copy in private archive tables.
-- Take and verify a database backup before applying this forward-only change.
CREATE TABLE account_orders_sandbox_archive LIKE account_orders;
CREATE TABLE account_order_items_sandbox_archive LIKE account_order_items;
CREATE TABLE customer_product_issues_sandbox_archive LIKE customer_product_issues;
CREATE TABLE coupon_redemptions_sandbox_archive LIKE coupon_redemptions;
CREATE TABLE order_financial_records_sandbox_archive LIKE order_financial_records;
CREATE TABLE order_financial_reconciliations_sandbox_archive LIKE order_financial_reconciliations;
CREATE TABLE order_financial_audit_sandbox_archive LIKE order_financial_audit;
CREATE TABLE cashfree_payment_attempts_sandbox_archive LIKE cashfree_payment_attempts;
CREATE TABLE cashfree_payment_transactions_sandbox_archive LIKE cashfree_payment_transactions;
CREATE TABLE cashfree_webhook_events_sandbox_archive LIKE cashfree_webhook_events;

INSERT INTO account_orders_sandbox_archive
 SELECT * FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid';
INSERT INTO account_order_items_sandbox_archive
 SELECT * FROM account_order_items WHERE order_id IN (SELECT id FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid');
INSERT INTO customer_product_issues_sandbox_archive
 SELECT * FROM customer_product_issues WHERE order_id IN (SELECT id FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid');
INSERT INTO coupon_redemptions_sandbox_archive
 SELECT * FROM coupon_redemptions WHERE order_id IN (SELECT id FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid');
INSERT INTO order_financial_records_sandbox_archive
 SELECT * FROM order_financial_records WHERE order_id IN (SELECT id FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid');
INSERT INTO order_financial_reconciliations_sandbox_archive
 SELECT * FROM order_financial_reconciliations WHERE order_id IN (SELECT id FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid');
INSERT INTO order_financial_audit_sandbox_archive
 SELECT * FROM order_financial_audit WHERE order_id IN (SELECT id FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid');
INSERT INTO cashfree_payment_attempts_sandbox_archive
 SELECT * FROM cashfree_payment_attempts WHERE order_id IN (SELECT id FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid');
INSERT INTO cashfree_payment_transactions_sandbox_archive
 SELECT * FROM cashfree_payment_transactions WHERE order_id IN (SELECT id FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid');
INSERT INTO cashfree_webhook_events_sandbox_archive
 SELECT * FROM cashfree_webhook_events WHERE provider_order_id IN (
   SELECT a.provider_order_id FROM cashfree_payment_attempts a
   JOIN account_orders o ON o.id=a.order_id WHERE o.payment_environment='sandbox' OR LOWER(o.payment_status)='test_paid'
 );

-- Child records are removed only after their archive copies exist.
DELETE FROM customer_product_issues WHERE order_id IN (SELECT id FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid');
DELETE FROM order_financial_audit WHERE order_id IN (SELECT id FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid');
DELETE FROM order_financial_records WHERE order_id IN (SELECT id FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid');
DELETE FROM order_financial_reconciliations WHERE order_id IN (SELECT id FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid');
DELETE FROM cashfree_payment_transactions WHERE order_id IN (SELECT id FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid');
DELETE FROM cashfree_webhook_events WHERE provider_order_id IN (
   SELECT a.provider_order_id FROM cashfree_payment_attempts a
   JOIN account_orders o ON o.id=a.order_id WHERE o.payment_environment='sandbox' OR LOWER(o.payment_status)='test_paid'
 );
DELETE FROM cashfree_payment_attempts WHERE order_id IN (SELECT id FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid');
DELETE FROM coupon_redemptions WHERE order_id IN (SELECT id FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid');
DELETE FROM account_order_items WHERE order_id IN (SELECT id FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid');
DELETE FROM account_orders WHERE payment_environment='sandbox' OR LOWER(payment_status)='test_paid';
