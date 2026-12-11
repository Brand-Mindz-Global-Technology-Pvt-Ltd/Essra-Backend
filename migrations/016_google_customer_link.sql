-- Separate pending Google activation from password signup; no fake credentials.
CREATE TABLE google_customer_verifications (
  id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
  customer_id CHAR(36) CHARACTER SET ascii NOT NULL UNIQUE,
  google_sub VARCHAR(255) CHARACTER SET ascii NOT NULL,
  email VARCHAR(254) NOT NULL,
  phone_e164 VARCHAR(16) CHARACTER SET ascii NOT NULL,
  customer_revision INT UNSIGNED NOT NULL,
  otp_hash CHAR(64) CHARACTER SET ascii NOT NULL,
  attempts SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  expires_at DATETIME NOT NULL,
  last_sent_at DATETIME NOT NULL,
  send_window_start DATETIME NOT NULL,
  send_count SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  mail_status VARCHAR(8) NOT NULL DEFAULT 'pending',
  FOREIGN KEY(customer_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX google_customer_verification_expiry(expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
