-- Keep customer segment independent from the trusted registration source.
-- Existing website and admin-created records receive their source-based default;
-- legacy rows without a verified source remain NULL and display as Unverified.
ALTER TABLE users
  ADD COLUMN customer_type VARCHAR(3) NULL AFTER registration_source,
  ADD CONSTRAINT customer_type_valid
    CHECK (customer_type IS NULL OR customer_type IN ('B2B', 'B2C'));

UPDATE users
SET customer_type = CASE registration_source
  WHEN 'Website' THEN 'B2C'
  WHEN 'Admin' THEN 'B2B'
  ELSE NULL
END;
