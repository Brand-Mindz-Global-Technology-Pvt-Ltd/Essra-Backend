-- Permanent human-readable customer references; UUID primary/foreign keys stay intact.
-- Existing users receive unique numbers; every future creation path allocates automatically.
ALTER TABLE users
 ADD COLUMN customer_number BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
 ADD UNIQUE KEY users_customer_number (customer_number);
