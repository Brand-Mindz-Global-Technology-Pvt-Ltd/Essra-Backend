-- Additive Cashfree payment attempt and webhook ledgers. Existing orders and finance history are unchanged.
CREATE TABLE cashfree_payment_attempts (
 id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 order_id CHAR(36) CHARACTER SET ascii NOT NULL,
 provider_order_id VARCHAR(50) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 cashfree_order_id VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NULL,
 idempotency_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 attempt_number SMALLINT UNSIGNED NOT NULL,
 payment_session_id VARCHAR(1024) CHARACTER SET ascii NULL,
 session_expires_at DATETIME NULL,
 amount DECIMAL(12,2) UNSIGNED NOT NULL,
 currency CHAR(3) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 status VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'Creating',
 payment_method VARCHAR(80) CHARACTER SET ascii NULL,
 failure_reason VARCHAR(300) NULL,
 reconciliation_status VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'Clear',
 verified_at DATETIME NULL,
 created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
 FOREIGN KEY(order_id) REFERENCES account_orders(id) ON DELETE RESTRICT,
 UNIQUE KEY cashfree_provider_order(provider_order_id),
 UNIQUE KEY cashfree_external_order(cashfree_order_id),
 UNIQUE KEY cashfree_idempotency(idempotency_key),
 UNIQUE KEY cashfree_attempt_number(order_id,attempt_number),
 INDEX cashfree_attempt_status(status,updated_at),
 INDEX cashfree_reconcile(reconciliation_status,updated_at),
 CHECK(status IN ('Creating','Pending','Paid','Failed','Expired','Unknown')),
 CHECK(reconciliation_status IN ('Clear','Review','Resolved')),
 CHECK(amount>0),
 CHECK(currency='INR')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE cashfree_payment_transactions (
 id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 attempt_id CHAR(36) CHARACTER SET ascii NOT NULL,
 order_id CHAR(36) CHARACTER SET ascii NOT NULL,
 provider_reference VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 kind VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 status VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 amount DECIMAL(12,2) UNSIGNED NOT NULL,
 currency CHAR(3) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 payment_method VARCHAR(80) CHARACTER SET ascii NULL,
 transaction_at DATETIME NOT NULL,
 created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY(attempt_id) REFERENCES cashfree_payment_attempts(id) ON DELETE RESTRICT,
 FOREIGN KEY(order_id) REFERENCES account_orders(id) ON DELETE RESTRICT,
 UNIQUE KEY cashfree_transaction_reference(provider_reference),
 INDEX cashfree_transaction_order(order_id,status,kind),
 CHECK(kind IN ('Payment','Refund')),
 CHECK(status IN ('Pending','Completed','Failed')),
 CHECK(amount>0),
 CHECK(currency='INR')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE cashfree_webhook_events (
 event_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 event_type VARCHAR(80) CHARACTER SET ascii NOT NULL,
 provider_order_id VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NULL,
 provider_payment_id VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NULL,
 status VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'Received',
 received_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 processed_at DATETIME NULL,
 INDEX cashfree_webhook_status(status,received_at),
 INDEX cashfree_webhook_order(provider_order_id),
 CHECK(status IN ('Received','Processed','Retry'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Sandbox-only records are deliberately separate from account_orders and the
-- production finance ledger. They cannot trigger customer fulfilment or spend.
CREATE TABLE cashfree_sandbox_orders (
 id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 test_order_number VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 created_by_admin_id CHAR(36) CHARACTER SET ascii NOT NULL,
 customer_name VARCHAR(120) NOT NULL,
 customer_email VARCHAR(254) NOT NULL,
 customer_phone VARCHAR(20) CHARACTER SET ascii NOT NULL,
 amount DECIMAL(12,2) UNSIGNED NOT NULL,
 currency CHAR(3) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'INR',
 status VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'Created',
 created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
 FOREIGN KEY(created_by_admin_id) REFERENCES admin(id) ON DELETE RESTRICT,
 UNIQUE KEY cashfree_sandbox_order_number(test_order_number),
 INDEX cashfree_sandbox_order_admin(created_by_admin_id,created_at),
 CHECK(status IN ('Created','Paid','Failed','Review')),
 CHECK(amount>0),
 CHECK(currency='INR')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE cashfree_sandbox_payment_attempts (
 id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 sandbox_order_id CHAR(36) CHARACTER SET ascii NOT NULL,
 provider_order_id VARCHAR(50) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 cashfree_order_id VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NULL,
 idempotency_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 attempt_number SMALLINT UNSIGNED NOT NULL,
 payment_session_id VARCHAR(1024) CHARACTER SET ascii NULL,
 session_expires_at DATETIME NULL,
 amount DECIMAL(12,2) UNSIGNED NOT NULL,
 currency CHAR(3) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'INR',
 status VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'Creating',
 payment_method VARCHAR(80) CHARACTER SET ascii NULL,
 failure_reason VARCHAR(300) NULL,
 reconciliation_status VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'Clear',
 verified_at DATETIME NULL,
 created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
 FOREIGN KEY(sandbox_order_id) REFERENCES cashfree_sandbox_orders(id) ON DELETE RESTRICT,
 UNIQUE KEY cashfree_sandbox_provider_order(provider_order_id),
 UNIQUE KEY cashfree_sandbox_external_order(cashfree_order_id),
 UNIQUE KEY cashfree_sandbox_idempotency(idempotency_key),
 UNIQUE KEY cashfree_sandbox_attempt_number(sandbox_order_id,attempt_number),
 INDEX cashfree_sandbox_attempt_status(status,updated_at),
 INDEX cashfree_sandbox_reconcile(reconciliation_status,updated_at),
 CHECK(status IN ('Creating','Pending','Paid','Failed','Expired','Unknown')),
 CHECK(reconciliation_status IN ('Clear','Review','Resolved')),
 CHECK(amount>0),
 CHECK(currency='INR')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE cashfree_sandbox_payment_transactions (
 id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 attempt_id CHAR(36) CHARACTER SET ascii NOT NULL,
 sandbox_order_id CHAR(36) CHARACTER SET ascii NOT NULL,
 provider_reference VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 kind VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 status VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 amount DECIMAL(12,2) UNSIGNED NOT NULL,
 currency CHAR(3) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'INR',
 payment_method VARCHAR(80) CHARACTER SET ascii NULL,
 transaction_at DATETIME NOT NULL,
 created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY(attempt_id) REFERENCES cashfree_sandbox_payment_attempts(id) ON DELETE RESTRICT,
 FOREIGN KEY(sandbox_order_id) REFERENCES cashfree_sandbox_orders(id) ON DELETE RESTRICT,
 UNIQUE KEY cashfree_sandbox_transaction_reference(provider_reference),
 INDEX cashfree_sandbox_transaction_order(sandbox_order_id,status,kind),
 CHECK(kind IN ('Payment','Refund')),
 CHECK(status IN ('Pending','Completed','Failed')),
 CHECK(amount>0),
 CHECK(currency='INR')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE cashfree_sandbox_webhook_events (
 event_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 event_type VARCHAR(80) CHARACTER SET ascii NOT NULL,
 provider_order_id VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NULL,
 provider_payment_id VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NULL,
 status VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'Received',
 received_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 processed_at DATETIME NULL,
 INDEX cashfree_sandbox_webhook_status(status,received_at),
 INDEX cashfree_sandbox_webhook_order(provider_order_id),
 CHECK(status IN ('Received','Processed','Retry'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
