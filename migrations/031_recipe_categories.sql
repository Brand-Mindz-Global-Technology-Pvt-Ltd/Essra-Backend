-- Normalize recipe categories so admins can manage them without editing code.
CREATE TABLE recipe_categories (
  id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
  slug VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  name VARCHAR(80) NOT NULL UNIQUE,
  sort_order SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO recipe_categories (id, slug, name, sort_order) VALUES
  ('03100000-0000-4000-8000-000000000001', 'breakfast', 'Breakfast', 10),
  ('03100000-0000-4000-8000-000000000002', 'lunch-dinner', 'Lunch & Dinner', 20),
  ('03100000-0000-4000-8000-000000000003', 'quick-meals', 'Quick Meals', 30),
  ('03100000-0000-4000-8000-000000000004', 'snacks', 'Snacks', 40),
  ('03100000-0000-4000-8000-000000000005', 'sweets', 'Sweets', 50),
  ('03100000-0000-4000-8000-000000000006', 'chutneys-sides', 'Chutneys & Sides', 60);

ALTER TABLE recipe_posts
  ADD COLUMN category_id CHAR(36) CHARACTER SET ascii NULL AFTER slug,
  ADD INDEX recipe_category_migration(category_id);

UPDATE recipe_posts p
JOIN recipe_categories c ON c.name = p.category
SET p.category_id = c.id;

ALTER TABLE recipe_posts
  MODIFY category_id CHAR(36) CHARACTER SET ascii NOT NULL,
  DROP INDEX recipe_category,
  DROP COLUMN category,
  DROP INDEX recipe_category_migration,
  ADD INDEX recipe_category(status,category_id,published_at),
  ADD CONSTRAINT recipe_posts_category_fk FOREIGN KEY (category_id)
    REFERENCES recipe_categories(id) ON DELETE RESTRICT;
