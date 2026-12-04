ALTER TABLE signup_verifications
  ADD COLUMN mail_status VARCHAR(16) NOT NULL DEFAULT 'pending',
  ADD COLUMN mail_message_id VARCHAR(255) NULL,
  ADD COLUMN mail_accepted_at DATETIME NULL;
