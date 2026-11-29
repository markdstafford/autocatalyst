ALTER TABLE run_workspace_metadata ADD COLUMN provisioned_base_sha text;
--> statement-breakpoint
ALTER TABLE run_steps ADD COLUMN docs_activity_json text;
--> statement-breakpoint
CREATE TABLE doc_diff_proposals (
  id text PRIMARY KEY NOT NULL,
  tenant text NOT NULL,
  run_id text NOT NULL REFERENCES runs(id),
  producer_step_id text NOT NULL REFERENCES run_steps(id),
  approval_step_id text NOT NULL REFERENCES run_steps(id),
  created_at text NOT NULL,
  branch text NOT NULL,
  implementation_sha text NOT NULL,
  review_base_sha text NOT NULL,
  manifest_json text NOT NULL,
  diff text NOT NULL,
  digest text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX doc_diff_proposals_producer_idx ON doc_diff_proposals(producer_step_id);
--> statement-breakpoint
CREATE INDEX doc_diff_proposals_run_idx ON doc_diff_proposals(tenant, run_id);
--> statement-breakpoint
CREATE TABLE docs_git_operations (
  id text PRIMARY KEY NOT NULL,
  tenant text NOT NULL,
  run_id text NOT NULL REFERENCES runs(id),
  step_id text NOT NULL REFERENCES run_steps(id),
  approval_step_id text NOT NULL REFERENCES run_steps(id),
  kind text NOT NULL CHECK (kind IN ('agent_apply', 'human_apply')),
  state text NOT NULL CHECK (state IN ('prepared', 'completed', 'failed')),
  branch text NOT NULL,
  parent_sha text NOT NULL,
  candidate_sha text NOT NULL,
  tree_sha text NOT NULL,
  input_json text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX docs_git_operations_active_idx ON docs_git_operations(tenant, run_id) WHERE state = 'prepared';
--> statement-breakpoint
CREATE UNIQUE INDEX docs_git_operations_completed_idx ON docs_git_operations(step_id, kind) WHERE state = 'completed';
