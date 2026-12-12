import { z } from 'zod';

import { costSchema, inferenceSettingsSchema, ISSUE_COMMENT_COUNT_LIMIT, ISSUE_COMMENT_SCAN_LIMIT, issueCommentIdSchema, issueCommentOmissionsShape, modelIdentitySchema, sessionRoleSchema, tokenBreakdownSchema } from './domain-value-objects.js';

import { sessionUsageSchema, safeCountSchema } from './session-usage.js';
import { sessionCostGapSchema, sessionCostTotalsSchema } from './session-pricing.js';
import { priceBasisSchema } from './model-rate-table.js';

export const createSessionCostSchema = costSchema.extend({ usd: z.null().optional() });
const pricedCostSchema = costSchema.extend({
  usd: safeCountSchema.nullable(), basis: priceBasisSchema, complete: z.boolean(),
  rateVersionIds: z.array(z.string().min(1)), gaps: z.array(sessionCostGapSchema)
});
const compatibilityTokens = tokenBreakdownSchema.describe(
  'Compatibility projection: zero can be a placeholder, not a measured count. Use session usage for disjoint counts and missing states.'
);

export const sessionOutcomeSchema = z.enum(['succeeded', 'failed', 'cancelled', 'timeout']);

function requireCostTokensMatchSessionTokens<T extends { tokens: unknown; cost: { tokens: unknown } }>(value: T, context: z.RefinementCtx): void {
  try {
    const sessionTokens = tokenBreakdownSchema.parse(value.tokens);
    const costTokens = tokenBreakdownSchema.parse(value.cost.tokens);
    if (JSON.stringify(sessionTokens) !== JSON.stringify(costTokens)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['cost', 'tokens'], message: 'Session tokens and cost tokens must match.' });
    }
  } catch {
    // If tokens can't be parsed, other validators will catch it
  }
}

const issueNumber = z.number().int().positive();
export const issueCommentContextSchema = z.discriminatedUnion('source', [
  z.object({ issueNumber, source: z.literal('not_captured') }).strict(),
  z.object({
    issueNumber,
    source: z.enum(['intake', 'refresh']),
    readAt: z.string().datetime(),
    commentIds: z.array(issueCommentIdSchema).max(ISSUE_COMMENT_COUNT_LIMIT),
    bodyTruncatedIds: z.array(issueCommentIdSchema).max(ISSUE_COMMENT_COUNT_LIMIT),
    ...issueCommentOmissionsShape
  }).strict()
]).refine(context => {
  if (context.source === 'not_captured') return true;
  const { commentIds, bodyTruncatedIds, botsOmitted, commentsOmitted } = context;
  const clipped = new Set(bodyTruncatedIds);
  const orderedClipped = commentIds.filter(id => clipped.has(id));
  return commentIds.length + botsOmitted + commentsOmitted <= ISSUE_COMMENT_SCAN_LIMIT &&
    new Set(commentIds).size === commentIds.length &&
    orderedClipped.length === bodyTruncatedIds.length &&
    orderedClipped.every((id, index) => id === bodyTruncatedIds[index]);
}, 'Issue comment IDs must be unique and bounded, with clipped IDs in delivered order.');

export type IssueCommentContext = z.infer<typeof issueCommentContextSchema>;

const storedSession = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  // Deterministic per-run ordering. Monotonically increases (starting at 1) for each
  // persisted session in a run. Allocated by the persistence layer at insert time, so it
  // is present on the durable Session but intentionally absent from CreateSessionInput.
  sequence: z.number().int().min(1),
  phase: z.string().min(1).nullable(),
  step: z.string().min(1),
  role: sessionRoleSchema,
  round: z.number().int().min(0),
  model: modelIdentitySchema,
  inferenceSettings: inferenceSettingsSchema,
  startedAt: z.string().datetime(),
  endedAt: z.string().datetime().nullable(),
  durationMs: z.number().int().min(0).nullable(),
  tokens: compatibilityTokens,
  usageAvailable: z.boolean(),
  usage: sessionUsageSchema.optional(),
  issueCommentContext: issueCommentContextSchema.optional(),
  assistantTurnCount: z.number().int().min(0),
  toolCallCount: z.number().int().min(0),
  outcome: sessionOutcomeSchema,
  cost: costSchema.extend({ tokens: compatibilityTokens })
}).strict();

export const storedSessionSchema = storedSession.superRefine(requireCostTokensMatchSessionTokens);
export const sessionSchema = storedSession.extend({
  cost: z.union([pricedCostSchema.extend({ tokens: compatibilityTokens }), storedSession.shape.cost])
}).superRefine(requireCostTokensMatchSessionTokens);

export const createSessionInputSchema = z.object({
  runId: z.string().min(1),
  phase: z.string().min(1).nullable(),
  step: z.string().min(1),
  role: sessionRoleSchema,
  round: z.number().int().min(0),
  model: modelIdentitySchema,
  inferenceSettings: inferenceSettingsSchema,
  startedAt: z.string().datetime(),
  endedAt: z.string().datetime().nullable(),
  durationMs: z.number().int().min(0).nullable(),
  tokens: compatibilityTokens,
  usageAvailable: z.boolean(),
  usage: sessionUsageSchema.optional(),
  issueCommentContext: issueCommentContextSchema.optional(),
  assistantTurnCount: z.number().int().min(0),
  toolCallCount: z.number().int().min(0),
  outcome: sessionOutcomeSchema,
  cost: createSessionCostSchema
}).strict().superRefine(requireCostTokensMatchSessionTokens);

export const runSessionsPath = '/v1/runs/:id/sessions' as const;
export const listRunSessionsSuccessStatusCode = 200 as const;
export const runSessionListResponseSchema = z.object({
  sessions: z.array(sessionSchema),
  costTotals: sessionCostTotalsSchema.optional()
}).strict();
export type RunSessionListResponse = z.infer<typeof runSessionListResponseSchema>;

export type SessionOutcome = z.infer<typeof sessionOutcomeSchema>;
export type Session = z.infer<typeof sessionSchema>;
export type CreateSessionInput = z.infer<typeof createSessionInputSchema>;

export type StoredSession = z.infer<typeof storedSessionSchema>;
export type PricedSessionCost = z.infer<typeof pricedCostSchema>;
