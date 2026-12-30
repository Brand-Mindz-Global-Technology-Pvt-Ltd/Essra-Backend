-- Fulfillment progress is separate from payment state and commercial order type.
ALTER TABLE account_orders
  ADD COLUMN fulfillment_status VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'pending' AFTER status,
  ADD COLUMN shipping_provider VARCHAR(100) NULL AFTER tracking_number,
  ADD CONSTRAINT account_orders_fulfillment_status_valid
    CHECK (fulfillment_status IN ('pending','confirmed','processing','shipped','in_transit','delivered','cancelled','return_requested','returned')),
  ADD INDEX account_orders_fulfillment_date (fulfillment_status,created_at,id);

UPDATE account_orders
SET fulfillment_status = CASE LOWER(status)
  WHEN 'confirmed' THEN 'confirmed'
  WHEN 'processing' THEN 'processing'
  WHEN 'shipped' THEN 'shipped'
  WHEN 'in_transit' THEN 'in_transit'
  WHEN 'delivered' THEN 'delivered'
  WHEN 'cancelled' THEN 'cancelled'
  WHEN 'canceled' THEN 'cancelled'
  WHEN 'return_requested' THEN 'return_requested'
  WHEN 'returned' THEN 'returned'
  ELSE 'pending'
END;

CREATE TABLE account_order_fulfillment_events (
  id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
  order_id CHAR(36) CHARACTER SET ascii NOT NULL,
  previous_status VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NULL,
  fulfillment_status VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  tracking_number VARCHAR(100) NULL,
  shipping_provider VARCHAR(100) NULL,
  note VARCHAR(500) NULL,
  changed_by CHAR(36) CHARACTER SET ascii NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT order_fulfillment_event_status_valid
    CHECK (fulfillment_status IN ('pending','confirmed','processing','shipped','in_transit','delivered','cancelled','return_requested','returned')),
  FOREIGN KEY (order_id) REFERENCES account_orders(id) ON DELETE CASCADE,
  FOREIGN KEY (changed_by) REFERENCES admin(id) ON DELETE SET NULL,
  INDEX order_fulfillment_events_order (order_id,created_at,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO account_order_fulfillment_events
  (id,order_id,previous_status,fulfillment_status,tracking_number,created_at)
SELECT UUID(),id,NULL,fulfillment_status,tracking_number,created_at
FROM account_orders;
