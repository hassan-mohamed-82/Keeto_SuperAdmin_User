-- Migration: add_variation_option_addons
-- Links addons to variation options: the addon is offered only when that option is selected.
--   price       NULL = use the addon's main price
--   is_required true = the customer must select the addon when the option is selected
-- Shared tables: this same file exists in Keeto_SuperAdmin_User and Keeto_Restaurant_User. Run it ONCE,
-- BEFORE deploying the code of either project.

CREATE TABLE `variation_option_addons` (
  `variation_option_id` char(36) NOT NULL,
  `addon_id` char(36) NOT NULL,
  `price` decimal(10,2) NULL,
  `is_required` boolean NOT NULL DEFAULT false,
  `created_at` timestamp NOT NULL DEFAULT (now()),
  `updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `variation_option_addons_pk` PRIMARY KEY (`variation_option_id`, `addon_id`),
  KEY `voa_addon_idx` (`addon_id`),
  CONSTRAINT `voa_option_fk` FOREIGN KEY (`variation_option_id`) REFERENCES `variation_options` (`id`) ON DELETE CASCADE,
  CONSTRAINT `voa_addon_fk` FOREIGN KEY (`addon_id`) REFERENCES `addons` (`id`) ON DELETE CASCADE
);
