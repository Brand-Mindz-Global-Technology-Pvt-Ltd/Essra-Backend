-- Store an order's separate billing address when it differs from shipping.
-- NULL means the billing address is the same as the order's shipping address.
ALTER TABLE account_orders
  ADD COLUMN billing_address JSON NULL AFTER shipping_address;
