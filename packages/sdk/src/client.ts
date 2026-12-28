import { linkRunPullRequestRequestSchema, linkRunPullRequestResponseSchema, linkRunPullRequestSuccessStatusCode, runPullRequestLinkPath, type LinkRunPullRequestRequest, type LinkRunPullRequestResponse } from '@autocatalyst/api-contract';
import { candidateRefusalDetailsSchema, type CandidateRefusalDetails } from '@autocatalyst/api-contract';
export type { CandidateRefusalDetails } from '@autocatalyst/api-contract';
import { runDocDiffProposalPath, runDocDiffProposalSchema, type RunDocDiffProposal } from '@autocatalyst/api-contract';
import {
  runTestingGuideResultsPath, runTestResultsPath, runTestResultsResponseSchema, saveTestingGuideResultsRequestSchema,
  testingGuideResultsSchema, type RunTestResultsResponse, type SaveTestingGuideResultsRequest, type TestingGuideResults
} from '@autocatalyst/api-contract';
import { runTestingGuidePath, testingGuideSchema, type TestingGuide } from '@autocatalyst/api-contract';
import {
  configurationRecordCollectionPath,
  configurationRecordListResponseSchema,
  configurationRecordResponseSchema,
  conversationCollectionPath,
  createConfigurationRecordRequestSchema,
  createConfigurationRecordSuccessStatusCode,
  createConversationSuccessStatusCode,
  createConversationWithFirstRunRequestSchema,
  createConversationWithFirstRunResponseSchema,
  createProbeResourceRequestSchema,
  createProbeResourceSuccessStatusCode,
  createSecretRequestSchema,
  createSecretResponseSchema,
  createSecretSuccessStatusCode,
  degradedHealthStatusCode,
  deleteConfigurationRecordSuccessStatusCode,
  errorResponseSchema,
  healthResponseSchema,
  probeResourceCollectionPath,
  probeResourceSchema,
  appendRunFeedbackThreadRequestSchema,
  appendRunFeedbackThreadSuccessStatusCode,
  createRunFeedbackRequestSchema,
  createRunFeedbackSuccessStatusCode,
  createRunReplySuccessStatusCode,
  feedbackSchema,
  feedbackResponseSchema,
  runFeedbackThreadPath,
  updateRunFeedbackPath,
  updateRunFeedbackRequestSchema,
  updateRunFeedbackSuccessStatusCode,
  getRunPullRequestSuccessStatusCode,
  getRunSpecSuccessStatusCode,
  listRunFeedbackSuccessStatusCode,
  listRunSessionsSuccessStatusCode,
  principalDiagnosticPath,
  principalDiagnosticResponseSchema,
  pullRequestReconciliationPath,
  pullRequestReconciliationResponseSchema,
  reconcilePullRequestsSuccessStatusCode,
  runCollectionPath,
  runEventsPath,
  runFeedbackListResponseSchema,
  runFeedbackPath,
  runListResponseSchema,
  refreshRunPullRequestSuccessStatusCode,
  runPullRequestRefreshPath,
  runPullRequestRefreshResponseSchema,
  runPullRequestPath,
  runPullRequestResponseSchema,
  runRepliesPath,
  runReplyRequestSchema,
  runReplyResponseSchema,
  getRunWorkflowSuccessStatusCode,
  runWorkflowPath,
  runWorkflowResponseSchema,
  recoverRunSuccessStatusCode,
  runRecoveryPath,
  runRecoveryRequestSchema,
  runRecoveryResponseSchema,
  runResourcePath,
  runSchema,
  runSessionListResponseSchema,
  runSessionsPath,
  runSpecPath,
  runSpecResponseSchema,
  runStepListResponseSchema,
  runStepsPath,
  verificationAttemptSchema, verificationLogPath,
  secretCollectionPath,
  createProjectRequestSchema,
  createProjectSuccessStatusCode,
  getProjectSuccessStatusCode,
  lookupProjectIssueSuccessStatusCode,
  listProjectsSuccessStatusCode,
  projectCollectionPath,
  projectIssueLookupResponseSchema,
  projectIssuePath,
  projectListResponseSchema,
  projectResponseSchema,
  updateProjectRequestSchema,
  updateProjectSuccessStatusCode,
  updateConfigurationRecordRequestSchema,
  type ConfigurationRecord,
  type ConfigurationRecordListResponse,
  type CreateConfigurationRecordRequest,
  type CreateConversationWithFirstRunRequest,
  type CreateConversationWithFirstRunResponse,
  type CreateProbeResourceRequest,
  type CreateProjectRequest,
  type CreateRunWorkKind,
  type RunStatus,
  type RunWaitingOn,
  type Project,
  type ProjectIssueLookupResponse,
  type ProjectListResponse,
  type UpdateProjectRequest,
  type AppendRunFeedbackThreadRequest,
  type CreateRunFeedbackRequest,
  type UpdateRunFeedbackRequest,
  type FeedbackResponse,
  type CreateSecretRequest,
  type ReconcilePullRequestsResponse,
  type RunRecoveryRequest,
  type RunRecoveryResponse,
  type RunWorkflowResponse,
  type RunReplyRequest,
  type RunReplyResponse,
  type CreateSecretResponse,
  type ErrorResponse,
  type Feedback,
  type HealthResponse,
  type PrincipalDiagnosticResponse,
  type ProbeResource,
  type Run,
  type RunFeedbackListResponse,
  type RunListResponse,
  type RunPullRequestResponse,
  type RunPullRequestRefreshResponse,
  type RunSessionListResponse,
  type RunStepListResponse,
  type RunSpecResponse,
  type UpdateConfigurationRecordRequest
} from '@autocatalyst/api-contract';

import {
  archiveRunPath, cancelRunPath, unarchiveRunPath, setRunStepPath, renameRunPath,
  renameRunRequestSchema, setRunStepRequestSchema, runActionResponseSchema,
  type RenameRunRequest, type SetRunStepRequest, type RunActionResponse, type RunArchiveFilter
} from '@autocatalyst/api-contract';

export interface ControlPlaneClientOptions {
  readonly baseUrl: string | URL;
  readonly fetch?: typeof globalThis.fetch;
  readonly bearerToken?: string;
}

/**
 * Optional filters and paging for {@link ControlPlaneClient.listRuns}. Each filter accepts a single
 * value or an array; arrays serialize to one comma-separated query parameter per field (never
 * repeated keys, which the server rejects).
 */
export interface ListRunsOptions {
  readonly archived?: RunArchiveFilter;
  readonly status?: RunStatus | readonly RunStatus[];
  readonly waitingOn?: RunWaitingOn | readonly RunWaitingOn[];
  readonly workKind?: CreateRunWorkKind | readonly CreateRunWorkKind[];
  readonly projectId?: string | readonly string[];
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ControlPlaneClient {
  getHealth(): Promise<HealthResponse>;
  createProbeResource(request: CreateProbeResourceRequest): Promise<ProbeResource>;
  getProbeResource(id: string): Promise<ProbeResource>;
  createConfigurationRecord(request: CreateConfigurationRecordRequest): Promise<ConfigurationRecord>;
  listConfigurationRecords(): Promise<ConfigurationRecordListResponse>;
  getConfigurationRecord(id: string): Promise<ConfigurationRecord>;
  updateConfigurationRecord(id: string, patch: UpdateConfigurationRecordRequest): Promise<ConfigurationRecord>;
  deleteConfigurationRecord(id: string): Promise<void>;
  createSecret(request: CreateSecretRequest): Promise<CreateSecretResponse>;
  createProject(request: CreateProjectRequest): Promise<Project>;
  listProjects(): Promise<ProjectListResponse>;
  getProject(id: string): Promise<Project>;
  lookupProjectIssue(projectId: string, number: number): Promise<ProjectIssueLookupResponse>;
  updateProject(id: string, patch: UpdateProjectRequest): Promise<Project>;
  createConversationWithFirstRun(request: CreateConversationWithFirstRunRequest): Promise<CreateConversationWithFirstRunResponse>;
  listRuns(options?: ListRunsOptions): Promise<RunListResponse>;
  getRun(id: string): Promise<Run>;
  getRunWorkflow(id: string): Promise<RunWorkflowResponse>;
  listRunSteps(id: string): Promise<RunStepListResponse>;
  readVerificationLog(id: string, stepId: string, commandIndex: number, phase?: 'setup' | 'check', attempt?: number): Promise<Blob>;
  refreshRunPullRequest(id: string): Promise<RunPullRequestRefreshResponse>;
  linkRunPullRequest(runId: string, input: LinkRunPullRequestRequest): Promise<LinkRunPullRequestResponse>;
  getRunPullRequest(id: string): Promise<RunPullRequestResponse>;
  /** Cost is in integer nano-dollars at API list price. Use usage, not compatibility
   * tokens or cost.tokens, for disjoint counts: compatibility zeros may be placeholders. */
  listRunSessions(id: string): Promise<RunSessionListResponse>;
  subscribeRunEvents(id: string, options?: RunEventsStreamOptions): Promise<RunEventsResponse>;
  getTestingGuideResults(id: string): Promise<TestingGuideResults>;
  saveTestingGuideResults(id: string, request: SaveTestingGuideResultsRequest): Promise<TestingGuideResults>;
  listRunTestResults(id: string): Promise<RunTestResultsResponse>;
  getRunDocDiffProposal(id: string): Promise<RunDocDiffProposal>;
  getRunTestingGuide(id: string): Promise<TestingGuide>;
  getRunSpec(id: string): Promise<RunSpecResponse>;
  createRunFeedback(id: string, request: CreateRunFeedbackRequest): Promise<Feedback>;
  listRunFeedback(id: string): Promise<RunFeedbackListResponse>;
  appendRunFeedbackThreadReply(id: string, feedbackId: string, request: AppendRunFeedbackThreadRequest): Promise<FeedbackResponse>;
  updateRunFeedback(id: string, feedbackId: string, request: UpdateRunFeedbackRequest): Promise<FeedbackResponse>;
  cancelRun(id: string): Promise<RunActionResponse>;
  archiveRun(id: string): Promise<RunActionResponse>;
  unarchiveRun(id: string): Promise<RunActionResponse>;
  setRunStep(id: string, request: SetRunStepRequest): Promise<RunActionResponse>;
  renameRun(id: string, request: RenameRunRequest): Promise<RunActionResponse>;
  /** After set-step abandons an implementation pause, refresh and pass the current pauseStepId
   * with guidance. An abandoned or missing required ID is rejected with 409 stale_pause. */
  replyToRun(id: string, request: RunReplyRequest): Promise<RunReplyResponse>;
  getPrincipal(): Promise<PrincipalDiagnosticResponse>;
  recoverRun(id: string, request?: RunRecoveryRequest): Promise<RunRecoveryResponse>;
  reconcilePullRequests(): Promise<ReconcilePullRequestsResponse>;
}

export interface RunEventsStreamOptions {
  readonly lastEventId?: string;
  readonly signal?: AbortSignal;
  readonly replay?: 'retained';
}

export type RunEventsResponse = { readonly kind: 'response'; readonly response: Response };

export class ControlPlaneClientError extends Error {
  readonly status: number;
  readonly response: ErrorResponse;

  get candidateRefusal(): CandidateRefusalDetails | undefined {
    if (this.status !== 409 || this.response.error.code !== 'conflict') return undefined;
    const parsed = candidateRefusalDetailsSchema.safeParse(this.response.error.details);
    return parsed.success ? parsed.data : undefined;
  }

  constructor(status: number, response: ErrorResponse) {
    super(response.error.message);
    this.name = 'ControlPlaneClientError';
    this.status = status;
    this.response = response;
  }
}

function normalizeBaseUrl(baseUrl: string | URL): URL {
  const url = new URL(baseUrl);
  url.pathname = url.pathname.replace(/\/$/u, '');
  return url;
}

function urlFor(baseUrl: URL, path: string): URL {
  return new URL(path, `${baseUrl.origin}${baseUrl.pathname}/`);
}

async function parseJson(response: Response): Promise<unknown> {
  return response.json() as Promise<unknown>;
}

async function throwForError(response: Response): Promise<void> {
  if (response.ok) {
    return;
  }

  const parsed = errorResponseSchema.parse(await parseJson(response));
  throw new ControlPlaneClientError(response.status, parsed);
}

function protectedHeaders(bearerToken: string | undefined, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (bearerToken !== undefined) {
    headers['authorization'] = `Bearer ${bearerToken}`;
  }
  return headers;
}

export function createControlPlaneClient(options: ControlPlaneClientOptions): ControlPlaneClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const fetchImplementation = options.fetch ?? globalThis.fetch;
  const { bearerToken } = options;
  if (fetchImplementation === undefined) {
    throw new Error('A fetch implementation is required.');
  }

  const runAction = async (method: 'POST' | 'PATCH', path: string, id: string, body: object) => {
    const response = await fetchImplementation(urlFor(baseUrl, path.replace(':id', encodeURIComponent(id))), {
      method,
      headers: protectedHeaders(bearerToken, { 'content-type': 'application/json' }),
      body: JSON.stringify(body)
    });
    await throwForError(response);
    if (response.status !== 200) throw new Error(`Expected 200 from run action, received ${response.status}.`);
    return runActionResponseSchema.parse(await parseJson(response));
  };

  return {
    cancelRun: (id) => runAction('POST', cancelRunPath, id, {}),
    archiveRun: (id) => runAction('POST', archiveRunPath, id, {}),
    unarchiveRun: (id) => runAction('POST', unarchiveRunPath, id, {}),
    setRunStep: async (id, request) => runAction('POST', setRunStepPath, id, setRunStepRequestSchema.parse(request)),
    renameRun: async (id, request) => runAction('PATCH', renameRunPath, id, renameRunRequestSchema.parse(request)),

    async getHealth() {
      const response = await fetchImplementation(urlFor(baseUrl, '/health'), { method: 'GET' });
      if (response.ok || response.status === degradedHealthStatusCode) {
        return healthResponseSchema.parse(await parseJson(response));
      }
      const parsed = errorResponseSchema.parse(await parseJson(response));
      throw new ControlPlaneClientError(response.status, parsed);
    },

    async createProbeResource(request) {
      const body = createProbeResourceRequestSchema.parse(request);
      const response = await fetchImplementation(urlFor(baseUrl, probeResourceCollectionPath), {
        method: 'POST',
        headers: protectedHeaders(bearerToken, { 'content-type': 'application/json' }),
        body: JSON.stringify(body)
      });
      await throwForError(response);
      if (response.status !== createProbeResourceSuccessStatusCode) {
        throw new Error(
          `Expected ${createProbeResourceSuccessStatusCode} from createProbeResource, received ${response.status}.`
        );
      }
      return probeResourceSchema.parse(await parseJson(response));
    },

    async getProbeResource(id) {
      const response = await fetchImplementation(
        urlFor(baseUrl, `${probeResourceCollectionPath}/${id}`),
        { method: 'GET', headers: protectedHeaders(bearerToken) }
      );
      await throwForError(response);
      return probeResourceSchema.parse(await parseJson(response));
    },

    async createConfigurationRecord(request) {
      const body = createConfigurationRecordRequestSchema.parse(request);
      const response = await fetchImplementation(urlFor(baseUrl, configurationRecordCollectionPath), {
        method: 'POST',
        headers: protectedHeaders(bearerToken, { 'content-type': 'application/json' }),
        body: JSON.stringify(body)
      });
      await throwForError(response);
      if (response.status !== createConfigurationRecordSuccessStatusCode) {
        throw new Error(
          `Expected ${createConfigurationRecordSuccessStatusCode} from createConfigurationRecord, received ${response.status}.`
        );
      }
      return configurationRecordResponseSchema.parse(await parseJson(response));
    },

    async listConfigurationRecords() {
      const response = await fetchImplementation(urlFor(baseUrl, configurationRecordCollectionPath), {
        method: 'GET',
        headers: protectedHeaders(bearerToken)
      });
      await throwForError(response);
      return configurationRecordListResponseSchema.parse(await parseJson(response));
    },

    async getConfigurationRecord(id) {
      const response = await fetchImplementation(
        urlFor(baseUrl, `${configurationRecordCollectionPath}/${id}`),
        { method: 'GET', headers: protectedHeaders(bearerToken) }
      );
      await throwForError(response);
      return configurationRecordResponseSchema.parse(await parseJson(response));
    },

    async updateConfigurationRecord(id, patch) {
      const body = updateConfigurationRecordRequestSchema.parse(patch);
      const response = await fetchImplementation(
        urlFor(baseUrl, `${configurationRecordCollectionPath}/${id}`),
        {
          method: 'PATCH',
          headers: protectedHeaders(bearerToken, { 'content-type': 'application/json' }),
          body: JSON.stringify(body)
        }
      );
      await throwForError(response);
      return configurationRecordResponseSchema.parse(await parseJson(response));
    },

    async deleteConfigurationRecord(id) {
      const response = await fetchImplementation(
        urlFor(baseUrl, `${configurationRecordCollectionPath}/${id}`),
        { method: 'DELETE', headers: protectedHeaders(bearerToken) }
      );
      await throwForError(response);
      if (response.status !== deleteConfigurationRecordSuccessStatusCode) {
        throw new Error(
          `Expected ${deleteConfigurationRecordSuccessStatusCode} from deleteConfigurationRecord, received ${response.status}.`
        );
      }
    },

    async createSecret(request) {
      const body = createSecretRequestSchema.parse(request);
      const response = await fetchImplementation(urlFor(baseUrl, secretCollectionPath), {
        method: 'POST',
        headers: protectedHeaders(bearerToken, { 'content-type': 'application/json' }),
        body: JSON.stringify(body)
      });
      await throwForError(response);
      if (response.status !== createSecretSuccessStatusCode) {
        throw new Error(
          `Expected ${createSecretSuccessStatusCode} from createSecret, received ${response.status}.`
        );
      }
      return createSecretResponseSchema.parse(await parseJson(response));
    },

    async createProject(request) {
      const body = createProjectRequestSchema.parse(request);
      const response = await fetchImplementation(urlFor(baseUrl, projectCollectionPath), {
        method: 'POST',
        headers: protectedHeaders(bearerToken, { 'content-type': 'application/json' }),
        body: JSON.stringify(body)
      });
      await throwForError(response);
      if (response.status !== createProjectSuccessStatusCode) {
        throw new Error(`Expected ${createProjectSuccessStatusCode} from createProject, received ${response.status}.`);
      }
      return projectResponseSchema.parse(await parseJson(response));
    },

    async listProjects() {
      const response = await fetchImplementation(urlFor(baseUrl, projectCollectionPath), {
        method: 'GET',
        headers: protectedHeaders(bearerToken)
      });
      await throwForError(response);
      if (response.status !== listProjectsSuccessStatusCode) {
        throw new Error(`Expected ${listProjectsSuccessStatusCode} from listProjects, received ${response.status}.`);
      }
      return projectListResponseSchema.parse(await parseJson(response));
    },

    async getProject(id) {
      const response = await fetchImplementation(
        urlFor(baseUrl, `${projectCollectionPath}/${id}`),
        { method: 'GET', headers: protectedHeaders(bearerToken) }
      );
      await throwForError(response);
      if (response.status !== getProjectSuccessStatusCode) {
        throw new Error(`Expected ${getProjectSuccessStatusCode} from getProject, received ${response.status}.`);
      }
      return projectResponseSchema.parse(await parseJson(response));
    },

    async lookupProjectIssue(projectId, number) {
      const path = projectIssuePath
        .replace(':id', encodeURIComponent(projectId))
        .replace(':number', encodeURIComponent(number));
      const response = await fetchImplementation(
        urlFor(baseUrl, path),
        { method: 'GET', headers: protectedHeaders(bearerToken) }
      );
      await throwForError(response);
      if (response.status !== lookupProjectIssueSuccessStatusCode) {
        throw new Error(`Expected ${lookupProjectIssueSuccessStatusCode} from lookupProjectIssue, received ${response.status}.`);
      }
      return projectIssueLookupResponseSchema.parse(await parseJson(response));
    },

    async updateProject(id, patch) {
      const body = updateProjectRequestSchema.parse(patch);
      const response = await fetchImplementation(
        urlFor(baseUrl, `${projectCollectionPath}/${id}`),
        {
          method: 'PATCH',
          headers: protectedHeaders(bearerToken, { 'content-type': 'application/json' }),
          body: JSON.stringify(body)
        }
      );
      await throwForError(response);
      if (response.status !== updateProjectSuccessStatusCode) {
        throw new Error(`Expected ${updateProjectSuccessStatusCode} from updateProject, received ${response.status}.`);
      }
      return projectResponseSchema.parse(await parseJson(response));
    },

    async createConversationWithFirstRun(request) {
      const body = createConversationWithFirstRunRequestSchema.parse(request);
      const response = await fetchImplementation(urlFor(baseUrl, conversationCollectionPath), {
        method: 'POST',
        headers: protectedHeaders(bearerToken, { 'content-type': 'application/json' }),
        body: JSON.stringify(body)
      });
      await throwForError(response);
      if (response.status !== createConversationSuccessStatusCode) {
        throw new Error(
          `Expected ${createConversationSuccessStatusCode} from createConversationWithFirstRun, received ${response.status}.`
        );
      }
      return createConversationWithFirstRunResponseSchema.parse(await parseJson(response));
    },

    async listRuns(options) {
      const url = urlFor(baseUrl, runCollectionPath);
      if (options !== undefined) {
        // Multi-value filters serialize as one comma-separated parameter per field, never as
        // repeated keys (the server rejects repeated keys with 400).
        const appendFilter = (key: string, value: string | readonly string[] | undefined): void => {
          if (value === undefined) {
            return;
          }
          url.searchParams.set(key, Array.isArray(value) ? value.join(',') : String(value));
        };
        appendFilter('status', options.status);
        appendFilter('waitingOn', options.waitingOn);
        appendFilter('workKind', options.workKind);
        appendFilter('projectId', options.projectId);
        appendFilter('archived', options.archived);
        if (options.limit !== undefined) {
          url.searchParams.set('limit', String(options.limit));
        }
        if (options.cursor !== undefined) {
          url.searchParams.set('cursor', options.cursor);
        }
      }
      const response = await fetchImplementation(url, {
        method: 'GET',
        headers: protectedHeaders(bearerToken)
      });
      await throwForError(response);
      return runListResponseSchema.parse(await parseJson(response));
    },

    async getRun(id) {
      const response = await fetchImplementation(
        urlFor(baseUrl, runResourcePath.replace(':id', id)),
        { method: 'GET', headers: protectedHeaders(bearerToken) }
      );
      await throwForError(response);
      return runSchema.parse(await parseJson(response));
    },

    async getRunWorkflow(id) {
      const response = await fetchImplementation(
        urlFor(baseUrl, runWorkflowPath.replace(':id', () => encodeURIComponent(id))),
        { method: 'GET', headers: protectedHeaders(bearerToken) }
      );
      await throwForError(response);
      if (response.status !== getRunWorkflowSuccessStatusCode) {
        throw new Error(`Expected ${getRunWorkflowSuccessStatusCode} from getRunWorkflow, received ${response.status}.`);
      }
      return runWorkflowResponseSchema.parse(await parseJson(response));
    },

    async listRunSteps(id) {
      const response = await fetchImplementation(
        urlFor(baseUrl, runStepsPath.replace(':id', () => encodeURIComponent(id))),
        { method: 'GET', headers: protectedHeaders(bearerToken) }
      );
      await throwForError(response);
      return runStepListResponseSchema.parse(await parseJson(response));
    },

    async readVerificationLog(id, stepId, commandIndex, phase = 'check', attempt) {
      const attemptQuery = attempt === undefined ? '' : '&attempt=' + verificationAttemptSchema.parse(attempt);
      const path = verificationLogPath.replace(':id', () => encodeURIComponent(id))
        .replace(':stepId', () => encodeURIComponent(stepId))
        .replace(':commandIndex', () => encodeURIComponent(String(commandIndex)));
      const response = await fetchImplementation(urlFor(baseUrl, path + '?phase=' + encodeURIComponent(phase) + attemptQuery), {
        method: 'GET', headers: protectedHeaders(bearerToken)
      });
      await throwForError(response);
      return response.blob();
    },

    async linkRunPullRequest(runId, input) {
      const response = await fetchImplementation(
        urlFor(baseUrl, runPullRequestLinkPath.replace(':id', encodeURIComponent(runId))),
        { method: 'POST', headers: protectedHeaders(bearerToken, { 'content-type': 'application/json' }),
          body: JSON.stringify(linkRunPullRequestRequestSchema.parse(input)) }
      );
      await throwForError(response);
      if (response.status !== linkRunPullRequestSuccessStatusCode) {
        throw new Error(`Expected ${linkRunPullRequestSuccessStatusCode} from linkRunPullRequest, received ${response.status}.`);
      }
      return linkRunPullRequestResponseSchema.parse(await parseJson(response));
    },

    async refreshRunPullRequest(id) {
      const response = await fetchImplementation(
        urlFor(baseUrl, runPullRequestRefreshPath.replace(':id', encodeURIComponent(id))),
        { method: 'POST', headers: protectedHeaders(bearerToken, { 'content-type': 'application/json' }), body: '{}' }
      );
      await throwForError(response);
      if (response.status !== refreshRunPullRequestSuccessStatusCode) {
        throw new Error(`Expected ${refreshRunPullRequestSuccessStatusCode} from refreshRunPullRequest, received ${response.status}.`);
      }
      return runPullRequestRefreshResponseSchema.parse(await parseJson(response));
    },

    async getRunPullRequest(id) {
      const response = await fetchImplementation(
        urlFor(baseUrl, runPullRequestPath.replace(':id', id)),
        { method: 'GET', headers: protectedHeaders(bearerToken) }
      );
      await throwForError(response);
      if (response.status !== getRunPullRequestSuccessStatusCode) {
        throw new Error(`Expected ${getRunPullRequestSuccessStatusCode} from getRunPullRequest, received ${response.status}.`);
      }
      return runPullRequestResponseSchema.parse(await parseJson(response));
    },

    async listRunSessions(id) {
      const response = await fetchImplementation(
        urlFor(baseUrl, runSessionsPath.replace(':id', id)),
        { method: 'GET', headers: protectedHeaders(bearerToken) }
      );
      await throwForError(response);
      if (response.status !== listRunSessionsSuccessStatusCode) {
        throw new Error(`Expected ${listRunSessionsSuccessStatusCode} from listRunSessions, received ${response.status}.`);
      }
      return runSessionListResponseSchema.parse(await parseJson(response));
    },

    /**
     * Open the run event stream. This uses `fetch` with the bearer token in the
     * `Authorization` header, which is exactly how a browser client subscribes:
     * when the client is served from the control-plane origin it calls this same
     * `fetch`-based path, with no CORS, proxy, cookie, or token-in-URL.
     *
     * The browser `EventSource` API is intentionally unsupported for this route:
     * `EventSource` cannot set an `Authorization` header, and the route accepts the
     * token nowhere else (not in the query string, not in a cookie), so an
     * `EventSource` subscription would be rejected with 401. Callers that want SSE
     * in the browser must read the returned `Response` body with `fetch`.
     */
    async subscribeRunEvents(id, options) {
      const headers: Record<string, string> = protectedHeaders(bearerToken);
      if (options?.lastEventId !== undefined) {
        headers['last-event-id'] = options.lastEventId;
      }
      const url = urlFor(baseUrl, runEventsPath.replace(':id', id));
      if (options?.replay === 'retained') {
        url.searchParams.set('replay', 'retained');
      }
      const response = await fetchImplementation(
        url,
        { method: 'GET', headers, ...(options?.signal !== undefined ? { signal: options.signal } : {}) }
      );
      if (!response.ok) {
        const parsed = errorResponseSchema.parse(await parseJson(response));
        throw new ControlPlaneClientError(response.status, parsed);
      }
      return { kind: 'response' as const, response };
    },

    async getTestingGuideResults(id) {
      const response = await fetchImplementation(urlFor(baseUrl, runTestingGuideResultsPath.replace(':id', encodeURIComponent(id))),
        { method: 'GET', headers: protectedHeaders(bearerToken) });
      await throwForError(response);
      if (response.status !== 200) throw new Error(`Expected 200 from getTestingGuideResults, received ${response.status}.`);
      return testingGuideResultsSchema.parse(await parseJson(response));
    },

    async saveTestingGuideResults(id, request) {
      const body = saveTestingGuideResultsRequestSchema.parse(request);
      const response = await fetchImplementation(urlFor(baseUrl, runTestingGuideResultsPath.replace(':id', encodeURIComponent(id))), {
        method: 'PUT', headers: protectedHeaders(bearerToken, { 'content-type': 'application/json' }),
        body: JSON.stringify(body)
      });
      await throwForError(response);
      if (response.status !== 200) throw new Error(`Expected 200 from saveTestingGuideResults, received ${response.status}.`);
      return testingGuideResultsSchema.parse(await parseJson(response));
    },

    async listRunTestResults(id) {
      const response = await fetchImplementation(urlFor(baseUrl, runTestResultsPath.replace(':id', encodeURIComponent(id))),
        { method: 'GET', headers: protectedHeaders(bearerToken) });
      await throwForError(response);
      if (response.status !== 200) throw new Error(`Expected 200 from listRunTestResults, received ${response.status}.`);
      return runTestResultsResponseSchema.parse(await parseJson(response));
    },

    async getRunDocDiffProposal(id) {
      const response = await fetchImplementation(
        urlFor(baseUrl, runDocDiffProposalPath.replace(':id', encodeURIComponent(id))),
        { method: 'GET', headers: protectedHeaders(bearerToken) }
      );
      await throwForError(response);
      if (response.status !== 200) throw new Error(`Expected 200 from getRunDocDiffProposal, received ${response.status}.`);
      return runDocDiffProposalSchema.parse(await parseJson(response));
    },

    async getRunTestingGuide(id) {
      const response = await fetchImplementation(
        urlFor(baseUrl, runTestingGuidePath.replace(':id', encodeURIComponent(id))),
        { method: 'GET', headers: protectedHeaders(bearerToken) }
      );
      await throwForError(response);
      if (response.status !== 200) {
        throw new Error(`Expected 200 from getRunTestingGuide, received ${response.status}.`);
      }
      return testingGuideSchema.parse(await parseJson(response));
    },

    async getRunSpec(id) {
      const response = await fetchImplementation(
        urlFor(baseUrl, runSpecPath.replace(':id', id)),
        { method: 'GET', headers: protectedHeaders(bearerToken) }
      );
      await throwForError(response);
      if (response.status !== getRunSpecSuccessStatusCode) {
        throw new Error(`Expected ${getRunSpecSuccessStatusCode} from getRunSpec, received ${response.status}.`);
      }
      return runSpecResponseSchema.parse(await parseJson(response));
    },

    async createRunFeedback(id, request) {
      const body = createRunFeedbackRequestSchema.parse(request);
      const response = await fetchImplementation(
        urlFor(baseUrl, runFeedbackPath.replace(':id', encodeURIComponent(id))),
        {
          method: 'POST',
          headers: protectedHeaders(bearerToken, { 'content-type': 'application/json' }),
          body: JSON.stringify(body)
        }
      );
      await throwForError(response);
      if (response.status !== createRunFeedbackSuccessStatusCode) {
        throw new Error(`Expected ${createRunFeedbackSuccessStatusCode} from createRunFeedback, received ${response.status}.`);
      }
      return feedbackSchema.parse(await parseJson(response));
    },

    async listRunFeedback(id) {
      const response = await fetchImplementation(
        urlFor(baseUrl, runFeedbackPath.replace(':id', id)),
        { method: 'GET', headers: protectedHeaders(bearerToken) }
      );
      await throwForError(response);
      if (response.status !== listRunFeedbackSuccessStatusCode) {
        throw new Error(`Expected ${listRunFeedbackSuccessStatusCode} from listRunFeedback, received ${response.status}.`);
      }
      return runFeedbackListResponseSchema.parse(await parseJson(response));
    },

    async appendRunFeedbackThreadReply(id, feedbackId, request) {
      const body = appendRunFeedbackThreadRequestSchema.parse(request);
      const path = runFeedbackThreadPath
        .replace(':id', id)
        .replace(':feedbackId', feedbackId);
      const response = await fetchImplementation(
        urlFor(baseUrl, path),
        {
          method: 'POST',
          headers: protectedHeaders(bearerToken, { 'content-type': 'application/json' }),
          body: JSON.stringify(body)
        }
      );
      await throwForError(response);
      if (response.status !== appendRunFeedbackThreadSuccessStatusCode) {
        throw new Error(`Expected ${appendRunFeedbackThreadSuccessStatusCode} from appendRunFeedbackThreadReply, received ${response.status}.`);
      }
      return feedbackResponseSchema.parse(await parseJson(response));
    },

    async updateRunFeedback(id, feedbackId, request) {
      const body = updateRunFeedbackRequestSchema.parse(request);
      const path = updateRunFeedbackPath
        .replace(':id', id)
        .replace(':feedbackId', feedbackId);
      const response = await fetchImplementation(
        urlFor(baseUrl, path),
        {
          method: 'PATCH',
          headers: protectedHeaders(bearerToken, { 'content-type': 'application/json' }),
          body: JSON.stringify(body)
        }
      );
      await throwForError(response);
      if (response.status !== updateRunFeedbackSuccessStatusCode) {
        throw new Error(`Expected ${updateRunFeedbackSuccessStatusCode} from updateRunFeedback, received ${response.status}.`);
      }
      return feedbackResponseSchema.parse(await parseJson(response));
    },

    async replyToRun(id, request) {
      const body = runReplyRequestSchema.parse(request);
      const response = await fetchImplementation(
        urlFor(baseUrl, runRepliesPath.replace(':id', id)),
        {
          method: 'POST',
          headers: protectedHeaders(bearerToken, { 'content-type': 'application/json' }),
          body: JSON.stringify(body)
        }
      );
      await throwForError(response);
      if (response.status !== createRunReplySuccessStatusCode) {
        throw new Error(`Expected ${createRunReplySuccessStatusCode} from replyToRun, received ${response.status}.`);
      }
      return runReplyResponseSchema.parse(await parseJson(response));
    },

    async getPrincipal() {
      const response = await fetchImplementation(
        urlFor(baseUrl, principalDiagnosticPath),
        { method: 'GET', headers: protectedHeaders(bearerToken) }
      );
      await throwForError(response);
      return principalDiagnosticResponseSchema.parse(await parseJson(response));
    },

    async recoverRun(id, request) {
      // Omitting the request sends an empty body; the server treats a missing/empty body as {}.
      const body = runRecoveryRequestSchema.parse(request ?? {});
      const response = await fetchImplementation(
        urlFor(baseUrl, runRecoveryPath.replace(':id', id)),
        {
          method: 'POST',
          headers: protectedHeaders(bearerToken, { 'content-type': 'application/json' }),
          body: JSON.stringify(body)
        }
      );
      await throwForError(response);
      if (response.status !== recoverRunSuccessStatusCode) {
        throw new Error(`Expected ${recoverRunSuccessStatusCode} from recoverRun, received ${response.status}.`);
      }
      return runRecoveryResponseSchema.parse(await parseJson(response));
    },

    async reconcilePullRequests() {
      const response = await fetchImplementation(urlFor(baseUrl, pullRequestReconciliationPath), {
        method: 'POST',
        headers: protectedHeaders(bearerToken)
      });
      await throwForError(response);
      if (response.status !== reconcilePullRequestsSuccessStatusCode) {
        throw new Error(`Expected ${reconcilePullRequestsSuccessStatusCode} from reconcilePullRequests, received ${response.status}.`);
      }
      return pullRequestReconciliationResponseSchema.parse(await parseJson(response));
    }
  };
}
