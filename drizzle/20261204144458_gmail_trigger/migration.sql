CREATE TABLE `gmail_mailbox` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`credential_key` text NOT NULL,
	`email` text NOT NULL,
	`history_id` text,
	`topic` text,
	`label_ids` text,
	`watch_expires_at` integer,
	`watched_at` integer,
	`next_check_at` integer NOT NULL,
	`lease_until` integer,
	`again` integer DEFAULT false NOT NULL,
	`last_check_at` integer,
	`last_push_at` integer,
	`error` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_gmail_mailbox_workspace_id_workspace_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_gmail_mailbox_connection_id_connection_id_fk` FOREIGN KEY (`connection_id`) REFERENCES `connection`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE `connection` ADD `push_topic` text;--> statement-breakpoint
ALTER TABLE `flow_trigger` ADD `gmail` text;--> statement-breakpoint
CREATE UNIQUE INDEX `gmail_mailbox_conn_key` ON `gmail_mailbox` (`connection_id`,`credential_key`);--> statement-breakpoint
CREATE INDEX `gmail_mailbox_email` ON `gmail_mailbox` (`email`);--> statement-breakpoint
CREATE INDEX `gmail_mailbox_due` ON `gmail_mailbox` (`next_check_at`);