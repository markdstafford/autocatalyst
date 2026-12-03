import { createHash } from 'node:crypto';
import { z } from 'zod';

import {
  docsActivitySchema, gitObjectIdSchema,
  type CreateFeedbackInput, type DocsActivity, type DocsReviewReference, type DocsEdit, type DocsUpdateResult,
  type Feedback, type NonModelPrincipal, type Run, type RunStep
} from '@autocatalyst/api-contract';

const prBindingSchema = z.object({
  id: z.string().min(1), number: z.number().int().positive(), url: z.string().min(1),
  head: gitObjectIdSchema
}).strict();
const basis = z.object({
  approvalStepId: z.string().min(1), branch: z.string().min(1),
  implementationSha: gitObjectIdSchema, comparisonSha: gitObjectIdSchema,
  baseline: gitObjectIdSchema, pr: prBindingSchema.optional()
}).strict();
export const docsProducerSchema = z.object({ kind: z.literal('docs_producer'), basis }).strict();
export const docsGateSchema = z.object({ kind: z.literal('docs_gate'), basis, proposalId: z.string().min(1),
  verificationStepId: z.string().min(1).optional(),
  declinedHumanIds: z.array(z.string()) }).strict();
export const docsPublicationSchema = z.object({
  kind: z.literal('docs_publication'), gateStepId: z.string().min(1), proposalId: z.string().min(1),
  approvalStepId: z.string().min(1), outcome: z.enum(['approved', 'skipped_empty']),
  sourceSha: gitObjectIdSchema, pr: prBindingSchema.optional()
}).strict();
export type DocsBasis = z.infer<typeof basis>;
export type DocsGate = z.infer<typeof docsGateSchema>;
export type DocsPublication = z.infer<typeof docsPublicationSchema>;

export interface DocsScope { readonly runId: string; readonly tenant: string }
export type DocsManifestEntry = DocsEdit & { readonly oldBlob: string | null; readonly newBlob: string | null };
export interface DocsManifest { readonly version: 1; readonly entries: readonly DocsManifestEntry[] }
export interface DocDiffProposal extends DocsScope {
  readonly id: string;
  readonly producerStepId: string;
  readonly approvalStepId: string;
  readonly branch: string;
  readonly implementationSha: string;
  readonly reviewBaseSha: string;
  readonly createdAt: string;
  readonly manifest: DocsManifest;
  readonly diff: string;
  readonly digest: string;
}

export function docsDigest(base: string, manifest: DocsManifest): string {
  return createHash('sha256').update(JSON.stringify([base, manifest.version,
    manifest.entries.map(entry => [entry.path, entry.operation, entry.oldBlob, entry.newBlob, 'text' in entry ? entry.text : null])
  ])).digest('hex');
}

export interface DocsCandidate { readonly commit: string; readonly tree: string }
export interface DocsWorkspace { readonly root: string; readonly branch: string; readonly allowedRoot?: string }

export class InvalidDocsResult extends Error {
  constructor() { super('Documentation edits or dispositions do not match the approved input.'); }
}

export interface DocsGitPort {
  resolve(workspace: DocsWorkspace, ref: string): Promise<string>;
  requireBase(workspace: DocsWorkspace, expected?: string): Promise<string>;
  requireAncestor(workspace: DocsWorkspace, ancestor: string, head: string): Promise<void>;
  evidence(workspace: DocsWorkspace, basis: DocsBasis, specPath?: string): Promise<{ diff: string; spec?: string }>;
  prepare(workspace: DocsWorkspace, base: string, result: DocsUpdateResult):
    Promise<{ agent?: DocsCandidate; manifest: DocsManifest; diff: string }>;
  prepareHuman(workspace: DocsWorkspace, proposal: DocDiffProposal): Promise<DocsCandidate>;
  apply(workspace: DocsWorkspace, operation: DocsGitOperation, retryParent?: boolean): Promise<'completed' | 'not_applied' | 'pending'>;
}

export type DocsFeedbackChange = {
  readonly id: string; readonly expected: Feedback['status']; readonly next: Feedback['status'];
  readonly actor?: NonModelPrincipal; readonly body?: string;
};

export interface DocsTransition {
  readonly operationId?: string;
  readonly proposal?: DocDiffProposal;
  readonly reference?: { readonly proposalId: string; readonly gateStepId: string };
  readonly changes?: readonly DocsFeedbackChange[];
  readonly create?: { readonly id: string; readonly input: CreateFeedbackInput };
  readonly activity?: DocsActivity;
  readonly expectedOpenIds?: readonly string[];
  readonly expectedBlockingIds?: readonly string[];
}

export type DocsOperationInput =
  | { readonly kind: 'agent_apply'; readonly transition: DocsTransition & { readonly proposal: DocDiffProposal }; readonly gate: DocsGate }
  | { readonly kind: 'human_apply'; readonly transition: DocsTransition & { readonly reference: NonNullable<DocsTransition['reference']> };
      readonly publication: DocsPublication; readonly approver: NonModelPrincipal };
export type DocsGitOperation = DocsScope & DocsCandidate & DocsOperationInput & {
  readonly id: string;
  readonly stepId: string;
  readonly approvalStepId: string;
  readonly branch: string;
  readonly parent: string;
};

export interface DocsStore {
  read(scope: DocsScope, proposalId: string): Promise<DocDiffProposal | null>;
  pending(scope: DocsScope): Promise<DocsGitOperation | null>;
  claim(operation: DocsGitOperation): Promise<void>;
  failed(operation: DocsGitOperation, activity: DocsActivity): Promise<RunStep>;
  record(scope: DocsScope, stepId: string, activity: DocsActivity): Promise<RunStep>;
  mutateFeedback(scope: DocsScope, reference: DocsReviewReference, mutation: Pick<DocsTransition, 'create' | 'changes'>, timestamp: string): Promise<void>;
}

export interface DocsDependencies {
  readonly store: DocsStore;
  readonly git: DocsGitPort;
  readonly workspace: (run: Run) => Promise<DocsWorkspace & { provisionedBase?: string }>;
}

export function docsActivity(stepId: string, code: DocsActivity['code'], timestamp: string, proposalId?: string): DocsActivity {
  return docsActivitySchema.parse({ kind: 'docs', code, key: `${stepId}:${code}`, timestamp,
    ...(proposalId === undefined ? {} : { proposalId }) });
}

export function docsDispositions(result: DocsUpdateResult, items: readonly Feedback[], actor: NonModelPrincipal) {
  const open = new Map(items.filter(item => item.status === 'open' && item.target === 'docs' && item.tenant === actor.tenantId)
    .map(item => [item.id, item]));
  const declinedHumanIds: string[] = [];
  const changes = result.dispositions.map((disposition): DocsFeedbackChange => {
    const item = open.get(disposition.feedbackId);
    if (!item) throw new InvalidDocsResult();
    open.delete(item.id);
    if (disposition.status === 'declined' && item.thread[0]?.author.kind === 'human') declinedHumanIds.push(item.id);
    return disposition.status === 'fixed'
      ? { id: item.id, expected: 'open', next: 'addressed', actor, body: disposition.summary }
      : { id: item.id, expected: 'open', next: 'wont_fix', actor, body: disposition.reason };
  });
  if (open.size) throw new InvalidDocsResult();
  return { changes, declinedHumanIds };
}
