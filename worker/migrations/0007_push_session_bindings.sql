ALTER TABLE `push_device_bindings` ADD COLUMN `session_id` text;
--> statement-breakpoint
ALTER TABLE `push_device_bindings` ADD COLUMN `installation_key_hash` text;
--> statement-breakpoint
CREATE INDEX `ix_push_device_bindings_session` ON `push_device_bindings` (`session_id`, `is_active`);
--> statement-breakpoint
CREATE TABLE `push_session_states` (
	`session_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`generation` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT `ck_push_session_state_generation` CHECK(`generation` >= 0)
);
--> statement-breakpoint
CREATE INDEX `ix_push_session_states_user` ON `push_session_states` (`user_id`);
