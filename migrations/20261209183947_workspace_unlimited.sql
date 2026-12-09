ALTER TABLE `workspace` ADD `unlimited` integer DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE `workspace` SET `unlimited` = true WHERE `slug` = 'chatfeatured';
