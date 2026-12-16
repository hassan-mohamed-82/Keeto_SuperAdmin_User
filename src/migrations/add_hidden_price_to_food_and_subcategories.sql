-- Migration: add_hidden_price_to_food_and_subcategories
-- hidden_price (API key: hiddenprice) = switch on products and subcategories. Default false, also for existing rows.
-- Shared tables: this same file exists in Keeto_SuperAdmin_User and Keeto_Restaurant_User. Run it ONCE,
-- BEFORE deploying the code of either project.

ALTER TABLE `food` ADD COLUMN `hidden_price` boolean NOT NULL DEFAULT false;

ALTER TABLE `subcategories` ADD COLUMN `hidden_price` boolean NOT NULL DEFAULT false;
