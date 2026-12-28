CREATE TABLE `push_device_bindings` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`provider` text DEFAULT 'onesignal' NOT NULL,
	`provider_subscription_id` text NOT NULL,
	`platform` text,
	`user_agent` text,
	`label` text,
	`permission_state` text DEFAULT 'granted' NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`last_seen_at` integer,
	`revoked_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT `ck_push_device_binding_permission_state` CHECK(permission_state in ('granted')),
	CONSTRAINT `ck_push_device_binding_platform` CHECK(platform is null or platform in ('ios_web', 'android_web', 'desktop_web'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ux_push_device_binding_provider` ON `push_device_bindings` (`provider`,`provider_subscription_id`);
--> statement-breakpoint
CREATE INDEX `ix_push_device_bindings_user` ON `push_device_bindings` (`user_id`,`is_active`);
