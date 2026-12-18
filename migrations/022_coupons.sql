CREATE TABLE coupons (
 id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 code VARCHAR(32) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL UNIQUE,
 name VARCHAR(120) NOT NULL,
 discount_type ENUM('Percentage','Fixed') NOT NULL,
 discount_value DECIMAL(12,2) NOT NULL,
 scope ENUM('All','Selected') NOT NULL DEFAULT 'All',
 minimum_spend DECIMAL(12,2) NOT NULL DEFAULT 0,
 maximum_discount DECIMAL(12,2) NULL,
 starts_at DATETIME NULL,
 expires_at DATETIME NULL,
 usage_limit INT UNSIGNED NULL,
 per_customer_limit INT UNSIGNED NULL,
 redeemed_count INT UNSIGNED NOT NULL DEFAULT 0,
 active BOOLEAN NOT NULL DEFAULT TRUE,
 revision INT UNSIGNED NOT NULL DEFAULT 0,
 created_by CHAR(36) CHARACTER SET ascii NOT NULL,
 updated_by CHAR(36) CHARACTER SET ascii NOT NULL,
 created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
 FOREIGN KEY (created_by) REFERENCES admin(id),
 FOREIGN KEY (updated_by) REFERENCES admin(id),
 CHECK(discount_value>0 AND (discount_type<>'Percentage' OR discount_value<=100)),
 CHECK(minimum_spend>=0 AND (maximum_discount IS NULL OR maximum_discount>0)),
 CHECK(starts_at IS NULL OR expires_at IS NULL OR expires_at>starts_at),
 CHECK(usage_limit IS NULL OR usage_limit>0),
 CHECK(per_customer_limit IS NULL OR per_customer_limit>0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE coupon_products (
 coupon_id CHAR(36) CHARACTER SET ascii NOT NULL,
 product_id VARCHAR(100) CHARACTER SET ascii NOT NULL,
 PRIMARY KEY(coupon_id,product_id),
 FOREIGN KEY(coupon_id) REFERENCES coupons(id) ON DELETE CASCADE,
 FOREIGN KEY(product_id) REFERENCES products(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
ALTER TABLE account_orders ADD COLUMN coupon_code VARCHAR(32) CHARACTER SET ascii NULL;
CREATE TABLE coupon_redemptions (
 order_id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 coupon_id CHAR(36) CHARACTER SET ascii NOT NULL,
 user_id CHAR(36) CHARACTER SET ascii NOT NULL,
 discount_amount DECIMAL(12,2) NOT NULL,
 created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY(order_id) REFERENCES account_orders(id) ON DELETE CASCADE,
 FOREIGN KEY(coupon_id) REFERENCES coupons(id),
 FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
 INDEX coupon_redemptions_customer(coupon_id,user_id),
 CHECK(discount_amount>0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
