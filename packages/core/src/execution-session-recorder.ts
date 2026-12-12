import type {
  InferenceSettings,
  IssueCommentContext,
  ModelIdentity,
  Session,
  SessionOutcome,
  SessionRole,
  SessionUsage,
  TokenBreakdown
} from '@autocatalyst/api-contract';
import { createSessionInputSchema, sessionUsageSchema, deriveUsageTotals } from '@autocatalyst/api-contract';
import type { SessionRepository } from './domain-repositories.js';

const zeroTokens: TokenBreakdown = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export class ExecutionSessionRecordingError extends Error {
  readonly code: 'invalid_session_context' | 'session_persistence_failed';
  override readonly cause?: unknown;

  constructor(code: 'invalid_session_context' | 'session_persistence_failed', message: string, cause?: unknown) {
    super(message);
    this.name = 'ExecutionSessionRecordingError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

export interface ExecutionSessionRecorderLogger {
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface ExecutionSessionRecorderDependencies {
  readonly sessions: SessionRepository;
  readonly logger?: ExecutionSessionRecorderLogger;
}

export interface RecordExecutionSessionInput {
  readonly runId: string;
  readonly attemptId?: string;
  readonly phase: string | null;
  readonly step: string;
  readonly role: SessionRole;
  readonly round: number;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly outcome: SessionOutcome | 'needs_input';
  readonly model: ModelIdentity;
  readonly inferenceSettings: InferenceSettings;
  readonly tokens?: TokenBreakdown;
  readonly usage?: SessionUsage;
  readonly issueCommentContext?: IssueCommentContext;
  readonly usageAvailable?: boolean;
  readonly assistantTurnCount?: number;
  readonly toolCallCount?: number;
}

function durationMs(startedAt: string, endedAt: string | null): number | null {
  if (endedAt === null) return null;
  const started = Date.parse(startedAt);
  const ended = Date.parse(endedAt);
  if (!Number.isFinite(started) || !Number.isFinite(ended) || ended < started) return null;
  return ended - started;
}

function resolveUsage(input: RecordExecutionSessionInput): { usageAvailable: boolean; tokens: TokenBreakdown } {
  if (input.usageAvailable === false) return { usageAvailable: false, tokens: zeroTokens };
  if (input.tokens === undefined) return { usageAvailable: false, tokens: zeroTokens };
  return { usageAvailable: true, tokens: input.tokens };
}

export async function recordExecutionSession(
  dependencies: ExecutionSessionRecorderDependencies,
  input: RecordExecutionSessionInput
): Promise<Session> {
  const usage = resolveUsage(input);
  const evidence = sessionUsageSchema.safeParse(input.usage);
  if (input.usage !== undefined && !evidence.success) {
    dependencies.logger?.warn({ runId: input.runId, step: input.step, code: 'invalid_usage_evidence' },
      'Invalid accounting evidence was omitted.');
  }
  const normalized: SessionUsage = evidence.success ? evidence.data :
    { coverage: 'unavailable', groups: [], totals: deriveUsageTotals([], 'unavailable') };
  // Map needs_input to succeeded (it's a successful session that awaits human input)
  const persistedOutcome: string = input.outcome === 'needs_input' ? 'succeeded' : input.outcome;

  let createInput;
  try {
    createInput = createSessionInputSchema.parse({
      runId: input.runId,
      phase: input.phase,
      step: input.step,
      role: input.role,
      round: input.round,
      model: input.model,
      inferenceSettings: input.inferenceSettings,
      startedAt: input.startedAt,
      endedAt: input.endedAt,
      durationMs: durationMs(input.startedAt, input.endedAt),
      tokens: usage.tokens,
      usageAvailable: usage.usageAvailable,
      usage: normalized,
      ...(input.issueCommentContext === undefined ? {} : { issueCommentContext: input.issueCommentContext }),
      assistantTurnCount: input.assistantTurnCount ?? 0,
      toolCallCount: input.toolCallCount ?? 0,
      outcome: persistedOutcome,
      // Prices are computed at read time; never write a price back to session evidence.
      cost: { model: input.model, usd: null, tokens: usage.tokens }
    });
  } catch {
    throw new ExecutionSessionRecordingError(
      'invalid_session_context',
      'Invalid execution session context: session data failed schema validation.'
    );
  }

  try {
    return input.attemptId === undefined
      ? await dependencies.sessions.create(createInput)
      : await dependencies.sessions.create(createInput, input.attemptId);
  } catch (error) {
    dependencies.logger?.error(
      { runId: input.runId, step: input.step, role: input.role, code: 'session_persistence_failed' },
      'Failed to persist execution session.'
    );
    throw new ExecutionSessionRecordingError('session_persistence_failed', 'Failed to persist execution session.', error);
  }
}
