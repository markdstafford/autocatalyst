import { repairResultFailure, type RepairSessionFailure } from './reviewed-role-dispatcher.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as retryDelay } from 'node:timers/promises';
import type { ExecutionContext, IssueCommentContext, JsonValue, Principal, SessionUsage } from '@autocatalyst/api-contract';
import {
  abortable,
  CodexSessionError,
  RunnerProtocolError,
  NativeResumeRefused,
  type NativeConversationTurn,
  type NativeResumeRefusalReason,
  type MaterializedExecutionEnvironment,
  type ResolvedAgentRunnerProfile,
  PreTerminalRunnerFailure,
  isClassifiedProviderFailureError,
  classifyProviderFailure,
  type ExecutionBoundaryEvent,
  type DirectCallRequest,
  type DirectOrchestratorCallResult,
  type RunnerSessionMetadata
} from '@autocatalyst/execution';
import type { ExecutionEntryPoint, ExecutionEntryPointInput } from '@autocatalyst/execution';
import type { RunWorkInput, RunWorkResult, RunUnitOfWork } from './orchestrator.js';
import type { RunRoleWorkInput } from './reviewed-role-dispatcher.js';
import { consumeRunnerEvents } from './runner-event-consumer.js';
import { InMemoryRetainedRunEventStore, type RunEventStore } from './run-events.js';
import { safeFailureReasonFromError } from './safe-failure-reason.js';
import {
  recordExecutionSession,
  ExecutionSessionRecordingError,
  type ExecutionSessionRecorderLogger
} from './execution-session-recorder.js';
import type { SessionRepository } from './domain-repositories.js';

export interface DirectStepWorkInput {
  readonly runId: string;
  readonly tenant: string;
  readonly phase?: string;
  readonly step: string;
  readonly directCall: DirectCallRequest;
}

export interface DirectStepExecutionPort {
  call(input: DirectStepWorkInput): Promise<DirectOrchestratorCallResult>;
}

export type ExecutionModeResolution =
  | { readonly mode: 'agent' }
  | { readonly mode: 'direct'; readonly directCall: DirectCallRequest };

export interface SessionRetryPolicyOptions {
  /** Max session retries after the initial attempt. Default RUNNER_SESSION_MAX_RETRIES (2). */
  readonly maxRetries?: number;
  /** Base backoff before the first retry, doubled per retry. Default RUNNER_SESSION_RETRY_BASE_DELAY_MS (2000). */
  readonly baseDelayMs?: number;
}

export interface ReviewedAttemptPort {
  prepare(input: { attemptId: string; fallback: boolean; fallbackFrom?: string; freshAfterLoss?: boolean; environment: MaterializedExecutionEnvironment; profile?: ResolvedAgentRunnerProfile }): Promise<NativeConversationTurn | undefined>;
  launched?(attemptId: string, launch: Pick<RunnerSessionMetadata, 'model' | 'inferenceSettings' | 'startedAt'> & { issueCommentContext?: IssueCommentContext }): void;
  finish(input: { attemptId: string; accepted: boolean; checkpoint?: JsonValue; beforeLaunch?: boolean; usage?: SessionUsage; refusal?: NativeResumeRefusalReason; signal?: AbortSignal }): Promise<void | boolean>;
  freshHandoff?: string;
  reviewedHistoryOnly?: boolean;
  /** Capture the identity of this attempt's materialization before launching the writer. */
  captureTimeoutWorkspace?(environment: MaterializedExecutionEnvironment): Promise<() => Promise<TimeoutWorkspaceFailure | undefined>>;
}

type TimeoutWorkspaceFailure = 'workspace_held' | 'workspace_unavailable';

class TimeoutWorkspaceError extends Error {
  constructor(readonly reason: TimeoutWorkspaceFailure) { super(reason); }
}

const TIMEOUT_HANDOFF = 'An earlier session timed out. Its work is still in this workspace. Inspect the current files, staged and unstaged changes, untracked files, and relevant scratch notes before continuing. Edits may be unfinished, and tests may not have run. Verify what is complete, run the checks needed for this turn, and return a new result using the current output contract. Do not treat earlier output as a completed result.';

export interface ExecutionRunUnitOfWorkOptions {
  readonly execute: ExecutionEntryPoint;
  readonly resolveContext: (input: RunWorkInput) => Promise<ExecutionContext>;
  /** Host evidence attached to the resolved task, never provider inputs or results. */
  readonly issueCommentContext?: (context: ExecutionContext) => IssueCommentContext | undefined;
  readonly reviewedAttempt?: (context: ExecutionContext) => ReviewedAttemptPort | undefined;
  readonly prepareFreshConversation?: (
    environment: MaterializedExecutionEnvironment, profile?: ResolvedAgentRunnerProfile
  ) => Promise<Extract<NativeConversationTurn, { mode: 'fresh_only' }>>;
  readonly resolveExecutionMode?: (
    input: RunWorkInput,
    context: ExecutionContext
  ) => Promise<ExecutionModeResolution> | ExecutionModeResolution;
  readonly direct?: DirectStepExecutionPort;
  readonly eventsStore?: RunEventStore;
  /** Optional passthrough observer for each validated boundary event (used by integration tests). */
  readonly onEvent?: (event: ExecutionBoundaryEvent) => void | Promise<void>;
  /** Optional session repository for durable session recording. */
  readonly sessions?: SessionRepository;
  /** Optional logger for session recording errors (only logs runId, step, role, error name/code). */
  readonly logger?: ExecutionSessionRecorderLogger;
  /** Optional bounded session-retry policy for transient pre-terminal session failures. */
  readonly sessionRetry?: SessionRetryPolicyOptions;
  /** Injected sleep for retry backoff (tests pass a no-op; defaults to a real timer). */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Optional check consulted before each session retry. When it resolves true, retrying stops and
   * cancellation semantics are preserved. When absent, no cancellation check is performed.
   */
  readonly isRunCanceled?: (runId: string) => boolean | Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Session retry policy
// ---------------------------------------------------------------------------

/**
 * Default session-retry limit: one initial session plus up to this many retries. Worst-case default
 * time before a fully-down Grove network fails a run is about 366000 ms —
 * `(1 + SDK retries) × PROXY_RETRY_BUDGET_MS × (1 + RUNNER_SESSION_MAX_RETRIES)` plus
 * `2000 + 4000` ms of session backoff, i.e. `(1 + 1) × 60000 × (1 + 2) + 6000 = 366000`.
 */
export const RUNNER_SESSION_MAX_RETRIES = 2;
/** Base session-retry backoff, doubled per retry (2000 → 4000 …). */
export const RUNNER_SESSION_RETRY_BASE_DELAY_MS = 2000;

/**
 * Decide whether a caught dispatch error is a retryable pre-terminal transient session failure.
 * Only a {@link PreTerminalRunnerFailure} whose underlying cause classifies as
 * `transient_provider_failure` qualifies — this covers both an explicitly-classified transient
 * failure and an unclassified failure the Claude adapter promoted on qualifying unrecovered proxy
 * evidence. Permanent failures (auth, protocol, validation/contract, unsupported capability,
 * workspace/materialization) and plain errors are never retryable.
 */
export function isRetryableSessionFailure(error: unknown): boolean {
  if (!(error instanceof PreTerminalRunnerFailure)) return false;
  return safeFailureReasonFromError(error.cause) === 'transient_provider_failure';
}

export type ExecutionRunUnitOfWorkResult = RunWorkResult & {
  readonly checkpointResult?: JsonValue;
};

interface RecordedWork {
  workResult: RunWorkResult;
  repairSessionFailure?: RepairSessionFailure;
  checkpointResult?: JsonValue;
  sessionId?: string;
  modelPrincipal?: Principal;
}

export interface ExecutionRunUnitOfWork extends RunUnitOfWork {
  runWithCheckpoint(input: RunWorkInput): Promise<RecordedWork>;
}

// ---------------------------------------------------------------------------
// Dispatch context helpers
// ---------------------------------------------------------------------------

function deriveRole(input: RunWorkInput): string {
  const roleInput = input as RunRoleWorkInput;
  return typeof roleInput.role === 'string' && roleInput.role.length > 0 ? roleInput.role
    : input.run.currentStep === 'pr.finalize' ? 'reviewer' : 'implementer';
}

function deriveRound(input: RunWorkInput): number {
  const roleInput = input as RunRoleWorkInput;
  return typeof roleInput.round === 'number' && roleInput.round > 0 ? roleInput.round : 1;
}

function derivePhase(input: RunWorkInput): string | null {
  if (input.recoveryReviewStep) return 'implementation';
  // Use the step's phase prefix (first segment before the dot), or null if not present.
  const step = input.run.currentStep;
  if (step === 'repair') return 'implementation';
  const dotIndex = step.indexOf('.');
  return dotIndex > 0 ? step.slice(0, dotIndex) : null;
}

type SessionOutcomeKind = 'succeeded' | 'failed' | 'cancelled' | 'timeout' | 'needs_input';

function deriveAgentOutcome(workResult: RunWorkResult): SessionOutcomeKind {
  switch (workResult.directive) {
    case 'cancelled': return 'cancelled';
    case 'advance': return 'succeeded';
    case 'needs_input': return 'needs_input';
    case 'fail': return 'failed';
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createExecutionRunUnitOfWork(options: ExecutionRunUnitOfWorkOptions): ExecutionRunUnitOfWork {
  return {
    async run(input: RunWorkInput): Promise<RunWorkResult> {
      const inner = await this.runWithCheckpoint(input);
      return inner.workResult;
    },
    async runWithCheckpoint(input: RunWorkInput): Promise<RecordedWork> {
      const { signal } = input;
      const cancelled = { workResult: { directive: 'cancelled' } } as const;
      if (signal?.aborted) return cancelled;
      let context: ExecutionContext;
      try {
        context = await options.resolveContext(input);
      } catch (error) {
        if (signal?.aborted) return cancelled;
        const reason = safeFailureReasonFromError(error);
        if (reason !== undefined) {
          return { workResult: { directive: 'fail' as const, reason } };
        }
        throw error;
      }

      // Resolve execution mode (default to agent for backward compat)
      const modeResolution = options.resolveExecutionMode !== undefined
        ? await options.resolveExecutionMode(input, context)
        : { mode: 'agent' as const };

      const roleInput = input as RunRoleWorkInput;
      const privateSpecResult = roleInput.specReview !== undefined;
      const reviewedSpec = input.run.currentStep === 'spec.author' && privateSpecResult;
      const docsUpdate = input.run.currentStep === 'docs.update';
      const privateResult = privateSpecResult || docsUpdate;
      const repair = input.run.currentStep === 'repair';
      const reviewed = repair ? undefined : options.reviewedAttempt?.(context);
      const guideAuthor = input.run.currentStep === 'implementation.testing_guide';
      if (modeResolution.mode === 'direct' && (privateSpecResult || reviewed || guideAuthor || docsUpdate || repair || input.run.currentStep === 'pr.finalize')) {
        return { workResult: { directive: 'fail', reason: 'route_mode_mismatch' } };
      }
      if (modeResolution.mode === 'direct') {
        if (options.direct === undefined) {
          return { workResult: { directive: 'fail' as const, reason: 'Execution failed: direct_port_not_configured' } };
        }
        try {
          const directResult = await options.direct.call({
            runId: input.runId,
            tenant: input.tenant,
            step: input.run.currentStep,
            directCall: modeResolution.directCall
          });

          // Record session for direct mode when sessions repo and model are available.
          if (options.sessions !== undefined && directResult.metadata.model !== undefined) {
            const meta = directResult.metadata;
            // Carry the orchestrator-measured telemetry (real start/end timestamps, the
            // resolved profile inference settings, and the applicable per-call counts)
            // instead of a synthesized zero-duration row with empty settings.
            //
            // `DirectStepExecutionPort` is public/core-facing. A direct port compiled
            // against a prior `DirectOrchestratorCallResult` shape can return metadata
            // without `sessionTelemetry`. Dereferencing it unconditionally would throw a
            // raw TypeError that the outer direct-call catch surfaces as
            // `direct_call_failed`, skipping the intended safe session-persistence
            // handling. Treat missing telemetry as a visible, safe persistence failure
            // (the same outcome as a recorder error on direct advance) rather than a
            // contract crash: a completed session we cannot durably record must fail the
            // dispatch, not disappear silently.
            const telemetry = directResult.sessionTelemetry;
            if (telemetry === undefined) {
              return { workResult: { directive: 'fail' as const, reason: 'session_persistence_failed' } };
            }
            try {
              await recordExecutionSession(
                { sessions: options.sessions, ...(options.logger !== undefined ? { logger: options.logger } : {}) },
                {
                  runId: input.runId,
                  phase: derivePhase(input),
                  step: input.run.currentStep,
                  role: deriveRole(input) as 'implementer' | 'reviewer',
                  round: deriveRound(input),
                  startedAt: telemetry.startedAt,
                  endedAt: telemetry.endedAt,
                  outcome: 'succeeded',
                  model: meta.model!,
                  inferenceSettings: telemetry.inferenceSettings,
                  ...(meta.tokenUsage.usage !== undefined ? { usage: meta.tokenUsage.usage } : {}),
                  ...(meta.tokenUsage.available === true && meta.tokenUsage.tokens !== undefined
                    ? { tokens: meta.tokenUsage.tokens, usageAvailable: true }
                    : { usageAvailable: false }),
                  assistantTurnCount: telemetry.assistantTurnCount,
                  toolCallCount: telemetry.toolCallCount
                }
              );
            } catch (recordError) {
              if (recordError instanceof ExecutionSessionRecordingError) {
                // For direct-mode advance, session persistence failure fails the dispatch.
                return { workResult: { directive: 'fail' as const, reason: 'session_persistence_failed' } };
              }
            }
          }

          return {
            workResult: { directive: 'advance' as const, result: directResult.value as unknown as Readonly<Record<string, unknown>> },
            checkpointResult: directResult.value as JsonValue
          };
        } catch (error) {
          let reason: string;
          const e = error as { code?: string; name?: string };
          if (e.code !== undefined) {
            reason = `Execution failed: ${e.code}`;
          } else {
            reason = 'Execution failed: direct_call_failed';
          }
          return { workResult: { directive: 'fail' as const, reason } };
        }
      }

      // Agent continuity is bound to materialized scratch by the agent orchestrator.
      const issueCommentContext = options.issueCommentContext?.(context);
      const issueEvidence = issueCommentContext === undefined ? {} : { issueCommentContext };
      const onEvent = options.onEvent;
      const eventsStore = options.eventsStore ?? new InMemoryRetainedRunEventStore();

      // Session-retry configuration. Each in-dispatch attempt re-runs the model session in the SAME
      // workspace (the execution context is unchanged) and records a durable failed session row;
      // no new run-step occurrence is created, so convergence-round accounting is untouched.
      const maxSessionRetries = options.sessionRetry?.maxRetries ?? RUNNER_SESSION_MAX_RETRIES;
      const sessionRetryBaseDelayMs = options.sessionRetry?.baseDelayMs ?? RUNNER_SESSION_RETRY_BASE_DELAY_MS;
      const sleep = options.sleep;

      // Record a durable failed session row from the cached pre-terminal metadata. Persistence
      // failures here are logged but must never replace the original sanitized terminal reason.
      async function recordPreTerminalFailedSession(
        preTerminalMeta: RunnerSessionMetadata, attemptId?: string
      ): Promise<string | undefined> {
        if (options.sessions === undefined) return;
        try {
          const session = await recordExecutionSession(
            { sessions: options.sessions, ...(options.logger !== undefined ? { logger: options.logger } : {}) },
            {
              runId: input.runId,
              phase: derivePhase(input),
              ...(attemptId ? { attemptId } : {}),
              ...issueEvidence,
              step: input.recoveryReviewStep ?? input.run.currentStep,
              role: deriveRole(input) as 'implementer' | 'reviewer',
              round: deriveRound(input),
              startedAt: preTerminalMeta.startedAt,
              endedAt: preTerminalMeta.endedAt,
              outcome: preTerminalMeta.outcome === 'succeeded' ? 'failed' : preTerminalMeta.outcome,
              model: preTerminalMeta.model,
              inferenceSettings: preTerminalMeta.inferenceSettings,
              ...(preTerminalMeta.usage !== undefined ? { usage: preTerminalMeta.usage } : {}),
              ...(preTerminalMeta.usageAvailable === true && preTerminalMeta.tokens !== undefined
                ? { tokens: preTerminalMeta.tokens, usageAvailable: true }
                : { usageAvailable: false }),
              ...(preTerminalMeta.assistantTurnCount !== undefined ? { assistantTurnCount: preTerminalMeta.assistantTurnCount } : {}),
              ...(preTerminalMeta.toolCallCount !== undefined ? { toolCallCount: preTerminalMeta.toolCallCount } : {})
            }
          );
          return session.id;
        } catch (recordError) {
          options.logger?.error(
            {
              runId: input.runId,
              step: input.recoveryReviewStep ?? input.run.currentStep,
              role: deriveRole(input),
              errorName: recordError instanceof Error ? recordError.name : 'UnknownError',
              ...(recordError instanceof ExecutionSessionRecordingError && recordError.code !== undefined
                ? { errorCode: recordError.code }
                : {})
            },
            'Failed to record session for pre-terminal runner failure; original failure reason preserved.'
          );
          return undefined;
        }
      }

      let consumeResult: Awaited<ReturnType<typeof consumeRunnerEvents>>;
      let retriesUsed = 0;
      let fallback = false;
      let freshAfterLoss = false;
      const owns = roleInput.reviewedOccurrence?.stillOwns;
      const canRestartTimeout = Boolean(reviewed && owns && roleInput.role === 'implementer' &&
        !roleInput.ciRepair && !roleInput.repair && !input.recoveryReviewStep &&
        (reviewedSpec || input.run.currentStep === 'implementation.build'));
      type AttemptWorkspace = NonNullable<ExecutionEntryPointInput['preservedWorkspace']>;
      let attemptWorkspace: AttemptWorkspace | undefined;
      let preservedWorkspace: AttemptWorkspace | undefined;
      const ownsDispatch = async () => !signal?.aborted && !await options.isRunCanceled?.(input.runId) &&
        (!owns || await owns()) && !signal?.aborted;
      const workspaceFailure = (error: unknown) => error instanceof TimeoutWorkspaceError
        ? { workResult: { directive: 'fail' as const, reason: error.reason } } : undefined;
      const verifyPreservedWorkspace = async () => {
        if (!preservedWorkspace) return undefined;
        try {
          return await preservedWorkspace.verify() ? undefined : cancelled;
        } catch (error) {
          if (!await ownsDispatch()) return cancelled;
          const failure = workspaceFailure(error);
          if (failure) return failure;
          throw error;
        }
      };
      let fallbackFrom: string | undefined;
      let attemptId: string | undefined;
      const freshOnly = guideAuthor || docsUpdate || repair || input.run.currentStep === 'pr.finalize';
      let nativeMode: NativeConversationTurn['mode'] | undefined;
      let codex = false;
      const finish = async (accepted: boolean, checkpoint?: JsonValue, beforeLaunch?: boolean, refusal?: NativeResumeRefusalReason, usage?: SessionUsage) => {
        if (!attemptId || !reviewed) return true;
        return reviewed.finish({ attemptId, accepted: accepted && !signal?.aborted,
          ...(accepted && usage !== undefined && !signal?.aborted ? { usage } : {}),
          ...(signal ? { signal } : {}),
          ...(checkpoint !== undefined ? { checkpoint } : {}), ...(beforeLaunch ? { beforeLaunch } : {}), ...(refusal ? { refusal } : {}) }).catch(() => false);
      };
      // Bounded session-retry loop. Breaks out on a terminal result (advance/needs_input/fail) and
      // returns a fail directive when a transient session failure cannot be recovered.
      for (;;) {
        if (signal?.aborted) return cancelled;
        const repairLaunch = repair ? (input as RunRoleWorkInput).repair?.launchId : undefined;
        attemptId = reviewed || freshOnly ? `sess_${repairLaunch ?? randomUUID()}` : undefined;
        nativeMode = undefined;
        codex = false;
        attemptWorkspace = undefined;
        const id = attemptId;
        const handoff = preservedWorkspace
          ? [reviewed?.freshHandoff, TIMEOUT_HANDOFF].filter(Boolean).join('\n\n') : reviewed?.freshHandoff;
        const events = options.execute.execute({ context, correlationId: input.runId,
          ...(signal ? { signal } : {}),
          ...(id ? { attemptId: id } : {}),
          ...(canRestartTimeout ? { recoverCodexTimeout: true } : {}),
          ...(preservedWorkspace ? { preservedWorkspace } : {}),
          ...(reviewed && id ? {
            ...(handoff ? { freshHandoff: handoff } : {}),
            ...(reviewed.reviewedHistoryOnly ? { reviewedHistoryOnly: true } : {}),
            onAttemptLaunch: launch => reviewed.launched?.(id, { ...launch, ...issueEvidence }),
            prepareConversation: async (environment: MaterializedExecutionEnvironment, profile?: ResolvedAgentRunnerProfile) => {
              codex = profile?.providerKind === 'codex';
              if (canRestartTimeout && codex && !preservedWorkspace) {
                const check = await reviewed.captureTimeoutWorkspace?.(environment);
                attemptWorkspace = { environment, async verify() {
                  if (!await ownsDispatch()) return false;
                  const reason = check ? await check().catch(() => 'workspace_unavailable' as const) : 'workspace_unavailable';
                  if (!await ownsDispatch()) return false;
                  if (reason) throw new TimeoutWorkspaceError(reason);
                  return true;
                } };
              }
              const native = await reviewed.prepare({ attemptId: id, fallback, ...(freshAfterLoss ? { freshAfterLoss } : {}), ...(fallbackFrom ? { fallbackFrom } : {}), environment, ...(profile ? { profile } : {}) });
              nativeMode = native?.mode;
              return native;
            }
          } : freshOnly ? options.prepareFreshConversation
            ? { prepareConversation: options.prepareFreshConversation }
            : { nativeConversation: { mode: 'fresh_only', verifiedNonPersistence: false } as const }
          : {}),
          ...(privateSpecResult && retriesUsed > 0 ? { transportRetry: retriesUsed } : {}) });
        const tapped = onEvent === undefined || privateResult
          ? events
          : (async function* () {
              for await (const event of events) {
                try {
                  await onEvent(event);
                } catch {
                  throw new RunnerProtocolError('runner_failed', 'Telemetry onEvent hook threw during event processing.');
                }
                yield event;
              }
            })();
        try {
          consumeResult = await consumeRunnerEvents({
            eventsStore,
            events: tapped,
            ...(privateResult ? { privateSpecResult: true } : {}),
            ...(repair ? { sharedRepair: true } : {}),
            runId: input.runId,
            tenant: input.tenant
          });
          break;
        } catch (error) {
          if (signal?.aborted) {
            await finish(false);
            return cancelled;
          }
          if (error instanceof RunnerProtocolError) {
            await finish(false);
            throw error;
          }
          // A RunnerProtocolError wrapped in PreTerminalRunnerFailure (because the runner cached
          // metadata before the protocol violation) must still propagate as a protocol error,
          // not be downgraded to an ordinary run failure.
          if (error instanceof PreTerminalRunnerFailure && error.cause instanceof RunnerProtocolError) {
            await recordPreTerminalFailedSession(error.sessionMetadata, attemptId);
            await finish(false);
            throw error.cause;
          }
          // For pre-terminal runner failures, record a failed session row from the cached metadata.
          const preTerminalMeta = error instanceof PreTerminalRunnerFailure ? error.sessionMetadata : undefined;
          const actualError = error instanceof PreTerminalRunnerFailure ? error.cause : error;
          const reason = safeFailureReasonFromError(actualError) ?? 'Runner failed before terminal result.';

          const refusal = actualError instanceof NativeResumeRefused ? actualError : undefined;
          let sessionId: string | undefined;
          if (preTerminalMeta !== undefined && refusal?.launched !== false) {
            sessionId = await recordPreTerminalFailedSession(preTerminalMeta, attemptId);
          }
          const released = await finish(false, undefined, refusal?.launched === false, refusal?.decision);
          const sessionLoss = actualError instanceof CodexSessionError && actualError.code === 'codex_session_lost';
          const timeout = canRestartTimeout && codex && actualError instanceof CodexSessionError && actualError.sessionTimedOut;
          if (repair && actualError instanceof CodexSessionError && actualError.kind === 'stop_unproved') throw actualError;
          if (signal?.aborted) return cancelled;
          if ((timeout || preservedWorkspace) && !await ownsDispatch()) return cancelled;
          const unsafeWorkspace = workspaceFailure(actualError);
          if (unsafeWorkspace) return unsafeWorkspace;
          if (((reviewedSpec && (codex || sessionLoss)) || timeout) &&
              (released === false || (nativeMode === 'retained' && released !== true) ||
                (timeout && actualError.code === 'runner_close_failed'))) {
            options.logger?.warn({ runId: input.runId, runStepId: roleInput.reviewedOccurrence?.id, step: input.run.currentStep,
              role: deriveRole(input), round: deriveRound(input), event: 'codex_session_stop_unproved',
              ...(actualError instanceof CodexSessionError ? { stage: actualError.stage } : {}), kind: 'stop_unproved' },
              'Could not release the previous Codex writer.');
            return { workResult: { directive: 'fail', reason: 'runner_close_failed' } };
          }
          if (refusal?.launched === false && (nativeMode === 'retained' || nativeMode === 'in_memory') && !fallback &&
              (!(reviewedSpec || (canRestartTimeout && codex)) || (released !== false && retriesUsed < maxSessionRetries &&
                (!owns || await owns()))) &&
              !(await options.isRunCanceled?.(input.runId))) {
            const blocked = await verifyPreservedWorkspace();
            if (blocked) return blocked;
            fallback = true;
            fallbackFrom = attemptId;
            retriesUsed += 1;
            continue;
          }

          if ((reviewedSpec && sessionLoss) || (timeout && actualError.code === 'timeout')) {
            if (!await ownsDispatch()) return cancelled;
            if (timeout && preservedWorkspace) return { workResult: { directive: 'fail', reason } };
            if (retriesUsed >= maxSessionRetries) return { workResult: { directive: 'fail', reason } };
            if (timeout) {
              if (!attemptWorkspace) return { workResult: { directive: 'fail', reason: 'workspace_unavailable' } };
              preservedWorkspace = attemptWorkspace; // Also marks the one timeout restart as spent.
            }
            const blocked = await verifyPreservedWorkspace();
            if (blocked) return blocked;
            const delayMs = retriesUsed === 0 ? 5_000 : 30_000;
            retriesUsed++;
            options.logger?.warn({ runId: input.runId, runStepId: roleInput.reviewedOccurrence?.id, step: input.run.currentStep,
              role: deriveRole(input), round: deriveRound(input), event: 'codex_session_relaunch', retry: retriesUsed, delayMs,
              stage: actualError.stage, kind: actualError.kind }, 'Relaunching the reviewed Codex role.');
            try {
              if (sleep) await abortable(signal, () => sleep(delayMs, signal));
              else await retryDelay(delayMs, undefined, { signal });
            } catch (error) {
              if (!await ownsDispatch()) return cancelled;
              throw error;
            }
            if (!await ownsDispatch()) return cancelled;
            // A lost turn may have been submitted. A fresh turn is not a
            // no-submit fallback, and must not inherit its resource or outputs.
            freshAfterLoss = true;
            fallback = false;
            fallbackFrom = undefined;
            continue;
          }

          if (repair) {
            if (sessionLoss) return { workResult: { directive: 'fail', reason },
              repairSessionFailure: { kind: 'session_lost', reason: 'codex_session_lost' }, ...(sessionId ? { sessionId } : {}) };
            const retryable = isRetryableSessionFailure(error) ||
              (isClassifiedProviderFailureError(actualError) && actualError.failureReason === 'transient_provider_failure');
            const cause = actualError instanceof Error ? actualError.cause : undefined;
            const classifiedDetails = isClassifiedProviderFailureError(actualError) ? actualError.safeDetails : undefined;
            const observedReason = classifiedDetails && classifyProviderFailure(classifiedDetails);
            const causeReason = cause != null ? safeFailureReasonFromError(cause) : undefined;
            const recorded = sessionId ? { sessionId } : {};
            if (observedReason === 'provider_auth_failed' || causeReason === 'provider_auth_failed') {
              return { workResult: { directive: 'fail', reason: 'provider_auth_failed' }, ...recorded };
            }
            const provider = retryable || observedReason === 'transient_provider_failure' ? actualError
              : causeReason === 'transient_provider_failure' ? cause : undefined;
            const detail = isClassifiedProviderFailureError(provider) ? provider.safeDetails
              : provider as { status?: unknown; statusCode?: unknown } | undefined;
            const status = detail?.status ?? detail?.statusCode;
            const providerStatus = typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
            const resultFailure = repairResultFailure(reason);
            const repairSessionFailure: RepairSessionFailure | undefined = provider && (retryable || resultFailure)
              ? { kind: 'transient_provider', reason: 'transient_provider_failure',
                  ...(resultFailure ? { resultReason: resultFailure.reason } : {}),
                  ...(providerStatus !== undefined ? { providerStatus } : {}) }
              : resultFailure;
            return { workResult: { directive: 'fail', reason }, ...recorded,
              ...(repairSessionFailure ? { repairSessionFailure } : {}) };
          }

          if (nativeMode !== 'retained' && nativeMode !== 'in_memory' && !fallback && isRetryableSessionFailure(error)) {
            if (retriesUsed >= maxSessionRetries) {
              // Budget exhausted: fail through the normal run-failure flow with a safe reason so
              // POST /v1/runs/:id/recover remains available.
              return { workResult: { directive: 'fail', reason: 'transient_provider_session_retries_exhausted' } };
            }
            const blocked = await verifyPreservedWorkspace();
            if (blocked) return blocked;
            // Honor cancellation/transition before spending another attempt.
            const canceled = options.isRunCanceled !== undefined
              ? await options.isRunCanceled(input.runId)
              : false;
            if (canceled) {
              return preservedWorkspace ? cancelled : { workResult: { directive: 'fail', reason } };
            }
            const delayMs = preservedWorkspace ? 30_000 : sessionRetryBaseDelayMs * Math.pow(2, retriesUsed);
            retriesUsed += 1;
            try {
              if (sleep) await abortable(signal, () => sleep(delayMs, signal));
              else await retryDelay(delayMs, undefined, { signal });
            } catch (error) {
              if (signal?.aborted || (preservedWorkspace && !await ownsDispatch())) return cancelled;
              throw error;
            }
            if (preservedWorkspace && !await ownsDispatch()) return cancelled;
            continue;
          }

          return { workResult: { directive: 'fail', reason } };
        }
      }

      const repairSessionFailure = repair && consumeResult.workResult.directive === 'fail'
        ? repairResultFailure(consumeResult.workResult.reason) : undefined;
      const repairFailureEvidence = repairSessionFailure ? { repairSessionFailure } : {};
      // Record durable session when session metadata and sessions repo are available.
      if (options.sessions !== undefined && consumeResult.sessionMetadata !== undefined) {
        const meta = consumeResult.sessionMetadata;
        const outcome = meta.outcome === 'cancelled' || meta.outcome === 'timeout'
          ? meta.outcome : deriveAgentOutcome(consumeResult.workResult);
        try {
          const session = await recordExecutionSession(
            { sessions: options.sessions, ...(options.logger !== undefined ? { logger: options.logger } : {}) },
            {
              runId: input.runId,
              phase: derivePhase(input),
              ...(attemptId ? { attemptId } : {}),
              ...issueEvidence,
              step: input.recoveryReviewStep ?? input.run.currentStep,
              role: deriveRole(input) as 'implementer' | 'reviewer',
              round: deriveRound(input),
              startedAt: meta.startedAt,
              endedAt: meta.endedAt,
              outcome,
              model: meta.model,
              inferenceSettings: meta.inferenceSettings,
              ...(meta.usage !== undefined ? { usage: meta.usage } : {}),
              ...(meta.usageAvailable === true && meta.tokens !== undefined
                ? { tokens: meta.tokens, usageAvailable: true }
                : { usageAvailable: false }),
              ...(meta.assistantTurnCount !== undefined ? { assistantTurnCount: meta.assistantTurnCount } : {}),
              ...(meta.toolCallCount !== undefined ? { toolCallCount: meta.toolCallCount } : {})
            }
          );
          await finish(outcome === 'succeeded' && consumeResult.workResult.directive === 'advance', consumeResult.checkpointResult,
            undefined, undefined, session.usage ?? undefined);
          if (privateSpecResult || reviewed || repair) return { ...consumeResult, ...repairFailureEvidence, sessionId: session.id,
            modelPrincipal: { id: `${meta.model.provider}:${meta.model.model}`, kind: 'model', tenantId: input.tenant } };
        } catch (recordError) {
          if (recordError instanceof ExecutionSessionRecordingError) {
            // For advance and needs_input results: session persistence failure fails the dispatch.
            // For fail results: log safely and preserve the original reason.
            if (consumeResult.workResult.directive === 'advance' || consumeResult.workResult.directive === 'needs_input') {
              await finish(false);
              return signal?.aborted ? cancelled : { workResult: { directive: 'fail' as const, reason: 'session_persistence_failed' } };
            }
            // fail result: log and keep original
            options.logger?.error(
              {
                runId: input.runId,
                step: input.run.currentStep,
                role: deriveRole(input),
                errorName: recordError.name,
                ...(recordError.code !== undefined ? { errorCode: recordError.code } : {})
              },
              'Failed to record session for failed dispatch; original failure reason preserved.'
            );
          }
          // For non-recording errors (unexpected), we just log and keep original result
        }
      }

      await finish(false);
      return { ...consumeResult, ...repairFailureEvidence };
    }
  };
}
