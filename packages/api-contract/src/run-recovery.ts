import { z } from 'zod';

import { verificationShaSchema } from './verification-activity.js';
import { runSchema } from './run.js';

export const runRecoveryPath = '/v1/runs/:id/recover' as const;
export const recoverRunSuccessStatusCode = 200 as const;

/** Operator-selectable recovery mode. Omitting the mode applies the recovery policy table. */
export const runRecoveryModeSchema = z.enum(['resume', 'start_over']);

/**
 * Exact-candidate recovery requires explicit Resume; ordinary mode remains optional.
 * A missing body is treated as `{}` by the route before parsing. Unknown fields fail validation.
 */
export const runRecoveryRequestSchema = z.union([
  z.object({ mode: runRecoveryModeSchema.optional() }).strict(),
  z.object({
    mode: z.literal('resume'),
    candidateRecovery: z.object({ failedStepId: z.string().min(1), candidateSha: verificationShaSchema }).strict()
  }).strict()
]);

export const runRecoveryResponseSchema = z.object({
  run: runSchema,
  mode: runRecoveryModeSchema
}).strict();

export type RunRecoveryMode = z.infer<typeof runRecoveryModeSchema>;
export type RunRecoveryRequest = z.infer<typeof runRecoveryRequestSchema>;
export type RunRecoveryResponse = z.infer<typeof runRecoveryResponseSchema>;
