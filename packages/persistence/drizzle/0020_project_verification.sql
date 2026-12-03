ALTER TABLE `projects` ADD COLUMN `verification_json` text;
--> statement-breakpoint
ALTER TABLE `projects` ADD COLUMN `allow_unsandboxed_host_verification` integer DEFAULT 0 NOT NULL;
