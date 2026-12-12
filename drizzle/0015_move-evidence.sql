ALTER TABLE `songs` ADD `last_unverified_at` integer;--> statement-breakpoint
ALTER TABLE `songs` ADD `tag_external_refs` text;--> statement-breakpoint
CREATE INDEX `songs_move_origin_idx` ON `songs` (`move_origin_id`);