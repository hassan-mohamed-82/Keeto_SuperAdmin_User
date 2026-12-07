-- Migration: add_modules_to_branches
-- branches.modules = JSON array of the service modules the branch offers:
--   any of "delivery", "takeaway", "dine_in". Default (and NULL) = all modules.
-- Shared table: this same file exists in Keeto_SuperAdmin_User and Keeto_Restaurant_User. Run it ONCE.

ALTER TABLE `branches` ADD COLUMN `modules` JSON NULL;

UPDATE `branches` SET `modules` = JSON_ARRAY('delivery', 'takeaway', 'dine_in') WHERE `modules` IS NULL;
