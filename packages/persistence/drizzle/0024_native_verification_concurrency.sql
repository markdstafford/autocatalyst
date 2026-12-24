ALTER TABLE `projects` ADD `native_verification_concurrency` integer DEFAULT 1 NOT NULL
  CONSTRAINT `projects_native_verification_concurrency`
  CHECK (typeof(`native_verification_concurrency`) = 'integer' AND `native_verification_concurrency` BETWEEN 1 AND 20);
