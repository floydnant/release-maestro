ALTER TABLE `songs` ADD `fingerprint_seen_at` integer;--> statement-breakpoint
ALTER TABLE `songs` ADD `replaced_at` integer;--> statement-breakpoint
ALTER TABLE `songs` ADD `last_unverified_at` integer;--> statement-breakpoint
ALTER TABLE `songs` ADD `tag_external_refs` text;--> statement-breakpoint
CREATE INDEX `songs_move_origin_idx` ON `songs` (`move_origin_id`);
--> statement-breakpoint
-- Early builds of 0011 dropped this index. Single-disc queries still use it.
CREATE INDEX IF NOT EXISTS `songs_album_id_track_number_idx` ON `songs` (`album_id`,`track_number`,`id`);
