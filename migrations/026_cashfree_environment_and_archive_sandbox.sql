-- Forward-only consolidation of Cashfree checkout.
-- Preserve every payment attempt's original provider environment. Legacy rows
-- remain explicitly unknown; do not infer sandbox/production from their dates.
ALTER TABLE account_orders
  ADD COLUMN payment_environment VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD INDEX account_order_payment_environment(payment_environment,payment_status,created_at);

ALTER TABLE cashfree_payment_attempts
  ADD COLUMN payment_environment VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'unknown',
  ADD INDEX cashfree_attempt_environment(payment_environment,status,updated_at);

UPDATE account_orders o
JOIN cashfree_payment_attempts a ON a.order_id=o.id
SET o.payment_environment='unknown'
WHERE o.payment_method='cashfree' AND o.payment_environment IS NULL;

-- Historical paid records with no environment evidence must not be treated as
-- verified production revenue. Mark their financial coverage incomplete.
UPDATE order_financial_reconciliations c
JOIN account_orders o ON o.id=c.order_id
SET c.history_complete=FALSE,
    c.source='CashfreeEnvironmentUnknown',
    c.evidence_reference='cashfree environment not recorded before migration 026'
WHERE o.payment_environment='unknown'
  AND EXISTS (SELECT 1 FROM cashfree_payment_transactions t WHERE t.order_id=o.id AND t.kind='Payment' AND t.status='Completed');

-- Archive the old, isolated admin test data before removing its tables. These
-- copies intentionally have no foreign keys so the archive survives removal of
-- the obsolete sandbox-only schema. Keep the archives for audit/rollback.
CREATE TABLE cashfree_legacy_sandbox_orders_archive LIKE cashfree_sandbox_orders;
INSERT INTO cashfree_legacy_sandbox_orders_archive SELECT * FROM cashfree_sandbox_orders;
CREATE TABLE cashfree_legacy_sandbox_attempts_archive LIKE cashfree_sandbox_payment_attempts;
INSERT INTO cashfree_legacy_sandbox_attempts_archive SELECT * FROM cashfree_sandbox_payment_attempts;
CREATE TABLE cashfree_legacy_sandbox_transactions_archive LIKE cashfree_sandbox_payment_transactions;
INSERT INTO cashfree_legacy_sandbox_transactions_archive SELECT * FROM cashfree_sandbox_payment_transactions;
CREATE TABLE cashfree_legacy_sandbox_webhook_events_archive LIKE cashfree_sandbox_webhook_events;
INSERT INTO cashfree_legacy_sandbox_webhook_events_archive SELECT * FROM cashfree_sandbox_webhook_events;

DROP TABLE cashfree_sandbox_payment_transactions;
DROP TABLE cashfree_sandbox_payment_attempts;
DROP TABLE cashfree_sandbox_webhook_events;
DROP TABLE cashfree_sandbox_orders;
