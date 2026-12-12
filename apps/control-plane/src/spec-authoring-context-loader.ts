import type { Message, Project, Run } from '@autocatalyst/api-contract';
import {
  SpecAuthorContextError,
  assertSupportedSpecAuthorWorkKind,
  hasActionableSpecRequest,
  toSafeDetails,
  type DomainRepositories,
  type SpecAuthorLinkedIssueContext,
  type SpecAuthorPromptInput,
  type SpecAuthorRevisionFeedback,
  type SpecAuthorSupportedWorkKind
} from '@autocatalyst/core';

export type SpecAuthoringContextLoadErrorCode =
  | 'tenant_required'
  | 'run_not_found'
  | 'topic_not_found'
  | 'conversation_not_found'
  | 'project_not_found'
  | 'tenant_mismatch'
  | 'unsupported_step'
  | 'unsupported_work_kind'
  | 'missing_request_context'
  | 'issue_read_failed';

export class SpecAuthoringContextLoadError extends Error {
  readonly code: SpecAuthoringContextLoadErrorCode;
  readonly safeDetails?: Readonly<Record<string, unknown>>;

  constructor(code: SpecAuthoringContextLoadErrorCode, message: string, safeDetails?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = 'SpecAuthoringContextLoadError';
    this.code = code;
    if (safeDetails !== undefined) this.safeDetails = safeDetails;
  }
}

export interface IssueContextReader {
  read(input: {
    readonly tenantId: string;
    readonly run: Run;
    readonly project: Project;
    readonly issueNumber: number;
  }): Promise<Omit<SpecAuthorLinkedIssueContext, 'number'> & { readonly number?: number }>;
}

export interface LoadSpecAuthorPromptInputRequest {
  readonly runId: string;
  readonly tenantId?: string;
  readonly repositories: DomainRepositories;
  readonly repositoriesEnforceTenantIsolation?: boolean;
  readonly issues?: IssueContextReader;
  readonly loadRevisionFeedback?: boolean;
}

function assertTenant(entity: { readonly tenant: string }, tenantId: string, entityName: string, runId: string): void {
  if (entity.tenant !== tenantId) {
    throw new SpecAuthoringContextLoadError('tenant_mismatch', 'Loaded spec authoring context crossed tenant boundary.', toSafeDetails({ entityName, runId }));
  }
}

function sortMessages(messages: readonly Message[]): readonly Message[] {
  return [...messages].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function requestTextFrom(input: { readonly messages: readonly Message[]; readonly topicTitle: string }): string {
  const inbound = input.messages.filter((m) => m.direction === 'inbound').map((m) => m.body.trim()).filter(Boolean);
  const parts = [input.topicTitle.trim(), ...inbound].filter(Boolean);
  return parts.join('\n\n');
}

export async function loadSpecAuthorPromptInput(request: LoadSpecAuthorPromptInputRequest): Promise<SpecAuthorPromptInput> {
  if (request.tenantId === undefined && request.repositoriesEnforceTenantIsolation !== true) {
    throw new SpecAuthoringContextLoadError('tenant_required', 'tenantId is required when repositories do not enforce tenant isolation.', toSafeDetails({ runId: request.runId }));
  }
  const run = await request.repositories.runs.findById(request.runId);
  if (run === null) {
    throw new SpecAuthoringContextLoadError('run_not_found', 'Run not found for spec authoring context.', toSafeDetails({ runId: request.runId }));
  }
  if (request.tenantId !== undefined) assertTenant(run, request.tenantId, 'run', request.runId);
  if (run.currentStep !== 'spec.author') {
    throw new SpecAuthoringContextLoadError('unsupported_step', 'Run is not at spec.author.', toSafeDetails({ runId: request.runId, currentStep: run.currentStep }));
  }
  try {
    assertSupportedSpecAuthorWorkKind(run.workKind);
  } catch (error) {
    if (error instanceof SpecAuthorContextError) {
      throw new SpecAuthoringContextLoadError('unsupported_work_kind', 'Run work kind is not supported for spec.author.', toSafeDetails({ runId: request.runId, workKind: run.workKind }));
    }
    throw error;
  }

  const topic = await request.repositories.topics.findById(run.topicId);
  if (topic === null) throw new SpecAuthoringContextLoadError('topic_not_found', 'Topic not found for spec authoring context.', toSafeDetails({ runId: request.runId }));
  if (request.tenantId !== undefined) assertTenant(topic, request.tenantId, 'topic', request.runId);

  const conversation = await request.repositories.conversations.findById(topic.conversationId);
  if (conversation === null) throw new SpecAuthoringContextLoadError('conversation_not_found', 'Conversation not found for spec authoring context.', toSafeDetails({ runId: request.runId }));
  if (request.tenantId !== undefined) assertTenant(conversation, request.tenantId, 'conversation', request.runId);

  const project = await request.repositories.projects.findById(conversation.projectId);
  if (project === null) throw new SpecAuthoringContextLoadError('project_not_found', 'Project not found for spec authoring context.', toSafeDetails({ runId: request.runId }));
  if (request.tenantId !== undefined) assertTenant(project, request.tenantId, 'project', request.runId);

  const messages = sortMessages(await request.repositories.messages.listByTopic(topic.id));
  for (const message of messages) {
    if (request.tenantId !== undefined) assertTenant(message, request.tenantId, 'message', request.runId);
  }

  const linkedIssue = await loadLinkedIssueContext(run, project, request.tenantId, request.issues);

  const text = requestTextFrom({ messages, topicTitle: topic.title });
  if (!hasActionableSpecRequest(text, linkedIssue)) {
    throw new SpecAuthoringContextLoadError('missing_request_context', 'Spec authoring context has no actionable request text.', toSafeDetails({ runId: request.runId }));
  }

  // The legacy bare author consumes open human feedback directly. Reviewed authoring carries
  // its own exact ID set and never loads additional items into the model task.
  // Reviewer/system feedback
  // (non-human authors) is excluded.
  const allFeedback = request.loadRevisionFeedback === false ? [] : await request.repositories.feedback.listByRun(run.id);
  const revisionFeedback: SpecAuthorRevisionFeedback[] = allFeedback
    .filter((fb) => fb.target === 'artifact' && fb.status === 'open' && fb.thread[0]?.author.kind === 'human')
    .map((fb) => ({ title: fb.title, body: fb.body }));

  return {
    run,
    project,
    conversation,
    topic,
    messages,
    request: { text, classification: run.workKind as SpecAuthorSupportedWorkKind },
    ...(linkedIssue !== undefined ? { linkedIssue } : {}),
    ...(linkedIssue?.commentSnapshot ? {
      issueCommentSource: shouldRefreshIssue(run, request.tenantId, request.issues) ? 'refresh' : 'intake'
    } : {}),
    ...(revisionFeedback.length > 0 ? { revisionFeedback } : {})
  };
}

function shouldRefreshIssue(run: Run, tenantId?: string, issues?: IssueContextReader): boolean {
  return run.trackedIssue?.commentSnapshot !== undefined && tenantId !== undefined && issues !== undefined;
}

/** The intake issue snapshot, refreshed by the tenant-checked reader when one is supplied. */
export async function loadLinkedIssueContext(
  run: Run,
  project: Project,
  tenantId?: string,
  issues?: IssueContextReader
): Promise<SpecAuthorLinkedIssueContext | undefined> {
  if (tenantId !== undefined) {
    assertTenant(run, tenantId, 'run', run.id);
    assertTenant(project, tenantId, 'project', run.id);
  }
  const issue = run.trackedIssue;
  if (issue === undefined) return undefined;
  if (tenantId === undefined || issues === undefined || issue.commentSnapshot === undefined) {
    const { number, title, body, labels, commentSnapshot } = issue;
    return {
      number, title, ...(body !== undefined ? { body } : {}), ...(labels !== undefined ? { labels } : {}),
      ...(commentSnapshot === undefined ? {} : { commentSnapshot })
    };
  }
  try {
    const { number, title, body, labels, commentSnapshot } = await issues.read({ tenantId, run, project, issueNumber: issue.number });
    if (!commentSnapshot || (number !== undefined && number !== issue.number)) {
      throw new Error('Tracker returned an incomplete or mismatched issue snapshot.');
    }
    return { number: issue.number, ...(title !== undefined ? { title } : {}),
      ...(body !== undefined ? { body } : {}), ...(labels !== undefined ? { labels } : {}), commentSnapshot };
  } catch {
    throw new SpecAuthoringContextLoadError('issue_read_failed', 'Issue evidence could not be loaded for spec authoring context.',
      toSafeDetails({ runId: run.id, issueNumber: issue.number }));
  }
}
