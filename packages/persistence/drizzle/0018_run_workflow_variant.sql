ALTER TABLE `runs` ADD COLUMN `workflow_variant` text NOT NULL DEFAULT 'legacy' CHECK (`workflow_variant` IN ('legacy', 'docs_v1'));
