ALTER TABLE `flow_run` ADD `ai_input_tokens` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `flow_run` ADD `ai_output_tokens` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `flow_run` ADD `ai_cost` real;