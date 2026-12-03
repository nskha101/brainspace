ALTER TABLE `bot` ADD `slack_watch` text;--> statement-breakpoint
ALTER TABLE `bot` ADD `slack_watch_team_id` text;--> statement-breakpoint
CREATE INDEX `bot_slack_watch` ON `bot` (`slack_watch_team_id`);