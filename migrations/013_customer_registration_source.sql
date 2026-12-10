-- Additive only: legacy origins are unknown until independently verified.
-- No default or backfill: neither payment method nor current activity proves origin.
ALTER TABLE users
  ADD COLUMN registration_source VARCHAR(16) NULL,
  ADD CONSTRAINT customer_registration_source CHECK
    (registration_source IS NULL OR registration_source IN ('Website','Admin')),
  ADD INDEX customers_source_status_date (registration_source,active,created_at,id),
  ADD INDEX customers_status_date (active,created_at,id);
