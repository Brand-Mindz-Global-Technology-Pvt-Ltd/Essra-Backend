-- Customer reviews are private until explicitly approved by an administrator.
CREATE TABLE product_reviews (
 id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 product_id VARCHAR(100) CHARACTER SET ascii NOT NULL,
 user_id CHAR(36) CHARACTER SET ascii NOT NULL,
 author_name VARCHAR(100) NOT NULL,
 rating TINYINT UNSIGNED NOT NULL,
 comment TEXT NOT NULL,
 verified_buyer BOOLEAN NOT NULL DEFAULT FALSE,
 status VARCHAR(12) NOT NULL DEFAULT 'Pending',
 revision INT UNSIGNED NOT NULL DEFAULT 1,
 moderated_by CHAR(36) CHARACTER SET ascii NULL,
 moderated_at DATETIME NULL,
 created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY(product_id) REFERENCES products(id) ON DELETE CASCADE,
 FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE RESTRICT,
 FOREIGN KEY(moderated_by) REFERENCES admin(id) ON DELETE RESTRICT,
 UNIQUE KEY review_customer_product(product_id,user_id),
 INDEX review_public(product_id,status,created_at,id),
 INDEX review_ratings(product_id,status,rating,verified_buyer),
 CONSTRAINT review_comment_length CHECK(CHAR_LENGTH(comment) BETWEEN 10 AND 2000),
 CONSTRAINT review_rating_range CHECK(rating BETWEEN 1 AND 5),
 CONSTRAINT review_status_values CHECK(status IN ('Pending','Approved','Rejected'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE product_review_events (
 id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 review_id CHAR(36) CHARACTER SET ascii NOT NULL,
 admin_id CHAR(36) CHARACTER SET ascii NOT NULL,
 previous_status VARCHAR(12) NOT NULL,
 next_status VARCHAR(12) NOT NULL,
 created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY(review_id) REFERENCES product_reviews(id) ON DELETE CASCADE,
 FOREIGN KEY(admin_id) REFERENCES admin(id) ON DELETE RESTRICT,
 INDEX review_events(review_id,created_at,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
