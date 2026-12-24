-- Add a stable, short customer-facing reference without changing the UUID
-- primary key, existing order_number values, or previously issued invoices.
-- AUTO_INCREMENT assigns values to existing rows and future orders.
ALTER TABLE account_orders
  ADD COLUMN public_order_number BIGINT UNSIGNED NOT NULL AUTO_INCREMENT UNIQUE AFTER order_number;
