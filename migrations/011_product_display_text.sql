ALTER TABLE products
 ADD COLUMN preparation_label VARCHAR(80) NOT NULL DEFAULT 'Preparation Time',
 ADD COLUMN shipping_text VARCHAR(200) NULL;
