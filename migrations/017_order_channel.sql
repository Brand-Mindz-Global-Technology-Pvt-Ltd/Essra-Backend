-- Historical origin is not proven by payment method, customer source or number.
ALTER TABLE account_orders
  ADD COLUMN order_channel VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'Unverified',
  ADD CONSTRAINT account_orders_channel_valid CHECK (order_channel IN ('Online','Offline','Unverified')),
  ADD INDEX account_orders_channel_date (order_channel,created_at,id),
  ADD INDEX account_orders_customer_channel (user_id,order_channel);

-- The creation workflow is permanent, including changes to payment/status later.
CREATE TRIGGER account_orders_channel_immutable BEFORE UPDATE ON account_orders
FOR EACH ROW
BEGIN
  IF NEW.order_channel <> OLD.order_channel THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Order channel cannot be changed';
  END IF;
END;
