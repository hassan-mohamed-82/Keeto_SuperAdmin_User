-- Last location the user used in the food aggregator (POST /restaurant-groups/by-location).
-- Both columns are NULL until the user calls that endpoint for the first time.
ALTER TABLE `users`
    ADD COLUMN `lat` VARCHAR(255) NULL DEFAULT NULL,
    ADD COLUMN `lng` VARCHAR(255) NULL DEFAULT NULL;
