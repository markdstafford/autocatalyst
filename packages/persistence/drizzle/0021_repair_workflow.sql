ALTER TABLE projects ADD COLUMN repair_check_names_json TEXT;
--> statement-breakpoint
ALTER TABLE feedback ADD COLUMN pr_review_step_id TEXT REFERENCES run_steps(id);
--> statement-breakpoint
CREATE TABLE repair_lanes (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id),
  pull_request_id TEXT REFERENCES pull_requests(id),
  origin_step_id TEXT NOT NULL REFERENCES run_steps(id),
  cause TEXT NOT NULL CHECK (cause IN ('verification_failed','merge_conflict','ci_failure','pr_conflict','human_feedback')),
  trigger_key TEXT NOT NULL UNIQUE,
  return_step TEXT NOT NULL,
  attempt_cap INTEGER NOT NULL CHECK (attempt_cap > 0),
  state TEXT NOT NULL CHECK (state IN ('queued','claimed','awaiting_human','publishing','failed','succeeded','stopped','superseded')),
  evidence_json TEXT NOT NULL,
  last_failure_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX repair_lanes_run_idx ON repair_lanes(run_id);
--> statement-breakpoint
CREATE INDEX repair_lanes_pr_idx ON repair_lanes(pull_request_id);
--> statement-breakpoint
CREATE TABLE repair_pr_observations (
  pull_request_id TEXT NOT NULL REFERENCES pull_requests(id),
  head_sha TEXT NOT NULL,
  cause TEXT NOT NULL CHECK (cause IN ('ci_failure', 'pr_conflict')),
  target_key TEXT NOT NULL,
  lane_id TEXT REFERENCES repair_lanes(id),
  origin_step_id TEXT NOT NULL REFERENCES run_steps(id),
  decision TEXT NOT NULL CHECK (decision IN ('repair_queued','repair_disabled','repair_budget_exhausted')),
  observed_at TEXT NOT NULL,
  ci_lifetime_ordinal INTEGER,
  evidence_json TEXT NOT NULL,
  PRIMARY KEY (pull_request_id, head_sha, cause, target_key),
  UNIQUE (pull_request_id, ci_lifetime_ordinal),
  CHECK ((cause = 'ci_failure' AND target_key = '') OR (cause = 'pr_conflict' AND target_key <> '')),
  CHECK ((lane_id IS NOT NULL) = (decision = 'repair_queued')),
  CHECK ((ci_lifetime_ordinal IS NOT NULL) = (cause = 'ci_failure' AND decision = 'repair_queued'))
);
--> statement-breakpoint
CREATE TABLE repair_attempts (
  lane_id TEXT NOT NULL REFERENCES repair_lanes(id),
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
  run_id TEXT NOT NULL REFERENCES runs(id),
  pull_request_id TEXT REFERENCES pull_requests(id),
  current_step_id TEXT NOT NULL REFERENCES run_steps(id),
  state TEXT NOT NULL CHECK (state IN ('queued','claimed','awaiting_human','publishing','failed','succeeded','stopped','superseded')),
  owner_epoch TEXT,
  operator_resume INTEGER NOT NULL DEFAULT 0 CHECK (operator_resume IN (0, 1)),
  workspace_hold INTEGER NOT NULL DEFAULT 0 CHECK (workspace_hold IN (0, 1)),
  candidate_sha TEXT,
  publication_json TEXT,
  outcome_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (lane_id, ordinal)
);
--> statement-breakpoint
CREATE UNIQUE INDEX repair_attempts_active_run ON repair_attempts(run_id)
WHERE state IN ('queued', 'claimed', 'awaiting_human', 'publishing');
--> statement-breakpoint
CREATE UNIQUE INDEX repair_attempts_active_pr ON repair_attempts(pull_request_id)
WHERE pull_request_id IS NOT NULL AND state IN ('queued', 'claimed', 'awaiting_human', 'publishing');
