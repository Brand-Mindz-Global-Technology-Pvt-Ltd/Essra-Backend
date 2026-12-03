ALTER TABLE account_orders
  ADD COLUMN subtotal DECIMAL(12,2) UNSIGNED NULL,
  ADD COLUMN shipping_amount DECIMAL(12,2) UNSIGNED NULL,
  ADD COLUMN tax_amount DECIMAL(12,2) UNSIGNED NULL,
  ADD COLUMN discount_amount DECIMAL(12,2) UNSIGNED NULL,
  ADD COLUMN payment_status VARCHAR(30) NULL,
  ADD COLUMN payment_method VARCHAR(50) NULL,
  ADD COLUMN shipping_address JSON NULL,
  ADD COLUMN tracking_number VARCHAR(100) NULL,
  ADD COLUMN shipped_at DATETIME NULL,
  ADD COLUMN delivered_at DATETIME NULL,
  ADD COLUMN updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP;

CREATE TABLE account_order_items (
  id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
  order_id CHAR(36) CHARACTER SET ascii NOT NULL,
  product_id VARCHAR(100) NULL,
  product_name VARCHAR(200) NOT NULL,
  sku VARCHAR(100) NULL,
  quantity SMALLINT UNSIGNED NOT NULL,
  unit_price DECIMAL(12,2) UNSIGNED NOT NULL,
  line_total DECIMAL(14,2) GENERATED ALWAYS AS (quantity * unit_price) STORED,
  FOREIGN KEY (order_id) REFERENCES account_orders(id) ON DELETE CASCADE,
  CONSTRAINT order_item_quantity CHECK (quantity BETWEEN 1 AND 99),
  INDEX order_items_order (order_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
