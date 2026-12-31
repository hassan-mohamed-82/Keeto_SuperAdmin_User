-- Migration: refresh tokens for app / storefront users
CREATE TABLE IF NOT EXISTS `user_refresh_tokens` (
  `id` char(36) NOT NULL DEFAULT (UUID()),
  `user_id` char(36) NOT NULL,
  `family_id` char(36) NOT NULL,
  `token_hash` char(64) NOT NULL,
  `password_fingerprint` char(64) NOT NULL,
  `restaurant_id` char(36) NULL DEFAULT NULL,
  `expires_at` datetime NOT NULL,
  `rotated_at` datetime NULL DEFAULT NULL,
  `revoked_at` datetime NULL DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `unique_user_refresh_token_hash` (`token_hash`),
  KEY `idx_user_refresh_tokens_user` (`user_id`),
  KEY `idx_user_refresh_tokens_family` (`family_id`),
  CONSTRAINT `user_refresh_tokens_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
