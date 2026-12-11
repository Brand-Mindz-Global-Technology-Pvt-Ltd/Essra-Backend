-- Additive Section 2 state. Existing consent, mobiles and orders are not inferred.
ALTER TABLE signup_verifications ADD COLUMN consent_at DATETIME NULL, ADD COLUMN consent_version VARCHAR(40) NULL;
CREATE TABLE customer_consents (
 id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 user_id CHAR(36) CHARACTER SET ascii NOT NULL,
 policy_version VARCHAR(40) NOT NULL,
 accepted_at DATETIME NOT NULL,
 method VARCHAR(20) NOT NULL,
 FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE RESTRICT,
 INDEX consent_customer(user_id,accepted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE mobile_change_challenges (
 id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 user_id CHAR(36) CHARACTER SET ascii NOT NULL UNIQUE,
 session_hash CHAR(64) CHARACTER SET ascii NOT NULL,
 old_phone VARCHAR(30) NULL,
 new_phone VARCHAR(16) CHARACTER SET ascii NOT NULL,
 phone_country CHAR(2) CHARACTER SET ascii NULL,
 otp_hash CHAR(64) CHARACTER SET ascii NOT NULL,
 expires_at DATETIME NOT NULL,
 last_sent_at DATETIME NOT NULL,
 send_window_start DATETIME NOT NULL,
 send_count INT UNSIGNED NOT NULL DEFAULT 1,
 attempts INT UNSIGNED NOT NULL DEFAULT 0,
 delivered BOOLEAN NOT NULL DEFAULT FALSE,
 consumed BOOLEAN NOT NULL DEFAULT FALSE,
 FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
 INDEX mobile_expiry(expires_at),
 CHECK(send_count<=5), CHECK(attempts<=5)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE customer_product_issues (
 id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 user_id CHAR(36) CHARACTER SET ascii NOT NULL,
 order_id CHAR(36) CHARACTER SET ascii NOT NULL,
 item_id CHAR(36) CHARACTER SET ascii NOT NULL,
 request_id CHAR(36) CHARACTER SET ascii NOT NULL,
 issue_type VARCHAR(30) NOT NULL,
 description TEXT NOT NULL,
 created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE KEY issue_request(user_id,request_id),
 INDEX issue_customer(user_id,created_at),
 FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE RESTRICT,
 FOREIGN KEY(order_id) REFERENCES account_orders(id) ON DELETE RESTRICT,
 FOREIGN KEY(item_id) REFERENCES account_order_items(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
