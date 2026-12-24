import { describe, expect, it } from 'vitest';

import { applyRunDirective, createPinnedRunWorkflowResolver, startRunLifecycle } from '@autocatalyst/core';

import {
  asInternalSqliteDatabase,
  createDrizzleDomainRepositories,
  createSqliteDatabase,
  migrateSqliteDatabase,
  withTempDatabasePath
} from '../index.js';

const owner = { id: 'user_1', kind: 'human' as const, tenantId: 'tenant_1', displayName: 'Ada' };

async function createTopicFixture(repos: ReturnType<typeof createDrizzleDomainRepositories>) {
  const project = await repos.projects.create({
    owner, tenant: 'tenant_1', displayName: 'P', repoUrl: 'https://example.test',
    hostRepository: { provider: 'github', owner: 'test', name: 'repo' },
    workspaceRootOverride: null, issueTrackerSetting: null, codeHostSetting: null, credentialRefs: []
  });
  const conv = await repos.conversations.create({
    projectId: project.id, owner, tenant: 'tenant_1', identity: 'conv-c', activeTopicId: null
  });
  return repos.topics.create({
    conversationId: conv.id, owner, tenant: 'tenant_1', title: 'T', kind: 'main'
  });
}

describe('feature run lifecycle integration', () => {
  it('upgrades legacy runs at every PR occurrence without asking for a Docs binding', async () => {
    await withTempDatabasePath(async path => {
      const db = createSqliteDatabase({ path });
      try {
        await migrateSqliteDatabase(db);
        const repos = createDrizzleDomainRepositories(db);
        const original = await Promise.all(['pr.finalize', 'pr.open', 'pr.human_review'].map(async step => {
          const topic = await createTopicFixture(repos);
          return repos.runs.recordRunLifecycleStart({
            run: { topicId: topic.id, owner, tenant: owner.tenantId, workKind: 'feature', currentStep: step, terminal: false },
            runStep: { phase: 'pr', step, role: 'none', startedAt: '2026-01-01T00:00:00.000Z', endedAt: null, durationMs: null }
          });
        }));
        // Model the database just before 0018. Dropping the repair tables in
        // dependency order also drops their indexes.
        const sqlite = asInternalSqliteDatabase(db).client;
        sqlite.exec('ALTER TABLE runs DROP COLUMN workflow_variant');
        sqlite.exec('ALTER TABLE projects DROP COLUMN agent_sandbox_json');
        sqlite.exec('ALTER TABLE projects DROP COLUMN verification_json');
        sqlite.exec('ALTER TABLE projects DROP COLUMN allow_unsandboxed_host_verification');
        sqlite.exec('DROP TABLE repair_pr_observations; DROP TABLE repair_attempts; DROP TABLE repair_lanes');
        sqlite.exec('ALTER TABLE feedback DROP COLUMN pr_review_step_id');
        sqlite.exec('ALTER TABLE projects DROP COLUMN repair_check_names_json');
        sqlite.exec('ALTER TABLE sessions DROP COLUMN issue_comment_context_json');
        sqlite.exec('ALTER TABLE projects DROP COLUMN early_draft_pull_request_json');
        sqlite.exec('ALTER TABLE runs DROP COLUMN early_draft_pull_request_json');
        sqlite.exec('ALTER TABLE pull_requests DROP COLUMN draft_json');
        sqlite.exec('ALTER TABLE pull_requests DROP COLUMN publication_stage');
        sqlite.exec('ALTER TABLE projects DROP COLUMN native_verification_concurrency');
        const workflowVariantMigrationTime = 1796007600000; // _journal.json: 0018_run_workflow_variant
        sqlite.prepare('DELETE FROM __drizzle_migrations WHERE created_at >= ?').run(workflowVariantMigrationTime);
        await migrateSqliteDatabase(db);
        const resolver = createPinnedRunWorkflowResolver(repos.runs, true);
        for (const { run, runStep } of original) {
          expect(await repos.runs.findWorkflowVariant?.(run.id)).toBe('legacy');
          expect(await repos.runSteps.listByRun(run.id)).toEqual([runStep]);
          const steps = ['pr.finalize', 'pr.open', 'pr.human_review', 'done'];
          for (const next of steps.slice(steps.indexOf(run.currentStep) + 1)) {
            const moved = await applyRunDirective({ runs: repos.runs, workflowResolver: resolver, runId: run.id, directive: 'advance' });
            expect(moved.run.currentStep).toBe(next);
            expect(moved.workflow.steps).not.toContain('docs.update');
          }
        }
        expect(() => sqlite.prepare("UPDATE runs SET workflow_variant = 'invalid'").run()).toThrow(/CHECK/u);
      } finally { db.close(); }
    });
  });

  it.each(['feature', 'enhancement', 'bug', 'chore', 'question', 'file_issue'])(
    'persists the enrollment for an existing-topic %s start and ignores rollout changes', async workKind => {
      await withTempDatabasePath(async path => {
        const db = createSqliteDatabase({ path });
        try {
          await migrateSqliteDatabase(db);
          const repos = createDrizzleDomainRepositories(db);
          const topic = await createTopicFixture(repos);
          const started = await startRunLifecycle({
            runs: repos.runs, workflowResolver: createPinnedRunWorkflowResolver(repos.runs, true),
            run: { topicId: topic.id, owner, tenant: owner.tenantId, workKind }
          });
          const eligible = workKind !== 'question' && workKind !== 'file_issue';
          expect(await repos.runs.findWorkflowVariant?.(started.run.id)).toBe(eligible ? 'docs_v1' : 'legacy');
          const workflow = await createPinnedRunWorkflowResolver(repos.runs, false)({ kind: 'existing_run', run: started.run });
          expect(workflow?.id).toBe(workKind);
          expect(workflow?.steps.includes('docs.update')).toBe(eligible);
          if (eligible) {
            expect(workflow?.transitions['implementation.human_review']).toMatchObject({ advance: 'docs.update', revise: 'implementation.integrate_before_build' });
            expect(workflow?.transitions['docs.human_review']).toEqual({ advance: 'pr.integrate', revise: 'docs.update' });
            expect(workflow?.transitions['pr.human_review']?.revise).toBe('implementation.integrate_before_build');
          }
        } finally { db.close(); }
      });
    }
  );

  it('drives a feature run from intake to done with advance and revise', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const database = createSqliteDatabase({ path: databasePath });
      await migrateSqliteDatabase(database);
      const repos = createDrizzleDomainRepositories(database);

      const topic = await createTopicFixture(repos);

      let tickMs = 0;
      const clock = () => new Date(Date.UTC(2024, 0, 1, 0, 0, 0, tickMs++)).toISOString();

      let state = await startRunLifecycle({
        runs: repos.runs,
        run: { topicId: topic.id, owner, tenant: 'tenant_1', workKind: 'feature' },
        clock
      });

      expect(state.run.currentStep).toBe('intake');
      expect(state.run.terminal).toBe(false);

      const directives: Array<['advance' | 'revise', string]> = [
        ['advance', 'spec.author'],
        ['advance', 'spec.human_review'],
        ['advance', 'implementation.plan'],
        ['advance', 'implementation.integrate_before_build'],
        ['advance', 'implementation.build'],
        ['advance', 'implementation.integrate'],
        ['advance', 'implementation.verify'],
        ['advance', 'implementation.testing_guide'],
        ['advance', 'implementation.human_review'],
        ['revise', 'implementation.integrate_before_build'],
        ['advance', 'implementation.build'],
        ['advance', 'implementation.integrate'],
        ['advance', 'implementation.verify'],
        ['advance', 'implementation.testing_guide'],
        ['advance', 'implementation.human_review'],
        ['advance', 'pr.integrate'],
        ['advance', 'pr.verify'],
        ['advance', 'pr.finalize'],
        ['advance', 'pr.open'],
        ['advance', 'pr.human_review'],
        ['advance', 'done']
      ];

      for (const [directive, expectedStep] of directives) {
        state = await applyRunDirective({
          runs: repos.runs,
          runId: state.run.id,
          directive,
          clock
        });
        expect(state.run.currentStep).toBe(expectedStep);
      }

      expect(state.run.terminal).toBe(true);

      const stepRows = await repos.runSteps.listByRun(state.run.id);

      const expectedSteps = ['intake', ...directives.map(([, target]) => target)];

      expect(stepRows.map((s) => s.step)).toEqual(expectedSteps);
      expect(stepRows.map((s) => s.occurrence.index)).toEqual(expectedSteps.map((_, index) => index));

      const secondBuildVisit = stepRows.find((s) => s.step === 'implementation.build' && s.occurrence.index === expectedSteps.lastIndexOf('implementation.build'));
      expect(secondBuildVisit?.occurrence.attempt).toBe(2);

      // Every occurrence that the run left behind must be closed with endedAt + durationMs,
      // including both implementation.build visits (the looped step). Only the terminal
      // 'done' occurrence stays open because the run never transitions out of it.
      const terminalStep = stepRows[stepRows.length - 1];
      expect(terminalStep.step).toBe('done');
      expect(terminalStep.endedAt).toBeNull();
      expect(terminalStep.durationMs).toBeNull();

      const closedSteps = stepRows.slice(0, -1);
      for (const step of closedSteps) {
        expect(step.endedAt).not.toBeNull();
        expect(step.durationMs).not.toBeNull();
        expect(step.durationMs).toBeGreaterThanOrEqual(0);
        // endedAt must not precede startedAt.
        expect(Date.parse(step.endedAt as string)).toBeGreaterThanOrEqual(Date.parse(step.startedAt));
      }

      // Both occurrences of the looped implementation.build step are closed.
      const buildVisits = stepRows.filter((s) => s.step === 'implementation.build');
      expect(buildVisits).toHaveLength(2);
      expect(buildVisits.every((s) => s.endedAt !== null && s.durationMs !== null)).toBe(true);

      expect(stepRows.every((s) => s.role === 'none')).toBe(true);

      const specAuthorStep = stepRows.find((s) => s.step === 'spec.author');
      expect(specAuthorStep?.phase).toBe('spec');

      database.close();
    });
  });

  it('human gates hold until another directive is applied', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const database = createSqliteDatabase({ path: databasePath });
      await migrateSqliteDatabase(database);
      const repos = createDrizzleDomainRepositories(database);

      const topic = await createTopicFixture(repos);

      let state = await startRunLifecycle({
        runs: repos.runs,
        run: { topicId: topic.id, owner, tenant: 'tenant_1', workKind: 'feature' }
      });

      state = await applyRunDirective({ runs: repos.runs, runId: state.run.id, directive: 'advance' });
      state = await applyRunDirective({ runs: repos.runs, runId: state.run.id, directive: 'advance' });

      expect(state.run.currentStep).toBe('spec.human_review');

      const runAfterGate = await repos.runs.findById(state.run.id);
      expect(runAfterGate?.currentStep).toBe('spec.human_review');
      expect(runAfterGate?.terminal).toBe(false);

      state = await applyRunDirective({ runs: repos.runs, runId: state.run.id, directive: 'advance' });
      expect(state.run.currentStep).toBe('implementation.plan');

      database.close();
    });
  });

  it('allows a new run after a previous run reaches done (partial index)', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const database = createSqliteDatabase({ path: databasePath });
      await migrateSqliteDatabase(database);
      const repos = createDrizzleDomainRepositories(database);

      const topic = await createTopicFixture(repos);

      const featureStart = await startRunLifecycle({
        runs: repos.runs,
        run: { topicId: topic.id, owner, tenant: 'tenant_1', workKind: 'feature' }
      });

      let state = featureStart;
      // 15 advances: intake→done without any revise
      const advanceCount = 15;
      for (let i = 0; i < advanceCount; i++) {
        state = await applyRunDirective({ runs: repos.runs, runId: state.run.id, directive: 'advance' });
      }
      expect(state.run.currentStep).toBe('done');
      expect(state.run.terminal).toBe(true);

      const questionStart = await startRunLifecycle({
        runs: repos.runs,
        run: { topicId: topic.id, owner, tenant: 'tenant_1', workKind: 'question' }
      });
      expect(questionStart.run.currentStep).toBe('intake');
      expect(questionStart.run.terminal).toBe(false);

      database.close();
    });
  });
});
