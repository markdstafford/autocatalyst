import { DOCS_UPDATE_SCHEMA_ID, TESTING_GUIDE_SCHEMA_ID, verifiedAgentSandboxRuntime } from '@autocatalyst/api-contract';
import type { CodexAccountingAnomaly } from './codex-usage.js';
import { access, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { RunnerEvent } from '@autocatalyst/api-contract';
import type {
  AgentProviderAdapter,
  AgentProviderSession,
  AgentProviderSessionInput,
  AgentProviderSessionMetadata,
  AgentTokenUsage,
  CandidateAgentSandbox,
  ProcessLaunchConfig,
  ProviderCapabilityDegradation,
  StructuredAgentResultCapture
} from '@autocatalyst/execution';
import {
  AgentSandboxPolicyUnsupportedError,
  CodexSessionError,
  ClassifiedProviderFailureError,
  PR_FINALIZE_SCHEMA_ID,
  ProviderProtocolError,
  UnsupportedProviderCapabilityError,
  assertSerializableStructuredResult,
  isReviewedSpecCapture,
  decodeSpecRoleProviderResult,
  buildSafeAdapterFailureLogDetail,
  classifyProviderFailure,
  filterSafeClassificationDetails,
  hasAgentSandboxOptIn,
  resolveAgentSandboxPolicy,
  runtimeSkillsCatalogRoot,
  writeScratchStepResultFile
} from '@autocatalyst/execution';

import {
  CodexAuthenticationError,
  type CodexAuthMode,
  type CodexAuthProbe
} from './codex-auth.js';
import { CodexSandboxRefusal, codexAuthProbe, codexSessionLaunch, type CodexTimeoutActivity } from './codex-app-server.js';

import {
  materializeCodexSkills,
  type CodexSkillMount
} from './skill-materialization.js';

// ---------------------------------------------------------------------------
// Identity constants
// ---------------------------------------------------------------------------

export const codexProviderKind = 'codex' as const;
export const codexAgentAdapterId = 'codex-app-server' as const;
export const codexBusinessAdapterId = 'codex-app-server-business' as const;

/** Codex sandbox filesystem permission values validated against the runtime. */
export type CodexSandboxValue = 'read-only' | 'workspace-write';

export const codexStructuredResultMechanism = 'codex_app_server_structured_output' as const;

// ---------------------------------------------------------------------------
// Structured result configuration
// ---------------------------------------------------------------------------

export interface CodexStructuredResultDefinition {
  readonly schemaId: string;
  readonly resultFile: string;
  readonly mechanism: typeof codexStructuredResultMechanism;
}

// ---------------------------------------------------------------------------
// Native event seam
//
// Mirrors the Codex app-server newline-delimited JSON event stream closely
// enough for adapter mapping. The seam keeps tests independent of a real Codex
// CLI / app-server subprocess.
// ---------------------------------------------------------------------------

export interface CodexNativeEvent {
  readonly type: 'agent_message' | 'tool_call' | 'token_count' | 'result' | string;
  readonly content?: string;
  readonly tool?: { readonly name: string; readonly input?: unknown };
  readonly structuredOutput?: unknown;
  readonly result?: {
    readonly directive?: 'advance' | 'needs_input' | 'fail';
    readonly output?: string;
    readonly question?: string;
    readonly reason?: string;
    readonly is_error?: boolean;
    readonly input_tokens?: number;
    readonly output_tokens?: number;
    readonly total_tokens?: number;
  };
  readonly usage?: { readonly input_tokens?: number; readonly output_tokens?: number };
  readonly [key: string]: unknown;
}

export interface CodexSessionLaunchOptions {
  readonly agentSandbox?: CandidateAgentSandbox;
  readonly conversation?: import('@autocatalyst/execution').NativeConversationTurn;
  readonly onUsage?: (usage: AgentTokenUsage, anomalies?: readonly CodexAccountingAnomaly[]) => void;
  readonly prompt: string;
  readonly instructions: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly lossRecovery?: boolean;
  readonly recoverTimeout?: boolean;
  readonly onSessionTimeout?: (activity: CodexTimeoutActivity) => void;
  readonly startupTimeoutMs?: number;
  readonly workspaceRoots?: readonly string[];
  readonly model: string;
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly sandbox: CodexSandboxValue;
  readonly allowedTools?: string[];
  readonly config?: Record<string, unknown>;
  readonly auth: { readonly mode: CodexAuthMode; readonly accountFingerprint?: string };
  readonly skills?: readonly CodexSkillMount[];
  readonly structuredResult?: CodexStructuredResultDefinition;
}

export type CodexSessionLaunch = (
  options: CodexSessionLaunchOptions
) => AsyncIterable<CodexNativeEvent>;

// ---------------------------------------------------------------------------
// Logger and adapter options
// ---------------------------------------------------------------------------

export interface CodexAgentAdapterLogger {
  info(event: string, fields: unknown): void;
  warn(event: string, fields: unknown): void;
  error(event: string, fields: unknown): void;
}

export interface CodexAgentAdapterOptions {
  readonly authentication?: CodexAuthMode;
  /** Override the default real app-server subprocess launch (tests inject a fake). */
  readonly launchCodexSession?: CodexSessionLaunch;
  /** Override the default enterprise sign-in probe (tests inject deterministic outcomes). */
  readonly probeCodexAuth?: CodexAuthProbe;
  readonly supportedInferenceSettings?: ReadonlySet<string>;
  /** Sandbox values accepted by the supported Codex runtime. Default: read-only, workspace-write. */
  readonly acceptedSandboxValues?: ReadonlySet<string>;
  /** Codex CLI binary name/path for the default real transport. Default: 'codex'. */
  readonly codexBinary?: string;
  readonly clock?: () => string;
  readonly idGenerator?: () => string;
  readonly logger?: CodexAgentAdapterLogger;
}

// ---------------------------------------------------------------------------
// Internal constants
// ---------------------------------------------------------------------------

const PROGRESS_TOOL_NAMES = new Set(['update_plan', 'report_progress', 'notify']);

// Inference setting the Codex app-server plumbs through its config.
const DEFAULT_SUPPORTED_INFERENCE_KEYS: readonly string[] = ['reasoningEffort'];
// Inference settings the Codex app-server does NOT expose in agent mode.
const DEFAULT_UNSUPPORTED_INFERENCE_KEYS: readonly string[] = [
  'temperature',
  'topP',
  'maxOutputTokens',
  'seed'
];

const DEFAULT_ACCEPTED_SANDBOX_VALUES: readonly string[] = ['read-only', 'workspace-write'];

const CODEX_TOOL_CATEGORY_MAP: Readonly<Record<string, readonly string[]>> = {
  bash: ['shell'],
  filesystem: ['read_file', 'write_file', 'apply_patch'],
  lsp: []
};

const CODEX_WRITE_TOOLS = new Set(['write_file', 'apply_patch']);
const REVIEWED_SPEC_READ_TOOLS = ['Read', 'Glob', 'Grep'] as const;

// ---------------------------------------------------------------------------
// Helpers: tool policy -> sandbox + allowed tools
// ---------------------------------------------------------------------------

function resolveRole(input: AgentProviderSessionInput): string | undefined {
  const telemetryRole = input.telemetryContext.role;
  if (typeof telemetryRole === 'string' && telemetryRole.length > 0) return telemetryRole;
  const inputs = input.runInput.environment.context.task.inputs as Record<string, unknown>;
  const role = inputs['role'];
  return typeof role === 'string' && role.length > 0 ? role : undefined;
}

function sandboxForRole(role: string | undefined): CodexSandboxValue {
  return role === 'reviewer' ? 'read-only' : 'workspace-write';
}

function mapAllowedToolsForCodex(
  allowedTools: readonly string[],
  sandbox: CodexSandboxValue
): string[] {
  const mapped: string[] = [];
  for (const tool of allowedTools) {
    const replacement = CODEX_TOOL_CATEGORY_MAP[tool];
    if (replacement !== undefined) {
      mapped.push(...replacement);
    } else {
      mapped.push(tool);
    }
  }
  let result = Array.from(new Set(mapped));
  if (sandbox === 'read-only') {
    result = result.filter((tool) => !CODEX_WRITE_TOOLS.has(tool));
  }
  return result;
}

// ---------------------------------------------------------------------------
// Helpers: inference settings
// ---------------------------------------------------------------------------

interface CodexInferenceMapping {
  readonly config: Record<string, unknown>;
  readonly degraded: ProviderCapabilityDegradation[];
}

function buildCodexConfig(
  profile: AgentProviderSessionInput['profile'],
  supportedInference: ReadonlySet<string>
): CodexInferenceMapping {
  const config: Record<string, unknown> = {};
  const degraded: ProviderCapabilityDegradation[] = [];
  const inference = profile.inferenceSettings as Record<string, unknown>;
  const requiredAlterations = profile.endpoint.requiredAlterations?.inferenceSettings ?? [];
  const requiredSet = new Set(requiredAlterations);

  // Supported: reasoning effort reaches Codex via its config.
  if (supportedInference.has('reasoningEffort')) {
    const reasoningEffort = inference['reasoningEffort'];
    if (typeof reasoningEffort === 'string' && reasoningEffort.length > 0) {
      config['model_reasoning_effort'] = reasoningEffort;
    }
  }

  for (const key of DEFAULT_UNSUPPORTED_INFERENCE_KEYS) {
    if (supportedInference.has(key)) continue;
    if (inference[key] === undefined) continue;
    if (requiredSet.has(key)) {
      throw new UnsupportedProviderCapabilityError(
        'inference_setting_unsupported',
        `Codex app-server does not support required inference setting "${key}".`,
        { providerKind: profile.providerKind, adapterId: codexAgentAdapterId, capability: key }
      );
    }
    degraded.push({
      capability: `inference_setting:${key}`,
      reason: 'Codex app-server does not expose this inference setting in agent mode.',
      required: false
    });
  }

  return { config, degraded };
}

// ---------------------------------------------------------------------------
// Helpers: redaction
// ---------------------------------------------------------------------------

function redactString(value: string, knownSecretValues: readonly string[]): string {
  let out = value;
  for (const secret of knownSecretValues) {
    if (secret.length === 0) continue;
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

// ---------------------------------------------------------------------------
// Default real transport (Codex app-server over stdio)
//
// Production JSON-RPC transport lives in codex-app-server.ts; subprocess-level
// tests exercise the handshake and native notifications without model inference.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Result file helpers
// ---------------------------------------------------------------------------

function resolveResultFileName(
  env: AgentProviderSessionInput['runInput']['environment']
): string {
  const inputs = env.context?.task?.inputs as Record<string, unknown> | undefined;
  const outputContract = inputs?.['outputContract'];
  if (
    typeof outputContract === 'object' &&
    outputContract !== null &&
    !Array.isArray(outputContract)
  ) {
    const resultFile = (outputContract as Record<string, unknown>)['resultFile'];
    if (typeof resultFile === 'string' && resultFile.length > 0) return resultFile;
  }
  return 'step-result.json';
}

async function maybeWriteResultFile(
  env: AgentProviderSessionInput['runInput']['environment'],
  output: string | undefined
): Promise<void> {
  if (output === undefined) return;
  const workspace = env.workspace;
  const scratchRoot = 'scratchRoot' in workspace ? workspace.scratchRoot : undefined;
  if (scratchRoot === undefined) return;
  const target = path.join(scratchRoot, resolveResultFileName(env));
  try {
    await access(target);
    return;
  } catch {
    // file does not exist; fall through to write
  }
  try {
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, output, { encoding: 'utf8', flag: 'wx' });
  } catch {
    throw new Error('Codex adapter failed to write the step result file.');
  }
}

async function writeCodexStructuredResultFile(
  env: AgentProviderSessionInput['runInput']['environment'],
  capture: StructuredAgentResultCapture,
  value: unknown
): Promise<void> {
  assertSerializableStructuredResult(value);
  const writeOutcome = await writeScratchStepResultFile({
    environment: env,
    resultFile: capture.resultFile,
    schema: capture.schema,
    value
  });
  if (writeOutcome.status === 'failed') {
    throw new ProviderProtocolError(
      'structured_result_invalid',
      `Codex structured result write failed: ${writeOutcome.code}`,
      { providerKind: codexProviderKind, adapterId: codexAgentAdapterId, code: writeOutcome.code }
    );
  }
}

// ---------------------------------------------------------------------------
// Native -> canonical event mapping
// ---------------------------------------------------------------------------

interface MapContext {
  readonly runId: string;
  readonly step: string;
  readonly clock: () => string;
  readonly idGenerator: () => string;
  readonly knownSecretValues: readonly string[];
}

interface PendingResult {
  readonly directive?: 'advance' | 'needs_input' | 'fail';
  readonly output?: string;
  readonly question?: string;
  readonly reason?: string;
}

interface MappedNative {
  readonly events: RunnerEvent[];
  readonly usage?: AgentTokenUsage;
  readonly pendingResult?: PendingResult;
}

function baseFields(ctx: MapContext): { id: string; runId: string; step: string; createdAt: string } {
  return {
    id: ctx.idGenerator(),
    runId: ctx.runId,
    step: ctx.step,
    createdAt: ctx.clock()
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapNativeEvent(ev: CodexNativeEvent, ctx: MapContext): MappedNative {
  if (ev.type === 'agent_message' && typeof ev.content === 'string') {
    const event: RunnerEvent = {
      ...baseFields(ctx),
      type: 'runner_assistant_turn',
      importance: 'normal',
      message: { role: 'assistant', content: redactString(ev.content, ctx.knownSecretValues) }
    };
    return { events: [event] };
  }

  if (ev.type === 'tool_call' && ev.tool) {
    if (ev['completed'] === true) return { events: [{ ...baseFields(ctx), type: 'runner_tool_activity', importance: 'normal', tool: { name: ev.tool.name, action: 'result', status: 'completed' } }] };
    return mapToolCall(ev.tool, ctx);
  }

  if (ev.type === 'result') {
    const r = ev.result ?? {};
    const usage = pickTokenUsage(r, ev.usage);
    const pendingResult: PendingResult = {
      ...(r.is_error === true ? { directive: 'fail' as const } : r.directive !== undefined ? { directive: r.directive } : {}),
      ...(r.output !== undefined ? { output: r.output } : {}),
      ...(r.question !== undefined ? { question: r.question } : {}),
      ...(r.reason !== undefined ? { reason: r.reason } : {})
    };
    return { events: [], usage, pendingResult };
  }

  // token_count and other events carry no surfaced signal.
  return { events: [] };
}

function mapToolCall(tool: { name: string; input?: unknown }, ctx: MapContext): MappedNative {
  const name = tool.name;
  if (!PROGRESS_TOOL_NAMES.has(name)) {
    const event: RunnerEvent = {
      ...baseFields(ctx),
      type: 'runner_tool_activity',
      importance: 'normal',
      tool: { name: name.length > 0 ? name : 'unknown_tool', action: 'invoke', status: 'started' }
    };
    return { events: [event] };
  }

  const input = isRecord(tool.input) ? tool.input : {};

  if (name === 'update_plan') {
    const title = typeof input['title'] === 'string' ? input['title'] : '';
    const steps = Array.isArray(input['steps'])
      ? input['steps'].filter((s): s is string => typeof s === 'string' && s.length > 0)
      : [];
    if (title.length === 0 || steps.length === 0) return { events: [] };
    const event: RunnerEvent = {
      ...baseFields(ctx),
      type: 'runner_progress',
      importance: 'normal',
      progress: { kind: 'plan', title, steps }
    };
    return { events: [event] };
  }

  if (name === 'report_progress') {
    const completed = typeof input['completed'] === 'number' ? input['completed'] : undefined;
    const total = typeof input['total'] === 'number' ? input['total'] : undefined;
    const label = typeof input['label'] === 'string' ? input['label'] : undefined;
    const summary = typeof input['summary'] === 'string' ? input['summary'] : undefined;
    if (completed !== undefined && total !== undefined && label !== undefined) {
      const event: RunnerEvent = {
        ...baseFields(ctx),
        type: 'runner_progress',
        importance: 'normal',
        progress: { kind: 'task_progress', label, completed, total }
      };
      return { events: [event] };
    }
    if (summary !== undefined) {
      const event: RunnerEvent = {
        ...baseFields(ctx),
        type: 'runner_progress',
        importance: 'normal',
        progress: { kind: 'intent', summary }
      };
      return { events: [event] };
    }
    return { events: [] };
  }

  // notify
  const message = typeof input['message'] === 'string' ? input['message'] : '';
  if (message.length === 0) return { events: [] };
  const severityRaw = input['severity'];
  const severity =
    severityRaw === 'debug' || severityRaw === 'info' || severityRaw === 'warn' || severityRaw === 'error'
      ? severityRaw
      : 'info';
  const importanceRaw = input['importance'];
  const importance =
    importanceRaw === 'low' || importanceRaw === 'normal' || importanceRaw === 'high'
      ? importanceRaw
      : 'normal';
  const event: RunnerEvent = {
    ...baseFields(ctx),
    type: 'runner_notification',
    importance,
    notification: { severity, message: redactString(message, ctx.knownSecretValues) }
  };
  return { events: [event] };
}

function pickTokenUsage(
  r: NonNullable<CodexNativeEvent['result']>,
  usage: CodexNativeEvent['usage']
): AgentTokenUsage {
  const input = r.input_tokens ?? usage?.input_tokens;
  const output = r.output_tokens ?? usage?.output_tokens;
  const total = r.total_tokens;
  if (input === undefined && output === undefined && total === undefined) {
    // Usage is unavailable — reported as degraded, never fabricated zero.
    return { available: false };
  }
  return {
    available: true,
    tokens: {
      input: input ?? 0,
      output: output ?? 0,
      cacheRead: 0,
      cacheWrite: 0
    }
  };
}

function buildTerminalResult(args: {
  readonly ctx: MapContext;
  readonly directive: 'advance' | 'needs_input' | 'fail';
  readonly question?: string;
  readonly reason?: string;
}): RunnerEvent {
  const base = { ...baseFields(args.ctx), importance: 'high' as const };
  if (args.directive === 'needs_input') {
    return {
      ...base,
      type: 'runner_terminal_result',
      result: { directive: 'needs_input', question: args.question ?? 'The Codex agent requested more input.' }
    };
  }
  if (args.directive === 'fail') {
    return {
      ...base,
      type: 'runner_terminal_result',
      result: { directive: 'fail', reason: args.reason ?? 'The Codex agent session failed.' }
    };
  }
  return { ...base, type: 'runner_terminal_result', result: { directive: 'advance' } };
}

// ---------------------------------------------------------------------------
// Adapter factory
// ---------------------------------------------------------------------------

export function createCodexAgentAdapter(
  options: CodexAgentAdapterOptions = {}
): AgentProviderAdapter {
  const authMode = options.authentication ?? 'enterprise_sign_in';
  const adapterId = authMode === 'business_sign_in' ? codexBusinessAdapterId : codexAgentAdapterId;
  const codexBinary = options.codexBinary ?? 'codex';
  const launch = options.launchCodexSession ?? codexSessionLaunch(codexBinary);
  const probeAuth = options.probeCodexAuth ?? codexAuthProbe(codexBinary, authMode);
  const supportedInference =
    options.supportedInferenceSettings ?? new Set<string>(DEFAULT_SUPPORTED_INFERENCE_KEYS);
  const acceptedSandboxValues =
    options.acceptedSandboxValues ?? new Set<string>(DEFAULT_ACCEPTED_SANDBOX_VALUES);
  const clock = options.clock ?? (() => new Date().toISOString());
  const idGenerator = options.idGenerator ?? (() => `evt_${Math.random().toString(36).slice(2)}`);
  const logger = options.logger;

  function safeLog(level: 'info' | 'warn' | 'error', event: string, fields: unknown): void {
    if (!logger) return;
    logger[level](event, fields);
  }

  function classifyCodexError(err: unknown): ClassifiedProviderFailureError | undefined {
    const shaped = err as { status?: unknown; statusCode?: unknown; code?: unknown; name?: unknown };
    const classificationInput = {
      ...(typeof shaped.status === 'number' ? { status: shaped.status } : {}),
      ...(typeof shaped.statusCode === 'number' ? { statusCode: shaped.statusCode } : {}),
      code: shaped.code,
      errorName: shaped.name,
      providerKind: codexProviderKind
    };
    const reason = classifyProviderFailure(classificationInput);
    return reason === undefined
      ? undefined
      : new ClassifiedProviderFailureError(reason, filterSafeClassificationDetails(classificationInput));
  }

  return {
    supportsSpecReview: true,
    providerKind: codexProviderKind,
    adapterId,
    supportedConnectionMechanism: 'process_environment',
    credentialRequirement: 'external',

    async checkDocsReadiness({ connection, skills }) {
      buildCodexConfig(connection.profile, supportedInference);
      if (!acceptedSandboxValues.has('read-only')) {
        throw new UnsupportedProviderCapabilityError('tool_policy_unsupported', 'Docs requires the read-only sandbox.');
      }
      materializeCodexSkills(skills.resolved, runtimeSkillsCatalogRoot);
      const launch = await connection.createProcessLaunchConfig({ materializedEnvironment: { variables: {}, secretVariableNames: [] } });
      const secretNames = new Set(launch.secretVariableNames);
      const env = Object.fromEntries(Object.entries(launch.environment).filter(([name]) => !secretNames.has(name)));
      const auth = await probeAuth({ env });
      if (auth.status !== 'authenticated') throw new CodexAuthenticationError(auth.code, codexProviderKind, authMode);
    },

    startSession(input: AgentProviderSessionInput): AgentProviderSession {
      const { runInput, profile, connection } = input;
      const env = runInput.environment;
      const runId = env.context.run.id;
      const step = env.context.run.currentStep;
      const lossRecovery = step === 'repair' || step === 'spec.author' && isReviewedSpecCapture(input.structuredResultCapture);

      // ----------------------------------------------------------------
      // Synchronous fail-fast capability checks (before any session start).
      // ----------------------------------------------------------------
      const inferenceMapping = buildCodexConfig(profile, supportedInference);

      // The native App Server exposes file inspection through a shell. Do not
      // widen this step's explicit Read/Glob/Grep-only policy to that tool.
      if (input.structuredResultCapture?.schemaId === TESTING_GUIDE_SCHEMA_ID) {
        throw new UnsupportedProviderCapabilityError('tool_policy_unsupported', 'Codex does not support the testing guide tool policy.');
      }
      const role = resolveRole(input);
      const onSessionTimeout = ({ lastActivity, lastActivityAgeMs }: CodexTimeoutActivity) =>
        safeLog('warn', 'codex.adapter.session_timeout', { runId, step, role, lastActivity, lastActivityAgeMs });
      const privateRead = isReviewedSpecCapture(input.structuredResultCapture) ||
        input.structuredResultCapture?.schemaId === DOCS_UPDATE_SCHEMA_ID ||
        input.structuredResultCapture?.schemaId === PR_FINALIZE_SCHEMA_ID;
      const sandbox = privateRead ? 'read-only' : sandboxForRole(role);
      const agentSandbox = resolveAgentSandboxPolicy(
        env.toolPolicy.agentSandbox, input.telemetryContext.role,
        sandbox === 'read-only' ? 'read_only' : env.toolPolicy.accessMode
      );
      const optIn = hasAgentSandboxOptIn(agentSandbox);
      const verifiedRuntime = optIn ? verifiedAgentSandboxRuntime(adapterId, agentSandbox) : undefined;
      if (optIn && !verifiedRuntime) {
        const error = new AgentSandboxPolicyUnsupportedError('Codex', agentSandbox);
        safeLog('warn', 'codex.adapter.agent_sandbox_rejected', {
          runId, step, role: input.telemetryContext.role, adapterId, category: error.code,
          network: agentSandbox.network, allowLocalBinding: agentSandbox.allowLocalBinding
        });
        throw error;
      }
      if (!acceptedSandboxValues.has(sandbox)) {
        throw new UnsupportedProviderCapabilityError(
          'tool_policy_unsupported',
          `Codex runtime does not accept the sandbox value "${sandbox}" required for role "${role ?? 'unknown'}".`,
          { providerKind: profile.providerKind, adapterId, capability: `sandbox:${sandbox}` }
        );
      }

      // Structured result configuration.
      let structuredResult: CodexStructuredResultDefinition | undefined;
      if (input.structuredResultCapture !== undefined) {
        structuredResult = {
          schemaId: input.structuredResultCapture.schemaId,
          resultFile: input.structuredResultCapture.resultFile,
          mechanism: codexStructuredResultMechanism
        };
      }

      const resolvedRefs = new Set(env.skills.resolved.map(skill => skill.ref));
      if (env.skills.requested.some(ref => !resolvedRefs.has(ref))) {
        throw new UnsupportedProviderCapabilityError('skill_unsupported', 'Requested Codex skills are unresolved.');
      }
      // Materialize resolved skills (pure; throws on empty/escaping assetPath).
      const skillMaterialization = materializeCodexSkills(env.skills.resolved, runtimeSkillsCatalogRoot);

      const workspace = env.workspace;
      const cwd: string | undefined =
        'repoRoot' in workspace ? workspace.repoRoot : 'scratchRoot' in workspace ? workspace.scratchRoot : workspace.workspaceRoots[0];
      const cancellation = new AbortController();

      const requestedTools = env.toolPolicy.allowedTools;
      // Codex implements read/search tools through its native
      // shell. Translate the complete policy only when the read-only sandbox is
      // enforced. The native launcher still rejects other policies without shell.
      const usesPrivateReadPolicy =
        sandbox === 'read-only' &&
        privateRead &&
        requestedTools.length === REVIEWED_SPEC_READ_TOOLS.length &&
        REVIEWED_SPEC_READ_TOOLS.every(tool => requestedTools.includes(tool));
      const allowedTools = usesPrivateReadPolicy ? ['shell'] : mapAllowedToolsForCodex(requestedTools, sandbox);
      const prompt = env.context.task.prompt;

      let metadataResolve!: (value: AgentProviderSessionMetadata) => void;
      let metadataReject!: (err: unknown) => void;
      const metadata = new Promise<AgentProviderSessionMetadata>((resolve, reject) => {
        metadataResolve = resolve;
        metadataReject = reject;
      });
      metadata.catch(() => undefined);

      let tokenUsage: AgentTokenUsage = { available: false };
      async function* mapEvents(): AsyncIterable<RunnerEvent> {
        let pendingResult: PendingResult | undefined;
        let capturedStructuredResult: { readonly value: unknown } | undefined;
        let resultSeen = false;
        let degradedCapabilities: ProviderCapabilityDegradation[] = [...inferenceMapping.degraded];

        try {
          // --------------------------------------------------------------
          // Build process launch config via the connection seam.
          // --------------------------------------------------------------
          let launchConfig: ProcessLaunchConfig;
          try {
            launchConfig = await connection.createProcessLaunchConfig({
              materializedEnvironment: env.environment
            });
          } catch (err) {
            safeLog('error', 'codex.adapter.launch_config_failed', {
              runId,
              step,
              providerKind: profile.providerKind,
              adapterId,
              profileName: profile.profileName
            });
            throw err;
          }

          degradedCapabilities = [...launchConfig.degradedCapabilities, ...inferenceMapping.degraded];

          // Secrets to scrub from any forwarded string content.
          const knownSecretValues: string[] = [];
          const safeEnvironment: Record<string, string> = {};
          const secretSet = new Set(launchConfig.secretVariableNames);
          for (const [key, value] of Object.entries(launchConfig.environment)) {
            if (secretSet.has(key)) {
              if (typeof value === 'string' && value.length > 0) knownSecretValues.push(value);
            } else {
              safeEnvironment[key] = value;
            }
          }
          const mapCtx: MapContext = { runId, step, clock, idGenerator, knownSecretValues };

          // --------------------------------------------------------------
          // Enterprise sign-in probe (never reads/logs raw credentials). No
          // fallback to OPENAI_API_KEY or any other account.
          // --------------------------------------------------------------
          const supervised = runInput.nativeConversation?.mode === 'retained' &&
            runInput.nativeConversation.supervisedProcess !== undefined;
          // The supervised App Server checks plan and exact account on the actual connection.
          const authenticatesOnTurn = lossRecovery && !options.probeCodexAuth && !options.launchCodexSession;
          const authResult = supervised || authenticatesOnTurn ? { status: 'authenticated' as const }
            : await probeAuth({ env: safeEnvironment, signal: cancellation.signal, onSessionTimeout,
              ...(cwd !== undefined ? { cwd } : {}) });
          if (authResult.status !== 'authenticated') {
            safeLog('error', 'codex.adapter.auth_failed', {
              runId,
              step,
              providerKind: profile.providerKind,
              adapterId,
              authMode,
              authFailureCode: authResult.code,
              failureReason: 'provider_auth_failed'
            });
            throw new CodexAuthenticationError(authResult.code, profile.providerKind, authMode);
          }

          safeLog('info', 'codex.adapter.session_start', {
            runId,
            step,
            providerKind: profile.providerKind,
            adapterId,
            profileName: profile.profileName,
            configurationRecordId: profile.configurationRecordId,
            model: profile.model.model,
            mechanism: profile.connectionMechanism,
            authMode,
            accountType: 'accountType' in authResult ? authResult.accountType : undefined,
            sandbox,
            allowedToolsCount: allowedTools.length,
            requestedSkillCount: env.skills.requested.length,
            resolvedSkillCount: env.skills.resolved.length,
            preparedSkillCount: skillMaterialization.delivered.length,
            cwdProvided: cwd !== undefined,
            launchConfig: launchConfig.redacted,
            ...(structuredResult !== undefined
              ? {
                  schemaId: structuredResult.schemaId,
                  ...(!isReviewedSpecCapture(input.structuredResultCapture) ? { resultFile: structuredResult.resultFile } : {}),
                  resultCaptureMechanism: structuredResult.mechanism
                }
              : {})
          });

          const instructionParts: string[] = [];
          if (skillMaterialization.systemPromptHint.length > 0) {
            instructionParts.push(skillMaterialization.systemPromptHint);
          }
          if (structuredResult !== undefined) {
            instructionParts.push(
              `Emit your final result as a single JSON object matching the "${structuredResult.schemaId}" contract. Do not write it to a file.`
            );
          }
          const instructions = instructionParts.join('\n\n');

          const native = launch({
            ...(verifiedRuntime ? { agentSandbox: { policy: agentSandbox, verifiedRuntime } } : {}),
            ...(runInput.nativeConversation ? { conversation: runInput.nativeConversation } : {}),
            prompt,
            instructions,
            model: profile.model.model,
            ...(cwd !== undefined ? { cwd } : {}),
            env: safeEnvironment,
            signal: cancellation.signal,
            timeoutMs: profile.endpoint.requestTimeoutMs ?? 600_000,
            ...(lossRecovery ? { lossRecovery: true } : {}),
            ...(runInput.recoverCodexTimeout ? { recoverTimeout: true } : {}),
            onSessionTimeout,
            workspaceRoots: workspace.workspaceRoots,
            sandbox,
            allowedTools,
            ...(Object.keys(inferenceMapping.config).length > 0 ? { config: inferenceMapping.config } : {}),
            onUsage: (usage, anomalies) => {
              tokenUsage = usage;
              for (const code of anomalies ?? []) safeLog('warn', 'codex.adapter.invalid_accounting', { runId, step, code });
            },
            auth: {
              mode: authMode,
              ...(runInput.nativeConversation?.mode === 'in_memory' &&
                'accountFingerprint' in authResult && typeof authResult.accountFingerprint === 'string'
                ? { accountFingerprint: authResult.accountFingerprint } : {})
            },
            ...(skillMaterialization.mounts.length > 0 ? { skills: skillMaterialization.mounts } : {}),
            ...(structuredResult !== undefined ? { structuredResult } : {})
          });

          for await (const ev of native) {
            if (ev.type === 'skills_delivered') {
              safeLog('info', 'codex.adapter.skills_delivered', { runId, step, requestedSkillCount: env.skills.requested.length, resolvedSkillCount: env.skills.resolved.length, deliveredSkillCount: skillMaterialization.delivered.length, deliveredSkills: skillMaterialization.delivered });
            }
            if (resultSeen && ev.type !== 'result') throw new ProviderProtocolError('impossible_session_sequence', 'Codex emitted events after completion.');
            if (ev.type === 'result') {
              if (structuredResult !== undefined && ev.structuredOutput !== undefined) {
                if (capturedStructuredResult !== undefined) {
                  throw new ProviderProtocolError(
                    'duplicate_structured_result',
                    'Codex session returned structured output more than once.',
                    { providerKind: profile.providerKind, adapterId }
                  );
                }
                capturedStructuredResult = { value: ev.structuredOutput };
              }
              if (resultSeen) {
                throw new ProviderProtocolError(
                  'impossible_session_sequence',
                  'Codex session produced more than one terminal result.',
                  { providerKind: profile.providerKind, adapterId }
                );
              }
              resultSeen = true;
            }

            const mapped = mapNativeEvent(ev, mapCtx);
            if (mapped.usage) tokenUsage = mapped.usage;
            if (mapped.pendingResult) pendingResult = mapped.pendingResult;
            for (const out of mapped.events) yield out;
          }

          if (!resultSeen) throw new ProviderProtocolError('impossible_session_sequence', 'Codex ended without a terminal result.');
          // ------------------------------------------------------------
          // Terminal handling.
          // ------------------------------------------------------------
          if (pendingResult?.directive === 'advance' && structuredResult !== undefined && input.structuredResultCapture !== undefined) {
            if (capturedStructuredResult === undefined) {
              throw new ProviderProtocolError(
                'missing_structured_result',
                'Codex session ended without returning structured output.',
                { providerKind: profile.providerKind, adapterId }
              );
            }
            const decoded = decodeSpecRoleProviderResult(input.structuredResultCapture, capturedStructuredResult.value);
            if (decoded.kind === 'complete') {
              await writeCodexStructuredResultFile(env, input.structuredResultCapture, decoded.value);
              yield buildTerminalResult({ ctx: mapCtx, directive: 'advance' });
            } else {
              yield buildTerminalResult({ ctx: mapCtx, directive: 'needs_input', question: decoded.question });
            }
            metadataResolve({
              outcome: 'succeeded',
              launchMechanism: 'process_environment',
              degradedCapabilities,
              tokenUsage,
              model: profile.model
            });
          } else {
            const directive = pendingResult?.directive ?? 'advance';
            if (directive === 'advance') {
              await maybeWriteResultFile(env, pendingResult?.output);
            }
            yield buildTerminalResult({
              ctx: mapCtx,
              directive,
              ...(pendingResult?.question !== undefined ? { question: pendingResult.question } : {}),
              ...(pendingResult?.reason !== undefined ? { reason: pendingResult.reason } : {})
            });
            metadataResolve({
              outcome: directive === 'fail' ? 'failed' : 'succeeded',
              launchMechanism: 'process_environment',
              degradedCapabilities,
              tokenUsage,
              model: profile.model
            });
          }
        } catch (err) {
          const classified = err instanceof CodexSessionError ? undefined : classifyCodexError(err);
          const safeDetail = buildSafeAdapterFailureLogDetail(err, profile.providerKind);
          const failureCode = typeof safeDetail.code === 'string' ? safeDetail.code : undefined;
          safeLog('error', 'codex.adapter.session_failed', {
            ...(err instanceof AgentSandboxPolicyUnsupportedError ? {
              category: err.code, role, network: agentSandbox.network, allowLocalBinding: agentSandbox.allowLocalBinding
            } : {}),
            runId,
            step,
            adapterId,
            ...safeDetail,
            ...(err instanceof CodexSessionError ? { stage: err.stage, kind: err.kind, ...err.observation, failureReason: err.code } : {}),
            ...(err instanceof CodexSandboxRefusal ? { stage: err.stage, kind: err.kind } : {}),
            ...(err instanceof CodexAuthenticationError ? { stage: 'account', kind: 'auth_refused' } : {}),
            ...(classified !== undefined ? { failureReason: classified.failureReason } : {}),
            ...(err instanceof CodexAuthenticationError ? { failureReason: 'provider_auth_failed', authFailureCode: err.authFailureCode } : {}),
            ...(failureCode !== undefined ? { failureCode } : {}),
            ...(structuredResult !== undefined
              ? {
                  structuredResultCapture: true,
                  schemaId: structuredResult.schemaId,
                  ...(!isReviewedSpecCapture(input.structuredResultCapture) ? { resultFile: structuredResult.resultFile } : {}),
                  resultCaptureMechanism: structuredResult.mechanism
                }
              : {})
          });
          const thrown = err instanceof CodexAuthenticationError ? err : classified ?? err;
          metadataReject(thrown);
          throw thrown;
        } finally {
          metadataResolve({ outcome: 'canceled', launchMechanism: 'process_environment',
            degradedCapabilities, tokenUsage, model: profile.model });
        }
      }

      return { events: mapEvents(), metadata, getTokenUsage: () => tokenUsage, async close() { cancellation.abort(); } };
    }
  };
}
