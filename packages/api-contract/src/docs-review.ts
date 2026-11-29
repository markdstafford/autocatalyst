import { z } from 'zod';

export const docsNotReadyErrorCode = 'docs_not_ready' as const;
export const docsReadinessDetailsSchema = z.object({
  category: z.enum(['skill', 'route', 'provider'])
}).strict();
export type DocsReadinessCategory = z.infer<typeof docsReadinessDetailsSchema>['category'];
export const docsNotReadyResponseSchema = z.object({
  error: z.object({
    code: z.literal(docsNotReadyErrorCode),
    message: z.string().min(1),
    details: docsReadinessDetailsSchema
  })
});

export const DOCS_UPDATE_SCHEMA_ID = 'autocatalyst.docs_update.v1';
export const DOCS_MAX_EDITS = 100;
export const DOCS_MAX_TEXT_BYTES = 1024 * 1024;
export const DOCS_MAX_DIFF_BYTES = 2 * 1024 * 1024;

export const docsReviewReferenceSchema = z.object({
  proposalId: z.string().min(1),
  gateStepId: z.string().min(1)
}).strict();
export type DocsReviewReference = z.infer<typeof docsReviewReferenceSchema>;

export const docsEditOperationSchema = z.enum(['add', 'replace', 'delete']);
const path = z.string().min(1).max(4096);
const text = z.string().max(DOCS_MAX_TEXT_BYTES);
const edit = z.discriminatedUnion('operation', [
  z.object({ path, operation: z.literal('add'), text }).strict(),
  z.object({ path, operation: z.literal('replace'), text }).strict(),
  z.object({ path, operation: z.literal('delete') }).strict()
]);
const nonblank = z.string().trim().min(1);
const feedbackId = z.string().min(1);
export const docsUpdateResultSchema = z.object({
  agentEdits: z.array(edit).max(DOCS_MAX_EDITS),
  humanEdits: z.array(edit).max(DOCS_MAX_EDITS),
  dispositions: z.array(z.discriminatedUnion('status', [
    z.object({ feedbackId, status: z.literal('fixed'), summary: nonblank }).strict(),
    z.object({ feedbackId, status: z.literal('declined'), reason: nonblank }).strict()
  ]))
}).strict();
export type DocsUpdateResult = z.infer<typeof docsUpdateResultSchema>;
export type DocsEdit = z.infer<typeof edit>;

export const gitObjectIdSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
export const runDocDiffProposalPath = '/v1/runs/:id/doc-diff-proposal';
export const runDocDiffProposalSchema = z.object({
  docsReview: docsReviewReferenceSchema,
  producerStepId: z.string().min(1),
  implementationRevision: gitObjectIdSchema,
  reviewBaseRevision: gitObjectIdSchema,
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  diff: z.string().max(DOCS_MAX_DIFF_BYTES),
  files: z.array(z.object({ path, operation: docsEditOperationSchema }).strict()).max(DOCS_MAX_EDITS)
}).strict();
export type RunDocDiffProposal = z.infer<typeof runDocDiffProposalSchema>;
