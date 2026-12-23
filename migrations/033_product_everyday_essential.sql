ALTER TABLE products
  ADD COLUMN everyday_essential BOOLEAN NOT NULL DEFAULT FALSE AFTER new_arrival,
  ADD INDEX product_everyday_essential(active,everyday_essential,sort_order,id);
