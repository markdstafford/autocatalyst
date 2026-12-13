import { createHash } from 'node:crypto';
import { z } from 'zod';
import { draftActivitySchema, draftReviewSchema, type DraftCheck, type DraftReview, type JsonValue, type PullRequest, type Run, type RunStep } from '@autocatalyst/api-contract';
import { isCodeHostError, type CodeHostPort, type CodeHostPullRequestFacts, type PullRequestContent } from './code-host.js';
import { StaleDispatchError } from './dispatch-result-commits.js';
import { RunTransitionConflictError } from './domain-repositories.js';
import { fullGitSha, type PublicationGitPort, type resolvePublicationBinding } from './pr-publication.js';

const operationSchema = z.object({
  kind: z.enum(['create', 'sync', 'promote']),
  tenant: z.string(), runId: z.string(), occurrenceId: z.string(),
  repository: z.string(), branch: z.string(), base: z.string(),
  previous: fullGitSha.nullable(), head: fullGitSha, target: fullGitSha,
  pullRequestId: z.string().optional(),
  contentDigest: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  phase: z.enum(['push_intent', 'pushed', 'create_intent', 'create_refused', 'ready_intent'])
}).strict();
type Operation = z.infer<typeof operationSchema>;
type Binding = Awaited<ReturnType<typeof resolvePublicationBinding>>;

export function checkpointFields(value: JsonValue | undefined): Record<string, JsonValue> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, JsonValue> : {};
}

export function draftReview(step: RunStep | null | undefined): DraftReview | undefined {
  if (step?.step !== 'implementation.human_review') return;
  const parsed = draftReviewSchema.safeParse(checkpointFields(step.checkpointResult)['draftReview']);
  return parsed.success ? parsed.data : undefined;
}

export function draftActivity(step: RunStep) {
  const data = checkpointFields(step.checkpointResult);
  const operation = operationSchema.safeParse(data['draftOperation']);
  const code = data['kind'] === 'draft_opened' ? 'draft_opened'
    : data['draftOperationComplete'] === 'promote' ? 'draft_promoted'
    : data['draftOperationComplete'] === 'sync' ? 'draft_synced'
    : data['code'] ?? (operation.success ? 'draft_operation_pending' : undefined);
  const head = data['headSha'] ?? data['draftSource'] ?? data['sourceSha'] ?? (operation.success ? operation.data.head : undefined);
  const parsed = draftActivitySchema.safeParse({
    code, timestamp: data['timestamp'] ?? data['completedAt'] ?? step.endedAt ?? step.startedAt,
    ...(head ? { headSha: head } : {}),
    ...(typeof data['url'] === 'string' ? { url: data['url'] } : {}),
    ...(operation.success ? operation.data.phase !== 'push_intent' ? { sourcePushed: true } : {}
      : code === 'draft_opened' ? { sourcePushed: true } : data['kind'] === 'draft_stop' && step.step === 'implementation.draft_open'
        ? { sourcePushed: false } : {})
  });
  return parsed.success ? parsed.data : undefined;
}

export function publicDraftCheckpoint(checkpoint: JsonValue): JsonValue {
  if (!Object.hasOwn(checkpointFields(checkpoint), 'draftOperation')) return checkpoint;
  const { draftOperation: _journal, ...visible } = checkpointFields(checkpoint);
  return visible;
}

export function sameDraftPolicy(run: Run, project: Binding['project']): boolean {
  const names = run.earlyDraftPullRequest?.requiredCheckNames;
  const live = project.earlyDraftPullRequest?.requiredCheckNames;
  return names !== undefined && live !== undefined && names.length === live.length && names.every(name => live.includes(name));
}

export function matchesDraftIdentity(facts: CodeHostPullRequestFacts, binding: Binding, pr?: PullRequest): boolean {
  const { workspace: { repository, branch, base } } = binding;
  return facts.provider === 'github' && Number.isSafeInteger(facts.number) && facts.number > 0 &&
    (!pr || facts.number === pr.number && facts.url === pr.url && pr.branch === branch) &&
    facts.url.toLowerCase() === `https://github.com/${repository}/pull/${facts.number}`.toLowerCase() &&
    facts.branch === branch && facts.baseBranch === base && facts.headRepository?.toLowerCase() === repository.toLowerCase();
}

export function checkedDraftState(checks: readonly DraftCheck[] | undefined, names: readonly string[]): NonNullable<DraftReview['ci']>['state'] {
  if (!checks || checks.length !== names.length || checks.some((check, index) => check.name !== names[index])) return 'unavailable';
  if (checks.some(check => check.state === 'non_success')) return 'failed';
  return checks.every(check => check.state === 'success' && check.outcomes.length === 1 && check.outcomes[0] === 'success')
    ? 'passed' : 'waiting';
}

// The journal is private host custody. A later occurrence can reconcile it but
// never infer a receipt from a matching remote ref or reissue an uncertain write.
export function latestDraftOperation(steps: readonly RunStep[], kind: Operation['kind'], scope: Pick<Run, 'id' | 'tenant'>): Operation | undefined {
  for (const step of [...steps].sort((a,b) => b.occurrence.index - a.occurrence.index)) {
    const checkpoint = checkpointFields(step.checkpointResult);
    if (checkpoint['draftOperationComplete'] === kind) return;
    const parsed = operationSchema.safeParse(checkpoint['draftOperation']);
    if (!parsed.success || parsed.data.kind !== kind || parsed.data.tenant !== scope.tenant || parsed.data.runId !== scope.id) continue;
    const source = steps.find(row => row.id === parsed.data.occurrenceId);
    const operationStep = kind === 'create' ? 'implementation.draft_open' : kind === 'sync' ? 'implementation.testing_guide' : 'pr.open';
    if (source?.step === operationStep && source.runId === scope.id && source.occurrence.index <= step.occurrence.index) return parsed.data;
  }
  return undefined;
}

export function draftRefreshCount(steps: readonly RunStep[]) {
  let count = 0;
  for (const step of [...steps].sort((a,b) => b.occurrence.index - a.occurrence.index)) {
    const fields = checkpointFields(step.checkpointResult);
    if (fields['draftEpochReset'] === true || fields['draftApproved'] === true) break;
    if (fields['draftTargetRefresh'] === true) count++;
  }
  return count;
}

type DraftOutcome =
  | { kind: 'confirmed'; facts: CodeHostPullRequestFacts; operation?: Operation }
  | { kind: 'stopped'; code: string; operation?: Operation; terminal?: 'closed' | 'merged' }
  | { kind: 'target_changed'; operation?: Operation; confirmedHead?: true };

export async function runDraftOperation(input: {
  kind: Operation['kind']; run: Run; step: RunStep; binding: Binding; git: PublicationGitPort;
  port: CodeHostPort; head: string; target: string; pr?: PullRequest; prior?: Operation | undefined; content?: PullRequestContent;
  save: (operation: Operation) => Promise<void>;
  authorize: () => Promise<boolean>;
  authorizeMutation?: () => Promise<boolean>;
}): Promise<DraftOutcome> {
  const { kind, run, step, binding, git, port, head, target, pr } = input;
  const { workspace, credential } = binding;
  const ref = { target: binding.target, credential };
  const previous = pr?.draft?.headSha ?? null;
  const supplied = input.prior;
  let operation: Operation | undefined;
  const stop = (code: string, terminal?: 'closed' | 'merged'): DraftOutcome =>
    ({ kind: 'stopped', code, ...(operation ? { operation } : {}), ...(terminal ? { terminal } : {}) });
  const drift = (confirmedHead?: true): DraftOutcome => ({ kind: 'target_changed', ...(operation ? { operation } : {}), ...(confirmedHead ? { confirmedHead } : {}) });
  const confirm = (facts: CodeHostPullRequestFacts): DraftOutcome => ({ kind: 'confirmed', facts, ...(operation ? { operation } : {}) });
  const read = (number: number, withContent?: true) => port.read({
    ...ref, number, deadlineMs: Date.now() + 10_000, ...(withContent ? { withContent } : {})
  });
  const contentDigest = (content: PullRequestContent) => createHash('sha256').update(JSON.stringify([content.title, content.body])).digest('hex');
  const matchesContent = (facts: CodeHostPullRequestFacts) => !!facts.content && !!input.content &&
    contentDigest(facts.content) === contentDigest(input.content);
  const lookup = () => port.findByBranch({ ...ref, headBranch: workspace.branch, unique: true });
  const save = async (phase: Operation['phase']) => {
    const next: Operation = {
      kind, tenant: run.tenant, runId: run.id, occurrenceId: step.id,
      repository: workspace.repository, branch: workspace.branch, base: workspace.base,
      previous, head, target, phase, ...(pr ? { pullRequestId: pr.id } : {}),
      ...(phase === 'ready_intent' && input.content ? { contentDigest: contentDigest(input.content) } : {})
    };
    await input.save(next);
    operation = next;
  };
  const canWrite = async () => await input.authorize() && (await input.authorizeMutation?.() ?? true);
  const owns = async () => await input.authorize() && await git.readCandidate(workspace) === head && !await git.workspaceHeld?.(workspace);

  try {
    if (supplied) {
      operation = supplied;
      if (supplied.repository !== workspace.repository || supplied.branch !== workspace.branch || supplied.base !== workspace.base ||
          supplied.head !== head || supplied.previous !== previous || supplied.pullRequestId !== pr?.id) return stop('draft_binding_changed');
    }
    if (pr && (pr.state !== 'open' || pr.publicationStage !== 'draft' || !pr.draft ||
        pr.draft.repository !== workspace.repository || pr.draft.base !== workspace.base)) return stop('draft_binding_changed');
    if (!await owns()) return stop('draft_binding_changed');

    let facts = pr ? await read(pr.number, kind === 'promote' ? true : undefined) : await lookup();
    if (facts && !matchesDraftIdentity(facts, binding, pr)) return stop('draft_binding_changed');
    if (facts && facts.state !== 'open') return stop('draft_no_longer_open', facts.state);
    if (kind === 'create' && facts) {
      if (operation?.phase !== 'create_intent' || facts.draft !== true || facts.headSha !== head ||
          await git.readSource(workspace) !== head) return stop('draft_binding_changed');
      return confirm(facts);
    }
    if (operation?.phase === 'push_intent') return stop('draft_push_unconfirmed');
    if (operation?.phase === 'create_intent') return stop('draft_create_unconfirmed');

    const remoteTarget = await git.readTarget(workspace);
    if (!remoteTarget) return stop('draft_target_unavailable');
    if (remoteTarget !== target) {
      // Retain custody of a push already proved by this journal, without
      // carrying any old target evidence into the next verification.
      if (kind !== 'create' && operation?.phase === 'pushed') {
        if (await git.readSource(workspace) !== head) return stop('draft_binding_changed');
        if (facts?.draft === true && facts.headSha === head) return drift(true);
        if (facts?.draft === true && facts.headSha === previous) return stop('draft_head_confirmation_pending');
        return stop('draft_binding_changed');
      }
      return drift();
    }

    if (facts?.draft === false) {
      if (kind !== 'promote' || operation?.phase !== 'ready_intent' || operation.target !== target || facts.headSha !== head ||
          !matchesContent(facts) || !facts.content || operation.contentDigest !== contentDigest(facts.content) ||
          await git.readSource(workspace) !== head) return stop('draft_binding_changed');
      return confirm(facts);
    }
    if (kind === 'promote' && operation?.phase === 'ready_intent') return stop('draft_promotion_unconfirmed');
    if (pr && (facts?.draft !== true || (facts.headSha !== previous && (!operation || facts.headSha !== head)))) {
      return stop('draft_binding_changed');
    }

    if (operation || previous === head) {
      if (await git.readSource(workspace) !== head) return stop('draft_binding_changed');
    } else {
      if (await git.readSource(workspace) !== previous) return stop('draft_binding_changed');
      if (previous && (!git.isAncestor || !await git.isAncestor(workspace, previous, head))) return stop('draft_binding_changed');
      if (!await owns() || await git.readTarget(workspace) !== target) return stop('draft_target_unavailable');
      if (!await canWrite()) return stop('verification_executor_unavailable');
      await save('push_intent');
      const pushed = await git.pushCandidate(workspace, head, previous, canWrite);
      if (pushed !== 'pushed') return stop('draft_push_unconfirmed');
      await save('pushed');
    }

    if (kind === 'create') {
      if (!input.content) return stop('draft_binding_changed');
      if (!await owns()) return stop('draft_binding_changed');
      const currentTarget = await git.readTarget(workspace);
      if (!currentTarget) return stop('draft_target_unavailable');
      if (currentTarget !== target) return drift();
      if (await git.readSource(workspace) !== head || await lookup() !== null) return stop('draft_binding_changed');
      await save('create_intent');
      if (!await input.authorize()) return stop('draft_create_unconfirmed');
      const preCreateTarget = await git.readTarget(workspace);
      if (preCreateTarget !== target) {
        await save('pushed');
        return preCreateTarget ? drift() : stop('draft_target_unavailable');
      }
      if (!await input.authorize() || await git.readSource(workspace) !== head) return stop('draft_binding_changed');
      if (!await canWrite()) return stop('verification_executor_unavailable');
      try {
        facts = await port.create({ ...ref, workspaceRepoRoot: workspace.workspaceRepoRoot, branch: workspace.branch,
          baseBranch: workspace.base, branchAlreadyPushed: true, draft: true, content: input.content });
      } catch (error) {
        if (isCodeHostError(error) && (error.code === 'draft_create_not_supported' || error.code === 'draft_create_rejected')) {
          await save('create_refused');
          return stop(error.code);
        }
        facts = await lookup().catch(() => null);
      }
    } else if (pr) {
      facts = await read(pr.number);
    }
    if (!facts) return stop('draft_create_unconfirmed');
    if (!matchesDraftIdentity(facts, binding, pr)) return stop('draft_binding_changed');
    if (facts.state !== 'open') return stop('draft_no_longer_open', facts.state);
    if (facts.draft !== true) return stop('draft_binding_changed');
    if (facts.headSha !== head) return stop(facts.headSha === previous && operation?.phase === 'pushed'
      ? 'draft_head_confirmation_pending' : 'draft_binding_changed');
    if (await git.readSource(workspace) !== head) return stop('draft_binding_changed');
    if (kind === 'create') return confirm(facts);

    const after = await git.readTarget(workspace);
    if (!after) return stop('draft_target_unavailable');
    if (after !== target) return drift(operation?.phase === 'pushed' ? true : undefined);
    if (kind === 'sync') return confirm(facts);

    if (!port.ready || !input.content || !await owns()) return stop('draft_binding_changed');
    if (!await canWrite()) return stop('verification_executor_unavailable');
    await port.update({ ...ref, number: facts.number, content: input.content });
    const beforeReady = await read(facts.number, true);
    if (!matchesDraftIdentity(beforeReady, binding, pr) || beforeReady.state !== 'open' ||
        beforeReady.draft !== true || beforeReady.headSha !== head || !matchesContent(beforeReady) || await git.readSource(workspace) !== head ||
        !await owns() || await git.readTarget(workspace) !== target) return stop('draft_binding_changed');
    await save('ready_intent');
    if (!await input.authorize() || await git.readTarget(workspace) !== target ||
        await git.readSource(workspace) !== head) return stop('draft_promotion_unconfirmed');
    if (!await canWrite()) return stop('verification_executor_unavailable');
    await port.ready({ ...ref, number: facts.number, deadlineMs: Date.now() + 10_000 }).catch(() => undefined);
    const ready = await read(facts.number, true);
    if (!matchesDraftIdentity(ready, binding, pr)) return stop('draft_binding_changed');
    if (ready.state !== 'open') return stop('draft_no_longer_open', ready.state);
    if (ready.draft !== false || ready.headSha !== head || !matchesContent(ready) || await git.readSource(workspace) !== head ||
        await git.readTarget(workspace) !== target) return stop('draft_promotion_unconfirmed');
    return confirm(ready);
  } catch (error) {
    if (error instanceof StaleDispatchError || error instanceof RunTransitionConflictError) throw new StaleDispatchError();
    return stop(operation?.phase === 'ready_intent' ? 'draft_promotion_unconfirmed'
      : operation?.phase === 'create_intent' ? 'draft_create_unconfirmed' : 'draft_provider_unavailable');
  }
}
