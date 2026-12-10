CREATE TABLE `signup_request` (
	`id` text PRIMARY KEY,
	`email` text NOT NULL UNIQUE,
	`name` text,
	`via` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`slack_channel` text,
	`slack_ts` text,
	`decided_by` text,
	`decided_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL
);
