import { z } from 'zod';
import type { RepairHostCommit } from './repair-lane.js';
import { type JsonValue, type Run, type RunStep } from '@autocatalyst/api-contract';
import { repositorySlug, type CodeHostTarget, type ResolveCodeHostCredential } from './code-host.js';
import type { ConversationRepository, ProjectRepository, RunWorkspaceMetadataRepository, TopicRepository } from './domain-repositories.js';
import type { SpecFreezeResult } from './spec-freeze.js';

export const initialPullRequestBase = 'main';
export const publicationRefreshLimit = 2;
export function matchesEarlyDraftRemote(target: CodeHostTarget, remote: string, fixtureOverride?: string): boolean {
  if (target.provider !== 'github' || !/^[a-z\d_.-]+\/[a-z\d_.-]+$/iu.test(repositorySlug(target)) ||
      repositorySlug(target).split('/').some(part => part === '.' || part === '..')) return false;
  const canonical = `https://github.com/${repositorySlug(target)}`.toLowerCase();
  const value = remote.toLowerCase();
  return value === canonical || value === canonical + '.git' ||
    remote === fixtureOverride && (remote.startsWith('/') || remote.startsWith('file:///'));
}

export const fullGitSha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);

export interface PublicationWorkspace {
  readonly workspaceRepoRoot: string;
  readonly workspaceRootOverride?: string;
  readonly branch: string;
  readonly remote: string;
  readonly repository: string;
  readonly base: string;
  readonly token: string;
}

export type IntegrationFetchCause = 'target_missing' | 'access_refused' | 'dns_unavailable' |
  'connection_unavailable' | 'fetch_timeout' | 'remote_unavailable' | 'fetch_unknown' | 'fetch_configuration_invalid';

export interface IntegrationFetchFailure {
  readonly cause: IntegrationFetchCause;
  readonly exitCode?: number;
  readonly signal?: 'SIGTERM' | 'SIGKILL' | 'SIGINT' | 'SIGHUP' | 'SIGPIPE' | 'unknown';
}

export type PublicationIntegration =
  | { readonly kind: 'integrated'; readonly sourceSha: string; readonly targetSha: string; readonly headSha: string }
  | { readonly kind: 'conflict'; readonly sourceSha: string; readonly targetSha: string; readonly paths: readonly string[]; readonly cleanup: 'restored' | 'inspection_required'; readonly retained?: true }
  | { readonly kind: 'target_changed'; readonly sourceSha: string; readonly targetSha: string }
  | { readonly kind: 'target_unverified'; readonly sourceSha?: string; readonly fetchFailure?: IntegrationFetchFailure }
  | { readonly kind: 'workspace_unavailable'; readonly candidateChanged?: true; readonly hold?: boolean; readonly sourceSha?: string; readonly targetSha?: string };

/** Exact host commit range; merge scopes come only from the retained integration occurrence. */
export interface RepairTestEditComparison extends RepairHostCommit {
  /** A missing proof on a merge is distinct from an ordinary single-parent range. */
  readonly merge?: { readonly targetSha?: string; readonly paths?: readonly string[] };
}

export interface RepairMergeProvenance {
  readonly sourceSha: string;
  readonly targetSha: string;
  readonly paths: ReadonlySet<string>;
}

export interface PublicationGitPort {
  captureRepairTestEdits?(workspace: PublicationWorkspace, comparisons: readonly RepairTestEditComparison[],
    signal: AbortSignal): Promise<import('@autocatalyst/api-contract').TestEditEvidence>;
  integrate(input: PublicationWorkspace, expectedSource?: string, options?: {
    readonly signal?: AbortSignal;
    readonly retainConflictFor?: string;
    readonly pinnedTarget?: string;
    readonly exactCandidate?: boolean;
    /** Called immediately before a remote fetch, after lease acquisition and Git preflight. */
    readonly admitFetch?: () => boolean;
    readonly pin?: (sourceSha: string, targetSha: string) => Promise<boolean>;
  }): Promise<PublicationIntegration>;
  repairReviewDiff?(input: PublicationWorkspace, sourceSha: string, candidateSha: string): Promise<string>;
  /** Resolve only the paths in the retained merge; commit the two pinned parents on the host. */
  completeRepairMerge?(input: PublicationWorkspace, owner: string, protectedPaths?: readonly string[],
    observe?: (provenance: RepairMergeProvenance) => void): Promise<string | null>;
  commitRepairEdits?(input: PublicationWorkspace, sourceSha: string, round: number,
    protectedPaths: readonly string[], allowedPaths?: readonly string[]): Promise<import('./run-workspace-git.js').RunWorkspaceCommitResult>;
  /** Capture a clean round baseline. The returned cleanup may run only after the writer drains. */
  prepareRepairCleanup?(input: PublicationWorkspace, sourceSha: string):
    Promise<((authorize: () => Promise<boolean>) => Promise<boolean>) | null>;
  abortRepairMerge?(input: PublicationWorkspace, owner: string, authorize?: () => Promise<boolean>): Promise<boolean>;
  workspaceHeld?(input: PublicationWorkspace): Promise<boolean>;
  validateResolution?(input: PublicationWorkspace, source: string, target: string): Promise<string | null>;
  isAncestor?(input: PublicationWorkspace, ancestor: string, candidate: string): Promise<boolean>;
  /** Exact decisions distinguish absence from unavailable observations. */
  observeExactRefs?(input: PublicationWorkspace): Promise<{ target: string; source: string | null } | null>;
  inspectExactWorkspace?(input: PublicationWorkspace, options?: { readonly insideVerifier: true }): Promise<
    { kind: 'clean'; sha: string } | { kind: 'workspace_dirty' | 'workspace_held' | 'workspace_unavailable' | 'candidate_changed' }>;
  readBlob?(input: PublicationWorkspace, commit: string, path: string): Promise<string | null>;
  readTarget(input: PublicationWorkspace): Promise<string | null>;
  readSource(input: PublicationWorkspace): Promise<string | null>;
  checkRepairMerge?(input: PublicationWorkspace, owner: string, source: string, target: string): Promise<boolean>;
  resetRepairMerge?(input: PublicationWorkspace, owner: string, authorize: () => Promise<boolean>, recreate: boolean): Promise<boolean>;
  readCandidate(input: PublicationWorkspace): Promise<string | null>;
  /** For an interrupted build only: validate repository, owned branch and idle Git, permitting edits. */
  readIdleHead?(input: PublicationWorkspace): Promise<string | null>;
  readTree?(input: PublicationWorkspace, commit: string): Promise<string | null>;
  verifyFreeze(input: PublicationWorkspace, reviewedSha: string, freeze: SpecFreezeResult, options?: { readonly objectOnly: true }): Promise<boolean>;
  sameTree(input: PublicationWorkspace, first: string, second: string): Promise<boolean>;
  pushCandidate(input: PublicationWorkspace, headSha: string, expectedOldHead?: string | null, authorize?: () => Promise<boolean>): Promise<'pushed' | 'already_present' | 'unverified'>;
}

export interface PublicationBindingDependencies {
  readonly topics: TopicRepository;
  readonly conversations: ConversationRepository;
  readonly projects: ProjectRepository;
  readonly runWorkspaceMetadata: RunWorkspaceMetadataRepository;
  readonly resolveCredential: ResolveCodeHostCredential;
  readonly publicationRemoteOverride?: string;
}

export async function resolvePublicationProject(run: Run, deps: Pick<PublicationBindingDependencies, 'topics' | 'conversations' | 'projects'>) {
  const topic = await deps.topics.findById(run.topicId);
  if (topic?.tenant !== run.tenant) throw new Error('publication_binding_invalid');
  const conversation = await deps.conversations.findById(topic.conversationId);
  if (conversation?.tenant !== run.tenant) throw new Error('publication_binding_invalid');
  const project = await deps.projects.findById(conversation.projectId);
  if (project?.tenant !== run.tenant) throw new Error('publication_binding_invalid');
  return project;
}

export async function resolveIntegrationBinding(run: Run, deps: PublicationBindingDependencies, requireCredential = false) {
  const project = await resolvePublicationProject(run, deps);
  if (project.codeHostSetting && project.codeHostSetting.provider !== project.hostRepository.provider) {
    throw new Error('publication_binding_invalid');
  }
  const meta = await deps.runWorkspaceMetadata.findByRunId(run.id);
  if (meta === null) throw new Error('publication_workspace_missing');
  const target: CodeHostTarget = {
    provider: project.hostRepository.provider, owner: project.hostRepository.owner, name: project.hostRepository.name
  };
  const remote = deps.publicationRemoteOverride ?? project.hostRepository.url ?? project.repoUrl;
  const local = remote.startsWith('/') || remote.startsWith('file://');
  const credential = (!local || requireCredential) && project.codeHostSetting?.credentialRef
    ? await deps.resolveCredential(project.codeHostSetting.credentialRef) : undefined;
  const workspace: PublicationWorkspace = {
    workspaceRepoRoot: meta.workspaceRepoRoot,
    ...(project.workspaceRootOverride !== null ? { workspaceRootOverride: project.workspaceRootOverride } : {}),
    branch: meta.workspaceHandle,
    base: initialPullRequestBase,
    remote,
    repository: repositorySlug(target),
    token: credential?.token ?? ''
  };
  return { target, workspace, credential, project };
}

export async function resolvePublicationBinding(run: Run, deps: PublicationBindingDependencies) {
  const binding = await resolveIntegrationBinding(run, deps, true);
  if (!binding.credential) throw new Error('publication_binding_invalid');
  return { ...binding, credential: binding.credential };
}

export const publicationAttestationSchema = z.object({
  repository: z.string().min(1).max(250),
  branch: z.string().min(1).max(250),
  base: z.string().min(1).max(250),
  targetSha: fullGitSha,
  reviewedSha: fullGitSha,
  publishSha: fullGitSha,
  verificationStepId: z.string().min(1).optional(),
  reviewedTree: fullGitSha.optional(),
  reviewOccurrenceId: z.string().min(1).optional(),
  freeze: z.object({ version: z.literal(1), artifactPath: z.string().min(1), shippedAt: z.string().datetime() }).strict().optional(),
  originalFreezeStepId: z.string().min(1).optional()
}).strict();

export const publicationPushReceiptSchema = z.object({
  kind: z.literal('publication_push_receipt'),
  runId: z.string().min(1),
  repository: z.string().min(1),
  branch: z.string().min(1),
  headSha: fullGitSha
}).strict();
export type PublicationPushReceipt = z.infer<typeof publicationPushReceiptSchema>;

function fields(value: JsonValue): Record<string, JsonValue> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, JsonValue> : {};
}

export function publicationAttestation(step: RunStep | undefined, workspace: PublicationWorkspace) {
  const checkpoint = fields(step?.checkpointResult ?? null);
  if (checkpoint['kind'] !== 'pull_request_finalize' || checkpoint['directive'] !== 'advance') return null;
  const parsed = publicationAttestationSchema.safeParse(checkpoint['attestation']);
  if (!parsed.success || (parsed.data.reviewedTree !== undefined) !== (parsed.data.reviewOccurrenceId !== undefined) ||
      (parsed.data.reviewOccurrenceId !== undefined && parsed.data.reviewOccurrenceId !== step?.id)) return null;
  const { repository, branch, base } = parsed.data;
  return repository === workspace.repository && branch === workspace.branch && base === workspace.base ? parsed.data : null;
}

export function findPublicationReceipt(steps: readonly RunStep[], runId: string, workspace: PublicationWorkspace, headSha: string): PublicationPushReceipt | null {
  for (const step of [...steps].sort((a, b) => b.occurrence.index - a.occurrence.index)) {
    if (step.step !== 'pr.open') continue;
    const parsed = publicationPushReceiptSchema.safeParse(fields(step.checkpointResult)['receipt']);
    if (parsed.success && parsed.data.runId === runId && parsed.data.repository === workspace.repository &&
        parsed.data.branch === workspace.branch && parsed.data.headSha === headSha) return parsed.data;
  }
  return null;
}

export function publicationEpoch(steps: readonly RunStep[]): { count: number; sourcePushed: boolean } {
  let count = 0;
  let sourcePushed = false;
  let reset = false;
  const ordered = [...steps].sort((a, b) => b.occurrence.index - a.occurrence.index);
  for (let i = 0; i < ordered.length; i++) {
    const step = ordered[i]!;
    const checkpoint = fields(step.checkpointResult);
    if (step.step === 'docs.human_review' && checkpoint['kind'] === 'docs_publication') break;
    if (checkpoint['kind'] === 'publication_recovery_epoch' || checkpoint['resetsPublicationEpoch'] === true ||
        fields(checkpoint['publicationInput'] ?? null)['resetsPublicationEpoch'] === true) reset = true;
    if (step.step === 'failed' && ordered[i - 1]?.step === 'pr.finalize') {
      const stopped = ordered[i + 1];
      const code = fields(stopped?.checkpointResult ?? null)['code'];
      if (stopped?.step === 'pr.open' || (stopped !== undefined && typeof code === 'string' && publicationRecoveryStep(stopped, code))) {
        reset = true;
      }
    }
    if (checkpoint['sourcePushed'] === true || publicationPushReceiptSchema.safeParse(checkpoint['receipt']).success) sourcePushed = true;
    if (!reset && checkpoint['kind'] === 'publication_stop' && checkpoint['code'] === 'pr_publication_refreshed') count++;
  }
  return { count, sourcePushed };
}

export function publicationRecoveryStep(stoppedStep: RunStep, failureReason: string | undefined): boolean {
  const checkpoint = fields(stoppedStep.checkpointResult);
  if (checkpoint['kind'] !== 'publication_stop' || checkpoint['code'] !== failureReason) return false;
  return (stoppedStep.step === 'pr.finalize' && failureReason === 'pr_integration_conflict') ||
    (stoppedStep.step === 'pr.open' && failureReason === 'pr_publication_refresh_exhausted') ||
    ((stoppedStep.step === 'pr.finalize' || stoppedStep.step === 'pr.open') && failureReason === 'pr_target_verification_failed');
}

// Public activity is plain text. Omit likely credential or absolute-path excerpts rather than leaking them.
export function safePublicationText(value: string): string | null {
  const text = value.trim();
  if (!text || /\p{C}|(?:^|[\s`'"])(?:\/[^\s]|[a-z]:\\)|(?:gh[pousr]_|github_pat_|sk-|AKIA)[a-z\d_-]{8,}|(?:password|secret|token|authorization)\s*[:=]\s*\S+|\b[A-Za-z0-9_-]{36,}\b/iu.test(text)) return null;
  return text.slice(0, 240);
}
