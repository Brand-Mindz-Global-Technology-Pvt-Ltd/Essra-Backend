ALTER TABLE products
 ADD COLUMN gallery JSON NULL,
 ADD COLUMN family VARCHAR(100) CHARACTER SET ascii NULL,
 ADD COLUMN preparation_minutes SMALLINT UNSIGNED NULL,
 ADD COLUMN recipe_label VARCHAR(80) NULL,
 ADD COLUMN price_note VARCHAR(100) NULL,
 ADD COLUMN delivery_text VARCHAR(200) NULL,
 ADD UNIQUE KEY product_family_weight (family,weight);
