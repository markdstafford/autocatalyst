ALTER TABLE projects ADD early_draft_pull_request_json text;
--> statement-breakpoint
ALTER TABLE runs ADD early_draft_pull_request_json text;
--> statement-breakpoint
ALTER TABLE pull_requests ADD draft_json text;
--> statement-breakpoint
ALTER TABLE pull_requests ADD publication_stage text;
