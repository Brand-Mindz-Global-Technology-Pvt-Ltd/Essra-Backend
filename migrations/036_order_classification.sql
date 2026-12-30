-- Add order reporting dimensions and normalize channels to the business labels.
-- MariaDB commits each DDL statement independently. IF EXISTS also makes the
-- first statement safe to retry after a later statement in this migration fails.
DROP TRIGGER IF EXISTS account_orders_channel_immutable;
ALTER TABLE account_orders DROP CONSTRAINT account_orders_channel_valid;

ALTER TABLE users
  ADD COLUMN customer_group VARCHAR(80) NULL AFTER customer_type;

ALTER TABLE account_orders
  ADD COLUMN order_type VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'ORDER' AFTER order_channel,
  ADD COLUMN sales_org VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'CHEN' AFTER order_type,
  ADD COLUMN customer_group VARCHAR(80) NULL AFTER sales_org,
  ADD COLUMN customer_type VARCHAR(3) CHARACTER SET ascii COLLATE ascii_bin NULL AFTER customer_group,
  ADD CONSTRAINT account_orders_type_valid CHECK (order_type IN ('ORDER','RETURN','REPLACE','CREDIT','DEBIT')),
  ADD CONSTRAINT account_orders_customer_type_valid CHECK (customer_type IS NULL OR customer_type IN ('B2B','B2C')),
  ADD CONSTRAINT account_orders_sales_org_valid CHECK (sales_org REGEXP '^[A-Z0-9_-]{2,20}$');

UPDATE account_orders SET order_channel='Manual' WHERE order_channel='Offline';
UPDATE account_orders SET order_channel='Others' WHERE order_channel='Unverified';

UPDATE account_orders o
JOIN users u ON u.id=o.user_id
SET o.customer_group=u.customer_group,
    o.customer_type=u.customer_type;

ALTER TABLE account_orders
  MODIFY order_channel VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'Others',
  ADD CONSTRAINT account_orders_channel_valid CHECK (order_channel IN ('Online','Manual','Others')),
  ADD INDEX account_orders_type_date (order_type,created_at,id),
  ADD INDEX account_orders_sales_org_date (sales_org,created_at,id),
  ADD INDEX account_orders_group_date (customer_group,created_at,id),
  ADD INDEX account_orders_customer_type_date (customer_type,created_at,id);

CREATE TRIGGER account_orders_channel_immutable BEFORE UPDATE ON account_orders
FOR EACH ROW
BEGIN
  IF NEW.order_channel <> OLD.order_channel THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Order channel cannot be changed';
  END IF;
END;
