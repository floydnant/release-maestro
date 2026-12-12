ALTER TABLE `feed_fans` ADD `reported_at` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- The latest purchase a fan was reported with is the newest notification known to have named them.
UPDATE `feed_fans` SET `reported_at` = coalesce((SELECT max(`first_reported_at`) FROM `feed_purchases` WHERE `feed_purchases`.`fan_id` = `feed_fans`.`id`), 0);
