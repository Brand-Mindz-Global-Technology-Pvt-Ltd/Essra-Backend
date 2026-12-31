-- Normalize customer groups before making the field mandatory.
UPDATE users
SET customer_group = CASE LOWER(TRIM(COALESCE(customer_group,'')))
  WHEN 'customer' THEN 'Customer'
  WHEN 'distributor' THEN 'Distributor'
  WHEN 'retailer' THEN 'Retailer'
  WHEN 'super market' THEN 'Super Market'
  WHEN 'supermarket' THEN 'Super Market'
  WHEN 'apartment' THEN 'APARTMENT'
  WHEN 'trust' THEN 'TRUST'
  ELSE CASE WHEN customer_type='B2B' THEN 'Distributor' ELSE 'Customer' END
END;

-- Backfill only missing order snapshots; preserve any historical group already recorded.
UPDATE account_orders o
JOIN users u ON u.id=o.user_id
SET o.customer_group=u.customer_group
WHERE o.customer_group IS NULL OR TRIM(o.customer_group)='';

ALTER TABLE users
  MODIFY customer_group VARCHAR(20) NOT NULL DEFAULT 'Customer',
  ADD CONSTRAINT users_customer_group_valid CHECK(customer_group IN ('Customer','Distributor','Retailer','Super Market','APARTMENT','TRUST')),
  ADD INDEX users_customer_group_created(customer_group,created_at,id);
