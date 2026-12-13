import { describe, expect, it } from 'vitest';
import type { JsonValue, Run, RunStep } from '@autocatalyst/api-contract';
import { selectExactCandidate } from './exact-candidate.js';
import { pinDeclaration } from './run-verification.js';

const R = 'a'.repeat(40), F = 'b'.repeat(40), T = 'c'.repeat(40);
const run: Run = {
  id: 'run', tenant: 'tenant', topicId: 'topic', workKind: 'enhancement', currentStep: 'failed', terminal: true,
  owner: { kind: 'human', id: 'human', tenantId: 'tenant' },
  createdAt: '2026-12-13T00:00:00.000Z', updatedAt: '2026-12-13T00:00:00.000Z'
};
const binding = { repository: 'org/repo', branch: 'enhancement/example', base: 'main', targetSha: T };
const pin = pinDeclaration(null);
const build: JsonValue = {
  kind: 'convergence_review', step: 'implementation.build', outcome: 'converged', maxRounds: 1,
  routing: { distinct: true }, openFeedbackIds: [], lastPositions: {},
  rounds: [{ round: 1, implementerCommitSha: R, reviewerSessionId: 'reviewer', changedFileCount: 1,
    findings: [], dispositions: [], outcome: 'converged' }],
  cumulativeSummary: { kind: 'cumulative_implementation_summary', changedFiles: ['src.ts'],
    cumulativeSummary: 'Changed src.ts', validationSummary: [], followUps: [], nonGoals: [], sourceRoundCount: 1,
    completedAt: run.createdAt },
  buildPauseBasis: { sha: T, binding: '0'.repeat(64) },
  completedBuildReview: { version: 1, runId: 'run', tenant: 'tenant', buildStepId: 'implementation.build',
    round: 1, candidateSha: R, basis: { sha: T, binding: '0'.repeat(64) }, source: 'host_commit', commitRound: 1,
    role: 'reviewer', attemptId: '9b9e1314-cc92-43b5-bece-adae70d9b263', verdict: 'satisfied', findingIds: [] }
};

function verification(id: string, candidateSha = R) {
  const integrate = id.endsWith('.integrate');
  return { kind: 'verification_slot', pin, activity: {
    ...binding, kind: integrate ? 'target_integration' : 'project_verification',
    key: id, timestamp: run.createdAt, placement: id.startsWith('pr.') ? 'pr_finalization' : 'after_build',
    outcome: integrate ? 'integrated' : 'skipped', ...(!integrate ? { reason: 'verification_not_declared' } : {}),
    declarationDigest: pin.digest, sourceSha: R, candidateSha
  } };
}

function history(entries: readonly (readonly [string, JsonValue])[]): RunStep[] {
  const at = (index: number) => new Date(Date.parse(run.createdAt) + index).toISOString();
  return [...entries, ['failed', null] as const].map(([step, checkpointResult], index) => ({
    id: step, runId: run.id, phase: null, step, role: 'none',
    startedAt: at(index), endedAt: step === 'failed' ? null : at(index + 1),
    durationMs: step === 'failed' ? null : 1, occurrence: { index, attempt: 1 }, checkpointResult
  }));
}

const buildEntry = ['implementation.build', build] as const;
const implementation = [
  buildEntry,
  ['implementation.integrate', verification('implementation.integrate')],
  ['implementation.verify', verification('implementation.verify')],
  ['implementation.testing_guide', { kind: 'testing_guide' }],
  ['implementation.human_review', { verificationStepId: 'implementation.verify' }]
] as const;
const publication = [
  ...implementation,
  ['pr.integrate', verification('pr.integrate')],
  ['pr.verify', verification('pr.verify')]
] as const;
const attestation = (head = R) => ({
  kind: 'pull_request_finalize', directive: 'advance', attestation: {
    ...binding, reviewedSha: R, publishSha: head, verificationStepId: 'pr.verify', reviewedTree: 'd'.repeat(40),
    reviewOccurrenceId: 'pr.finalize', ...(head !== R ? { freeze: {
      version: 1, artifactPath: 'context-human/specs/enhancement-test.md', shippedAt: run.createdAt
    } } : {})
  }
});

describe('retained head selection', () => {
  it('does not infer a successful freeze when finalization failed before a receipt', () => {
    expect(() => selectExactCandidate({ ...run, failureReason: 'spec_freeze_failed' },
      history([...publication, ['pr.finalize', null]]), 'resume_candidate')).toThrow(
      expect.objectContaining({ details: { code: 'candidate_unproved' }, message: expect.stringContaining('ordinary Recover') })
    );
  });

  it.each([
    ['build after completed review', [buildEntry], R, 'implementation.integrate'],
    ['integration before effects', [buildEntry, ['implementation.integrate', null]], R, 'implementation.integrate'],
    ['verification before launch', [...implementation.slice(0, 2), ['implementation.verify', null]], R, 'implementation.integrate'],
    ['approved but not integrated', [...implementation, ['pr.integrate', null]], R, 'pr.integrate'],
    ['PR verification before launch', [...publication.slice(0, -1), ['pr.verify', null]], R, 'pr.integrate'],
    ['technical finalizer stop', [...publication, ['pr.finalize', null]], R, 'pr.integrate'],
    ['direct late publication', [...publication, ['pr.finalize', attestation()], ['pr.open', { publicationReadOnly: true }]], R, 'pr.integrate'],
    ['frozen late publication', [...publication, ['pr.finalize', attestation(F)], ['pr.open', { publicationReadOnly: true }]], F, 'pr.integrate']
  ] as readonly (readonly [string, Parameters<typeof history>[0], string, string])[])(
    'selects the host-recorded head for %s', (_name, rows, sha, entry) => {
      expect(selectExactCandidate(run, history(rows), 'resume_candidate', 'failed')).toMatchObject({
        candidateSha: sha, entry, review: { candidateSha: R }
      });
    });

  it.each([
    ['new object after integration', [...implementation, ['pr.integrate', verification('pr.integrate', F)], ['pr.verify', null]], 'candidate_unproved'],
    ['wrong verifier occurrence', [...publication.slice(0, -1), ['pr.verify', null], ['pr.finalize', attestation()], ['pr.open', { publicationReadOnly: true }]], 'candidate_unproved'],
    ['missing write history', [...publication, ['pr.finalize', attestation(F)], ['pr.open', null]], 'publication_unproved'],
    ['pending publication effect', [...publication, ['pr.finalize', attestation(F)], ['pr.open', { publicationReadOnly: true, publicationEffectPending: true }]], 'publication_unproved'],
    ['failed freeze with a retained child', [...publication, ['pr.finalize', { kind: 'publication_freeze_recovery', frozenSourceSha: F }]], 'candidate_unproved'],
    ['interrupted newer review at the same SHA', [['implementation.build', { ...build as object, outcome: 'needs_input', buildPauseCommitSha: R }]], 'candidate_unproved'],
    ['legacy summary and reviewer session only', [['implementation.build', { ...build as object, completedBuildReview: null }]], 'candidate_unproved']
  ] as readonly (readonly [string, Parameters<typeof history>[0], string])[])(
    'refuses %s rather than searching for another candidate', (_name, rows, code) => {
      expect(() => selectExactCandidate(run, history(rows), 'resume_candidate', 'failed')).toThrow(
        expect.objectContaining({ details: { code } })
      );
    });
});
