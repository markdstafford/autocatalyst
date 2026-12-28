import { linkRunPullRequestRequestSchema, linkRunPullRequestConflictResponseSchema, runPullRequestLinkPath, linkRunPullRequestSuccessStatusCode } from './pull-request.js';
import { verificationLogParamsSchema, verificationLogQuerySchema } from './verification-activity.js';
import { docsNotReadyResponseSchema, runDocDiffProposalPath, runDocDiffProposalSchema } from './docs-review.js';
import {
  runTestingGuideResultsPath, runTestResultsPath, runTestResultsResponseSchema,
  saveTestingGuideResultsRequestSchema, testingGuideResultsSchema
} from './test-result.js';
import { runTestingGuidePath, testingGuideSchema } from './testing-guide.js';
import {
  OpenAPIRegistry,
  OpenApiGeneratorV3,
  extendZodWithOpenApi
} from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { archiveRunPath, cancelRunPath, unarchiveRunPath, setRunStepPath, renameRunPath,
  emptyRunActionRequestSchema, renameRunRequestSchema, setRunStepRequestSchema, runActionResponseSchema
} from './run-operator-actions.js';
import { runStateTransitionEventSchema } from './run-events.js';
import { runArchiveFilterSchema } from './run.js';

import {
  configurationRecordCollectionPath,
  configurationRecordIdParamsSchema,
  configurationRecordListResponseSchema,
  configurationRecordResponseSchema,
  createConfigurationRecordRequestSchema,
  createConfigurationRecordSuccessStatusCode,
  updateConfigurationRecordRequestSchema
} from './configuration-record.js';
import {
  conversationCollectionPath,
  createConversationSuccessStatusCode,
  createConversationWithFirstRunRequestSchema,
  createConversationWithFirstRunResponseSchema
} from './conversation-ingress.js';
import { candidateRefusalDetailsSchema } from './exact-candidate.js';
import { errorResponseSchema } from './errors.js';
import { degradedHealthStatusCode, healthResponseSchema } from './health.js';
import { intakeBadRequestResponseSchema } from './intake-errors.js';
import { principalDiagnosticPath, principalDiagnosticResponseSchema } from './principal.js';
import {
  createProbeResourceRequestSchema,
  createProbeResourceSuccessStatusCode,
  probeResourceCollectionPath,
  probeResourceIdParamsSchema,
  probeResourceSchema
} from './probe-resource.js';
import {
  getRunSuccessStatusCode,
  listRunsSuccessStatusCode,
  runCollectionPath,
  runIdParamsSchema,
  runListResponseSchema,
  runSchema
} from './run.js';
import {
  listRunStepsSuccessStatusCode,
  runStepListResponseSchema
} from './run-step.js';
import {
  createSecretRequestSchema,
  createSecretResponseSchema,
  createSecretSuccessStatusCode,
  secretCollectionPath
} from './secret.js';
import {
  createProjectRequestSchema,
  createProjectSuccessStatusCode,
  getProjectSuccessStatusCode,
  listProjectsSuccessStatusCode,
  projectAgentSandboxSchema,
  projectCollectionPath,
  projectIdParamsSchema,
  projectListResponseSchema,
  projectResponseSchema,
  updateProjectRequestSchema,
  updateProjectSuccessStatusCode
} from './project.js';
import {
  lookupProjectIssueSuccessStatusCode,
  projectIssueLookupResponseSchema,
  projectIssueNotFoundResponseSchema,
  projectIssuePath,
  projectIssuePathParamsSchema
} from './project-issue.js';
import { eventsStreamPath } from './sse.js';
import {
  runSpecPath,
  runSpecResponseSchema,
  getRunSpecSuccessStatusCode
} from './run-spec.js';
import {
  runFeedbackPath,
  createRunFeedbackRequestSchema,
  runFeedbackListResponseSchema,
  createRunFeedbackSuccessStatusCode,
  listRunFeedbackSuccessStatusCode,
  feedbackSchema,
  feedbackResponseSchema,
  runFeedbackThreadPath,
  appendRunFeedbackThreadRequestSchema,
  appendRunFeedbackThreadSuccessStatusCode,
  runFeedbackThreadParamsSchema,
  updateRunFeedbackPath,
  updateRunFeedbackParamsSchema,
  updateRunFeedbackRequestSchema,
  updateRunFeedbackSuccessStatusCode
} from './feedback.js';
import {
  createRunReplySuccessStatusCode,
  runRepliesPath,
  runReplyRequestSchema,
  runReplyResponseSchema
} from './run-replies.js';
import {
  recoverRunSuccessStatusCode,
  runRecoveryPath,
  runRecoveryRequestSchema,
  runRecoveryResponseSchema
} from './run-recovery.js';
import { getRunWorkflowSuccessStatusCode, runWorkflowPath, runWorkflowResponseSchema } from './run-workflow.js';
import {
  pullRequestReconciliationPath,
  pullRequestReconciliationResponseSchema,
  reconcilePullRequestsSuccessStatusCode
} from './pr-reconciliation.js';
import {
  getRunPullRequestSuccessStatusCode,
  pullRequestCheckFailedResponseSchema,
  refreshRunPullRequestSuccessStatusCode,
  runPullRequestRefreshPath,
  runPullRequestRefreshRequestSchema,
  runPullRequestRefreshResponseSchema,
  runPullRequestPath,
  runPullRequestResponseSchema
} from './pull-request.js';
import {
  listRunSessionsSuccessStatusCode,
  runSessionListResponseSchema,
  runSessionsPath
} from './session.js';

extendZodWithOpenApi(z);

export const openApiDocumentPath = '/v1/openapi.json';
export const apiReferencePath = '/docs';

export interface OpenApiDocument {
  readonly openapi: string;
  readonly info: { readonly title: string; readonly version: string };
  readonly paths: Record<string, Record<string, unknown>>;
  readonly components?: Record<string, unknown>;
}

function jsonResponse(schema: z.ZodTypeAny, description: string) {
  return {
    description,
    content: {
      'application/json': {
        schema
      }
    }
  };
}

export function generateOpenApiDocument(): OpenApiDocument {
  const registry = new OpenAPIRegistry();

  registry.registerComponent('securitySchemes', 'bearerAuth', {
    type: 'http',
    scheme: 'bearer'
  });

  registry.registerPath({
    method: 'get',
    path: openApiDocumentPath,
    summary: 'Read the OpenAPI document',
    description: 'The API contract bundled with this control plane.',
    security: [],
    responses: {
      200: jsonResponse(z.object({
        openapi: z.string(),
        info: z.object({ title: z.string(), version: z.string() }).passthrough(),
        paths: z.record(z.object({}).passthrough())
      }).passthrough(), 'The OpenAPI document.')
    }
  });

  registry.registerPath({
    method: 'get',
    path: apiReferencePath,
    summary: 'Browse the API reference',
    description: 'A standalone, read-only reference for this control plane.',
    security: [],
    responses: {
      200: {
        description: 'The API reference page.',
        content: { 'text/html': { schema: z.string() } }
      }
    }
  });

  const HealthResponse = registry.register('HealthResponse', healthResponseSchema);
  const ErrorResponse = registry.register('ErrorResponse', errorResponseSchema);
  const IntakeBadRequestResponse = registry.register('IntakeBadRequestResponse', intakeBadRequestResponseSchema);
  const ProjectIssueNotFoundResponse = registry.register('ProjectIssueNotFoundResponse', projectIssueNotFoundResponseSchema);
  const ProjectIssueLookupResponse = registry.register('ProjectIssueLookupResponse', projectIssueLookupResponseSchema);
  const CreateProbeResourceRequest = registry.register(
    'CreateProbeResourceRequest',
    createProbeResourceRequestSchema
  );
  const ProbeResource = registry.register('ProbeResource', probeResourceSchema);
  const ProbeResourceIdParams = registry.register('ProbeResourceIdParams', probeResourceIdParamsSchema);
  const PrincipalDiagnosticResponse = registry.register('PrincipalDiagnosticResponse', principalDiagnosticResponseSchema);
  const CreateConfigurationRecordRequest = registry.register('CreateConfigurationRecordRequest', createConfigurationRecordRequestSchema);
  const UpdateConfigurationRecordRequest = registry.register('UpdateConfigurationRecordRequest', updateConfigurationRecordRequestSchema);
  const ConfigurationRecord = registry.register('ConfigurationRecord', configurationRecordResponseSchema);
  const ConfigurationRecordListResponse = registry.register('ConfigurationRecordListResponse', configurationRecordListResponseSchema);
  const ConfigurationRecordIdParams = registry.register('ConfigurationRecordIdParams', configurationRecordIdParamsSchema);
  const CreateSecretRequest = registry.register('CreateSecretRequest', createSecretRequestSchema);
  const CreateSecretResponse = registry.register('CreateSecretResponse', createSecretResponseSchema);
  const CreateConversationWithFirstRunRequest = registry.register(
    'CreateConversationWithFirstRunRequest',
    createConversationWithFirstRunRequestSchema
  );
  const CreateConversationWithFirstRunResponse = registry.register(
    'CreateConversationWithFirstRunResponse',
    createConversationWithFirstRunResponseSchema
  );
  const Run = registry.register('Run', runSchema);
  const RunListResponse = registry.register('RunListResponse', runListResponseSchema);
  registry.register('RunStateTransitionEvent', runStateTransitionEventSchema);
  const RunIdParams = registry.register('RunIdParams', runIdParamsSchema);
  registry.registerPath({
    method: 'get',
    path: '/v1/runs/{id}/steps/{stepId}/verification-logs/{commandIndex}',
    security: [{ bearerAuth: [] }],
    request: { params: verificationLogParamsSchema, query: verificationLogQuerySchema },
    responses: {
      200: {
        description: 'Retained phase log attachment.',
        headers: {
          'Content-Disposition': { schema: { type: 'string', example: 'attachment; filename="verification.log"' } },
          'X-Content-Type-Options': { schema: { type: 'string', example: 'nosniff' } },
          'Cache-Control': { schema: { type: 'string', example: 'no-store' } }
        },
        content: { 'text/plain': { schema: z.string() } }
      },
      400: jsonResponse(ErrorResponse, 'Invalid request.'), 401: jsonResponse(ErrorResponse, 'Unauthenticated.'),
      403: jsonResponse(ErrorResponse, 'Not authorized.'), 404: jsonResponse(ErrorResponse, 'No recorded phase log.'),
      410: jsonResponse(ErrorResponse, 'Recorded phase log is no longer retained.'), 500: jsonResponse(ErrorResponse, 'Unexpected I/O failure.')
    }
  });
  const RunStepListResponse = registry.register('RunStepListResponse', runStepListResponseSchema);
  const TestingGuideResults = registry.register('TestingGuideResults', testingGuideResultsSchema);
  const SaveTestingGuideResultsRequest = registry.register('SaveTestingGuideResultsRequest', saveTestingGuideResultsRequestSchema);
  const RunTestResultsResponse = registry.register('RunTestResultsResponse', runTestResultsResponseSchema);
  const TestingGuide = registry.register('TestingGuide', testingGuideSchema);
  const RunSpecResponse = registry.register('RunSpecResponse', runSpecResponseSchema);
  const CreateRunFeedbackRequest = registry.register('CreateRunFeedbackRequest', createRunFeedbackRequestSchema);
  const RunFeedbackListResponse = registry.register('RunFeedbackListResponse', runFeedbackListResponseSchema);
  const Feedback = registry.register('Feedback', feedbackSchema);
  const FeedbackResponse = registry.register('FeedbackResponse', feedbackResponseSchema);
  const AppendRunFeedbackThreadRequest = registry.register('AppendRunFeedbackThreadRequest', appendRunFeedbackThreadRequestSchema);
  const RunFeedbackThreadParams = registry.register('RunFeedbackThreadParams', runFeedbackThreadParamsSchema);
  const UpdateRunFeedbackParams = registry.register('UpdateRunFeedbackParams', updateRunFeedbackParamsSchema);
  const UpdateRunFeedbackRequest = registry.register('UpdateRunFeedbackRequest', updateRunFeedbackRequestSchema);
  const DocsNotReadyResponse = registry.register('DocsNotReadyResponse', docsNotReadyResponseSchema);
  const ExactCandidateConflict = registry.register('ExactCandidateConflict', z.object({
    error: z.object({ code: z.literal('conflict'), message: z.string(), details: candidateRefusalDetailsSchema }).strict()
  }).strict());
  const RunWriteConflict = z.union([ExactCandidateConflict, DocsNotReadyResponse, ErrorResponse]);
  const RunReplyRequest = registry.register('RunReplyRequest', runReplyRequestSchema);
  const RunReplyResponse = registry.register('RunReplyResponse', runReplyResponseSchema);
  const RunReplyParams = registry.register('RunReplyParams', z.object({ id: z.string().min(1) }).strict());
  const RunWorkflowResponse = registry.register('RunWorkflowResponse', runWorkflowResponseSchema);
  const RunRecoveryRequest = registry.register('RunRecoveryRequest', runRecoveryRequestSchema);
  const RunRecoveryResponse = registry.register('RunRecoveryResponse', runRecoveryResponseSchema);
  const RunRecoveryParams = registry.register('RunRecoveryParams', z.object({ id: z.string().min(1) }).strict());
  const PullRequestReconciliationResponse = registry.register('PullRequestReconciliationResponse', pullRequestReconciliationResponseSchema);
  const RunPullRequestResponse = registry.register('RunPullRequestResponse', runPullRequestResponseSchema);
  const LinkRunPullRequestRequest = registry.register('LinkRunPullRequestRequest', linkRunPullRequestRequestSchema);
  const LinkRunPullRequestConflict = registry.register('LinkRunPullRequestConflict', linkRunPullRequestConflictResponseSchema);
  const RunPullRequestRefreshRequest = registry.register('RunPullRequestRefreshRequest', runPullRequestRefreshRequestSchema);
  const RunPullRequestRefreshResponse = registry.register('RunPullRequestRefreshResponse', runPullRequestRefreshResponseSchema);
  const PullRequestCheckFailedResponse = registry.register('PullRequestCheckFailedResponse', pullRequestCheckFailedResponseSchema);
  const RunSessionListResponse = registry.register('RunSessionListResponse', runSessionListResponseSchema);
  registry.register('ProjectAgentSandbox', projectAgentSandboxSchema);
  const CreateProjectRequest = registry.register('CreateProjectRequest', createProjectRequestSchema);
  const UpdateProjectRequest = registry.register('UpdateProjectRequest', updateProjectRequestSchema);
  const Project = registry.register('Project', projectResponseSchema);
  const ProjectListResponse = registry.register('ProjectListResponse', projectListResponseSchema);
  const ProjectIdParams = registry.register('ProjectIdParams', projectIdParamsSchema);

  registry.registerPath({
    method: 'get',
    path: '/health',
    tags: ['operations'],
    responses: {
      200: jsonResponse(HealthResponse, 'The process is live and the database is reachable.'),
      [degradedHealthStatusCode]: jsonResponse(
        HealthResponse,
        'The process is live and the database is unreachable.'
      )
    }
  });

  registry.registerPath({
    method: 'post',
    path: probeResourceCollectionPath,
    tags: ['probe-resources'],
    request: {
      body: {
        content: {
          'application/json': {
            schema: CreateProbeResourceRequest
          }
        }
      }
    },
    responses: {
      [createProbeResourceSuccessStatusCode]: jsonResponse(ProbeResource, 'Created probe resource.'),
      400: jsonResponse(ErrorResponse, 'Validation error.')
    }
  });

  registry.registerPath({
    method: 'get',
    path: `${probeResourceCollectionPath}/{id}`,
    tags: ['probe-resources'],
    request: {
      params: ProbeResourceIdParams
    },
    responses: {
      200: jsonResponse(ProbeResource, 'Probe resource.'),
      404: jsonResponse(ErrorResponse, 'Probe resource not found.')
    }
  });

  registry.registerPath({
    method: 'get',
    path: eventsStreamPath,
    tags: ['events'],
    responses: {
      200: {
        description: 'SSE connection that stays open for future run events.',
        content: {
          'text/event-stream': {
            schema: { type: 'string' }
          }
        }
      }
    }
  });

  // GET /v1/principal
  registry.registerPath({
    method: 'get',
    path: principalDiagnosticPath,
    tags: ['principal'],
    responses: {
      200: jsonResponse(PrincipalDiagnosticResponse, 'Resolved principal.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.')
    }
  });

  // POST /v1/configuration-records
  registry.registerPath({
    method: 'post',
    path: configurationRecordCollectionPath,
    tags: ['configuration-records'],
    request: {
      body: { content: { 'application/json': { schema: CreateConfigurationRecordRequest } } }
    },
    responses: {
      409: jsonResponse(ErrorResponse, 'Rate publication conflict.'),
      [createConfigurationRecordSuccessStatusCode]: jsonResponse(ConfigurationRecord, 'Created configuration record.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      400: jsonResponse(ErrorResponse, 'Validation error.')
    }
  });

  // GET /v1/configuration-records
  registry.registerPath({
    method: 'get',
    path: configurationRecordCollectionPath,
    tags: ['configuration-records'],
    responses: {
      200: jsonResponse(ConfigurationRecordListResponse, 'List of configuration records.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.')
    }
  });

  // GET /v1/configuration-records/{id}
  registry.registerPath({
    method: 'get',
    path: `${configurationRecordCollectionPath}/{id}`,
    tags: ['configuration-records'],
    request: { params: ConfigurationRecordIdParams },
    responses: {
      200: jsonResponse(ConfigurationRecord, 'Configuration record.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      404: jsonResponse(ErrorResponse, 'Configuration record not found.')
    }
  });

  // PATCH /v1/configuration-records/{id}
  registry.registerPath({
    method: 'patch',
    path: `${configurationRecordCollectionPath}/{id}`,
    tags: ['configuration-records'],
    request: {
      params: ConfigurationRecordIdParams,
      body: { content: { 'application/json': { schema: UpdateConfigurationRecordRequest } } }
    },
    responses: {
      409: jsonResponse(ErrorResponse, 'Rate revisions are immutable.'),
      200: jsonResponse(ConfigurationRecord, 'Updated configuration record.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      400: jsonResponse(ErrorResponse, 'Validation error.'),
      404: jsonResponse(ErrorResponse, 'Configuration record not found.')
    }
  });

  // DELETE /v1/configuration-records/{id}
  registry.registerPath({
    method: 'delete',
    path: `${configurationRecordCollectionPath}/{id}`,
    tags: ['configuration-records'],
    request: { params: ConfigurationRecordIdParams },
    responses: {
      204: { description: 'Deleted configuration record.' },
      409: jsonResponse(ErrorResponse, 'Rate revisions are immutable.'),
      400: jsonResponse(ErrorResponse, 'Validation error.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      404: jsonResponse(ErrorResponse, 'Configuration record not found.')
    }
  });

  // POST /v1/secrets
  registry.registerPath({
    method: 'post',
    path: secretCollectionPath,
    tags: ['secrets'],
    request: {
      body: { content: { 'application/json': { schema: CreateSecretRequest } } }
    },
    responses: {
      [createSecretSuccessStatusCode]: jsonResponse(CreateSecretResponse, 'Created secret handle.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      400: jsonResponse(ErrorResponse, 'Validation error or secret store locked.')
    }
  });

  // POST /v1/projects
  registry.registerPath({
    method: 'post',
    path: projectCollectionPath,
    tags: ['projects'],
    request: {
      body: { content: { 'application/json': { schema: CreateProjectRequest } } }
    },
    responses: {
      [createProjectSuccessStatusCode]: jsonResponse(Project, 'Created project.'),
      400: jsonResponse(ErrorResponse, 'Validation error, unsafe URL, or forbidden field.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      403: jsonResponse(ErrorResponse, 'Forbidden (model principal or policy denial).'),
      409: jsonResponse(ErrorResponse, 'Host repository binding already exists in the tenant.'),
      422: jsonResponse(ErrorResponse, 'A credential reference points at no stored secret.')
    }
  });

  // GET /v1/projects
  registry.registerPath({
    method: 'get',
    path: projectCollectionPath,
    tags: ['projects'],
    responses: {
      [listProjectsSuccessStatusCode]: jsonResponse(ProjectListResponse, 'List of projects for the authenticated tenant.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      403: jsonResponse(ErrorResponse, 'Forbidden.')
    }
  });

  // GET /v1/projects/{id}
  registry.registerPath({
    method: 'get',
    path: `${projectCollectionPath}/{id}`,
    tags: ['projects'],
    request: { params: ProjectIdParams },
    responses: {
      [getProjectSuccessStatusCode]: jsonResponse(Project, 'Project.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      404: jsonResponse(ErrorResponse, 'Project not found or in another tenant.')
    }
  });

  registry.registerPath({
    method: 'get',
    path: projectIssuePath.replace(/:(\w+)/gu, '{$1}'),
    tags: ['projects'],
    security: [{ bearerAuth: [] }],
    request: { params: projectIssuePathParamsSchema },
    responses: {
      [lookupProjectIssueSuccessStatusCode]: jsonResponse(ProjectIssueLookupResponse, 'Issue summary and derived work kind.'),
      400: jsonResponse(IntakeBadRequestResponse, 'Validation error or issue intake routing error.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      403: jsonResponse(ErrorResponse, 'Forbidden (model principal or policy denial).'),
      404: jsonResponse(ProjectIssueNotFoundResponse, 'Project is absent or inaccessible, or the issue was not found.'),
      500: jsonResponse(ErrorResponse, 'Internal server error.')
    }
  });

  // PATCH /v1/projects/{id}
  registry.registerPath({
    method: 'patch',
    path: `${projectCollectionPath}/{id}`,
    tags: ['projects'],
    request: {
      params: ProjectIdParams,
      body: { content: { 'application/json': { schema: UpdateProjectRequest } } }
    },
    responses: {
      [updateProjectSuccessStatusCode]: jsonResponse(Project, 'Updated project.'),
      400: jsonResponse(ErrorResponse, 'Validation error or immutable/forbidden field.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      403: jsonResponse(ErrorResponse, 'Forbidden (model principal or policy denial).'),
      404: jsonResponse(ErrorResponse, 'Project not found or in another tenant.'),
      422: jsonResponse(ErrorResponse, 'A written credential reference points at no stored secret.')
    }
  });

  // POST /v1/conversations
  registry.registerPath({
    method: 'post',
    path: conversationCollectionPath,
    tags: ['conversations'],
    request: {
      body: { content: { 'application/json': { schema: CreateConversationWithFirstRunRequest } } }
    },
    responses: {
      [createConversationSuccessStatusCode]: jsonResponse(CreateConversationWithFirstRunResponse, 'Created conversation with first run.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      400: jsonResponse(IntakeBadRequestResponse, 'Validation error or issue intake routing error.'),
      409: jsonResponse(RunWriteConflict, 'Conflict or documentation review not ready.')
    }
  });

  // GET /v1/runs
  const commaFilterParam = (name: string, description: string) =>
    z.string().optional().openapi({
      param: { name, in: 'query', style: 'form', explode: false, required: false },
      description
    });
  registry.registerPath({
    method: 'get',
    path: runCollectionPath,
    tags: ['runs'],
    request: {
      query: z.object({
        archived: runArchiveFilterSchema.optional().openapi({ description: 'Archive visibility; defaults to exclude.' }),
        status: commaFilterParam(
          'status',
          'Comma-separated run statuses (in_progress, done, failed, canceled). Items within the field combine with OR.'
        ),
        waitingOn: commaFilterParam(
          'waitingOn',
          'Comma-separated waiting-on classes (system, ai, human, none). Items within the field combine with OR.'
        ),
        workKind: commaFilterParam(
          'workKind',
          'Comma-separated work kinds (feature, enhancement, bug, chore, file_issue, question). Items within the field combine with OR.'
        ),
        projectId: commaFilterParam(
          'projectId',
          'Comma-separated project ids. Items within the field combine with OR; ids the tenant does not own yield an empty page.'
        ),
        limit: z.coerce.number().int().optional().openapi({
          param: { name: 'limit', in: 'query', required: false },
          description: 'Page size, default and maximum 100.'
        }),
        cursor: z.string().optional().openapi({
          param: { name: 'cursor', in: 'query', required: false },
          description: 'Opaque cursor from a previous page\'s nextCursor. Malformed cursors return 400.'
        })
      })
    },
    responses: {
      [listRunsSuccessStatusCode]: jsonResponse(RunListResponse, 'One page of runs for the authenticated tenant, with nextCursor when more rows match.'),
      400: jsonResponse(ErrorResponse, 'Validation error (unknown field, invalid filter value, bad limit, or malformed cursor).'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      403: jsonResponse(ErrorResponse, 'Forbidden.')
    }
  });

  // GET /v1/runs/{id}
  registry.registerPath({
    method: 'get',
    path: '/v1/runs/{id}',
    tags: ['runs'],
    request: { params: RunIdParams },
    responses: {
      [getRunSuccessStatusCode]: jsonResponse(Run, 'Run.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      404: jsonResponse(ErrorResponse, 'Run not found.')
    }
  });

  registry.registerPath({
    method: 'get',
    path: runWorkflowPath.replace(':id', '{id}'),
    tags: ['runs'],
    summary: 'Read the workflow definition for a run',
    description: 'Phase labels, expected steps, off-path steps, and transitions. Independent of run progress and step history.',
    security: [{ bearerAuth: [] }],
    request: { params: RunIdParams },
    responses: {
      [getRunWorkflowSuccessStatusCode]: jsonResponse(RunWorkflowResponse, 'Run workflow definition.'),
      400: jsonResponse(ErrorResponse, 'Invalid run ID.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      403: jsonResponse(ErrorResponse, 'Forbidden by policy or model principal.'),
      404: jsonResponse(ErrorResponse, 'Run not found in the authenticated tenant.'),
      500: jsonResponse(ErrorResponse, 'Internal server error.')
    }
  });

  // GET /v1/runs/{id}/steps
  registry.registerPath({
    method: 'get',
    path: '/v1/runs/{id}/steps',
    tags: ['runs'],
    request: { params: RunIdParams },
    responses: {
      [listRunStepsSuccessStatusCode]: jsonResponse(RunStepListResponse, 'List of run steps, including repairRecovery evidence and available actions when applicable.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      404: jsonResponse(ErrorResponse, 'Run not found.')
    }
  });

  // GET /v1/runs/{id}/events (SSE)
  registry.registerPath({
    method: 'get',
    path: '/v1/runs/{id}/events',
    tags: ['runs'],
    request: {
      params: RunIdParams,
      query: z.object({
        replay: z.enum(['retained']).optional().openapi({
          description: 'When set to "retained", replay all retained events for the run from the beginning before streaming live events. Omit to receive live events only (default).'
        })
      })
    },
    responses: {
      200: {
        description: 'SSE stream. The JSON data for run_state_transition frames follows the RunStateTransitionEvent schema.',
        content: {
          'text/event-stream': {
            schema: { type: 'string' }
          }
        }
      },
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      404: jsonResponse(ErrorResponse, 'Run not found.')
    }
  });

  // GET /v1/runs/{id}/spec
  registry.registerPath({
    method: 'get',
    path: runSpecPath.replace(':id', '{id}') as '/v1/runs/{id}/spec',
    tags: ['runs'],
    request: { params: RunIdParams },
    responses: {
      [getRunSpecSuccessStatusCode]: jsonResponse(RunSpecResponse, 'Current spec for the run.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      404: jsonResponse(ErrorResponse, 'Run or spec not found.'),
      500: jsonResponse(ErrorResponse, 'Internal server error.')
    }
  });

  registry.registerPath({
    method: 'get',
    path: runDocDiffProposalPath.replace(':id', '{id}'),
    tags: ['runs'],
    request: { params: RunIdParams },
    responses: {
      200: jsonResponse(registry.register('RunDocDiffProposal', runDocDiffProposalSchema), 'Active human-owned documentation diff.'),
      400: jsonResponse(ErrorResponse, 'Validation error.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      403: jsonResponse(ErrorResponse, 'Forbidden.'),
      404: jsonResponse(ErrorResponse, 'Run or active proposal not found.'),
      409: jsonResponse(ErrorResponse, 'The exact review base is stale or a documentation apply awaits reconciliation.'),
      500: jsonResponse(ErrorResponse, 'Internal server error.')
    }
  });

  registry.registerPath({
    method: 'get',
    path: runTestingGuidePath.replace(':id', '{id}'),
    tags: ['runs'],
    request: { params: RunIdParams },
    responses: {
      200: jsonResponse(TestingGuide, 'Latest testing guide for the run.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      403: jsonResponse(ErrorResponse, 'Forbidden.'),
      404: jsonResponse(ErrorResponse, 'Run or testing guide not found.'),
      500: jsonResponse(ErrorResponse, 'Internal server error.')
    }
  });

  const testingResultsErrors = {
    400: jsonResponse(ErrorResponse, 'Validation error.'),
    401: jsonResponse(ErrorResponse, 'Unauthorized.'),
    403: jsonResponse(ErrorResponse, 'Forbidden.'),
    500: jsonResponse(ErrorResponse, 'Internal server error.')
  };

  registry.registerPath({
    method: 'get',
    path: runTestingGuideResultsPath.replace(':id', '{id}'),
    tags: ['runs'],
    request: { params: RunIdParams },
    responses: {
      ...testingResultsErrors,
      200: jsonResponse(TestingGuideResults, 'Current working or seeded pass at implementation review; latest final pass elsewhere.'),
      404: jsonResponse(ErrorResponse, 'Run, testing guide, or guide-backed final result not found.'),
      409: jsonResponse(ErrorResponse, 'The implementation review occurrence changed.')
    }
  });

  registry.registerPath({
    method: 'put',
    path: runTestingGuideResultsPath.replace(':id', '{id}'),
    tags: ['runs'],
    description: 'Replace the mark and note for each named item. Use null to clear a field. Item IDs must be distinct.',
    request: {
      params: RunIdParams,
      body: { content: { 'application/json': { schema: SaveTestingGuideResultsRequest } } }
    },
    responses: {
      ...testingResultsErrors,
      200: jsonResponse(TestingGuideResults, 'Saved working pass, in guide order.'),
      404: jsonResponse(ErrorResponse, 'Run or testing guide not found.'),
      409: jsonResponse(ErrorResponse, 'Outside implementation review, occurrence changed, or stale revision. Stale revision details: { code: "stale_guide_revision", latestGuideRevision }.'),
      422: jsonResponse(ErrorResponse, 'unknown_test_items. Details: { unknownItemIds }.')
    }
  });

  registry.registerPath({
    method: 'get',
    path: runTestResultsPath.replace(':id', '{id}'),
    tags: ['runs'],
    request: { params: RunIdParams },
    responses: {
      ...testingResultsErrors,
      200: jsonResponse(RunTestResultsResponse, 'Legacy results, then final passes in occurrence order, then the working pass if present.'),
      404: jsonResponse(ErrorResponse, 'Run not found.')
    }
  });

  // POST /v1/runs/{id}/feedback
  registry.registerPath({
    method: 'post',
    path: runFeedbackPath.replace(':id', '{id}') as '/v1/runs/{id}/feedback',
    tags: ['runs'],
    summary: 'Create run feedback',
    description:
      'Creates spec feedback. The anchor is optional: omit it for target-level comments. A present ' +
      'spec anchor must be an artifact_range for the current spec artifact whose code-point offsets ' +
      'reproduce its quotedText exactly, or the request is rejected with 422 invalid_feedback_anchor. ' +
      'Use target implementation with title and body and no anchor to raise feedback without leaving implementation review. ' +
      'Use target docs with the current docsReview reference, title and body to comment without leaving docs review.',
    request: {
      params: RunIdParams,
      body: { content: { 'application/json': { schema: CreateRunFeedbackRequest } } }
    },
    responses: {
      [createRunFeedbackSuccessStatusCode]: jsonResponse(Feedback, 'Created feedback item.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      400: jsonResponse(ErrorResponse, 'Validation error.'),
      403: jsonResponse(ErrorResponse, 'Forbidden.'),
      404: jsonResponse(ErrorResponse, 'Run not found or run has no spec artifact for its work kind.'),
      409: jsonResponse(ErrorResponse, 'Feedback requires the active implementation or docs review occurrence.'),
      422: jsonResponse(ErrorResponse, 'invalid_feedback_anchor. details.reason is one of wrong_kind, wrong_artifact, out_of_range, missing_quoted_text, text_mismatch.')
    }
  });

  // GET /v1/runs/{id}/feedback
  registry.registerPath({
    method: 'get',
    path: runFeedbackPath.replace(':id', '{id}') as '/v1/runs/{id}/feedback',
    tags: ['runs'],
    description:
      'Lists run feedback. Spec anchors with quotedText are reconciled against the current spec: ' +
      'moved quotes return repaired offsets, missing quotes return a response-only stale:true.',
    request: { params: RunIdParams },
    responses: {
      [listRunFeedbackSuccessStatusCode]: jsonResponse(RunFeedbackListResponse, 'Feedback items for the run.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      404: jsonResponse(ErrorResponse, 'Run not found.')
    }
  });

  // POST /v1/runs/{id}/feedback/{feedbackId}/thread
  registry.registerPath({
    method: 'post',
    path: runFeedbackThreadPath.replace(':id', '{id}').replace(':feedbackId', '{feedbackId}') as '/v1/runs/{id}/feedback/{feedbackId}/thread',
    tags: ['runs'],
    request: {
      params: RunFeedbackThreadParams,
      body: { content: { 'application/json': { schema: AppendRunFeedbackThreadRequest } } }
    },
    responses: {
      [appendRunFeedbackThreadSuccessStatusCode]: jsonResponse(FeedbackResponse, 'Updated feedback item with appended thread reply, reconciled like a list read.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      400: jsonResponse(ErrorResponse, 'Validation error.'),
      404: jsonResponse(ErrorResponse, 'Run or feedback item not found.')
    }
  });

  // PATCH /v1/runs/{id}/feedback/{feedbackId}
  registry.registerPath({
    method: 'patch',
    path: updateRunFeedbackPath.replace(':id', '{id}').replace(':feedbackId', '{feedbackId}') as '/v1/runs/{id}/feedback/{feedbackId}',
    tags: ['runs'],
    summary: 'Resolve or reopen a feedback item',
    description:
      'Resolves an addressed item (status: resolved) or reopens a wont_fix item (status: open, body ' +
      'required). Only the originating principal may resolve or reopen. Model principals cannot call ' +
      'this route. Docs feedback requires the current docsReview reference. Reopening a docs item requests a fresh proposal.',
    request: {
      params: UpdateRunFeedbackParams,
      body: { content: { 'application/json': { schema: UpdateRunFeedbackRequest } } }
    },
    responses: {
      [updateRunFeedbackSuccessStatusCode]: jsonResponse(FeedbackResponse, 'Updated feedback item.'),
      400: jsonResponse(ErrorResponse, 'Invalid request body.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      403: jsonResponse(ErrorResponse, 'Not the originator, or a model principal.'),
      404: jsonResponse(ErrorResponse, 'Run or feedback item not found.'),
      409: jsonResponse(ErrorResponse, 'Invalid lifecycle transition, or reopen not applicable at the current gate.')
    }
  });

  // POST /v1/runs/{id}/replies
  registry.registerPath({
    method: 'post',
    path: runRepliesPath.replace(':id', '{id}') as '/v1/runs/{id}/replies',
    tags: ['runs'],
    summary: 'Reply to a paused run',
    description:
      'Accepts a structured human reply for supported human-waiting run steps. Reply kinds: approve, ' +
      'feedback (optional anchor; a present spec anchor must reproduce its quotedText), guidance, and ' +
      'request_changes (requires open feedback or, at implementation review, a failed check; classified as a revise directive ' +
      'with no createdFeedbackId). After set-step abandons an implementation input pause, ' +
      'refresh and supply the current pauseStepId with implementation guidance. ' +
      'At repair recovery, use verify_current_branch or guidance with the current pauseStepId. Neither approves work. ' +
      'A stale or missing required occurrence ID returns 409 (stale_pause). ' +
      'At docs review, approve, feedback and request_changes require the current docsReview. Docs feedback cannot be anchored.',
    request: {
      params: RunReplyParams,
      body: {
        content: {
          'application/json': {
            schema: RunReplyRequest
          }
        }
      }
    },
    responses: {
      [createRunReplySuccessStatusCode]: jsonResponse(RunReplyResponse, 'Reply accepted and run transition committed.'),
      400: jsonResponse(ErrorResponse, 'Malformed request or invalid reply for the supported pause.'),
      403: jsonResponse(ErrorResponse, 'Unauthorized principal or model principal.'),
      404: jsonResponse(ErrorResponse, 'Run not found.'),
      409: jsonResponse(RunWriteConflict, 'Run is terminal, not waiting on a human, blocked by feedback, changed step, documentation review not ready, or unsupported pause. Failed test approval details: { code: "failed_test_items", failedItemIds }.'),
      422: jsonResponse(ErrorResponse, 'Invalid spec feedback anchor or unsupported docs feedback anchor.'),
      500: jsonResponse(ErrorResponse, 'Unexpected internal failure.')
    }
  });

  const RunActionResponse = registry.register('RunActionResponse', runActionResponseSchema);
  for (const [method, path, summary, schema, required] of [
    ['post', cancelRunPath, 'Cancel an unfinished run', emptyRunActionRequestSchema, false],
    ['post', archiveRunPath, 'Archive a finished run', emptyRunActionRequestSchema, false],
    ['post', unarchiveRunPath, 'Unarchive a run', emptyRunActionRequestSchema, false],
    ['post', setRunStepPath, 'Return a run to an earlier reached step', setRunStepRequestSchema, true],
    ['patch', renameRunPath, 'Rename the topic shown on a run', renameRunRequestSchema, true]
  ] as const) {
    registry.registerPath({
      method, path: path.replace(':id', '{id}'), summary, tags: ['runs'],
      security: [{ bearerAuth: [] }],
      request: { params: RunIdParams, body: { required, content: { 'application/json': { schema } } } },
      responses: {
        200: jsonResponse(RunActionResponse, 'Updated run.'),
        400: jsonResponse(ErrorResponse, 'Invalid request or step target.'),
        401: jsonResponse(ErrorResponse, 'Unauthorized.'),
        403: jsonResponse(ErrorResponse, 'Forbidden by policy or model principal.'),
        404: jsonResponse(ErrorResponse, 'Run not found.'),
        409: jsonResponse(ErrorResponse, 'Run state conflicts with the action.'),
        500: jsonResponse(ErrorResponse, 'Unexpected internal failure.')
      }
    });
  }

  // POST /v1/runs/{id}/recover
  registry.registerPath({
    method: 'post',
    path: runRecoveryPath.replace(':id', '{id}') as '/v1/runs/{id}/recover',
    tags: ['runs'],
    summary: 'Recover a failed run',
    description: 'Reopens a failed run and re-dispatches it from a policy- or mode-selected step. Unarchive the run first if it is archived.',
    security: [{ bearerAuth: [] }],
    request: {
      params: RunRecoveryParams,
      body: {
        content: {
          'application/json': {
            schema: RunRecoveryRequest
          }
        }
      }
    },
    responses: {
      [recoverRunSuccessStatusCode]: jsonResponse(RunRecoveryResponse, 'Run reopened and admitted for dispatch.'),
      400: jsonResponse(ErrorResponse, 'Malformed request or unknown field.'),
      403: jsonResponse(ErrorResponse, 'Unauthorized principal or model principal.'),
      404: jsonResponse(ErrorResponse, 'Run not found.'),
      409: jsonResponse(z.union([ExactCandidateConflict, ErrorResponse]), 'Run is not a recoverable failed run, has no recoverable step, conflicts with an active run, or the run branch is missing.')
    }
  });

  // POST /v1/pull-requests/reconcile
  registry.registerPath({
    method: 'post',
    path: pullRequestReconciliationPath,
    tags: ['pull-requests'],
    security: [{ bearerAuth: [] }],
    responses: {
      [reconcilePullRequestsSuccessStatusCode]: jsonResponse(PullRequestReconciliationResponse, 'Reconciliation summary.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      403: jsonResponse(ErrorResponse, 'Forbidden.'),
      500: jsonResponse(ErrorResponse, 'Internal server error.')
    }
  });

  // GET /v1/runs/{id}/pull-request
  registry.registerPath({
    method: 'get',
    path: runPullRequestPath.replace(':id', '{id}') as '/v1/runs/{id}/pull-request',
    tags: ['runs'],
    request: { params: RunIdParams },
    security: [{ bearerAuth: [] }],
    responses: {
      [getRunPullRequestSuccessStatusCode]: jsonResponse(RunPullRequestResponse, 'Persisted pull request for the run.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      403: jsonResponse(ErrorResponse, 'Forbidden.'),
      404: jsonResponse(ErrorResponse, 'Run or pull request not found.'),
      500: jsonResponse(ErrorResponse, 'Internal server error.')
    }
  });

  registry.registerPath({
    method: 'post',
    path: runPullRequestRefreshPath.replace(':id', '{id}'),
    tags: ['runs'],
    security: [{ bearerAuth: [] }],
    request: {
      params: RunIdParams,
      body: { required: true, content: { 'application/json': { schema: RunPullRequestRefreshRequest } } }
    },
    responses: {
      [refreshRunPullRequestSuccessStatusCode]: jsonResponse(RunPullRequestRefreshResponse, 'Persisted pull request and resulting run.'),
      400: jsonResponse(ErrorResponse, 'Invalid parameters or JSON body.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      403: jsonResponse(ErrorResponse, 'Forbidden.'),
      404: jsonResponse(ErrorResponse, 'Run or pull request not found.'),
      409: jsonResponse(ErrorResponse, 'Run is not eligible or does not match the stored outcome.'),
      415: jsonResponse(ErrorResponse, 'Unsupported request media type.'),
      500: jsonResponse(ErrorResponse, 'Internal server error.'),
      502: jsonResponse(PullRequestCheckFailedResponse, 'The pull request could not be read; no state was written.')
    }
  });

  registry.registerPath({
    method: 'post',
    path: runPullRequestLinkPath.replace(':id', '{id}'),
    tags: ['runs'],
    security: [{ bearerAuth: [] }],
    request: {
      params: RunIdParams,
      body: { required: true, content: { 'application/json': { schema: LinkRunPullRequestRequest } } }
    },
    responses: {
      [linkRunPullRequestSuccessStatusCode]: jsonResponse(RunPullRequestRefreshResponse, 'Merged pull request and completed run.'),
      400: jsonResponse(ErrorResponse, 'Invalid input or unsupported pull request URL.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      403: jsonResponse(ErrorResponse, 'Forbidden.'),
      404: jsonResponse(ErrorResponse, 'Run not found.'),
      409: jsonResponse(LinkRunPullRequestConflict, 'The merged pull request cannot be linked to this run.'),
      500: jsonResponse(ErrorResponse, 'Internal server error.'),
      502: jsonResponse(PullRequestCheckFailedResponse, 'Pull request evidence could not be read or was incomplete.')
    }
  });

  // GET /v1/runs/{id}/sessions
  registry.registerPath({
    method: 'get',
    path: runSessionsPath.replace(':id', '{id}') as '/v1/runs/{id}/sessions',
    tags: ['runs'],
    request: { params: RunIdParams },
    security: [{ bearerAuth: [] }],
    responses: {
      [listRunSessionsSuccessStatusCode]: jsonResponse(RunSessionListResponse, 'Durable model and direct-call sessions for the run.'),
      401: jsonResponse(ErrorResponse, 'Unauthorized.'),
      403: jsonResponse(ErrorResponse, 'Forbidden.'),
      404: jsonResponse(ErrorResponse, 'Run not found.'),
      500: jsonResponse(ErrorResponse, 'Internal server error.')
    }
  });

  const generator = new OpenApiGeneratorV3(registry.definitions);
  return generator.generateDocument({
    openapi: '3.0.3',
    info: {
      title: 'Autocatalyst Control Plane API',
      version: '1.0.0'
    }
  }) as unknown as OpenApiDocument;
}
