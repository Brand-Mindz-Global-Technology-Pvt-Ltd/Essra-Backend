CREATE TABLE user_saved_recipes (
  user_id CHAR(36) CHARACTER SET ascii NOT NULL,
  recipe_id CHAR(36) CHARACTER SET ascii NOT NULL,
  saved_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, recipe_id),
  INDEX user_saved_recipes_by_date (user_id, saved_at, recipe_id),
  CONSTRAINT user_saved_recipes_user_fk
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT user_saved_recipes_recipe_fk
    FOREIGN KEY (recipe_id) REFERENCES recipe_posts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
