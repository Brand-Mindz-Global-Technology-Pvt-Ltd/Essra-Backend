-- The migration runner verifies every legacy mobile and fills normalized metadata
-- from explicit country evidence before adding the concurrent-write constraint.
ALTER TABLE users
  ADD UNIQUE INDEX customer_mobile_unique(phone_e164),
  ADD CONSTRAINT customer_mobile_normalized CHECK(phone IS NULL OR phone_e164 IS NOT NULL);
