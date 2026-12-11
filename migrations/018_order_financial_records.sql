-- No historical payment/refund backfill: status labels are not monetary evidence.
CREATE TABLE order_financial_records (
 id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 order_id CHAR(36) CHARACTER SET ascii NOT NULL,
 reference VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 source VARCHAR(30) CHARACTER SET ascii NOT NULL,
 kind VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 status VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 amount DECIMAL(14,2) NOT NULL,
 currency CHAR(3) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 transaction_at DATETIME NOT NULL,
 evidence_reference VARCHAR(250) NOT NULL,
 created_by CHAR(36) CHARACTER SET ascii NOT NULL,
 updated_by CHAR(36) CHARACTER SET ascii NOT NULL,
 created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
 FOREIGN KEY(order_id) REFERENCES account_orders(id) ON DELETE RESTRICT,
 FOREIGN KEY(created_by) REFERENCES admin(id) ON DELETE RESTRICT,
 FOREIGN KEY(updated_by) REFERENCES admin(id) ON DELETE RESTRICT,
 UNIQUE KEY financial_source_reference(source,reference),
 INDEX financial_order_status(order_id,status,kind),
 CHECK (kind IN ('Payment','Refund')),
 CHECK (status IN ('Pending','Completed','Failed')),
 CHECK (amount>0),
 CHECK (currency REGEXP '^[A-Z]{3}$')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE order_financial_reconciliations (
 order_id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 history_complete BOOLEAN NOT NULL DEFAULT FALSE,
 source VARCHAR(30) CHARACTER SET ascii NOT NULL,
 evidence_reference VARCHAR(250) NOT NULL,
 verified_by CHAR(36) CHARACTER SET ascii NULL,
 created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
 FOREIGN KEY(order_id) REFERENCES account_orders(id) ON DELETE RESTRICT,
 FOREIGN KEY(verified_by) REFERENCES admin(id) ON DELETE RESTRICT,
 CHECK (history_complete IN (0,1))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE order_financial_audit (
 id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 order_id CHAR(36) CHARACTER SET ascii NOT NULL,
 record_id CHAR(36) CHARACTER SET ascii NULL,
 actor_id CHAR(36) CHARACTER SET ascii NOT NULL,
 action VARCHAR(30) NOT NULL,
 previous_data JSON NULL,
 recorded_data JSON NOT NULL,
 created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY(order_id) REFERENCES account_orders(id) ON DELETE RESTRICT,
 FOREIGN KEY(record_id) REFERENCES order_financial_records(id) ON DELETE RESTRICT,
 FOREIGN KEY(actor_id) REFERENCES admin(id) ON DELETE RESTRICT,
 INDEX financial_audit_order(order_id,created_at,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
