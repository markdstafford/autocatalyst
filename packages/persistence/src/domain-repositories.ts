import { ExactCandidateDecisionConflictError, PullRequestCompletionConflictError } from '@autocatalyst/core';
import { docsGateSchema, docsProducerSchema, docsPublicationSchema, type DocDiffProposal, type DocsGitOperation,
  type DocsOperationInput, type DocsScope, type DocsStore, type DocsTransition } from '@autocatalyst/core';
import { docsActivitySchema, type DocsActivity, type DocsReviewReference } from '@autocatalyst/api-contract';
import { docDiffProposals, docsGitOperations } from './schema.js';
import { rowToRecord } from './configuration-record-repository.js';
import { randomUUID } from 'node:crypto';

import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';

import type {
  Artifact,
  ArtifactCachedStatus,
  ArtifactKind,
  Conversation,
  CreateArtifactInput,
  CreateConversationInput,
  CreateFeedbackInput,
  CreateMessageInput,
  CreateProjectInput,
  CreatePublicationInput,
  CreatePullRequestInput,
  CreateRunInput,
  CreateRunStepInput,
  CreateSessionInput,
  CreateTestResultInput,
  CreateTopicInput,
  Feedback,
  FeedbackStatus,
  JsonValue,
  Message,
  Project,
  Publication,
  PullRequest,
  Run,
  RunStatus,
  RunStep,
  RunWaitingOn,
  StoredSession,
  ModelRateRecord,
  TestResult,
  Topic
} from '@autocatalyst/api-contract';
import {
  artifactSchema,
  channelReferenceSchema,
  convergenceCheckpointSchema,
  conversationSchema,
  costSchema,
  createArtifactInputSchema,
  createConversationInputSchema,
  createFeedbackInputSchema,
  createMessageInputSchema,
  createProjectInputSchema,
  createPublicationInputSchema,
  createPullRequestInputSchema,
  createRunInputSchema,
  createRunStepInputSchema,
  createSessionInputSchema,
  createTestResultInputSchema,
  createTopicInputSchema,
  credentialReferenceSchema,
  feedbackAnchorSchema,
  feedbackSchema,
  feedbackThreadSchema,
  frontedResourceSchema,
  inferenceSettingsSchema,
  jsonValueSchema,
  messageSchema,
  modelIdentitySchema,
  nonModelPrincipalSchema,
  principalSchema,
  projectAgentSandboxSchema,
  projectVerificationSchema,
  earlyDraftPullRequestPolicySchema,
  draftPullRequestBindingSchema,
  draftReviewSchema,
  repairCheckNamesSchema,
  projectSchema,
  publicationSchema,
  pullRequestSchema,
  runSchema,
  runStepSchema,
  storedSessionSchema,
  sessionUsageSchema,
  testResultEvidenceSchema,
  testResultItemSchema,
  testResultSchema,
  testingGuideSchema,
  testingGuideResultSchema,
  tokenBreakdownSchema,
  topicSchema,
  trackedIssueMetadataSchema,
  issueCommentContextSchema,
  trackedIssueSchema
} from '@autocatalyst/api-contract';
import type {
  CompletePullRequestInput,
  CompletePullRequestResult,
  ArtifactRepository,
  ConversationIngressRepository,
  ConversationRepository,
  CreateConversationTopicMessageAndRunInput,
  CreateConversationTopicMessageAndRunResult,
  DomainRepositories,
  FeedbackAnchorOffsetsPersistenceInput,
  SpecReviewAnchorPersistenceInput,
  FeedbackRepository,
  FeedbackStatusTransitionPersistenceInput,
  FeedbackThreadAppendPersistenceInput,
  LifecycleRunStepInput,
  ListOpenPullRequestsInput,
  ListRunsByTenantOptions,
  ListRunsByTenantResult,
  MessageRepository,
  ProjectRepository,
  ProjectWithAgentSandboxState,
  StoredProjectAgentSandbox,
  PublicationRepository,
  PullRequestRepository,
  RecordRunLifecycleStartInput,
  RecordRunLifecycleStartResult,
  RecordRunStepTransitionInput,
  RecordRunStepTransitionResult,
  RecoverFailedRunInput,
  RecoverFailedRunResult,
  RunRepository,
  RunWorkspaceMetadata,
  RunWorkspaceMetadataRepository,
  UpsertRunWorkspaceMetadataInput,
  RunStepRepository,
  SessionRepository,
  TestResultRepository,
  WriteTestingGuidePassInput,
  FinalizeTestingGuidePassInput,
  TestingGuidePassDecision,
  StoredTestingGuide,
  TestingGuideRepository,
  TopicRepository,
  UpdateProjectInput,
  UpdatePullRequestStateInput,
  UpdateRunStepCheckpointInput
} from '@autocatalyst/core';
import { deriveTestResultOutcome, TestingGuidePassConflictError, RunTransitionConflictError, ArchivedRunRecoveryError, FeedbackConcurrentModificationError, PullRequestStateConflictError, runStepDefinitions } from '@autocatalyst/core';

import { ActiveRunConflictPersistenceError, isActiveRunConstraintViolation } from './active-run-conflict.js';
import {
  nullableJsonForRow,
  parseJsonValue,
  parseNullableJsonValue,
  stringifyJsonValue,
  validateEntity
} from './domain-row-mappers.js';
import {
  artifacts,
  conversations,
  feedback,
  messages,
  projects,
  publications,
  pullRequests,
  prCiRepairHeads,
  runSteps,
  runWorkspaceMetadata,
  runs,
  sessions,
  configurationRecords,
  testResults,
  testingGuides,
  topics
} from './schema.js';
import type { SqliteDatabase } from './sqlite.js';
import { asInternalSqliteDatabase } from './sqlite.js';

// Inline schemas shared with persistence layer only

const hostRepositorySchema = z.object({
  provider: z.string().min(1),
  owner: z.string().min(1),
  name: z.string().min(1),
  url: z.string().url().optional()
}).strict();

const projectSettingReferenceSchema = z.object({
  provider: z.string().min(1),
  projectKey: z.string().min(1).optional(),
  url: z.string().url().optional(),
  credentialRef: credentialReferenceSchema.optional()
}).strict();

const credentialReferenceArraySchema = z.array(credentialReferenceSchema);
const publicationRefsSchema = z.array(z.string().min(1));
const feedbackRefsSchema = z.array(z.string().min(1));

const occurrenceSchema = z.object({
  index: z.number().int().min(0),
  attempt: z.number().int().min(1),
  key: z.string().min(1).optional()
}).strict();

function nowIso(): string {
  return new Date().toISOString();
}

function requireParent(rows: unknown[], parentId: string, parentName: string): void {
  if (rows.length === 0) {
    throw new Error(`${parentName} '${parentId}' does not exist.`);
  }
}

// ---------------------------------------------------------------------------
// Shared transaction helper
// ---------------------------------------------------------------------------

type DrizzleDb = ReturnType<typeof asInternalSqliteDatabase>['drizzle'];
type DrizzleTx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];

export function buildRunStepInsideTransaction(
  tx: DrizzleTx,
  runId: string,
  input: LifecycleRunStepInput,
  checkpointResult: JsonValue = null
): RunStep {
  const existingForRun: number = tx.select({ value: count() }).from(runSteps).where(eq(runSteps.runId, runId)).all()[0]?.value ?? 0;
  const existingForStep: number = tx.select({ value: count() }).from(runSteps).where(and(eq(runSteps.runId, runId), eq(runSteps.step, input.step))).all()[0]?.value ?? 0;
  const occurrence = { index: existingForRun, attempt: existingForStep + 1 };
  const entity = validateEntity(runStepSchema, {
    id: `step_${randomUUID()}`,
    runId,
    phase: input.phase,
    step: input.step,
    role: input.role,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    durationMs: input.durationMs,
    occurrence,
    checkpointResult
  });
  tx.insert(runSteps).values({
    id: entity.id,
    runId: entity.runId,
    phase: entity.phase,
    step: entity.step,
    role: entity.role,
    startedAt: entity.startedAt,
    endedAt: entity.endedAt,
    durationMs: entity.durationMs,
    occurrenceJson: stringifyJsonValue(occurrenceSchema, entity.occurrence),
    checkpointResultJson: nullableJsonForRow(jsonValueSchema, entity.checkpointResult)
  }).run();
  return entity;
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

function decodeProjectAgentSandbox(raw: string | null): StoredProjectAgentSandbox {
  if (raw === null) return { kind: 'absent' };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { kind: 'corrupt' };
  }
  const parsed = projectAgentSandboxSchema.safeParse(value);
  return parsed.success ? { kind: 'valid', value: parsed.data } : { kind: 'corrupt' };
}

export class DrizzleProjectRepository implements ProjectRepository {
  readonly #database;

  constructor(database: SqliteDatabase) {
    this.#database = asInternalSqliteDatabase(database);
  }

  async create(input: CreateProjectInput): Promise<Project> {
    const parsed = createProjectInputSchema.parse(input);
    const now = nowIso();
    const project: Project = validateEntity(projectSchema, {
      id: `proj_${randomUUID()}`,
      owner: parsed.owner,
      tenant: parsed.tenant,
      displayName: parsed.displayName,
      repoUrl: parsed.repoUrl,
      hostRepository: parsed.hostRepository,
      workspaceRootOverride: parsed.workspaceRootOverride,
      issueTrackerSetting: parsed.issueTrackerSetting,
      codeHostSetting: parsed.codeHostSetting,
      credentialRefs: parsed.credentialRefs,
      ...(parsed.verification ? { verification: parsed.verification } : {}),
      ...(parsed.earlyDraftPullRequest ? { earlyDraftPullRequest: parsed.earlyDraftPullRequest } : {}),
      ...(parsed.repairCheckNames ? { repairCheckNames: parsed.repairCheckNames } : {}),
      nativeVerificationConcurrency: parsed.nativeVerificationConcurrency ?? 1,
      allowUnsandboxedHostVerification: parsed.allowUnsandboxedHostVerification ?? false,
      ...(parsed.agentSandbox !== undefined ? { agentSandbox: parsed.agentSandbox } : {}),
      createdAt: now,
      updatedAt: now
    });

    this.#database.drizzle.insert(projects).values({
      id: project.id,
      ownerJson: stringifyJsonValue(nonModelPrincipalSchema, project.owner),
      tenant: project.tenant,
      displayName: project.displayName,
      repoUrl: project.repoUrl,
      hostRepositoryJson: stringifyJsonValue(hostRepositorySchema, project.hostRepository),
      workspaceRootOverride: project.workspaceRootOverride,
      issueTrackerSettingJson: nullableJsonForRow(projectSettingReferenceSchema, project.issueTrackerSetting),
      codeHostSettingJson: nullableJsonForRow(projectSettingReferenceSchema, project.codeHostSetting),
      credentialRefsJson: stringifyJsonValue(credentialReferenceArraySchema, project.credentialRefs),
      earlyDraftPullRequestJson: nullableJsonForRow(earlyDraftPullRequestPolicySchema, project.earlyDraftPullRequest),
      repairCheckNamesJson: nullableJsonForRow(repairCheckNamesSchema, project.repairCheckNames ?? null),
      verificationJson: nullableJsonForRow(projectVerificationSchema, project.verification ?? null),
      nativeVerificationConcurrency: project.nativeVerificationConcurrency,
      allowUnsandboxedHostVerification: project.allowUnsandboxedHostVerification ? 1 : 0,
      agentSandboxJson: project.agentSandbox === undefined ? null : stringifyJsonValue(projectAgentSandboxSchema, project.agentSandbox),
      createdAt: project.createdAt,
      updatedAt: project.updatedAt
    }).run();

    return project;
  }

  findById(id: string): Promise<Project | null>;
  findById(tenant: string, id: string): Promise<Project | null>;
  async findById(tenantOrId: string, maybeId?: string): Promise<Project | null> {
    const where = maybeId === undefined
      ? eq(projects.id, tenantOrId)
      : and(eq(projects.tenant, tenantOrId), eq(projects.id, maybeId));
    const row = this.#database.drizzle.select().from(projects).where(where).get();
    return row === undefined ? null : this.#rowToProjectWithAgentSandboxState(row).project;
  }

  async findByIdWithAgentSandboxState(tenant: string, id: string): Promise<ProjectWithAgentSandboxState | null> {
    const row = this.#database.drizzle.select().from(projects)
      .where(and(eq(projects.tenant, tenant), eq(projects.id, id))).get();
    return row === undefined ? null : this.#rowToProjectWithAgentSandboxState(row);
  }

  async list(tenant: string): Promise<readonly Project[]> {
    const rows = this.#database.drizzle
      .select()
      .from(projects)
      .where(eq(projects.tenant, tenant))
      .orderBy(asc(projects.createdAt), asc(projects.id))
      .all();
    return rows.map((row) => this.#rowToProjectWithAgentSandboxState(row).project);
  }

  async update(tenant: string, id: string, input: UpdateProjectInput): Promise<Project | null> {
    const existing = this.#database.drizzle
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.tenant, tenant), eq(projects.id, id)))
      .limit(1)
      .all()[0];
    if (existing === undefined) {
      return null;
    }

    const changes: Partial<typeof projects.$inferInsert> = { updatedAt: nowIso() };
    if (input.displayName !== undefined) {
      changes.displayName = input.displayName;
    }
    if (input.issueTrackerSetting !== undefined) {
      changes.issueTrackerSettingJson = nullableJsonForRow(projectSettingReferenceSchema, input.issueTrackerSetting);
    }
    if (input.codeHostSetting !== undefined) {
      changes.codeHostSettingJson = nullableJsonForRow(projectSettingReferenceSchema, input.codeHostSetting);
    }
    if (input.credentialRefs !== undefined) {
      changes.credentialRefsJson = stringifyJsonValue(credentialReferenceArraySchema, input.credentialRefs);
    }
    if (input.verification !== undefined) {
      changes.verificationJson = nullableJsonForRow(projectVerificationSchema, input.verification);
    }
    if (input.earlyDraftPullRequest !== undefined) {
      changes.earlyDraftPullRequestJson = nullableJsonForRow(earlyDraftPullRequestPolicySchema, input.earlyDraftPullRequest);
    }
    if (input.repairCheckNames !== undefined) {
      changes.repairCheckNamesJson = nullableJsonForRow(repairCheckNamesSchema, input.repairCheckNames);
    }
    if (input.nativeVerificationConcurrency !== undefined) changes.nativeVerificationConcurrency = input.nativeVerificationConcurrency;
    if (input.allowUnsandboxedHostVerification !== undefined) {
      changes.allowUnsandboxedHostVerification = input.allowUnsandboxedHostVerification ? 1 : 0;
    }
    if (input.agentSandbox !== undefined) {
      changes.agentSandboxJson = stringifyJsonValue(projectAgentSandboxSchema, input.agentSandbox);
    }

    this.#database.drizzle
      .update(projects)
      .set(changes)
      .where(and(eq(projects.tenant, tenant), eq(projects.id, id)))
      .run();

    const updated = this.#database.drizzle
      .select()
      .from(projects)
      .where(and(eq(projects.tenant, tenant), eq(projects.id, id)))
      .limit(1)
      .all()[0];
    return updated === undefined ? null : this.#rowToProjectWithAgentSandboxState(updated).project;
  }

  async hasCorruptVerification(tenant: string, id: string): Promise<boolean> {
    const row = this.#database.drizzle.select().from(projects)
      .where(and(eq(projects.tenant, tenant), eq(projects.id, id))).get();
    return row === undefined || (row.verificationJson !== null && this.#decodeVerification(row.verificationJson) === undefined) ||
      ![0, 1].includes(row.allowUnsandboxedHostVerification);
  }

  #decodeVerification(value: string | null) {
    if (value === null) return undefined;
    try { return parseJsonValue(projectVerificationSchema, value); }
    catch { return undefined; }
  }

  /** Serialize a bounded native-place filesystem claim with project PATCH. */
  withNativeVerificationLimit<T>(projectId: string, claim: (limit: number) => T): T {
    return this.#database.drizzle.transaction(tx => {
      const row = tx.select({ limit: projects.nativeVerificationConcurrency }).from(projects)
        .where(eq(projects.id, projectId)).get();
      if (!row) throw new Error('native_verification_project_missing');
      return claim(row.limit);
    }, { behavior: 'immediate' });
  }

  #rowToProjectWithAgentSandboxState(row: typeof projects.$inferSelect): ProjectWithAgentSandboxState {
    const agentSandboxState = decodeProjectAgentSandbox(row.agentSandboxJson);
    const verification = this.#decodeVerification(row.verificationJson);
    const project = validateEntity(projectSchema, {
      id: row.id,
      owner: parseJsonValue(nonModelPrincipalSchema, row.ownerJson),
      tenant: row.tenant,
      displayName: row.displayName,
      repoUrl: row.repoUrl,
      hostRepository: parseJsonValue(hostRepositorySchema, row.hostRepositoryJson),
      workspaceRootOverride: row.workspaceRootOverride,
      issueTrackerSetting: parseNullableJsonValue(projectSettingReferenceSchema, row.issueTrackerSettingJson),
      codeHostSetting: parseNullableJsonValue(projectSettingReferenceSchema, row.codeHostSettingJson),
      credentialRefs: parseJsonValue(credentialReferenceArraySchema, row.credentialRefsJson),
      ...(verification ? { verification } : {}),
      ...(row.earlyDraftPullRequestJson !== null ? { earlyDraftPullRequest: parseJsonValue(earlyDraftPullRequestPolicySchema, row.earlyDraftPullRequestJson) } : {}),
      ...(row.repairCheckNamesJson !== null ? { repairCheckNames: parseJsonValue(repairCheckNamesSchema, row.repairCheckNamesJson) } : {}),
      nativeVerificationConcurrency: row.nativeVerificationConcurrency,
      allowUnsandboxedHostVerification: row.allowUnsandboxedHostVerification === 1,
      ...(agentSandboxState.kind === 'valid' ? { agentSandbox: agentSandboxState.value } : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    });
    return { project, agentSandboxState };
  }
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

export class DrizzleConversationRepository implements ConversationRepository {
  readonly #database;

  constructor(database: SqliteDatabase) {
    this.#database = asInternalSqliteDatabase(database);
  }

  async create(input: CreateConversationInput): Promise<Conversation> {
    const parsed = createConversationInputSchema.parse(input);
    const parentRows = this.#database.drizzle.select({ id: projects.id }).from(projects).where(eq(projects.id, parsed.projectId)).limit(1).all();
    requireParent(parentRows, parsed.projectId, 'Project');
    const now = nowIso();
    const entity: Conversation = validateEntity(conversationSchema, {
      id: `conv_${randomUUID()}`,
      projectId: parsed.projectId,
      owner: parsed.owner,
      tenant: parsed.tenant,
      identity: parsed.identity,
      ...(parsed.channel === undefined ? {} : { channel: parsed.channel }),
      activeTopicId: parsed.activeTopicId,
      createdAt: now,
      updatedAt: now
    });

    this.#database.drizzle.insert(conversations).values({
      id: entity.id,
      projectId: entity.projectId,
      ownerJson: stringifyJsonValue(nonModelPrincipalSchema, entity.owner),
      tenant: entity.tenant,
      identity: entity.identity,
      channelJson: nullableJsonForRow(channelReferenceSchema, entity.channel),
      activeTopicId: entity.activeTopicId,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt
    }).run();

    return entity;
  }

  async findById(id: string): Promise<Conversation | null> {
    const rows = this.#database.drizzle.select().from(conversations).where(eq(conversations.id, id)).limit(1).all();
    const row = rows[0];
    if (row === undefined) {
      return null;
    }
    return this.#rowToConversation(row);
  }

  async setActiveTopic(conversationId: string, topicId: string): Promise<Conversation> {
    if (!topicId || topicId.trim().length === 0) {
      throw new Error('topicId is required.');
    }
    const topicRows = this.#database.drizzle.select().from(topics).where(eq(topics.id, topicId)).limit(1).all();
    if (topicRows[0] === undefined) {
      throw new Error(`Topic ${topicId} does not exist.`);
    }
    if (topicRows[0].conversationId !== conversationId) {
      throw new Error(`Topic ${topicId} does not belong to conversation ${conversationId}.`);
    }
    const updatedAt = nowIso();
    this.#database.drizzle.update(conversations).set({ activeTopicId: topicId, updatedAt }).where(eq(conversations.id, conversationId)).run();
    const updated = this.#database.drizzle.select().from(conversations).where(eq(conversations.id, conversationId)).limit(1).all();
    if (updated[0] === undefined) {
      throw new Error(`Conversation ${conversationId} does not exist.`);
    }
    return this.#rowToConversation(updated[0]);
  }

  #rowToConversation(row: typeof conversations.$inferSelect): Conversation {
    const channel = parseNullableJsonValue(channelReferenceSchema, row.channelJson);
    return validateEntity(conversationSchema, {
      id: row.id,
      projectId: row.projectId,
      owner: parseJsonValue(nonModelPrincipalSchema, row.ownerJson),
      tenant: row.tenant,
      identity: row.identity,
      ...(channel === null ? {} : { channel }),
      activeTopicId: row.activeTopicId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    });
  }
}

// ---------------------------------------------------------------------------
// Topics
// ---------------------------------------------------------------------------

export class DrizzleTopicRepository implements TopicRepository {
  readonly #database;

  constructor(database: SqliteDatabase) {
    this.#database = asInternalSqliteDatabase(database);
  }

  async create(input: CreateTopicInput): Promise<Topic> {
    const parsed = createTopicInputSchema.parse(input);
    const parentRows = this.#database.drizzle.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, parsed.conversationId)).limit(1).all();
    requireParent(parentRows, parsed.conversationId, 'Conversation');
    const now = nowIso();
    const entity: Topic = validateEntity(topicSchema, {
      id: `topic_${randomUUID()}`,
      conversationId: parsed.conversationId,
      owner: parsed.owner,
      tenant: parsed.tenant,
      title: parsed.title,
      kind: parsed.kind,
      createdAt: now,
      updatedAt: now
    });

    this.#database.drizzle.insert(topics).values({
      id: entity.id,
      conversationId: entity.conversationId,
      ownerJson: stringifyJsonValue(nonModelPrincipalSchema, entity.owner),
      tenant: entity.tenant,
      title: entity.title,
      kind: entity.kind,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt
    }).run();

    return entity;
  }

  async findById(id: string): Promise<Topic | null> {
    const rows = this.#database.drizzle.select().from(topics).where(eq(topics.id, id)).limit(1).all();
    const row = rows[0];
    return row === undefined ? null : this.#rowToTopic(row);
  }

  async updateTitle(tenant: string, id: string, title: string): Promise<Topic | null> {
    const [row] = this.#database.drizzle.update(topics)
      .set({ title, updatedAt: nowIso() })
      .where(and(eq(topics.id, id), eq(topics.tenant, tenant)))
      .returning().all();
    return row === undefined ? null : this.#rowToTopic(row);
  }

  async listByConversation(conversationId: string): Promise<readonly Topic[]> {
    const rows = this.#database.drizzle
      .select()
      .from(topics)
      .where(eq(topics.conversationId, conversationId))
      .orderBy(asc(topics.createdAt), asc(topics.id))
      .all();
    return rows.map((row) => this.#rowToTopic(row));
  }

  #rowToTopic(row: typeof topics.$inferSelect): Topic {
    return validateEntity(topicSchema, {
      id: row.id,
      conversationId: row.conversationId,
      owner: parseJsonValue(nonModelPrincipalSchema, row.ownerJson),
      tenant: row.tenant,
      title: row.title,
      kind: row.kind,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    });
  }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export class DrizzleMessageRepository implements MessageRepository {
  readonly #database;

  constructor(database: SqliteDatabase) {
    this.#database = asInternalSqliteDatabase(database);
  }

  async create(input: CreateMessageInput): Promise<Message> {
    const parsed = createMessageInputSchema.parse(input);
    const parentRows = this.#database.drizzle.select({ id: topics.id }).from(topics).where(eq(topics.id, parsed.topicId)).limit(1).all();
    requireParent(parentRows, parsed.topicId, 'Topic');
    const now = nowIso();
    const entity: Message = validateEntity(messageSchema, {
      id: `msg_${randomUUID()}`,
      topicId: parsed.topicId,
      owner: parsed.owner,
      tenant: parsed.tenant,
      author: parsed.author,
      direction: parsed.direction,
      body: parsed.body,
      ...(parsed.intent === undefined ? {} : { intent: parsed.intent }),
      createdAt: now
    });

    this.#database.drizzle.insert(messages).values({
      id: entity.id,
      topicId: entity.topicId,
      ownerJson: stringifyJsonValue(nonModelPrincipalSchema, entity.owner),
      tenant: entity.tenant,
      authorJson: stringifyJsonValue(principalSchema, entity.author),
      direction: entity.direction,
      body: entity.body,
      intent: entity.intent ?? null,
      createdAt: entity.createdAt
    }).run();

    return entity;
  }

  async findById(id: string): Promise<Message | null> {
    const rows = this.#database.drizzle.select().from(messages).where(eq(messages.id, id)).limit(1).all();
    const row = rows[0];
    return row === undefined ? null : this.#rowToMessage(row);
  }

  async listByTopic(topicId: string): Promise<readonly Message[]> {
    const rows = this.#database.drizzle
      .select()
      .from(messages)
      .where(eq(messages.topicId, topicId))
      .orderBy(asc(messages.createdAt), asc(messages.id))
      .all();
    return rows.map((row) => this.#rowToMessage(row));
  }

  #rowToMessage(row: typeof messages.$inferSelect): Message {
    return validateEntity(messageSchema, {
      id: row.id,
      topicId: row.topicId,
      owner: parseJsonValue(nonModelPrincipalSchema, row.ownerJson),
      tenant: row.tenant,
      author: parseJsonValue(principalSchema, row.authorJson),
      direction: row.direction,
      body: row.body,
      ...(row.intent === null ? {} : { intent: row.intent }),
      createdAt: row.createdAt
    });
  }
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

export const defaultRunListLimit = 100;

export function normalizeRunListLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return defaultRunListLimit;
  }
  if (!Number.isInteger(limit) || !Number.isFinite(limit) || limit <= 0) {
    throw new RangeError('Run list limit must be a positive integer.');
  }
  return Math.min(limit, defaultRunListLimit);
}

// Status is derived, not stored, so the status filter is translated into predicates over the
// stored `terminal`/`currentStep` columns that exactly mirror the read mapper's derivation.
function runStatusPredicate(status: RunStatus): SQL {
  if (status === 'in_progress') {
    return eq(runs.terminal, false);
  }
  return and(eq(runs.terminal, true), eq(runs.currentStep, status)) as SQL;
}

// waitingOn is also derived from the step catalog, so the waitingOn filter is translated into the
// set of current-step ids that map to the requested waiting classes. This keeps filtering in SQL
// (before page selection) instead of loading rows and filtering in memory.
function stepsForWaitingOn(values: readonly RunWaitingOn[]): string[] {
  const requested = new Set<RunWaitingOn>(values);
  return runStepDefinitions.filter((definition) => requested.has(definition.waitingOn)).map((definition) => definition.id);
}

// The recovery CI wait shares the human input step but has no reply or
// dispatch reservation. Keep this exception in the listing predicate, before paging.
const recoveryCiWait = sql<boolean>`(${runs.currentStep} = 'implementation.awaiting_input' AND EXISTS (
  SELECT 1 FROM run_steps AS recovery_step
  WHERE recovery_step.run_id = ${runs.id} AND recovery_step.step = 'implementation.awaiting_input' AND recovery_step.ended_at IS NULL
  AND CASE WHEN json_valid(recovery_step.checkpoint_result_json) THEN
    json_extract(recovery_step.checkpoint_result_json, '$.repairRecovery.version') = 1
    AND json_extract(recovery_step.checkpoint_result_json, '$.repairRecovery.runId') = ${runs.id}
    AND json_extract(recovery_step.checkpoint_result_json, '$.repairRecovery.phase') = 'ci_check_pending'
    ELSE 0 END
))`;

export class DrizzleRunRepository implements RunRepository {
  readonly #database;

  constructor(database: SqliteDatabase) {
    this.#database = asInternalSqliteDatabase(database);
  }

  async create(input: CreateRunInput): Promise<Run> {
    const parsed = createRunInputSchema.parse(input);
    const parentRows = this.#database.drizzle.select({ id: topics.id }).from(topics).where(eq(topics.id, parsed.topicId)).limit(1).all();
    requireParent(parentRows, parsed.topicId, 'Topic');
    const now = nowIso();
    const entity: Run = validateEntity(runSchema, {
      id: `run_${randomUUID()}`,
      topicId: parsed.topicId,
      owner: parsed.owner,
      tenant: parsed.tenant,
      workKind: parsed.workKind,
      currentStep: parsed.currentStep,
      terminal: parsed.terminal,
      ...(parsed.earlyDraftPullRequest ? { earlyDraftPullRequest: parsed.earlyDraftPullRequest } : {}),
      ...(parsed.trackedIssue === undefined ? {} : { trackedIssue: parsed.trackedIssue }),
      ...(parsed.testingGuideResult === undefined ? {} : { testingGuideResult: parsed.testingGuideResult }),
      createdAt: now,
      updatedAt: now
    });

    this.#database.drizzle.insert(runs).values({
      id: entity.id,
      topicId: entity.topicId,
      ownerJson: stringifyJsonValue(nonModelPrincipalSchema, entity.owner),
      tenant: entity.tenant,
      workKind: entity.workKind,
      currentStep: entity.currentStep,
      terminal: entity.terminal,
      earlyDraftPullRequestJson: nullableJsonForRow(earlyDraftPullRequestPolicySchema, entity.earlyDraftPullRequest),
      trackedIssueJson: nullableJsonForRow(trackedIssueSchema, entity.trackedIssue),
      testingGuideResultJson: nullableJsonForRow(testingGuideResultSchema, entity.testingGuideResult),
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt
    }).run();

    return entity;
  }

  async findById(id: string): Promise<Run | null> {
    const rows = this.#database.drizzle.select().from(runs).where(eq(runs.id, id)).limit(1).all();
    const row = rows[0];
    return row === undefined ? null : this.#rowToRun(row);
  }

  async findActiveByTopic(topicId: string): Promise<Run | null> {
    const rows = this.#database.drizzle
      .select()
      .from(runs)
      .where(and(eq(runs.topicId, topicId), eq(runs.terminal, false)))
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .limit(1)
      .all();
    const row = rows[0];
    return row === undefined ? null : this.#rowToRun(row);
  }

  async listByTopic(topicId: string): Promise<readonly Run[]> {
    const rows = this.#database.drizzle
      .select()
      .from(runs)
      .where(eq(runs.topicId, topicId))
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .all();
    return rows.map((row) => this.#rowToRun(row));
  }

  async listByTenant(tenant: string, options: ListRunsByTenantOptions = {}): Promise<ListRunsByTenantResult> {
    const limit = normalizeRunListLimit(options.limit);
    const filters = options.filters;

    // Tenant scoping is mandatory and comes from the authenticated caller, never from query input.
    const conditions: SQL[] = [eq(runs.tenant, tenant)];
    if (filters?.archived === 'only') conditions.push(isNotNull(runs.archivedAt));
    else if (filters?.archived !== 'include') conditions.push(isNull(runs.archivedAt));

    if (filters?.workKind !== undefined && filters.workKind.length > 0) {
      conditions.push(inArray(runs.workKind, [...filters.workKind]));
    }
    if (filters?.projectId !== undefined && filters.projectId.length > 0) {
      // Project filtering uses the joined conversations.projectId. A project id the tenant does not
      // own is simply absent once the tenant predicate applies, so the page comes back empty.
      conditions.push(inArray(conversations.projectId, [...filters.projectId]));
    }
    if (filters?.status !== undefined && filters.status.length > 0) {
      const statusConditions = filters.status.map(runStatusPredicate);
      conditions.push(statusConditions.length === 1 ? statusConditions[0]! : (or(...statusConditions) as SQL));
    }
    if (filters?.waitingOn !== undefined && filters.waitingOn.length > 0) {
      const steps = stepsForWaitingOn(filters.waitingOn);
      let waiting: SQL = steps.length > 0 ? inArray(runs.currentStep, steps) : sql`1 = 0`;
      if (filters.waitingOn.includes('system')) waiting = or(waiting, recoveryCiWait)!;
      else if (filters.waitingOn.includes('human')) waiting = and(waiting, sql`NOT ${recoveryCiWait}`)!;
      conditions.push(waiting);
    }
    if (options.cursor !== undefined) {
      // Continue the createdAt DESC, id DESC ordering strictly after the cursor position.
      conditions.push(
        or(
          lt(runs.createdAt, options.cursor.createdAt),
          and(eq(runs.createdAt, options.cursor.createdAt), lt(runs.id, options.cursor.id))
        ) as SQL
      );
    }

    // Join run → topic → conversation once for the whole page so projectId resolution and project
    // filtering stay a constant number of queries (never one read per run).
    const rows = this.#database.drizzle
      .select({ run: runs, projectId: conversations.projectId, title: topics.title, recoveryCiWait })
      .from(runs)
      .innerJoin(topics, and(eq(runs.topicId, topics.id), eq(runs.tenant, topics.tenant)))
      .innerJoin(conversations, and(eq(topics.conversationId, conversations.id), eq(topics.tenant, conversations.tenant)))
      .where(and(...conditions))
      .orderBy(desc(runs.createdAt), desc(runs.id))
      // Request one extra row so nextCursor is emitted only when a further match actually exists.
      .limit(limit + 1)
      .all();

    const page = rows.slice(0, limit);
    const mapped = page.map(row => ({ ...this.#rowToRun(row.run, row),
      ...(row.recoveryCiWait ? { waitingOn: 'system' as const } : {}) }));
    if (rows.length > limit && page.length > 0) {
      const last = page[page.length - 1]!;
      return { runs: mapped, nextCursor: { createdAt: last.run.createdAt, id: last.run.id } };
    }
    return { runs: mapped };
  }

  async resolveProjectId(runId: string): Promise<string | null> {
    return (await this.resolveRunContext(runId))?.projectId ?? null;
  }

  async resolveRunContext(runId: string) {
    const row = this.#database.drizzle
      .select({ projectId: conversations.projectId, title: topics.title })
      .from(runs)
      .innerJoin(topics, and(eq(runs.topicId, topics.id), eq(runs.tenant, topics.tenant)))
      .innerJoin(conversations, and(eq(topics.conversationId, conversations.id), eq(topics.tenant, conversations.tenant)))
      .where(eq(runs.id, runId))
      .limit(1)
      .all()[0];
    return row ?? null;
  }

  async setArchived(runId: string, tenant: string, archivedAt: string | null): Promise<Run | null> {
    return this.#database.drizzle.transaction((tx) => {
      const scope = and(eq(runs.id, runId), eq(runs.tenant, tenant));
      const [updated] = tx.update(runs).set({ archivedAt, updatedAt: nowIso() })
        .where(and(scope, archivedAt === null
          ? isNotNull(runs.archivedAt)
          : and(eq(runs.terminal, true), inArray(runs.currentStep, ['done', 'failed', 'canceled']), isNull(runs.archivedAt))))
        .returning().all();
      const row = updated ?? tx.select().from(runs).where(scope).get();
      return row === undefined ? null : this.#rowToRun(row);
    }, { behavior: 'immediate' });
  }

  async listNonTerminal(): Promise<readonly Run[]> {
    const rows = this.#database.drizzle
      .select()
      .from(runs)
      .where(eq(runs.terminal, false))
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .all();
    return rows.map((row) => this.#rowToRun(row));
  }

  #rowToRun(row: typeof runs.$inferSelect, context?: { projectId: string; title: string }): Run {
    const trackedIssue = parseNullableJsonValue(trackedIssueSchema, row.trackedIssueJson);
    const testingGuideResult = parseNullableJsonValue(testingGuideResultSchema, row.testingGuideResultJson);
    return validateEntity(runSchema, {
      id: row.id,
      topicId: row.topicId,
      owner: parseJsonValue(nonModelPrincipalSchema, row.ownerJson),
      tenant: row.tenant,
      workKind: row.workKind,
      currentStep: row.currentStep,
      terminal: row.terminal,
      ...(row.earlyDraftPullRequestJson !== null ? { earlyDraftPullRequest: parseJsonValue(earlyDraftPullRequestPolicySchema, row.earlyDraftPullRequestJson) } : {}),
      ...(context === undefined ? {} : { projectId: context.projectId, title: context.title }),
      ...(row.archivedAt === null ? {} : { archivedAt: row.archivedAt }),
      ...(trackedIssue === null ? {} : { trackedIssue }),
      ...(testingGuideResult === null ? {} : { testingGuideResult }),
      ...(row.failureReason === null || row.failureReason === undefined ? {} : { failureReason: row.failureReason }),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    });
  }

  async findWorkflowVariant(id: string) {
    return this.#database.drizzle.select({ variant: runs.workflowVariant }).from(runs)
      .where(eq(runs.id, id)).get()?.variant ?? null;
  }

  async recordRunLifecycleStart(input: RecordRunLifecycleStartInput): Promise<RecordRunLifecycleStartResult> {
    const parsedRun = createRunInputSchema.parse(input.run);
    return this.#database.drizzle.transaction((tx) => {
      const parentRows = tx.select({ id: topics.id }).from(topics).where(eq(topics.id, parsedRun.topicId)).limit(1).all();
      requireParent(parentRows, parsedRun.topicId, 'Topic');
      const now = nowIso();
      const run = validateEntity(runSchema, {
        id: `run_${randomUUID()}`,
        topicId: parsedRun.topicId,
        owner: parsedRun.owner,
        tenant: parsedRun.tenant,
        workKind: parsedRun.workKind,
        currentStep: parsedRun.currentStep,
        terminal: parsedRun.terminal,
        ...(parsedRun.earlyDraftPullRequest ? { earlyDraftPullRequest: parsedRun.earlyDraftPullRequest } : {}),
        ...(parsedRun.trackedIssue === undefined ? {} : { trackedIssue: parsedRun.trackedIssue }),
        ...(parsedRun.testingGuideResult === undefined ? {} : { testingGuideResult: parsedRun.testingGuideResult }),
        createdAt: now,
        updatedAt: now
      });
      try {
        tx.insert(runs).values({
          workflowVariant: input.workflowVariant ?? 'legacy',
          id: run.id,
          topicId: run.topicId,
          ownerJson: stringifyJsonValue(nonModelPrincipalSchema, run.owner),
          tenant: run.tenant,
          workKind: run.workKind,
          currentStep: run.currentStep,
          terminal: run.terminal,
          earlyDraftPullRequestJson: nullableJsonForRow(earlyDraftPullRequestPolicySchema, run.earlyDraftPullRequest),
          trackedIssueJson: nullableJsonForRow(trackedIssueSchema, run.trackedIssue),
          testingGuideResultJson: nullableJsonForRow(testingGuideResultSchema, run.testingGuideResult),
          createdAt: run.createdAt,
          updatedAt: run.updatedAt
        }).run();
      } catch (error) {
        if (isActiveRunConstraintViolation(error)) {
          throw new ActiveRunConflictPersistenceError(parsedRun.topicId, null);
        }
        throw error;
      }
      const runStep = buildRunStepInsideTransaction(tx, run.id, input.runStep);
      return { run, runStep };
    });
  }

  async recordRunStepTransition(input: RecordRunStepTransitionInput): Promise<RecordRunStepTransitionResult> {
    return this.#database.drizzle.transaction((tx) => {
      const existing = tx.select().from(runs).where(eq(runs.id, input.runId)).get();
      if (existing === undefined) throw new RunTransitionConflictError('missing_run');
      const cancelFailedDraft = input.cancelFailedDraft === true && existing.currentStep === 'failed' && existing.terminal &&
        existing.archivedAt === null && existing.failureReason?.startsWith('draft_') === true && input.currentStep === 'canceled' && input.terminal;
      if (existing.terminal && !cancelFailedDraft) throw new RunTransitionConflictError('terminal_run');
      if (existing.currentStep !== input.expectedStep) throw new RunTransitionConflictError('source_step_mismatch');

      const source = tx.select().from(runSteps)
        .where(and(eq(runSteps.runId, input.runId), eq(runSteps.step, input.expectedStep), isNull(runSteps.endedAt)))
        .orderBy(desc(runSteps.startedAt), desc(runSteps.id)).get();
      if (input.sourceRunStepId !== undefined && source?.id !== input.sourceRunStepId) {
        throw new RunTransitionConflictError('source_occurrence_mismatch');
      }

      if (input.candidateAcceptance) {
        const { compare, feedback: snapshot, selected, actor } = input.candidateAcceptance;
        checkExactCandidateCas(tx, existing, compare);
        if (actor.kind !== 'human' || actor.tenantId !== existing.tenant ||
            input.expectedStep !== 'implementation.awaiting_input' || input.currentStep !== 'implementation.integrate') {
          throw new RunTransitionConflictError('source_occurrence_mismatch');
        }
        const live = tx.select().from(feedback).where(and(eq(feedback.runId, input.runId),
          eq(feedback.tenant, existing.tenant), eq(feedback.target, 'implementation'))).all();
        const expected = new Map(snapshot.map(item => [item.id, item]));
        const matches = (row: typeof feedback.$inferSelect, item: Feedback) =>
          row.status === item.status && row.title === item.title && row.body === item.body && row.updatedAt === item.updatedAt &&
          JSON.stringify(parseJsonValue(feedbackThreadSchema, row.threadJson)) === JSON.stringify(item.thread) &&
          JSON.stringify(parseNullableJsonValue(feedbackAnchorSchema, row.anchorJson)) === JSON.stringify(item.anchor ?? null);
        const changed = () => new ExactCandidateDecisionConflictError({ code: 'feedback_changed' });
        if (selected.some(({ feedbackId }) => {
          const row = live.find(item => item.id === feedbackId);
          const item = expected.get(feedbackId);
          return !row || !item || !matches(row, item);
        })) throw changed();
        const newBlockers = live.filter(row => !expected.has(row.id) && (row.status === 'open' || row.status === 'addressed'));
        if (newBlockers.length) throw new ExactCandidateDecisionConflictError({
          code: 'feedback_gate_blocked', blockingFeedbackIds: newBlockers.map(row => row.id)
        });
        if (live.length !== expected.size || live.some(row => {
          const item = expected.get(row.id);
          return !item || !matches(row, item);
        })) throw changed();
        for (const item of selected) {
          const row = live.find(row => row.id === item.feedbackId && row.status === 'open');
          if (!row) throw changed();
          const thread = parseJsonValue(feedbackThreadSchema, row.threadJson);
          if (thread[0]?.author.kind !== 'model') throw changed();
          thread.push({ id: randomUUID(), author: actor, body: item.reason, createdAt: input.runStep.startedAt });
          tx.update(feedback).set({ status: 'wont_fix', threadJson: stringifyJsonValue(feedbackThreadSchema, thread),
            updatedAt: input.runStep.startedAt }).where(eq(feedback.id, row.id)).run();
        }
      }
      const docsScope = { runId: input.runId, tenant: existing.tenant };
      const pending = pendingDocs(tx, docsScope);
      if (pending?.id !== input.docsTransition?.operationId) throw new RunTransitionConflictError('source_occurrence_mismatch');
      if (source?.step.startsWith('docs.') && input.docsTransition === undefined && input.currentStep !== 'canceled' &&
          !(source.step === 'docs.human_review' && (input.currentStep === 'implementation.human_review' ||
            ((input.currentStep === 'pr.integrate' || input.currentStep === 'implementation.integrate') && input.docsVerificationSupersession === true)))) docsConflict();
      if (source?.step === 'implementation.human_review' && input.currentStep === 'docs.update') {
        const pinned = docsProducerSchema.safeParse(input.destinationCheckpointResult);
        if (!pinned.success || pinned.data.basis.approvalStepId !== source.id || input.sourceRunStepId !== source.id) docsConflict();
      }
      if (input.docsTransition !== undefined) {
        if (source === undefined || source.id !== input.sourceRunStepId) throw new RunTransitionConflictError('source_occurrence_mismatch');
        requireDocsDestination(source, input.docsTransition, input);
        commitDocsTransition(tx, docsScope, source, input.docsTransition, input.runStep.startedAt, input);
      }

      if (input.expectedDraftReview) {
        const expected = input.expectedDraftReview;
        const stored = source?.checkpointResultJson && JSON.parse(source.checkpointResultJson)?.draftReview;
        const review = draftReviewSchema.safeParse(stored);
        const pr = tx.select().from(pullRequests).where(eq(pullRequests.runId, input.runId)).get();
        const project = tx.select({ policy: projects.earlyDraftPullRequestJson }).from(projects)
          .innerJoin(conversations, eq(conversations.projectId, projects.id))
          .innerJoin(topics, eq(topics.conversationId, conversations.id))
          .where(and(eq(topics.id, existing.topicId), eq(projects.tenant, existing.tenant),
            eq(topics.tenant, existing.tenant), eq(conversations.tenant, existing.tenant))).get();
        const live = earlyDraftPullRequestPolicySchema.safeParse(project?.policy && JSON.parse(project.policy));
        if (!review.success || JSON.stringify(review.data) !== JSON.stringify(expected) || expected.ci?.state !== 'passed' ||
            pr?.id !== expected.pullRequestId || pr.publicationStage !== 'draft' || pr.state !== 'open' ||
            !pr.draftJson || draftPullRequestBindingSchema.parse(JSON.parse(pr.draftJson)).headSha !== expected.candidateSha ||
            !live.success || live.data.requiredCheckNames.length !== expected.requiredCheckNames.length ||
            !expected.requiredCheckNames.every(name => live.data.requiredCheckNames.includes(name))) {
          throw new RunTransitionConflictError('source_occurrence_mismatch');
        }
      }
      if (input.testingGuideDecision !== undefined) {
        if (source?.step !== 'implementation.human_review' || input.sourceRunStepId !== source.id ||
            input.testingGuideDecision.pass.gateStepId !== source.id || input.testingGuideDecision.pass.runId !== input.runId) {
          throw new RunTransitionConflictError('source_occurrence_mismatch');
        }
        commitTestingGuideDecision(tx, input.testingGuideDecision);
      } else if (source?.step === 'implementation.human_review') {
        tx.delete(testResults).where(and(eq(testResults.runId, input.runId), eq(testResults.gateStepId, source.id),
          eq(testResults.state, 'working'))).run();
      }

      const [updated] = tx.update(runs).set({
        currentStep: input.currentStep,
        terminal: input.terminal,
        failureReason: input.currentStep === 'failed' ? (input.failureReason ?? null) : null,
        updatedAt: nowIso()
      }).where(and(eq(runs.id, input.runId), eq(runs.terminal, cancelFailedDraft), eq(runs.currentStep, input.expectedStep)))
        .returning().all();
      if (updated === undefined) throw new RunTransitionConflictError('source_step_mismatch');
      const run = this.#rowToRun(updated);
      if (source !== undefined) {
        let checkpoint = input.checkpointResult;
        if (input.abandonInput) {
          const prior = parseNullableJsonValue(jsonValueSchema, source.checkpointResultJson);
          checkpoint = { ...(prior && typeof prior === 'object' && !Array.isArray(prior) ? prior : {}), abandonedBySetStep: true };
        }
        const transitionAt = input.runStep.startedAt;
        const duration = Date.parse(transitionAt) - Date.parse(source.startedAt);
        tx.update(runSteps).set({
          endedAt: transitionAt,
          durationMs: Number.isFinite(duration) && duration >= 0 ? duration : null,
          ...(checkpoint === undefined ? {} : { checkpointResultJson: stringifyJsonValue(jsonValueSchema, checkpoint) })
        }).where(eq(runSteps.id, source.id)).run();
      }
      if (input.exactPrAttachment) {
        const { headSha, expectedSourceCheckpoint } = input.exactPrAttachment;
        const facts = createPullRequestInputSchema.parse(input.exactPrAttachment.facts);
        if (input.expectedStep !== 'pr.open' || input.currentStep !== 'pr.human_review' ||
            JSON.stringify(parseNullableJsonValue(jsonValueSchema, source?.checkpointResultJson ?? null)) !== JSON.stringify(expectedSourceCheckpoint) ||
            facts.runId !== run.id || facts.tenant !== run.tenant || facts.state !== 'open' ||
            !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(headSha) ||
            tx.select({ id: pullRequests.id }).from(pullRequests).where(and(eq(pullRequests.tenant, run.tenant),
              or(eq(pullRequests.runId, run.id), sql`lower(${pullRequests.url}) = lower(${facts.url})`))).get()) {
          throw new ExactCandidateDecisionConflictError({ code: 'pr_binding_changed' });
        }
        tx.insert(pullRequests).values({
          id: `pr_${randomUUID()}`, runId: run.id, tenant: run.tenant, ownerJson: stringifyJsonValue(nonModelPrincipalSchema, run.owner),
          provider: facts.provider, number: facts.number, url: facts.url, branch: facts.branch, state: 'open',
          publicationStage: 'ready', autocatalystHeadSha: headSha, createdAt: run.updatedAt, updatedAt: run.updatedAt
        }).run();
      }
      const draft = input.draftPullRequest;
      if (draft?.kind === 'create') {
        const facts = createPullRequestInputSchema.parse(draft.facts);
        if (input.expectedStep !== 'implementation.draft_open' || input.currentStep !== 'implementation.integrate' ||
            facts.runId !== run.id || facts.tenant !== run.tenant || facts.state !== 'open') {
          throw new Error('Invalid draft transition.');
        }
        requireAvailablePullRequest(tx, run.tenant, run.id, facts.url);
        tx.insert(pullRequests).values({
          id: `pr_${randomUUID()}`, runId: run.id, tenant: run.tenant, ownerJson: stringifyJsonValue(nonModelPrincipalSchema, run.owner),
          provider: facts.provider, number: facts.number, url: facts.url, branch: facts.branch, state: 'open',
          draftJson: nullableJsonForRow(draftPullRequestBindingSchema, facts.draft), publicationStage: 'draft',
          createdAt: run.updatedAt, updatedAt: run.updatedAt
        }).run();
      } else if (draft) {
        const promotes = draft.kind === 'promote';
        if (promotes ? input.expectedStep !== 'pr.open' || input.currentStep !== 'pr.human_review'
          : !((input.expectedStep === 'implementation.testing_guide' && ['implementation.human_review', 'implementation.integrate', 'failed'].includes(input.currentStep)) ||
              (input.expectedStep === 'pr.open' && ['pr.integrate', 'pr.finalize', 'failed'].includes(input.currentStep)))) {
          throw new Error('Invalid draft custody transition.');
        }
        const changed = tx.update(pullRequests).set({
          draftJson: stringifyJsonValue(draftPullRequestBindingSchema, { ...draft.from, headSha: draft.headSha }),
          ...(promotes ? { publicationStage: 'ready' as const, autocatalystHeadSha: draft.headSha } : {}),
          updatedAt: run.updatedAt
        }).where(and(eq(pullRequests.id, draft.id), eq(pullRequests.runId, run.id), eq(pullRequests.tenant, run.tenant),
          eq(pullRequests.state, 'open'), eq(pullRequests.publicationStage, 'draft'), isNull(pullRequests.autocatalystHeadSha),
          eq(pullRequests.draftJson, stringifyJsonValue(draftPullRequestBindingSchema, draft.from)))).run();
        if (changed.changes !== 1) throw new RunTransitionConflictError('source_occurrence_mismatch');
      }
      if (input.publicationProvenance !== undefined) {
        const { pullRequestId, headSha, expectedHeadSha } = input.publicationProvenance;
        if (input.currentStep !== 'pr.human_review' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(headSha)) {
          throw new Error('Invalid PR publication transition.');
        }
        const result = tx.update(pullRequests).set({ autocatalystHeadSha: headSha })
          .where(and(eq(pullRequests.id, pullRequestId), eq(pullRequests.runId, run.id),
            eq(pullRequests.tenant, run.tenant), eq(pullRequests.state, 'open'),
            expectedHeadSha === undefined ? undefined : eq(pullRequests.autocatalystHeadSha, expectedHeadSha))).run();
        if (result.changes !== 1) throw new Error('PR publication binding changed.');
      }
      const runStep = buildRunStepInsideTransaction(tx, run.id, input.runStep, input.destinationCheckpointResult);
      return { run, runStep };
    }, { behavior: 'immediate' });
  }

  async completePullRequest(input: CompletePullRequestInput): Promise<CompletePullRequestResult> {
    const { run, expectedPullRequest, facts, observedAt, mergedAt, project } = input;
    const conflict = () => new PullRequestCompletionConflictError('binding_changed');
    const busy = () => new PullRequestCompletionConflictError('run_busy');
    z.string().datetime({ offset: true }).parse(mergedAt);
    z.string().datetime().parse(observedAt);
    return this.#database.drizzle.transaction(tx => {
      const live = tx.select().from(runs).where(and(eq(runs.id, run.id), eq(runs.tenant, run.tenant))).get();
      if (!live || live.currentStep === 'done' || live.currentStep !== run.currentStep || live.terminal !== run.terminal ||
          live.topicId !== run.topicId || live.failureReason !== (run.failureReason ?? null) ||
          (live.terminal && !['failed', 'canceled'].includes(live.currentStep)) ||
          (input.source === 'link' && !live.terminal)) throw conflict();

      const source = tx.select().from(runSteps)
        .where(and(eq(runSteps.runId, run.id), eq(runSteps.step, run.currentStep), isNull(runSteps.endedAt)))
        .orderBy(desc(runSteps.startedAt), desc(runSteps.id)).get();
      if ((source?.id ?? null) !== input.sourceStepId) throw conflict();

      const current = tx.select().from(pullRequests).where(eq(pullRequests.runId, run.id)).get();
      const previous = current ? rowToPullRequestEntity(current) : null;
      if ((current && current.tenant !== run.tenant) || JSON.stringify(previous) !== JSON.stringify(expectedPullRequest)) throw conflict();

      const target = tx.select({ id: projects.id, host: projects.hostRepositoryJson, credential: projects.codeHostSettingJson })
        .from(projects).innerJoin(conversations, eq(conversations.projectId, projects.id))
        .innerJoin(topics, eq(topics.conversationId, conversations.id))
        .where(and(eq(topics.id, run.topicId), eq(topics.tenant, run.tenant), eq(conversations.tenant, run.tenant),
          eq(projects.tenant, run.tenant))).get();
      if (!target || target.id !== project.id ||
          JSON.stringify(parseJsonValue(hostRepositorySchema, target.host)) !== JSON.stringify(project.hostRepository) ||
          JSON.stringify(parseNullableJsonValue(projectSettingReferenceSchema, target.credential)) !== JSON.stringify(project.codeHostSetting) ||
          facts.provider !== project.hostRepository.provider ||
          facts.url.toLowerCase() !== `https://github.com/${project.hostRepository.owner}/${project.hostRepository.name}/pull/${facts.number}`.toLowerCase()) throw conflict();

      if (input.expectedBranch !== undefined && tx.select({ branch: runWorkspaceMetadata.workspaceHandle }).from(runWorkspaceMetadata)
          .where(eq(runWorkspaceMetadata.runId, run.id)).get()?.branch !== input.expectedBranch) throw conflict();
      if (input.source === 'link' && JSON.stringify(parseNullableJsonValue(trackedIssueSchema, live.trackedIssueJson)) !==
          JSON.stringify(run.trackedIssue ?? null)) throw conflict();
      if (pendingDocs(tx, { runId: run.id, tenant: run.tenant })) throw busy();

      if (current && tx.select({ id: prCiRepairHeads.pullRequestId }).from(prCiRepairHeads)
          .where(and(eq(prCiRepairHeads.pullRequestId, current.id), or(eq(prCiRepairHeads.workspaceHold, true),
            inArray(prCiRepairHeads.state, ['queued', 'running', 'awaiting_human', 'publishing'])))).get()) throw busy();
      const active = tx.all<{ lane_id: string; current_step_id: string; state: string; workspace_hold: number; owner_epoch: string | null; pull_request_id: string | null }>(sql`
        SELECT lane_id, current_step_id, state, workspace_hold, owner_epoch, pull_request_id FROM repair_attempts
        WHERE run_id=${run.id} AND (workspace_hold=1 OR state IN ('queued','claimed','awaiting_human','publishing'))`);
      if (input.parkedRepairId === undefined ? active.length !== 0 :
          active.length !== 1 || active[0]?.lane_id !== input.parkedRepairId || active[0].state !== 'awaiting_human' ||
          active[0].current_step_id !== source?.id || active[0].owner_epoch !== null || active[0].workspace_hold ||
          active[0].pull_request_id !== current?.id) throw busy();

      requireAvailablePullRequest(tx, run.tenant, run.id, facts.url);
      const samePr = previous !== null && previous.provider === facts.provider &&
        previous.number === facts.number && previous.url.toLowerCase() === facts.url.toLowerCase();
      if (!samePr && (input.source !== 'link' || previous?.state === 'merged')) throw conflict();

      const checkpoint = {
        kind: 'pull_request_merged', provider: facts.provider, number: facts.number, url: facts.url, mergedAt, observedAt,
        sourceStep: run.currentStep, sourceStepId: input.sourceStepId, source: input.source,
        ...(!samePr && previous ? { previousPullRequest: { number: previous.number, url: previous.url } } : {}),
        ...(previous?.state === 'closed' ? { closedPullRequest: {
          number: previous.number, url: previous.url, timestamp: previous.updatedAt
        } } : {})
      };
      if (source) {
        const duration = Date.parse(observedAt) - Date.parse(source.startedAt);
        const prior = parseNullableJsonValue(jsonValueSchema, source.checkpointResultJson);
        tx.update(runSteps).set({ endedAt: observedAt, durationMs: duration >= 0 ? duration : null,
          ...(source.step === 'pr.human_review' ? { checkpointResultJson: stringifyJsonValue(jsonValueSchema, {
            ...(prior && typeof prior === 'object' && !Array.isArray(prior) ? prior : {}), ...checkpoint
          }) } : {})
        }).where(eq(runSteps.id, source.id)).run();
      }
      const row = current
        ? tx.update(pullRequests).set({ state: 'merged', updatedAt: observedAt,
          ...(!samePr ? { ...facts, publicationStage: null, draftJson: null, autocatalystHeadSha: null } : {})
        }).where(eq(pullRequests.id, current.id)).returning().get()
        : tx.insert(pullRequests).values({ ...facts, id: `pr_${randomUUID()}`, runId: run.id, ownerJson: live.ownerJson,
          tenant: run.tenant, state: 'merged', createdAt: observedAt, updatedAt: observedAt }).returning().get();
      const updated = tx.update(runs).set({ currentStep: 'done', terminal: true, updatedAt: observedAt })
        .where(eq(runs.id, run.id)).returning().get();
      const runStep = buildRunStepInsideTransaction(tx, run.id, {
        phase: null, role: 'none', step: 'done', startedAt: observedAt, endedAt: null, durationMs: null
      }, checkpoint);
      if (input.parkedRepairId !== undefined) {
        tx.run(sql`UPDATE repair_attempts SET state='superseded', current_step_id=${runStep.id}, updated_at=${observedAt}
          WHERE lane_id=${input.parkedRepairId} AND current_step_id=${source!.id}`);
        tx.run(sql`UPDATE repair_lanes SET state='superseded', updated_at=${observedAt} WHERE id=${input.parkedRepairId}`);
      }
      return { run: this.#rowToRun(updated), runStep, pullRequest: rowToPullRequestEntity(row) };
    }, { behavior: 'immediate' });
  }

  async recoverFailedRun(input: RecoverFailedRunInput): Promise<RecoverFailedRunResult> {
    return this.#database.drizzle.transaction((tx) => {
      const existingRow = tx.select({ topicId: runs.topicId, archivedAt: runs.archivedAt }).from(runs).where(eq(runs.id, input.runId)).limit(1).all()[0];
      const topicId = existingRow?.topicId ?? '';
      if (input.candidateCompare) {
        checkExactCandidateCas(tx, tx.select().from(runs).where(eq(runs.id, input.runId)).get(), input.candidateCompare);
      }
      if (input.expectedFailedOccurrenceId !== undefined) {
        const open = tx.select({ id: runSteps.id }).from(runSteps).where(and(
          eq(runSteps.runId, input.runId), eq(runSteps.step, 'failed'), isNull(runSteps.endedAt)
        )).orderBy(desc(sql<number>`json_extract(${runSteps.occurrenceJson}, '$.index')`)).get();
        if (open?.id !== input.expectedFailedOccurrenceId) throw new RunTransitionConflictError('source_occurrence_mismatch');
      }
      // Guarded update: only a failed terminal run may be reopened. The WHERE clause asserts
      // the run is currently terminal and at the `failed` step so a concurrent change cannot
      // reopen a non-failed run. Setting terminal=false re-arms the one-active-run-per-topic
      // partial unique index, which surfaces as an active-run conflict below.
      let updatedRows;
      try {
        updatedRows = tx.update(runs)
          .set({
            currentStep: input.reDispatchStep,
            terminal: false,
            failureReason: null,
            updatedAt: nowIso()
          })
          .where(and(eq(runs.id, input.runId), eq(runs.terminal, true), eq(runs.currentStep, 'failed'), isNull(runs.archivedAt)))
          .returning()
          .all();
      } catch (error) {
        if (isActiveRunConstraintViolation(error)) {
          throw new ActiveRunConflictPersistenceError(topicId, null);
        }
        throw error;
      }
      if (updatedRows[0] === undefined) {
        if (existingRow?.archivedAt != null) throw new ArchivedRunRecoveryError();
        throw new RunTransitionConflictError('terminal_run');
      }
      const run = this.#rowToRun(updatedRows[0]);
      // Create a new open RunStep for the re-dispatch step. Earlier rows, including the
      // terminal `failed` row, are left untouched so run history stays auditable.
      const runStep = buildRunStepInsideTransaction(tx, run.id, input.runStep, input.destinationCheckpointResult);
      return { run, runStep };
    }, { behavior: 'immediate' });
  }

  async findLatestOpenRunStep(input: { runId: string; step: string }): Promise<RunStep | null> {
    const rows = this.#database.drizzle
      .select()
      .from(runSteps)
      .where(and(eq(runSteps.runId, input.runId), eq(runSteps.step, input.step), isNull(runSteps.endedAt)))
      .orderBy(desc(runSteps.startedAt), desc(runSteps.id))
      .limit(1)
      .all();
    const row = rows[0];
    return row === undefined ? null : rowToRunStepEntity(row);
  }
}

function checkExactCandidateCas(tx: DrizzleDb | DrizzleTx,
  run: typeof runs.$inferSelect | undefined, compare: import('@autocatalyst/core').ExactCandidateCas): void {
  if (!run || run.tenant !== compare.tenant || run.archivedAt !== null ||
      (compare.failureReason !== undefined && run.failureReason !== compare.failureReason) ||
      tx.select({ id: pullRequests.id }).from(pullRequests).where(eq(pullRequests.runId, run.id)).get() ||
      pendingDocs(tx, { runId: run.id, tenant: run.tenant })) {
    throw new RunTransitionConflictError('source_occurrence_mismatch');
  }
  const rows = tx.select().from(runSteps).where(eq(runSteps.runId, run.id)).all();
  const expected = new Map(compare.steps.map(item => [item.id, item]));
  if (rows.length !== expected.size || rows.some(row => {
    const item = expected.get(row.id);
    return !item || item.endedAt !== row.endedAt ||
      JSON.stringify(item.checkpointResult) !== JSON.stringify(parseNullableJsonValue(jsonValueSchema, row.checkpointResultJson));
  })) throw new RunTransitionConflictError('source_occurrence_mismatch');
}

function rowToRunStepEntity(row: typeof runSteps.$inferSelect): RunStep {
  return validateEntity(runStepSchema, {
    id: row.id,
    runId: row.runId,
    phase: row.phase,
    step: row.step,
    role: row.role,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    durationMs: row.durationMs,
    occurrence: parseJsonValue(occurrenceSchema, row.occurrenceJson),
    ...(row.docsActivityJson === null ? {} : { systemActivity: JSON.parse(row.docsActivityJson) }),
    checkpointResult: row.checkpointResultJson === null ? null : parseJsonValue(jsonValueSchema, row.checkpointResultJson)
  });
}

// ---------------------------------------------------------------------------
// Artifacts
// ---------------------------------------------------------------------------

export class DrizzleArtifactRepository implements ArtifactRepository {
  readonly #database;

  constructor(database: SqliteDatabase) {
    this.#database = asInternalSqliteDatabase(database);
  }

  async create(input: CreateArtifactInput): Promise<Artifact> {
    const parsed = createArtifactInputSchema.parse(input);
    const parentRows = this.#database.drizzle.select({ id: runs.id }).from(runs).where(eq(runs.id, parsed.runId)).limit(1).all();
    requireParent(parentRows, parsed.runId, 'Run');
    const now = nowIso();
    const entity: Artifact = validateEntity(artifactSchema, {
      id: `art_${randomUUID()}`,
      runId: parsed.runId,
      owner: parsed.owner,
      tenant: parsed.tenant,
      kind: parsed.kind,
      canonicalRecord: parsed.canonicalRecord,
      location: parsed.location,
      cachedStatus: parsed.cachedStatus,
      ...(parsed.linkedIssue === undefined ? {} : { linkedIssue: parsed.linkedIssue }),
      publicationRefs: parsed.publicationRefs,
      createdAt: now,
      updatedAt: now
    });

    this.#database.drizzle.insert(artifacts).values({
      id: entity.id,
      runId: entity.runId,
      ownerJson: stringifyJsonValue(nonModelPrincipalSchema, entity.owner),
      tenant: entity.tenant,
      kind: entity.kind,
      canonicalRecord: entity.canonicalRecord,
      location: entity.location,
      cachedStatus: entity.cachedStatus,
      linkedIssueJson: nullableJsonForRow(trackedIssueMetadataSchema, entity.linkedIssue),
      publicationRefsJson: stringifyJsonValue(publicationRefsSchema, entity.publicationRefs),
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt
    }).run();

    return entity;
  }

  async findById(id: string): Promise<Artifact | null> {
    const rows = this.#database.drizzle.select().from(artifacts).where(eq(artifacts.id, id)).limit(1).all();
    const row = rows[0];
    return row === undefined ? null : this.#rowToArtifact(row);
  }

  async listByRun(runId: string): Promise<readonly Artifact[]> {
    const rows = this.#database.drizzle
      .select()
      .from(artifacts)
      .where(eq(artifacts.runId, runId))
      .orderBy(asc(artifacts.createdAt), asc(artifacts.id))
      .all();
    return rows.map((row) => this.#rowToArtifact(row));
  }

  async findByRunAndKind(input: { readonly runId: string; readonly kind: ArtifactKind }): Promise<Artifact | null> {
    const row = this.#database.drizzle
      .select()
      .from(artifacts)
      .where(and(eq(artifacts.runId, input.runId), eq(artifacts.kind, input.kind)))
      .orderBy(asc(artifacts.createdAt), asc(artifacts.id))
      .limit(1)
      .all()[0];
    return row === undefined ? null : this.#rowToArtifact(row);
  }

  async updateCachedStatus(input: { readonly artifactId: string; readonly cachedStatus: ArtifactCachedStatus; readonly updatedAt: string }): Promise<Artifact> {
    this.#database.drizzle
      .update(artifacts)
      .set({ cachedStatus: input.cachedStatus, updatedAt: input.updatedAt })
      .where(eq(artifacts.id, input.artifactId))
      .run();
    const row = this.#database.drizzle
      .select()
      .from(artifacts)
      .where(eq(artifacts.id, input.artifactId))
      .limit(1)
      .all()[0];
    if (row === undefined) {
      throw new Error(`Artifact '${input.artifactId}' does not exist.`);
    }
    return this.#rowToArtifact(row);
  }

  #rowToArtifact(row: typeof artifacts.$inferSelect): Artifact {
    const linkedIssue = parseNullableJsonValue(trackedIssueMetadataSchema, row.linkedIssueJson);
    return validateEntity(artifactSchema, {
      id: row.id,
      runId: row.runId,
      owner: parseJsonValue(nonModelPrincipalSchema, row.ownerJson),
      tenant: row.tenant,
      kind: row.kind,
      canonicalRecord: row.canonicalRecord,
      location: row.location,
      cachedStatus: row.cachedStatus,
      ...(linkedIssue === null ? {} : { linkedIssue }),
      publicationRefs: parseJsonValue(publicationRefsSchema, row.publicationRefsJson),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    });
  }
}

// ---------------------------------------------------------------------------
// Feedback
// ---------------------------------------------------------------------------

export function insertFeedback(db: DrizzleDb | DrizzleTx, input: CreateFeedbackInput, id: string, retryable = false): Feedback {
  const parsed = createFeedbackInputSchema.parse(input);
  const parentRows = db.select({ id: runs.id }).from(runs).where(eq(runs.id, parsed.runId)).limit(1).all();
  requireParent(parentRows, parsed.runId, 'Run');
  const now = nowIso();
  const entity: Feedback = validateEntity(feedbackSchema, {
    id,
    runId: parsed.runId,
    owner: parsed.owner,
    tenant: parsed.tenant,
    target: parsed.target,
    ...(parsed.prReviewStepId ? { prReviewStepId: parsed.prReviewStepId } : {}),
    status: parsed.status,
    title: parsed.title,
    body: parsed.body,
    ...(parsed.anchor === undefined ? {} : { anchor: parsed.anchor }),
    thread: parsed.thread,
    createdAt: now,
    updatedAt: now
  });

  const insert = db.insert(feedback).values({
    id: entity.id,
    runId: entity.runId,
    ownerJson: stringifyJsonValue(nonModelPrincipalSchema, entity.owner),
    tenant: entity.tenant,
    target: entity.target,
    prReviewStepId: entity.prReviewStepId ?? null,
    status: entity.status,
    title: entity.title,
    body: entity.body,
    anchorJson: nullableJsonForRow(feedbackAnchorSchema, entity.anchor),
    threadJson: stringifyJsonValue(feedbackThreadSchema, entity.thread),
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt
  });
  if (retryable) insert.onConflictDoNothing({ target: feedback.id }).run();
  else insert.run();

  return entity;
}

export class DrizzleFeedbackRepository implements FeedbackRepository {
  readonly #database;

  constructor(database: SqliteDatabase) {
    this.#database = asInternalSqliteDatabase(database);
  }

  async create(input: CreateFeedbackInput): Promise<Feedback> {
    return insertFeedback(this.#database.drizzle, input, `fb_${randomUUID()}`);
  }

  async createSpecReviewFinding(id: string, input: CreateFeedbackInput): Promise<Feedback> {
    if (!/^fb_spec_[a-f0-9]{64}$/u.test(id) || input.target !== 'artifact' || input.status !== 'open' || input.anchor !== undefined ||
        input.thread[0]?.author.kind !== 'model') throw new Error('Invalid spec review feedback.');
    insertFeedback(this.#database.drizzle, input, id, true);
    const row = await this.findById(id);
    if (row === null || row.runId !== input.runId || row.tenant !== input.tenant ||
        row.target !== 'artifact' || row.thread[0]?.author.kind !== 'model') {
      throw new Error('Spec review feedback identity mismatch.');
    }
    return row;
  }

  async bindSpecReviewAnchor(input: SpecReviewAnchorPersistenceInput): Promise<void> {
    this.#database.drizzle.transaction(tx => {
      const item = tx.select().from(feedback).where(eq(feedback.id, input.feedbackId)).get();
      const artifact = tx.select().from(artifacts).where(eq(artifacts.id, input.artifactId)).get();
      if (!/^fb_spec_[a-f0-9]{64}$/u.test(input.feedbackId) || item === undefined || artifact === undefined || item.runId !== input.runId ||
          item.tenant !== input.tenant || item.target !== 'artifact' ||
          artifact.runId !== input.runId || artifact.tenant !== input.tenant ||
          (artifact.kind !== 'feature_spec' && artifact.kind !== 'enhancement_spec') ||
          parseJsonValue(feedbackThreadSchema, item.threadJson)[0]?.author.kind !== 'model' ||
          (input.anchor !== null && input.anchor.artifactId !== input.artifactId)) {
        throw new Error('Invalid spec review anchor target.');
      }
      const next = nullableJsonForRow(feedbackAnchorSchema, input.anchor ?? undefined);
      if (item.anchorJson !== next) {
        tx.update(feedback).set({ anchorJson: next }).where(eq(feedback.id, item.id)).run();
      }
    });
  }

  async findById(id: string): Promise<Feedback | null> {
    const rows = this.#database.drizzle.select().from(feedback).where(eq(feedback.id, id)).limit(1).all();
    const row = rows[0];
    return row === undefined ? null : this.#rowToFeedback(row);
  }

  async listByRun(runId: string): Promise<readonly Feedback[]> {
    const rows = this.#database.drizzle
      .select()
      .from(feedback)
      .where(eq(feedback.runId, runId))
      .orderBy(asc(feedback.createdAt), asc(feedback.id))
      .all();
    return rows.map((row) => this.#rowToFeedback(row));
  }

  async updateStatusAndAppendThread(input: FeedbackStatusTransitionPersistenceInput): Promise<Feedback> {
    return this.#database.drizzle.transaction((tx) => {
      const current = tx
        .select()
        .from(feedback)
        .where(eq(feedback.id, input.feedbackId))
        .limit(1)
        .all()[0];
      if (current === undefined) {
        throw new Error(`Feedback '${input.feedbackId}' does not exist.`);
      }
      if (current.status !== input.expectedStatus) {
        throw new FeedbackConcurrentModificationError(
          input.feedbackId,
          input.expectedStatus,
          current.status as FeedbackStatus
        );
      }
      const existingThread = parseJsonValue(feedbackThreadSchema, current.threadJson);
      const nextThread = [...existingThread, input.threadEntry];
      const updated = tx.update(feedback)
        .set({
          status: input.nextStatus,
          threadJson: stringifyJsonValue(feedbackThreadSchema, nextThread),
          updatedAt: input.updatedAt
        })
        .where(and(eq(feedback.id, input.feedbackId), eq(feedback.status, input.expectedStatus)))
        .returning().get();
      if (updated === undefined) {
        throw new Error(`Feedback '${input.feedbackId}' does not exist after update.`);
      }
      return this.#rowToFeedback(updated);
    });
  }

  async appendThreadEntry(input: FeedbackThreadAppendPersistenceInput): Promise<Feedback> {
    return this.#database.drizzle.transaction((tx) => {
      const rows = tx.select().from(feedback).where(eq(feedback.id, input.feedbackId)).limit(1).all();
      const current = rows[0];
      if (current === undefined) {
        throw new Error(`Feedback '${input.feedbackId}' does not exist.`);
      }
      const existingThread = parseJsonValue(feedbackThreadSchema, current.threadJson);
      const nextThread = [...existingThread, input.threadEntry];
      tx.update(feedback)
        .set({
          threadJson: stringifyJsonValue(feedbackThreadSchema, nextThread),
          updatedAt: input.updatedAt
        })
        .where(eq(feedback.id, input.feedbackId))
        .run();
      const updatedRows = tx.select().from(feedback).where(eq(feedback.id, input.feedbackId)).limit(1).all();
      const updated = updatedRows[0];
      if (updated === undefined) {
        throw new Error(`Feedback '${input.feedbackId}' does not exist after update.`);
      }
      return this.#rowToFeedback(updated);
    });
  }

  async updateAnchorOffsets(input: FeedbackAnchorOffsetsPersistenceInput): Promise<Feedback> {
    return this.#database.drizzle.transaction((tx) => {
      const current = tx.select().from(feedback).where(eq(feedback.id, input.feedbackId)).limit(1).all()[0];
      if (current === undefined) {
        throw new Error(`Feedback '${input.feedbackId}' does not exist.`);
      }
      const anchor = parseNullableJsonValue(feedbackAnchorSchema, current.anchorJson);
      if (anchor === null || anchor.kind !== 'artifact_range') {
        throw new Error(`Feedback '${input.feedbackId}' has no artifact_range anchor to repair.`);
      }
      // Persist only the repaired offsets; leave quotedText, status, thread, and updatedAt untouched.
      const repaired = { ...anchor, from: input.from, to: input.to };
      tx.update(feedback)
        .set({ anchorJson: nullableJsonForRow(feedbackAnchorSchema, repaired) })
        .where(eq(feedback.id, input.feedbackId))
        .run();
      const updated = tx.select().from(feedback).where(eq(feedback.id, input.feedbackId)).limit(1).all()[0];
      if (updated === undefined) {
        throw new Error(`Feedback '${input.feedbackId}' does not exist after update.`);
      }
      return this.#rowToFeedback(updated);
    });
  }

  #rowToFeedback(row: typeof feedback.$inferSelect): Feedback {
    const anchor = parseNullableJsonValue(feedbackAnchorSchema, row.anchorJson);
    return validateEntity(feedbackSchema, {
      id: row.id,
      runId: row.runId,
      owner: parseJsonValue(nonModelPrincipalSchema, row.ownerJson),
      tenant: row.tenant,
      target: row.target,
      ...(row.prReviewStepId ? { prReviewStepId: row.prReviewStepId } : {}),
      status: row.status,
      title: row.title,
      body: row.body,
      ...(anchor === null ? {} : { anchor }),
      thread: parseJsonValue(feedbackThreadSchema, row.threadJson),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    });
  }
}

// ---------------------------------------------------------------------------
// Publications
// ---------------------------------------------------------------------------

export class DrizzlePublicationRepository implements PublicationRepository {
  readonly #database;

  constructor(database: SqliteDatabase) {
    this.#database = asInternalSqliteDatabase(database);
  }

  async create(input: CreatePublicationInput): Promise<Publication> {
    const parsed = createPublicationInputSchema.parse(input);
    const parentRows = this.#database.drizzle.select({ id: runs.id }).from(runs).where(eq(runs.id, parsed.runId)).limit(1).all();
    requireParent(parentRows, parsed.runId, 'Run');
    const now = nowIso();
    const entity: Publication = validateEntity(publicationSchema, {
      id: `pub_${randomUUID()}`,
      runId: parsed.runId,
      owner: parsed.owner,
      tenant: parsed.tenant,
      provider: parsed.provider,
      url: parsed.url,
      label: parsed.label,
      frontedResource: parsed.frontedResource,
      createdAt: now,
      updatedAt: now
    });

    this.#database.drizzle.insert(publications).values({
      id: entity.id,
      runId: entity.runId,
      ownerJson: stringifyJsonValue(nonModelPrincipalSchema, entity.owner),
      tenant: entity.tenant,
      provider: entity.provider,
      url: entity.url,
      label: entity.label,
      frontedResourceJson: stringifyJsonValue(frontedResourceSchema, entity.frontedResource),
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt
    }).run();

    return entity;
  }

  async findById(id: string): Promise<Publication | null> {
    const rows = this.#database.drizzle.select().from(publications).where(eq(publications.id, id)).limit(1).all();
    const row = rows[0];
    return row === undefined ? null : this.#rowToPublication(row);
  }

  async listByRun(runId: string): Promise<readonly Publication[]> {
    const rows = this.#database.drizzle
      .select()
      .from(publications)
      .where(eq(publications.runId, runId))
      .orderBy(asc(publications.createdAt), asc(publications.id))
      .all();
    return rows.map((row) => this.#rowToPublication(row));
  }

  #rowToPublication(row: typeof publications.$inferSelect): Publication {
    return validateEntity(publicationSchema, {
      id: row.id,
      runId: row.runId,
      owner: parseJsonValue(nonModelPrincipalSchema, row.ownerJson),
      tenant: row.tenant,
      provider: row.provider,
      url: row.url,
      label: row.label,
      frontedResource: parseJsonValue(frontedResourceSchema, row.frontedResourceJson),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    });
  }
}

// ---------------------------------------------------------------------------
// Pull Requests
// ---------------------------------------------------------------------------

function requireAvailablePullRequest(db: DrizzleDb | DrizzleTx, tenant: string, runId: string, url: string): void {
  if (db.select({ id: pullRequests.id }).from(pullRequests).where(and(eq(pullRequests.tenant, tenant),
    sql`${pullRequests.runId} <> ${runId} AND lower(${pullRequests.url}) = lower(${url})`)).get()) {
    throw new PullRequestCompletionConflictError('pr_owned_by_another_run');
  }
}

export class DrizzlePullRequestRepository implements PullRequestRepository {
  readonly #database;

  constructor(database: SqliteDatabase) {
    this.#database = asInternalSqliteDatabase(database);
  }

  async readPublishedHead(input: { runId: string; tenant: string; pullRequestId: string }): Promise<string | null> {
    return this.#database.drizzle.select({ head: pullRequests.autocatalystHeadSha }).from(pullRequests).where(and(
      eq(pullRequests.id, input.pullRequestId), eq(pullRequests.runId, input.runId), eq(pullRequests.tenant, input.tenant),
      eq(pullRequests.state, 'open'))).get()?.head ?? null;
  }

  async create(input: CreatePullRequestInput): Promise<PullRequest> {
    const parsed = createPullRequestInputSchema.parse(input);
    const parentRows = this.#database.drizzle.select({ id: runs.id }).from(runs).where(eq(runs.id, parsed.runId)).limit(1).all();
    requireParent(parentRows, parsed.runId, 'Run');
    const now = nowIso();
    const entity: PullRequest = validateEntity(pullRequestSchema, {
      id: `pr_${randomUUID()}`,
      runId: parsed.runId,
      owner: parsed.owner,
      tenant: parsed.tenant,
      provider: parsed.provider,
      number: parsed.number,
      url: parsed.url,
      state: parsed.state,
      branch: parsed.branch,
      ...(parsed.draft ? { draft: parsed.draft, publicationStage: 'draft' } : {}),
      createdAt: now,
      updatedAt: now
    });

    this.#database.drizzle.transaction(tx => {
      requireAvailablePullRequest(tx, entity.tenant, entity.runId, entity.url);
      tx.insert(pullRequests).values({
          id: entity.id,
          runId: entity.runId,
          ownerJson: stringifyJsonValue(nonModelPrincipalSchema, entity.owner),
          tenant: entity.tenant,
          provider: entity.provider,
          number: entity.number,
          url: entity.url,
          state: entity.state,
          branch: entity.branch,
          draftJson: nullableJsonForRow(draftPullRequestBindingSchema, entity.draft),
          publicationStage: entity.publicationStage ?? null,
          createdAt: entity.createdAt,
          updatedAt: entity.updatedAt
      }).run();
    }, { behavior: 'immediate' });

    return entity;
  }

  async findById(id: string): Promise<PullRequest | null> {
    const rows = this.#database.drizzle.select().from(pullRequests).where(eq(pullRequests.id, id)).limit(1).all();
    const row = rows[0];
    return row === undefined ? null : rowToPullRequestEntity(row);
  }

  async findCanonicalOwner(tenant: string, url: string): Promise<string | null> {
    return this.#database.drizzle.select({ runId: pullRequests.runId }).from(pullRequests)
      .where(and(eq(pullRequests.tenant, tenant), sql`lower(${pullRequests.url}) = lower(${url})`)).get()?.runId ?? null;
  }

  async findByRun(runId: string): Promise<PullRequest | null> {
    const rows = this.#database.drizzle.select().from(pullRequests).where(eq(pullRequests.runId, runId)).limit(1).all();
    const row = rows[0];
    return row === undefined ? null : rowToPullRequestEntity(row);
  }

  async updateState(input: UpdatePullRequestStateInput): Promise<PullRequest> {
    return this.#database.drizzle.transaction((tx) => {
      const current = tx
        .select()
        .from(pullRequests)
        .where(and(eq(pullRequests.runId, input.runId), eq(pullRequests.tenant, input.tenant)))
        .limit(1)
        .all()[0];
      if (current === undefined) {
        throw new Error(`PullRequest for run '${input.runId}' and tenant '${input.tenant}' does not exist.`);
      }
      if (input.expectedState !== undefined && current.state !== input.expectedState) {
        throw new PullRequestStateConflictError();
      }
      tx.update(pullRequests)
        .set({ state: input.state, updatedAt: input.updatedAt })
        .where(eq(pullRequests.id, current.id))
        .run();
      const updated = tx
        .select()
        .from(pullRequests)
        .where(eq(pullRequests.id, current.id))
        .limit(1)
        .all()[0];
      if (updated === undefined) {
        throw new Error(`PullRequest '${current.id}' does not exist after update.`);
      }
      return rowToPullRequestEntity(updated);
    });
  }

  async listOpen(input: ListOpenPullRequestsInput): Promise<readonly PullRequest[]> {
    const rows = this.#database.drizzle
      .select({ pr: pullRequests })
      .from(pullRequests)
      .innerJoin(runs, and(eq(pullRequests.runId, runs.id), eq(pullRequests.tenant, runs.tenant)))
      .where(and(eq(pullRequests.tenant, input.tenant), inArray(pullRequests.state, ['open', 'merged']),
        or(eq(runs.terminal, false), inArray(runs.currentStep, ['failed', 'canceled'])),
        input.after === undefined ? undefined : or(gt(pullRequests.createdAt, input.after.createdAt),
          and(eq(pullRequests.createdAt, input.after.createdAt), gt(pullRequests.id, input.after.id)))))
      .orderBy(asc(pullRequests.createdAt), asc(pullRequests.id))
      .limit(input.limit)
      .all();
    return rows.map(row => rowToPullRequestEntity(row.pr));
  }
}

export function rowToPullRequestEntity(row: typeof pullRequests.$inferSelect): PullRequest {
  return validateEntity(pullRequestSchema, {
    id: row.id,
    runId: row.runId,
    owner: parseJsonValue(nonModelPrincipalSchema, row.ownerJson),
    tenant: row.tenant,
    provider: row.provider,
    number: row.number,
    url: row.url,
    state: row.state,
    branch: row.branch,
    ...(row.draftJson !== null ? { draft: parseJsonValue(draftPullRequestBindingSchema, row.draftJson) } : {}),
    ...(row.publicationStage !== null ? { publicationStage: row.publicationStage } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  });
}

// ---------------------------------------------------------------------------
// Run Steps
// ---------------------------------------------------------------------------

export class DrizzleRunStepRepository implements RunStepRepository {
  readonly #database;

  constructor(database: SqliteDatabase) {
    this.#database = asInternalSqliteDatabase(database);
  }

  async create(input: CreateRunStepInput): Promise<RunStep> {
    const parsed = createRunStepInputSchema.parse(input);
    const parentRows = this.#database.drizzle.select({ id: runs.id }).from(runs).where(eq(runs.id, parsed.runId)).limit(1).all();
    requireParent(parentRows, parsed.runId, 'Run');
    const entity: RunStep = validateEntity(runStepSchema, {
      id: `step_${randomUUID()}`,
      runId: parsed.runId,
      phase: parsed.phase,
      step: parsed.step,
      role: parsed.role,
      startedAt: parsed.startedAt,
      endedAt: parsed.endedAt,
      durationMs: parsed.durationMs,
      occurrence: parsed.occurrence,
      checkpointResult: null
    });

    this.#database.drizzle.insert(runSteps).values({
      id: entity.id,
      runId: entity.runId,
      phase: entity.phase,
      step: entity.step,
      role: entity.role,
      startedAt: entity.startedAt,
      endedAt: entity.endedAt,
      durationMs: entity.durationMs,
      occurrenceJson: stringifyJsonValue(occurrenceSchema, entity.occurrence),
      checkpointResultJson: null
    }).run();

    return entity;
  }

  async findById(id: string): Promise<RunStep | null> {
    const rows = this.#database.drizzle.select().from(runSteps).where(eq(runSteps.id, id)).limit(1).all();
    const row = rows[0];
    return row === undefined ? null : this.#rowToRunStep(row);
  }

  async listByRun(runId: string): Promise<readonly RunStep[]> {
    const rows = this.#database.drizzle
      .select()
      .from(runSteps)
      .where(eq(runSteps.runId, runId))
      .orderBy(asc(runSteps.startedAt), asc(runSteps.id))
      .all();
    return rows.map((row) => this.#rowToRunStep(row));
  }

  async updateCheckpoint(input: UpdateRunStepCheckpointInput): Promise<RunStep> {
    const checkpoint = input.checkpointResult;
    if (
      checkpoint !== null &&
      typeof checkpoint === 'object' &&
      !Array.isArray(checkpoint) &&
      (checkpoint as Record<string, unknown>)['kind'] === 'convergence_review'
    ) {
      convergenceCheckpointSchema.parse(checkpoint);
    }

    const parentRow = this.#database.drizzle
      .select({ id: runSteps.id })
      .from(runSteps)
      .innerJoin(runs, eq(runSteps.runId, runs.id))
      .where(and(eq(runSteps.id, input.runStepId), eq(runs.id, input.runId), eq(runs.tenant, input.tenant)))
      .limit(1)
      .all()[0];

    if (parentRow === undefined) {
      throw new Error(`RunStep '${input.runStepId}' not found for run '${input.runId}' and tenant '${input.tenant}'.`);
    }

    const checkpointResultJson = stringifyJsonValue(jsonValueSchema, input.checkpointResult);
    const changed = this.#database.drizzle.update(runSteps).set({ checkpointResultJson })
      .where(and(eq(runSteps.id, input.runStepId), input.expectedOpen ? isNull(runSteps.endedAt) : undefined,
        input.expectedCheckpoint === undefined ? undefined : input.expectedCheckpoint === null
          ? or(isNull(runSteps.checkpointResultJson), eq(runSteps.checkpointResultJson, 'null'))
          : eq(runSteps.checkpointResultJson, stringifyJsonValue(jsonValueSchema, input.expectedCheckpoint)))).run();
    if (changed.changes !== 1) throw new RunTransitionConflictError('source_occurrence_mismatch');

    const updatedRow = this.#database.drizzle
      .select()
      .from(runSteps)
      .where(eq(runSteps.id, input.runStepId))
      .limit(1)
      .all()[0];

    if (updatedRow === undefined) {
      throw new Error(`RunStep '${input.runStepId}' not found after update.`);
    }

    return this.#rowToRunStep(updatedRow);
  }

  #rowToRunStep(row: typeof runSteps.$inferSelect): RunStep {
    return rowToRunStepEntity(row);
  }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export class DrizzleSessionRepository implements SessionRepository {
  readonly #database;

  constructor(database: SqliteDatabase) {
    this.#database = asInternalSqliteDatabase(database);
  }

  async create(input: CreateSessionInput, attemptId?: string): Promise<StoredSession> {
    const parsed = createSessionInputSchema.parse(input);
    // Allocate the per-run sequence and insert atomically so concurrent creates for the same
    // run cannot collide on a stale max. The unique (run_id, sequence) index is the final
    // guard; serial per-run execution makes coalesce(max)+1 sufficient in practice.
    return this.#database.drizzle.transaction((tx) => {
      const parentRows = tx.select({ id: runs.id }).from(runs).where(eq(runs.id, parsed.runId)).limit(1).all();
      requireParent(parentRows, parsed.runId, 'Run');
      if (attemptId !== undefined) {
        const prior = tx.select().from(sessions).where(eq(sessions.id, attemptId)).get();
        if (prior !== undefined) {
          if (prior.runId !== parsed.runId || prior.step !== parsed.step || prior.role !== parsed.role || prior.round !== parsed.round) {
            throw new Error('Session attempt binding mismatch.');
          }
          return this.#rowToSession(prior);
        }
      }
      const maxRow = tx
        .select({ value: sql<number>`coalesce(max(${sessions.sequence}), 0)` })
        .from(sessions)
        .where(eq(sessions.runId, parsed.runId))
        .all()[0];
      const nextSequence = (maxRow?.value ?? 0) + 1;
      const entity: StoredSession = validateEntity(storedSessionSchema, {
        id: attemptId ?? `sess_${randomUUID()}`,
        runId: parsed.runId,
        sequence: nextSequence,
        phase: parsed.phase,
        step: parsed.step,
        role: parsed.role,
        round: parsed.round,
        model: parsed.model,
        inferenceSettings: parsed.inferenceSettings,
        startedAt: parsed.startedAt,
        endedAt: parsed.endedAt,
        durationMs: parsed.durationMs,
        tokens: parsed.tokens,
        usageAvailable: parsed.usageAvailable,
        assistantTurnCount: parsed.assistantTurnCount,
        toolCallCount: parsed.toolCallCount,
        outcome: parsed.outcome,
        ...(parsed.usage === undefined ? {} : { usage: parsed.usage }),
        ...(parsed.issueCommentContext === undefined ? {} : { issueCommentContext: parsed.issueCommentContext }),
        cost: { ...parsed.cost, usd: null }
      });

      tx.insert(sessions).values({
        id: entity.id,
        runId: entity.runId,
        sequence: entity.sequence,
        phase: entity.phase,
        step: entity.step,
        role: entity.role,
        round: entity.round,
        modelJson: stringifyJsonValue(modelIdentitySchema, entity.model),
        inferenceSettingsJson: stringifyJsonValue(inferenceSettingsSchema, entity.inferenceSettings),
        startedAt: entity.startedAt,
        endedAt: entity.endedAt,
        durationMs: entity.durationMs,
        tokensJson: stringifyJsonValue(tokenBreakdownSchema, entity.tokens),
        usageAvailable: entity.usageAvailable,
        assistantTurnCount: entity.assistantTurnCount,
        toolCallCount: entity.toolCallCount,
        outcome: entity.outcome,
        usageJson: entity.usage === undefined ? null : stringifyJsonValue(sessionUsageSchema, entity.usage),
        issueCommentContextJson: nullableJsonForRow(issueCommentContextSchema, entity.issueCommentContext),
        costJson: stringifyJsonValue(costSchema, entity.cost)
      }).run();

      return entity;
    });
  }

  async findById(id: string): Promise<StoredSession | null> {
    const rows = this.#database.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1).all();
    const row = rows[0];
    return row === undefined ? null : this.#rowToSession(row);
  }

  async listByRun(runId: string): Promise<readonly StoredSession[]> {
    // Deterministic per-run ordering by the allocated sequence; startedAt/id remain only as
    // defensive tie-breakers for any legacy rows that might share a sequence.
    const rows = this.#database.drizzle
      .select()
      .from(sessions)
      .where(eq(sessions.runId, runId))
      .orderBy(asc(sessions.sequence), asc(sessions.startedAt), asc(sessions.id))
      .all();
    return rows.map((row) => this.#rowToSession(row));
  }

  async readPricingSnapshot(tenant: string, runId: string): Promise<{
    sessions: StoredSession[];
    history: ModelRateRecord[];
  }> {
    return this.#database.drizzle.transaction((tx) => {
      const recorded = tx.select().from(sessions).innerJoin(runs, eq(sessions.runId, runs.id))
        .where(and(eq(sessions.runId, runId), eq(runs.tenant, tenant)))
        .orderBy(asc(sessions.sequence), asc(sessions.startedAt), asc(sessions.id))
        .all().map((row) => this.#rowToSession(row.sessions));
      const keys = new Set(recorded.flatMap((session) => session.usage?.groups.flatMap(({ model }) =>
        model === null ? [] : [JSON.stringify([model.provider, model.model])]) ?? []));
      if (keys.size === 0) return { sessions: recorded, history: [] };
      const encodedKeys = JSON.stringify([...keys].map((key) => JSON.parse(key) as [string, string]));
      const history = tx.select().from(configurationRecords).where(and(
        eq(configurationRecords.tenant, tenant),
        sql`${configurationRecords.kind} = 'model_rate_table'`,
        sql`(json_extract(${configurationRecords.settingsJson}, '$.provider'),
              json_extract(${configurationRecords.settingsJson}, '$.model')) IN (
          SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(${encodedKeys})
        )`
      )).all().map((row) => rowToRecord(row) as ModelRateRecord);
      return { sessions: recorded, history };
    });
  }

  #rowToSession(row: typeof sessions.$inferSelect): StoredSession {
    const issueCommentContext = parseNullableJsonValue(issueCommentContextSchema, row.issueCommentContextJson);
    return validateEntity(storedSessionSchema, {
      id: row.id,
      runId: row.runId,
      sequence: row.sequence,
      phase: row.phase,
      step: row.step,
      role: row.role,
      round: row.round,
      model: parseJsonValue(modelIdentitySchema, row.modelJson),
      inferenceSettings: parseJsonValue(inferenceSettingsSchema, row.inferenceSettingsJson),
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      durationMs: row.durationMs,
      tokens: parseJsonValue(tokenBreakdownSchema, row.tokensJson),
      usageAvailable: row.usageAvailable,
      assistantTurnCount: row.assistantTurnCount,
      toolCallCount: row.toolCallCount,
      outcome: row.outcome,
      ...(row.usageJson === null ? {} : { usage: parseJsonValue(sessionUsageSchema, row.usageJson) }),
      ...(issueCommentContext === null ? {} : { issueCommentContext }),
      cost: parseJsonValue(costSchema, row.costJson)
    });
  }
}

// ---------------------------------------------------------------------------
// Test Results
// ---------------------------------------------------------------------------

function mapTestingGuide(row: typeof testingGuides.$inferSelect): StoredTestingGuide {
  const { id, runId, revision, instructions, itemsJson, createdAt, runStepId } = row;
  return { ...testingGuideSchema.parse({ id, runId, revision, instructions, items: JSON.parse(itemsJson), createdAt }), runStepId };
}

export class DrizzleTestingGuideRepository implements TestingGuideRepository {
  readonly #database;

  constructor(database: SqliteDatabase) {
    this.#database = asInternalSqliteDatabase(database);
  }

  async create(input: StoredTestingGuide & { readonly tenant: string }): Promise<StoredTestingGuide> {
    const { runId, tenant, runStepId } = input;
    return this.#database.drizzle.transaction(tx => {
      const owner = tx.select({ id: runs.id }).from(runs).innerJoin(runSteps, eq(runSteps.runId, runs.id))
        .where(and(eq(runs.id, runId), eq(runs.tenant, tenant), eq(runSteps.id, runStepId),
          eq(runSteps.step, 'implementation.testing_guide'))).get();
      if (!owner) throw new Error('Invalid testing guide occurrence for run and tenant.');
      const prior = tx.select().from(testingGuides)
        .where(and(eq(testingGuides.runId, runId), eq(testingGuides.tenant, tenant), eq(testingGuides.runStepId, runStepId))).get();
      if (prior) return mapTestingGuide(prior);
      const { id, revision, instructions, items, createdAt } = input;
      const guide = testingGuideSchema.parse({ id, runId, revision, instructions, items, createdAt });
      const row = tx.insert(testingGuides).values({
        id: guide.id, runId, tenant, runStepId, revision: guide.revision, instructions: guide.instructions,
        itemsJson: JSON.stringify(guide.items), createdAt: guide.createdAt
      }).returning().get();
      return mapTestingGuide(row);
    }, { behavior: 'immediate' });
  }

  async findLatestByRun({ runId, tenant }: { runId: string; tenant: string }): Promise<StoredTestingGuide | null> {
    const row = this.#database.drizzle.select().from(testingGuides)
      .innerJoin(runs, and(eq(runs.id, testingGuides.runId), eq(runs.tenant, testingGuides.tenant)))
      .where(and(eq(testingGuides.runId, runId), eq(testingGuides.tenant, tenant)))
      .orderBy(desc(testingGuides.revision)).limit(1).get();
    return row ? mapTestingGuide(row.testing_guides) : null;
  }

  async findByRunAndRevision({ runId, tenant, revision }: { runId: string; tenant: string; revision: number }): Promise<StoredTestingGuide | null> {
    const row = this.#database.drizzle.select().from(testingGuides)
      .innerJoin(runs, and(eq(runs.id, testingGuides.runId), eq(runs.tenant, testingGuides.tenant)))
      .where(and(eq(testingGuides.runId, runId), eq(testingGuides.tenant, tenant), eq(testingGuides.revision, revision))).get();
    return row ? mapTestingGuide(row.testing_guides) : null;
  }
}

const testResultItemsSchema = z.array(testResultItemSchema);

function rowToTestResult(row: typeof testResults.$inferSelect): TestResult {
  const evidence = parseNullableJsonValue(testResultEvidenceSchema, row.evidenceJson);
  return validateEntity(testResultSchema, {
    id: row.id,
    runId: row.runId,
    tester: parseJsonValue(principalSchema, row.testerJson),
    outcome: row.outcome,
    ...(row.guideRevision === null ? {} : { guideRevision: row.guideRevision }),
    state: row.state,
    items: parseJsonValue(testResultItemsSchema, row.itemsJson),
    ...(evidence === null ? {} : { evidence }),
    feedbackRefs: parseJsonValue(feedbackRefsSchema, row.feedbackRefsJson),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  });
}

function requireActivePass(tx: DrizzleTx, pass: WriteTestingGuidePassInput): void {
  const active = tx.select({ id: runSteps.id }).from(runs).innerJoin(runSteps, eq(runSteps.runId, runs.id))
    .where(and(eq(runs.id, pass.runId), eq(runs.tenant, pass.tenant), eq(runs.terminal, false),
      eq(runs.currentStep, 'implementation.human_review'), eq(runSteps.step, runs.currentStep),
      isNull(runSteps.endedAt)))
    .orderBy(desc(runSteps.startedAt), desc(runSteps.id)).get();
  if (active?.id !== pass.gateStepId) throw new TestingGuidePassConflictError();
  const guide = tx.select().from(testingGuides)
    .where(and(eq(testingGuides.runId, pass.runId), eq(testingGuides.tenant, pass.tenant)))
    .orderBy(desc(testingGuides.revision)).get();
  if (guide?.revision !== pass.guideRevision) throw new TestingGuidePassConflictError(guide?.revision);
  const expectedIds = mapTestingGuide(guide).items.map(item => item.id);
  if (expectedIds.length !== pass.items.length || expectedIds.some((id, i) => id !== pass.items[i]?.id)) {
    throw new Error('Testing pass snapshot does not match its guide.');
  }
}

function writeTestingPass(
  tx: DrizzleTx, pass: WriteTestingGuidePassInput, state: 'working' | 'final', refs: readonly string[]
): TestResult {
  const where = eq(testResults.gateStepId, pass.gateStepId);
  const existing = tx.select().from(testResults).where(where).get();
  if (existing !== undefined &&
      (existing.runId !== pass.runId || existing.guideRevision !== pass.guideRevision ||
        tx.select({ id: runs.id }).from(runs).where(and(eq(runs.id, pass.runId), eq(runs.tenant, pass.tenant))).get() === undefined)) {
    throw new TestingGuidePassConflictError();
  }
  if (existing?.state === 'final') {
    if (state === 'final') return rowToTestResult(existing);
    throw new TestingGuidePassConflictError();
  }

  requireActivePass(tx, pass);
  const testerJson = stringifyJsonValue(principalSchema, pass.tester);
  const itemsJson = stringifyJsonValue(testResultItemsSchema, pass.items);
  if (existing?.state === 'working' && state === 'working' &&
      existing.itemsJson === itemsJson && existing.testerJson === testerJson) return rowToTestResult(existing);

  const values = {
    testerJson, itemsJson, state, outcome: deriveTestResultOutcome(pass.items),
    feedbackRefsJson: stringifyJsonValue(feedbackRefsSchema, refs),
    updatedAt: nowIso()
  };
  const row = existing === undefined
    ? tx.insert(testResults).values({
        ...values, id: `test_${randomUUID()}`, runId: pass.runId,
        guideRevision: pass.guideRevision, gateStepId: pass.gateStepId, createdAt: values.updatedAt
      }).returning().get()
    : tx.update(testResults).set(values).where(where).returning().get();
  return rowToTestResult(row);
}

// Invoked only at the checked source-occurrence commit. Each link is durable if and only if the
// feedback, final result, and step transition all commit.
function commitTestingGuideDecision(tx: DrizzleTx, decision: TestingGuidePassDecision): void {
  const { pass } = decision;
  requireActivePass(tx, pass);
  const where = and(eq(testResults.runId, pass.runId), eq(testResults.gateStepId, pass.gateStepId),
    eq(testResults.state, 'working'));
  const working = tx.select().from(testResults).where(where).get();
  if (working?.id !== decision.workingResultId ||
      (working !== undefined && (working.guideRevision !== pass.guideRevision ||
        working.itemsJson !== stringifyJsonValue(testResultItemsSchema, pass.items)))) {
    throw new TestingGuidePassConflictError();
  }
  if (decision.action === 'approve') {
    if (pass.items.some(item => item.outcome === 'failed')) throw new Error('Cannot finalize approval with failed checks.');
    writeTestingPass(tx, pass, 'final', []);
    return;
  }

  const { replyFeedback, failures } = decision;
  const createDecisionFeedback = ({ id, input }: { id: string; input: CreateFeedbackInput }) => {
    if (input.runId !== pass.runId || input.tenant !== pass.tenant || input.target !== 'implementation' || input.status !== 'open') {
      throw new Error('Invalid testing pass feedback scope.');
    }
    insertFeedback(tx, input, id);
  };

  if (replyFeedback !== undefined) createDecisionFeedback(replyFeedback);
  const items = [...pass.items];
  for (const failure of failures) {
    const index = items.findIndex(item => item.id === failure.itemId);
    const item = items[index];
    if (working === undefined || item?.outcome !== 'failed' || item.feedbackId !== undefined) {
      throw new Error('Invalid failed testing item link.');
    }
    createDecisionFeedback(failure);
    items[index] = { ...item, feedbackId: failure.id };
    tx.update(testResults).set({ itemsJson: stringifyJsonValue(testResultItemsSchema, items) }).where(where).run();
  }
  if (items.some(item => item.outcome === 'failed' && item.feedbackId === undefined)) {
    throw new Error('Missing feedback for a failed testing item.');
  }
  const open = tx.select({ id: feedback.id }).from(feedback)
    .where(and(eq(feedback.runId, pass.runId), eq(feedback.tenant, pass.tenant),
      eq(feedback.target, 'implementation'), eq(feedback.status, 'open')))
    .orderBy(asc(feedback.createdAt), asc(feedback.id)).all();
  const refs = new Set(items.flatMap(item => item.outcome === 'failed' && item.feedbackId !== undefined ? [item.feedbackId] : []));
  for (const { id } of open) refs.add(id);
  writeTestingPass(tx, { ...pass, items }, 'final', [...refs]);
}

export class DrizzleTestResultRepository implements TestResultRepository {
  readonly #database;

  constructor(database: SqliteDatabase) {
    this.#database = asInternalSqliteDatabase(database);
  }

  async create(input: CreateTestResultInput): Promise<TestResult> {
    const parsed = createTestResultInputSchema.parse(input);
    const parentRows = this.#database.drizzle.select({ id: runs.id }).from(runs).where(eq(runs.id, parsed.runId)).limit(1).all();
    requireParent(parentRows, parsed.runId, 'Run');
    const now = nowIso();
    const entity: TestResult = validateEntity(testResultSchema, {
      id: `test_${randomUUID()}`,
      runId: parsed.runId,
      tester: parsed.tester,
      outcome: parsed.outcome,
      ...(parsed.evidence === undefined ? {} : { evidence: parsed.evidence }),
      feedbackRefs: parsed.feedbackRefs,
      createdAt: now,
      updatedAt: now
    });

    this.#database.drizzle.insert(testResults).values({
      id: entity.id,
      runId: entity.runId,
      testerJson: stringifyJsonValue(principalSchema, entity.tester),
      outcome: entity.outcome,
      evidenceJson: nullableJsonForRow(testResultEvidenceSchema, entity.evidence),
      feedbackRefsJson: stringifyJsonValue(feedbackRefsSchema, entity.feedbackRefs),
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt
    }).run();

    return entity;
  }

  async findById(id: string): Promise<TestResult | null> {
    const rows = this.#database.drizzle.select().from(testResults).where(eq(testResults.id, id)).limit(1).all();
    const row = rows[0];
    return row === undefined ? null : rowToTestResult(row);
  }

  async findLatestFinalByRun(runId: string): Promise<TestResult | null> {
    const row = this.#database.drizzle.select({ result: testResults }).from(testResults)
      .innerJoin(runSteps, eq(runSteps.id, testResults.gateStepId))
      .where(and(eq(testResults.runId, runId), eq(testResults.state, 'final'), isNotNull(testResults.guideRevision)))
      .orderBy(sql`json_extract(${runSteps.occurrenceJson}, '$.index') DESC`).get();
    return row === undefined ? null : rowToTestResult(row.result);
  }

  async listFinalHumanGuideGateRevisions(input: { readonly runId: string; readonly tenant: string }): Promise<ReadonlyMap<string, number>> {
    const rows = this.#database.drizzle.select({
      gateStepId: testResults.gateStepId, guideRevision: testResults.guideRevision, testerJson: testResults.testerJson
    }).from(testResults).innerJoin(runs, eq(runs.id, testResults.runId))
      .where(and(eq(runs.id, input.runId), eq(runs.tenant, input.tenant), eq(testResults.state, 'final'),
        isNotNull(testResults.gateStepId), isNotNull(testResults.guideRevision))).all();
    const revisions = new Map<string, number>();
    for (const row of rows) {
      const tester = parseJsonValue(principalSchema, row.testerJson);
      if (row.gateStepId !== null && row.guideRevision !== null && tester.kind === 'human' && tester.tenantId === input.tenant) {
        revisions.set(row.gateStepId, row.guideRevision);
      }
    }
    return revisions;
  }

  async findWorkingByRun(runId: string): Promise<(TestResult & { gateStepId: string }) | null> {
    const row = this.#database.drizzle.select().from(testResults)
      .where(and(eq(testResults.runId, runId), eq(testResults.state, 'working'))).get();
    if (row === undefined) return null;
    if (row.gateStepId === null) throw new Error('Working test result has no gate occurrence.');
    return { ...rowToTestResult(row), gateStepId: row.gateStepId };
  }

  async saveWorking(input: WriteTestingGuidePassInput): Promise<TestResult> {
    if (input.items.some(item => item.feedbackId !== undefined)) throw new Error('Working test result cannot link feedback.');
    return this.#database.drizzle.transaction(tx => writeTestingPass(tx, input, 'working', []), { behavior: 'immediate' });
  }

  async finalize(input: FinalizeTestingGuidePassInput): Promise<TestResult> {
    return this.#database.drizzle.transaction(
      tx => writeTestingPass(tx, input, 'final', input.feedbackRefs), { behavior: 'immediate' });
  }

  async listByRun(runId: string): Promise<readonly TestResult[]> {
    const rows = this.#database.drizzle.select({ result: testResults }).from(testResults)
      .leftJoin(runSteps, eq(runSteps.id, testResults.gateStepId))
      .where(eq(testResults.runId, runId))
      .orderBy(sql`CASE WHEN ${testResults.state} = 'working' THEN 2 WHEN ${testResults.guideRevision} IS NULL THEN 0 ELSE 1 END`,
        sql`json_extract(${runSteps.occurrenceJson}, '$.index')`, asc(testResults.createdAt), asc(testResults.id)).all();
    return rows.map(({ result }) => rowToTestResult(result));
  }
}

// ---------------------------------------------------------------------------
// Conversation Ingress
// ---------------------------------------------------------------------------

export class DrizzleConversationIngressRepository implements ConversationIngressRepository {
  readonly #database;

  constructor(database: SqliteDatabase) {
    this.#database = asInternalSqliteDatabase(database);
  }

  async createConversationTopicMessageAndRun(
    input: CreateConversationTopicMessageAndRunInput
  ): Promise<CreateConversationTopicMessageAndRunResult> {
    const topicId = `topic_${randomUUID()}`;

    return this.#database.drizzle.transaction((tx) => {
      const now = nowIso();

      // 1. Check project exists
      const parentRows = tx.select({ id: projects.id }).from(projects).where(eq(projects.id, input.conversation.projectId)).limit(1).all();
      requireParent(parentRows, input.conversation.projectId, 'Project');

      // 2. Create conversation with activeTopicId: null
      const convId = `conv_${randomUUID()}`;
      const conv = validateEntity(conversationSchema, {
        id: convId,
        projectId: input.conversation.projectId,
        owner: input.conversation.owner,
        tenant: input.conversation.tenant,
        identity: input.conversation.identity,
        ...(input.conversation.channel === undefined ? {} : { channel: input.conversation.channel }),
        activeTopicId: null,
        createdAt: now,
        updatedAt: now
      });
      tx.insert(conversations).values({
        id: conv.id,
        projectId: conv.projectId,
        ownerJson: stringifyJsonValue(nonModelPrincipalSchema, conv.owner),
        tenant: conv.tenant,
        identity: conv.identity,
        channelJson: nullableJsonForRow(channelReferenceSchema, conv.channel),
        activeTopicId: null,
        createdAt: conv.createdAt,
        updatedAt: conv.updatedAt
      }).run();

      // 3. Create main topic
      const topic = validateEntity(topicSchema, {
        id: topicId,
        conversationId: conv.id,
        owner: input.topic.owner,
        tenant: input.topic.tenant,
        title: input.topic.title,
        kind: input.topic.kind,
        createdAt: now,
        updatedAt: now
      });
      tx.insert(topics).values({
        id: topic.id,
        conversationId: topic.conversationId,
        ownerJson: stringifyJsonValue(nonModelPrincipalSchema, topic.owner),
        tenant: topic.tenant,
        title: topic.title,
        kind: topic.kind,
        createdAt: topic.createdAt,
        updatedAt: topic.updatedAt
      }).run();

      // 4. Update conversation activeTopicId
      tx.update(conversations)
        .set({ activeTopicId: topic.id, updatedAt: now })
        .where(eq(conversations.id, conv.id))
        .run();
      const updatedConv = validateEntity(conversationSchema, { ...conv, activeTopicId: topic.id, updatedAt: now });

      // 5. Optionally create inbound message
      let message: Message | undefined;
      if (input.message !== undefined) {
        const msg = input.message;
        message = validateEntity(messageSchema, {
          id: `msg_${randomUUID()}`,
          topicId: topic.id,
          owner: msg.owner,
          tenant: msg.tenant,
          author: msg.author,
          direction: msg.direction,
          body: msg.body,
          ...(msg.intent === undefined ? {} : { intent: msg.intent }),
          createdAt: now
        });
        tx.insert(messages).values({
          id: message.id,
          topicId: message.topicId,
          ownerJson: stringifyJsonValue(nonModelPrincipalSchema, message.owner),
          tenant: message.tenant,
          authorJson: stringifyJsonValue(principalSchema, message.author),
          direction: message.direction,
          body: message.body,
          intent: message.intent ?? null,
          createdAt: message.createdAt
        }).run();
      }

      // 6. Create run using currentStep and terminal supplied by the orchestrator
      const run = validateEntity(runSchema, {
        id: `run_${randomUUID()}`,
        topicId: topic.id,
        owner: input.run.owner,
        tenant: input.run.tenant,
        workKind: input.run.workKind,
        currentStep: input.run.currentStep,
        terminal: input.run.terminal,
        ...(input.run.earlyDraftPullRequest ? { earlyDraftPullRequest: input.run.earlyDraftPullRequest } : {}),
        ...(input.run.trackedIssue === undefined ? {} : { trackedIssue: input.run.trackedIssue }),
        ...(input.run.testingGuideResult === undefined ? {} : { testingGuideResult: input.run.testingGuideResult }),
        createdAt: now,
        updatedAt: now
      });
      try {
        tx.insert(runs).values({
          workflowVariant: input.workflowVariant ?? 'legacy',
          id: run.id,
          topicId: run.topicId,
          ownerJson: stringifyJsonValue(nonModelPrincipalSchema, run.owner),
          tenant: run.tenant,
          workKind: run.workKind,
          currentStep: run.currentStep,
          terminal: run.terminal,
          earlyDraftPullRequestJson: nullableJsonForRow(earlyDraftPullRequestPolicySchema, run.earlyDraftPullRequest),
          trackedIssueJson: nullableJsonForRow(trackedIssueSchema, run.trackedIssue),
          testingGuideResultJson: nullableJsonForRow(testingGuideResultSchema, run.testingGuideResult),
          createdAt: run.createdAt,
          updatedAt: run.updatedAt
        }).run();
      } catch (error) {
        if (isActiveRunConstraintViolation(error)) {
          throw new ActiveRunConflictPersistenceError(run.topicId, null);
        }
        throw error;
      }

      // 7. Create initial RunStep using shared helper
      const runStep = buildRunStepInsideTransaction(tx, run.id, input.runStep);

      return { conversation: updatedConv, topic, ...(message !== undefined ? { message } : {}), run, runStep };
    });
  }
}

// ---------------------------------------------------------------------------
// RunWorkspaceMetadata repository — internal only, never exposed publicly
// ---------------------------------------------------------------------------

export class DrizzleRunWorkspaceMetadataRepository implements RunWorkspaceMetadataRepository {
  readonly #database: ReturnType<typeof asInternalSqliteDatabase>;

  constructor(database: SqliteDatabase) {
    this.#database = asInternalSqliteDatabase(database);
  }

  async upsert(input: UpsertRunWorkspaceMetadataInput): Promise<void> {
    this.#database.drizzle
      .insert(runWorkspaceMetadata)
      .values({
        runId: input.runId,
        workspaceHandle: input.workspaceHandle,
        workspaceRepoRoot: input.workspaceRepoRoot,
        provisionedBaseRef: input.provisionedBaseRef ?? null,
        provisionedBaseSha: input.provisionedBaseSha ?? null,
        generation: randomUUID(),
        createdAt: input.createdAt
      })
      .onConflictDoUpdate({
        target: runWorkspaceMetadata.runId,
        set: {
          workspaceHandle: input.workspaceHandle,
          workspaceRepoRoot: input.workspaceRepoRoot,
          generation: sql`case when ${runWorkspaceMetadata.workspaceHandle} <> ${input.workspaceHandle}
            or ${runWorkspaceMetadata.workspaceRepoRoot} <> ${input.workspaceRepoRoot} then ${randomUUID()} else ${runWorkspaceMetadata.generation} end`,
          enrollmentProof: sql`case when ${runWorkspaceMetadata.workspaceHandle} <> ${input.workspaceHandle}
            or ${runWorkspaceMetadata.workspaceRepoRoot} <> ${input.workspaceRepoRoot} then null else ${runWorkspaceMetadata.enrollmentProof} end`,
          // Preserve an existing non-null provisionedBaseRef so idempotent re-materializations
          // (which may reconstruct an approximate ref) do not overwrite the exact ref captured
          // during first provisioning.
          provisionedBaseRef: sql`COALESCE(${runWorkspaceMetadata.provisionedBaseRef}, ${input.provisionedBaseRef ?? null})`,
          ...(input.provisionedBaseSha === undefined ? {} : { provisionedBaseSha: input.provisionedBaseSha })
        }
      })
      .run();
  }

  async findByRunId(runId: string): Promise<RunWorkspaceMetadata | null> {
    const rows = this.#database.drizzle
      .select()
      .from(runWorkspaceMetadata)
      .where(eq(runWorkspaceMetadata.runId, runId))
      .limit(1)
      .all();
    const row = rows[0];
    if (row === undefined) return null;
    return {
      runId: row.runId,
      workspaceHandle: row.workspaceHandle,
      workspaceRepoRoot: row.workspaceRepoRoot,
      provisionedBaseRef: row.provisionedBaseRef ?? null,
      ...(row.provisionedBaseSha === null ? {} : { provisionedBaseSha: row.provisionedBaseSha }),
      createdAt: row.createdAt
    };
  }
}

// ---------------------------------------------------------------------------
// Repository collection factory
// ---------------------------------------------------------------------------

export interface DrizzleDomainRepositories extends DomainRepositories {
  projects: DrizzleProjectRepository;
  conversations: DrizzleConversationRepository;
  topics: DrizzleTopicRepository;
  messages: DrizzleMessageRepository;
  runs: DrizzleRunRepository;
  artifacts: DrizzleArtifactRepository;
  feedback: DrizzleFeedbackRepository;
  publications: DrizzlePublicationRepository;
  pullRequests: DrizzlePullRequestRepository;
  runSteps: DrizzleRunStepRepository;
  sessions: DrizzleSessionRepository;
  testResults: DrizzleTestResultRepository;
  testingGuides: DrizzleTestingGuideRepository;
  runWorkspaceMetadata: DrizzleRunWorkspaceMetadataRepository;
}

export function createDrizzleDomainRepositories(database: SqliteDatabase): DrizzleDomainRepositories {
  return {
    projects: new DrizzleProjectRepository(database),
    conversations: new DrizzleConversationRepository(database),
    topics: new DrizzleTopicRepository(database),
    messages: new DrizzleMessageRepository(database),
    runs: new DrizzleRunRepository(database),
    artifacts: new DrizzleArtifactRepository(database),
    feedback: new DrizzleFeedbackRepository(database),
    publications: new DrizzlePublicationRepository(database),
    pullRequests: new DrizzlePullRequestRepository(database),
    runSteps: new DrizzleRunStepRepository(database),
    sessions: new DrizzleSessionRepository(database),
    testResults: new DrizzleTestResultRepository(database),
    testingGuides: new DrizzleTestingGuideRepository(database),
    runWorkspaceMetadata: new DrizzleRunWorkspaceMetadataRepository(database)
  };
}

function pendingDocs(db: DrizzleDb | DrizzleTx, scope: DocsScope) {
  return db.select().from(docsGitOperations).where(and(eq(docsGitOperations.tenant, scope.tenant),
    eq(docsGitOperations.runId, scope.runId), eq(docsGitOperations.state, 'prepared'))).get();
}

function docsConflict(): never {
  throw new RunTransitionConflictError('source_occurrence_mismatch');
}

function addDocsActivity(db: DrizzleTx, step: typeof runSteps.$inferSelect, activity: DocsActivity): RunStep {
  const previous: DocsActivity[] = step.docsActivityJson === null ? [] : JSON.parse(step.docsActivityJson);
  if (previous.some(entry => entry.key === activity.key)) return rowToRunStepEntity(step);
  const updated = db.update(runSteps).set({
    docsActivityJson: JSON.stringify([...previous, docsActivitySchema.parse(activity)])
  }).where(eq(runSteps.id, step.id)).returning().get();
  return rowToRunStepEntity(updated ?? docsConflict());
}

function activeDocsStep(db: DrizzleTx, scope: DocsScope, stepId: string) {
  return db.select({ step: runSteps }).from(runSteps).innerJoin(runs, and(eq(runs.id, runSteps.runId),
    eq(runs.currentStep, runSteps.step), eq(runs.tenant, scope.tenant), eq(runs.terminal, false)))
    .where(and(eq(runSteps.id, stepId), eq(runSteps.runId, scope.runId), isNull(runSteps.endedAt))).get()?.step ?? docsConflict();
}

function requireDocsFeedback(db: DrizzleTx, scope: DocsScope, decision: DocsTransition) {
  const items = db.select().from(feedback).where(and(eq(feedback.runId, scope.runId), eq(feedback.tenant, scope.tenant), eq(feedback.target, 'docs'))).all();
  const same = (a: readonly string[], b: readonly string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  if (decision.expectedOpenIds !== undefined &&
      !same(decision.expectedOpenIds, items.filter(item => item.status === 'open').map(item => item.id))) docsConflict();
  if (decision.expectedBlockingIds !== undefined &&
      !same(decision.expectedBlockingIds, items.filter(item => item.status === 'open' || item.status === 'addressed').map(item => item.id))) docsConflict();
  return new Map(items.map(item => [item.id, item]));
}

function requireDocsReference(source: typeof runSteps.$inferSelect, decision: DocsTransition) {
  if (decision.reference !== undefined) {
    const gate = docsGateSchema.safeParse(JSON.parse(source.checkpointResultJson ?? 'null'));
    if (source.step !== 'docs.human_review' || !gate.success ||
        source.id !== decision.reference.gateStepId || gate.data.proposalId !== decision.reference.proposalId) docsConflict();
  }
}

function requireDocsDestination(source: typeof runSteps.$inferSelect, decision: DocsTransition, input: RecordRunStepTransitionInput) {
  if (source.step === 'docs.update') {
    if (input.currentStep === 'failed' && !decision.proposal && !decision.operationId) return;
    const destination = docsGateSchema.safeParse(input.destinationCheckpointResult);
    if (input.currentStep !== 'docs.human_review' || !decision.proposal || !destination.success ||
        destination.data.proposalId !== decision.proposal.id ||
        destination.data.basis.approvalStepId !== decision.proposal.approvalStepId ||
        destination.data.basis.baseline !== decision.proposal.reviewBaseSha) docsConflict();
  } else if (source.step === 'docs.human_review') {
    if (!decision.reference) docsConflict();
    const gate = docsGateSchema.parse(JSON.parse(source.checkpointResultJson ?? 'null'));
    if (input.currentStep === 'docs.update') {
      const producer = docsProducerSchema.parse(input.destinationCheckpointResult);
      if (JSON.stringify(producer.basis) !== JSON.stringify(gate.basis)) docsConflict();
    } else if (input.currentStep === 'pr.integrate') {
      const publication = docsPublicationSchema.parse(input.destinationCheckpointResult);
      if (publication.gateStepId !== source.id || publication.proposalId !== gate.proposalId ||
          publication.approvalStepId !== gate.basis.approvalStepId ||
          (decision.operationId === undefined && publication.sourceSha !== gate.basis.baseline) ||
          JSON.stringify(input.checkpointResult) !== JSON.stringify(input.destinationCheckpointResult)) docsConflict();
    } else docsConflict();
  } else docsConflict();
}

function commitDocsTransition(
  db: DrizzleTx, scope: DocsScope, source: typeof runSteps.$inferSelect, decision: DocsTransition, timestamp: string,
  input?: RecordRunStepTransitionInput
) {
  requireDocsReference(source, decision);
  const items = requireDocsFeedback(db, scope, decision);
  if (decision.operationId !== undefined) {
    const active = pendingDocs(db, scope);
    if (active?.id !== decision.operationId || active.stepId !== source.id || input === undefined) return docsConflict();
    const durable = JSON.parse(active.inputJson) as DocsOperationInput;
    const { operationId: _operationId, ...effect } = decision;
    if (JSON.stringify(effect) !== JSON.stringify(durable.transition) ||
        JSON.stringify(input.destinationCheckpointResult) !== JSON.stringify(durable.kind === 'agent_apply' ? durable.gate : durable.publication)) docsConflict();
    db.update(docsGitOperations).set({ state: 'completed' }).where(eq(docsGitOperations.id, active.id)).run();
  }
  if (decision.proposal !== undefined) {
    const { manifest, ...row } = decision.proposal;
    if (row.runId !== scope.runId || row.tenant !== scope.tenant || row.producerStepId !== source.id ||
        source.step !== 'docs.update') docsConflict();
    const checkpoint = docsProducerSchema.parse(JSON.parse(source.checkpointResultJson ?? 'null'));
    if (checkpoint.basis.approvalStepId !== row.approvalStepId || checkpoint.basis.implementationSha !== row.implementationSha ||
        checkpoint.basis.branch !== row.branch) docsConflict();
    db.insert(docDiffProposals).values({ ...row, manifestJson: JSON.stringify(manifest) }).run();
  }
  if (decision.create !== undefined) {
    const { input, id } = decision.create;
    if (input.runId !== scope.runId || input.tenant !== scope.tenant || input.target !== 'docs' || input.status !== 'open') docsConflict();
    insertFeedback(db, input, id);
  }
  for (const change of decision.changes ?? []) {
    const item = items.get(change.id);
    if (!item || item.status !== change.expected) docsConflict();
    const thread = parseJsonValue(feedbackThreadSchema, item.threadJson);
    if (change.actor && change.body) thread.push({ id: randomUUID(), createdAt: timestamp, body: change.body, author: change.actor });
    const updated = db.update(feedback).set({ status: change.next, threadJson: JSON.stringify(thread), updatedAt: timestamp })
      .where(and(eq(feedback.id, item.id), eq(feedback.status, change.expected))).run();
    if (updated.changes !== 1) docsConflict();
  }
  if (decision.activity) addDocsActivity(db, source, decision.activity);
}

export class DrizzleDocsStore implements DocsStore {
  readonly #db;
  constructor(database: SqliteDatabase) { this.#db = asInternalSqliteDatabase(database).drizzle; }

  async read(scope: DocsScope, proposalId: string): Promise<DocDiffProposal | null> {
    const row = this.#db.select().from(docDiffProposals).where(and(eq(docDiffProposals.id, proposalId),
      eq(docDiffProposals.runId, scope.runId), eq(docDiffProposals.tenant, scope.tenant))).get();
    if (row === undefined) return null;
    const { manifestJson, ...proposal } = row;
    return { ...proposal, manifest: JSON.parse(manifestJson) };
  }

  async pending(scope: DocsScope): Promise<DocsGitOperation | null> {
    const row = pendingDocs(this.#db, scope);
    if (!row) return null;
    const { inputJson, state: _state, ...operation } = row;
    return { ...JSON.parse(inputJson), ...operation };
  }

  async claim(operation: DocsGitOperation): Promise<void> {
    this.#db.transaction(tx => {
      const { transition, ...row } = operation;
      const source = activeDocsStep(tx, operation, operation.stepId);
      requireDocsReference(source, transition);
      requireDocsFeedback(tx, operation, transition);
      const checkpoint = (operation.kind === 'human_apply' ? docsGateSchema : docsProducerSchema)
        .parse(JSON.parse(source.checkpointResultJson ?? 'null'));
      if (checkpoint.basis.approvalStepId !== operation.approvalStepId || checkpoint.basis.branch !== operation.branch ||
          source.step !== (operation.kind === 'human_apply' ? 'docs.human_review' : 'docs.update')) docsConflict();
      tx.insert(docsGitOperations).values({ ...row, state: 'prepared', inputJson: JSON.stringify(operation.kind === 'agent_apply'
        ? { kind: operation.kind, transition, gate: operation.gate } : { kind: operation.kind, transition, approver: operation.approver, publication: operation.publication }) }).run();
    }, { behavior: 'immediate' });
  }

  async failed(operation: DocsGitOperation, activity: DocsActivity): Promise<RunStep> {
    return this.#db.transaction(tx => {
      const source = activeDocsStep(tx, operation, operation.stepId);
      if (pendingDocs(tx, operation)?.id !== operation.id) docsConflict();
      tx.update(docsGitOperations).set({ state: 'failed' }).where(eq(docsGitOperations.id, operation.id)).run();
      return addDocsActivity(tx, source, activity);
    }, { behavior: 'immediate' });
  }

  async mutateFeedback(scope: DocsScope, reference: DocsReviewReference, mutation: Pick<DocsTransition, 'create' | 'changes'>, timestamp: string): Promise<void> {
    this.#db.transaction(tx => {
      const source = activeDocsStep(tx, scope, reference.gateStepId);
      if (pendingDocs(tx, scope)) docsConflict();
      commitDocsTransition(tx, scope, source, { ...mutation, reference }, timestamp);
    }, { behavior: 'immediate' });
  }

  async record(scope: DocsScope, stepId: string, activity: DocsActivity): Promise<RunStep> {
    return this.#db.transaction(tx => addDocsActivity(tx, activeDocsStep(tx, scope, stepId), activity), { behavior: 'immediate' });
  }
}
