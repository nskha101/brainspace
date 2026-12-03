ALTER TABLE `flow_trigger` ADD `one_at_a_time` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `flow_trigger` ADD `held` text;