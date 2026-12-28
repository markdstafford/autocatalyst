import { z } from 'zod';

import { runSchema } from './run.js';
import { nonModelPrincipalSchema, requireTenantMatchesOwner } from './domain-value-objects.js';

import { verificationShaSchema } from './verification-activity.js';

export const draftPullRequestBindingSchema = z.object({
  repository: z.string().min(1),
  base: z.string().min(1),
  headSha: verificationShaSchema
}).strict();
export type DraftPullRequestBinding = z.infer<typeof draftPullRequestBindingSchema>;

export const pullRequestStateSchema = z.enum(['open', 'merged', 'closed']);

export const pullRequestSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  owner: nonModelPrincipalSchema,
  tenant: z.string().min(1),
  provider: z.string().min(1),
  number: z.number().int().min(1),
  url: z.string().url(),
  state: pullRequestStateSchema,
  branch: z.string().min(1),
  publicationStage: z.enum(['draft', 'ready']).optional(),
  draft: draftPullRequestBindingSchema.optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
}).strict().superRefine(requireTenantMatchesOwner);

export const createPullRequestInputSchema = z.object({
  runId: z.string().min(1),
  owner: nonModelPrincipalSchema,
  tenant: z.string().min(1),
  provider: z.string().min(1),
  number: z.number().int().min(1),
  url: z.string().url(),
  state: pullRequestStateSchema,
  branch: z.string().min(1),
  draft: draftPullRequestBindingSchema.optional()
}).strict().superRefine(requireTenantMatchesOwner);

export const runPullRequestPath = '/v1/runs/:id/pull-request' as const;
export const getRunPullRequestSuccessStatusCode = 200 as const;
export const runPullRequestResponseSchema = z.object({
  pullRequest: pullRequestSchema
}).strict();
export type RunPullRequestResponse = z.infer<typeof runPullRequestResponseSchema>;

export type PullRequestState = z.infer<typeof pullRequestStateSchema>;
export type PullRequest = z.infer<typeof pullRequestSchema>;
export type CreatePullRequestInput = z.infer<typeof createPullRequestInputSchema>;

export const runPullRequestRefreshPath = '/v1/runs/:id/pull-request/refresh' as const;
export const refreshRunPullRequestSuccessStatusCode = 200 as const;
export const runPullRequestRefreshRequestSchema = z.object({}).strict();
export const runPullRequestRefreshResponseSchema = z.object({
  pullRequest: pullRequestSchema,
  run: runSchema
}).strict();
export type RunPullRequestRefreshRequest = z.infer<typeof runPullRequestRefreshRequestSchema>;
export type RunPullRequestRefreshResponse = z.infer<typeof runPullRequestRefreshResponseSchema>;

export const pullRequestCheckFailureReasonSchema = z.enum([
  'credential_missing', 'authentication_failed', 'not_found', 'provider_unavailable'
]);
export type PullRequestCheckFailureReason = z.infer<typeof pullRequestCheckFailureReasonSchema>;
export const pullRequestCheckFailedErrorCode = 'pull_request_check_failed' as const;
export const pullRequestCheckFailedMessage = 'Could not check the pull request.' as const;
export const pullRequestCheckFailedResponseSchema = z.object({
  error: z.object({
    code: z.literal(pullRequestCheckFailedErrorCode),
    message: z.literal(pullRequestCheckFailedMessage),
    details: z.object({ reason: pullRequestCheckFailureReasonSchema }).strict()
  }).strict()
}).strict();


export const runPullRequestLinkPath = '/v1/runs/:id/pull-request/link' as const;
export const linkRunPullRequestSuccessStatusCode = 200 as const;
export const githubPullRequestUrlPattern = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/u;
export function parseGitHubPullRequestUrl(url: string): { repository: string; number: number } | null {
  const match = githubPullRequestUrlPattern.exec(url);
  const number = Number(match?.[3]);
  if (!match || match[0] !== url || !Number.isSafeInteger(number) || match[2] === '.' || match[2] === '..') return null;
  return { repository: `${match[1]}/${match[2]}`.toLowerCase(), number };
}

export const linkRunPullRequestRequestSchema = z.object({
  url: z.string().max(512).regex(githubPullRequestUrlPattern).refine(url => parseGitHubPullRequestUrl(url) !== null)
}).strict();
export const linkRunPullRequestResponseSchema = runPullRequestRefreshResponseSchema;
export const linkRunPullRequestConflictReasonSchema = z.enum([
  'run_ineligible', 'run_busy', 'binding_changed', 'wrong_repository', 'wrong_base_branch',
  'pr_not_merged', 'work_not_proven', 'previous_pr_merged', 'pr_owned_by_another_run'
]);
export const linkRunPullRequestConflictResponseSchema = z.object({
  error: z.object({
    code: z.literal('conflict'), message: z.string(),
    details: z.object({ reason: linkRunPullRequestConflictReasonSchema }).strict()
  }).strict()
}).strict();
export type LinkRunPullRequestRequest = z.infer<typeof linkRunPullRequestRequestSchema>;
export type LinkRunPullRequestResponse = z.infer<typeof linkRunPullRequestResponseSchema>;
export type LinkRunPullRequestConflictReason = z.infer<typeof linkRunPullRequestConflictReasonSchema>;
