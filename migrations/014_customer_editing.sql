-- No legacy address type/default/source inference; no credentials are invented.
ALTER TABLE users
  MODIFY COLUMN email VARCHAR(254) NULL,
  MODIFY COLUMN username VARCHAR(40) NULL,
  ADD COLUMN phone_e164 VARCHAR(16) CHARACTER SET ascii NULL,
  ADD COLUMN phone_country CHAR(2) CHARACTER SET ascii NULL,
  ADD COLUMN alternate_phone VARCHAR(16) CHARACTER SET ascii NULL,
  ADD COLUMN customer_revision INT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN internal_notes TEXT NULL,
  ADD COLUMN created_by CHAR(36) CHARACTER SET ascii NULL,
  ADD COLUMN updated_by CHAR(36) CHARACTER SET ascii NULL,
  ADD COLUMN notes_updated_by CHAR(36) CHARACTER SET ascii NULL,
  ADD COLUMN notes_updated_at DATETIME NULL,
  ADD CONSTRAINT customer_creator FOREIGN KEY(created_by) REFERENCES admin(id) ON DELETE SET NULL,
  ADD CONSTRAINT customer_editor FOREIGN KEY(updated_by) REFERENCES admin(id) ON DELETE SET NULL,
  ADD CONSTRAINT customer_notes_editor FOREIGN KEY(notes_updated_by) REFERENCES admin(id) ON DELETE SET NULL;

ALTER TABLE user_addresses
  ADD COLUMN address_type VARCHAR(8) NULL,
  ADD COLUMN landmark VARCHAR(150) NOT NULL DEFAULT '',
  ADD COLUMN updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  ADD CONSTRAINT address_purpose CHECK(address_type IS NULL OR address_type IN ('Billing','Shipping')),
  ADD COLUMN default_type_key VARCHAR(8) GENERATED ALWAYS AS
    (CASE WHEN is_default=TRUE AND address_type IS NOT NULL THEN address_type ELSE NULL END) STORED,
  ADD UNIQUE INDEX one_default_address_per_type(user_id,default_type_key);

ALTER TABLE signup_verifications
  ADD COLUMN link_user_id CHAR(36) CHARACTER SET ascii NULL,
  ADD CONSTRAINT signup_link_customer FOREIGN KEY(link_user_id) REFERENCES users(id) ON DELETE RESTRICT;
