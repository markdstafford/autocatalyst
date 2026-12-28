import { createHash } from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import { AgentSandboxPolicyUnsupportedError, CodexSessionError, NativeResumeRefused, ProviderConnectionError, ProviderProtocolError, UnsupportedProviderCapabilityError, agentSandboxRegistryHosts, hasAgentSandboxOptIn, protectedHistoryRoots, runtimeSkillsCatalogRoot } from '@autocatalyst/execution';
import type { ProjectAgentSandbox } from '@autocatalyst/api-contract';
import type { CodexSessionStage, CodexSessionFailureKind, NativeConversationProcess, NativeResumeRefusalReason } from '@autocatalyst/execution';

import { CodexUsage } from './codex-usage.js';
import { CodexAuthenticationError, type CodexAuthProbe, type CodexAuthMode } from './codex-auth.js';
import type { CodexNativeEvent, CodexSessionLaunch } from './codex-agent-adapter.js';

export const CODEX_SUPPORTED_VERSION = '0.171.0';
export const codexSandboxRuntime = (): string => `codex:${CODEX_SUPPORTED_VERSION}:${process.platform}:${process.arch}`;
type RecordValue = Record<string, unknown>;
export type CodexTimeoutActivity = {
  readonly lastActivity: 'unknown' | 'waiting_for_model' | 'running_command' | 'editing_files';
  readonly lastActivityAgeMs: number | null;
};
interface DeadlineOptions {
  readonly recoverTimeout?: boolean;
  readonly onSessionTimeout?: (activity: CodexTimeoutActivity) => void;
}
function record(value: unknown): RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as RecordValue : {};
}
function failure(): ProviderConnectionError {
  return new ProviderConnectionError('process_launch_failed', 'Codex app-server protocol or process failed. Check the supported runtime and sign-in.');
}

const supportedGroup = process.platform === 'linux' || process.platform === 'darwin';
const safeSignals = new Set(['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP', 'SIGPIPE', 'SIGABRT', 'SIGSEGV']);
const safeTurnStatuses = new Set(['completed', 'interrupted', 'failed', 'inProgress']);
// CLI 0.171.0 app-server generate-ts --experimental: v2/CodexErrorInfo.ts.
// These are exact unit variants, not strings matched against provider messages.
const permanentTurnErrors = new Set([
  'contextWindowExceeded', 'sessionBudgetExceeded', 'usageLimitExceeded', 'modelNotFound',
  'inferenceHookDenied', 'cyberPolicy', 'bioPolicy', 'misalignmentPolicyViolation', 'tooManyDenials',
  'unauthorized', 'badRequest', 'threadRollbackFailed', 'sandboxError'
]);

function signalWriter(child: ChildProcess, grouped: boolean, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    if (grouped) process.kill(-child.pid, signal);
    else if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  } catch { /* Sending a signal is not evidence of shutdown. */ }
}

function writerGroupGone(child: ChildProcess, grouped: boolean): boolean {
  if (!grouped || child.pid === undefined) return true;
  try { process.kill(-child.pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

async function drainWriter(child: ChildProcess, grouped: boolean, closed: () => boolean): Promise<boolean> {
  const end = performance.now() + 2_000;
  const escalate = end - 1_500;
  let killed = false;
  while (!closed() || !writerGroupGone(child, grouped)) {
    if (performance.now() >= end) return false;
    if (!killed && performance.now() >= escalate) {
      killed = true;
      signalWriter(child, grouped, 'SIGKILL');
    }
    await delay(20);
  }
  return true;
}

function exitObservation(code: number | null, signal: NodeJS.Signals | null) {
  return {
    ...(typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 255 ? { exitCode: code } : {}),
    ...(signal ? { signal: safeSignals.has(signal) ? signal : 'unknown' } : {})
  };
}

// A broken version probe is a startup failure, not evidence of a mismatch.
// It has its own existing 5s budget and, like a fresh app-server, must drain
// before an unexplained failure can authorize a relaunch.
async function probeVersion(binary: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new CodexSessionError('process_launch_failed', 'launch', 'canceled');
  const child = (() => {
    try { return spawn(binary, ['--version'], { env, detached: supportedGroup, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { throw new CodexSessionError('process_launch_failed', 'launch', 'configuration_refused'); }
  })();
  let closed = false;
  let bytes = 0;
  const output: Buffer[] = [];
  let spawnCode: string | undefined;
  let probeFailed = false;
  let observation: ReturnType<typeof exitObservation> = {};
  let settled!: () => void;
  const done = new Promise<void>(resolve => { settled = resolve; });
  const stop = () => { probeFailed = true; settled(); };
  child.on('error', (error: NodeJS.ErrnoException) => { spawnCode = error.code; stop(); });
  child.on('close', (code, killedBy) => {
    closed = true;
    observation = exitObservation(code, killedBy);
    settled();
  });
  child.stdout?.on('error', stop);
  child.stdout?.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > 4096) stop();
    else output.push(chunk);
  });
  const timer = setTimeout(stop, 5_000);
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  try {
    await done;
    if (!closed || !writerGroupGone(child, supportedGroup)) {
      probeFailed = true;
      signalWriter(child, supportedGroup, 'SIGTERM');
    }
    if (!await drainWriter(child, supportedGroup, () => closed)) {
      child.stdout?.destroy();
      throw new CodexSessionError('runner_close_failed', 'launch', 'stop_unproved', observation);
    }
    if (signal?.aborted) throw new CodexSessionError('process_launch_failed', 'launch', 'canceled', observation);
    if (spawnCode === 'ENOENT' || spawnCode === 'EACCES') {
      throw new CodexSessionError('process_launch_failed', 'launch', 'runtime_missing', observation);
    }
    if (probeFailed || observation.exitCode !== 0) {
      throw new CodexSessionError('codex_session_lost', 'launch', 'spawn_failed', observation);
    }
    return Buffer.concat(output).toString('utf8').trim();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

function interruption(error: unknown, stage: CodexSessionStage): Error {
  if (error instanceof Error && error.name === 'AbortError') {
    return new CodexSessionError('process_launch_failed', stage, 'canceled');
  }
  return error instanceof Error ? error : failure();
}

export class CodexSandboxRefusal extends AgentSandboxPolicyUnsupportedError {
  readonly kind = 'sandbox_refused';
  constructor(policy: ProjectAgentSandbox, readonly stage: CodexSessionStage) { super('Codex', policy); }
}

/** Keep account authentication owned by Codex; never forward API credentials. */
export function codexProcessEnvironment(overrides: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'SYSTEMROOT']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (/^(?:OPENAI_|ANTHROPIC_|CODEX_.*(?:TOKEN|KEY)|ACCESS_TOKEN$)/.test(key)) continue;
    env[key] = value;
  }
  return env;
}

/** Version and JSON-RPC boundary used by auth, production turns and no-inference probes. */
export async function openCodexAppServer(options: DeadlineOptions & {
  binary: string; cwd?: string; env?: Readonly<Record<string, string>>;
  timeoutMs?: number; signal?: AbortSignal; experimentalApi?: boolean;
  supervisedProcess?: NativeConversationProcess;
  lossRecovery?: boolean;
  startupTimeoutMs?: number;
}): Promise<CodexAppServerClient> {
  const env = codexProcessEnvironment(options.env);
  const launchFailure = (kind: CodexSessionFailureKind, retry = false) =>
    new CodexSessionError(retry && options.lossRecovery ? 'codex_session_lost' : 'process_launch_failed', 'launch', kind);
  // The production supervisor verifies the pinned executable before granting the writer.
  if (!options.supervisedProcess) {
    const version = options.lossRecovery ? await probeVersion(options.binary, env, options.signal) :
      (await promisify(execFile)(options.binary, ['--version'], {
        env, timeout: 5_000, maxBuffer: 4096, signal: options.signal, killSignal: 'SIGKILL'
      }).catch(error => {
        if (options.signal?.aborted) throw new CodexSessionError('process_launch_failed', 'launch', 'canceled');
        if (error?.code === 'ENOENT' || error?.code === 'EACCES') throw launchFailure('runtime_missing');
        throw launchFailure('spawn_failed', true);
      })).stdout.trim();
    if (/^codex-cli \d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(version) &&
        version !== `codex-cli ${CODEX_SUPPORTED_VERSION}`) throw launchFailure('unsupported_version');
    if (version !== `codex-cli ${CODEX_SUPPORTED_VERSION}`) throw launchFailure('invalid_protocol', true);
  }
  if (options.signal?.aborted) throw new CodexSessionError('process_launch_failed', 'launch', 'canceled');
  const started = performance.now();
  let client: CodexAppServerClient;
  try {
    client = new CodexAppServerClient(options.binary, env, options.cwd, options.supervisedProcess, options.lossRecovery);
  } catch {
    // A supervisor may have granted the writer before its spawn bridge threw.
    throw options.supervisedProcess ? new CodexSessionError('runner_close_failed', 'launch', 'stop_unproved')
      : launchFailure('spawn_failed', true);
  }
  try {
    client.watch(options.timeoutMs ?? 30_000, options.signal,
      options.lossRecovery ? options.startupTimeoutMs ?? 30_000 : undefined, options, started);
    client.stage = 'initialize';
    await client.rpc('initialize', {
      clientInfo: { name: 'autocatalyst', title: 'Autocatalyst', version: '0.1.0' },
      ...(options.experimentalApi ? { capabilities: { experimentalApi: true } } : {})
    });
    client.notify('initialized', {});
    return client;
  } catch (error) {
    throw await client.settleFailure(error);
  }
}

export class CodexAppServerClient {
  readonly #child;
  readonly #group: boolean;
  readonly #supervised: boolean;
  readonly #lossRecovery: boolean;
  #recoverTimeout = false;
  #exitObserved = false;
  #closeObserved = false;
  #exit: { exitCode?: number; signal?: string } = {};
  #drain: Promise<boolean> | undefined;
  #stopStartup: (() => void) | undefined;
  #checkTime: (() => void) | undefined;
  stage: CodexSessionStage = 'launch';
  readonly #pending = new Map<number, { resolve(value: RecordValue): void; reject(error: Error): void; resumeId?: string;
    turnStart?: { threadId: string; firstNotification: number } }>();
  readonly #notifications: { packet: RecordValue; at: number }[] = [];
  #activity: { kind: CodexTimeoutActivity['lastActivity']; at: number } | undefined;
  #activityTurn: { threadId: string; turnId: string } | undefined;
  readonly #activityItems = new Set<string>();
  #wake: (() => void) | undefined;
  #id = 0;
  #error: Error | undefined;
  #stopWatching: (() => void) | undefined;
  #closed = false;
  #unavailable: NativeResumeRefusalReason | undefined;
  get unavailable(): NativeResumeRefusalReason | undefined {
    return this.#closed ? this.#unavailable ?? 'transport_closed' : undefined;
  }
  constructor(binary: string, env: NodeJS.ProcessEnv, cwd: string | undefined,
    supervisor?: NativeConversationProcess, lossRecovery = false) {
    const args = [
      'app-server', '--listen', 'stdio://',
      '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"',
      '--disable', 'plugins', '--disable', 'apps', '--disable', 'hooks',
      '--disable', 'multi_agent', '--disable', 'skill_mcp_dependency_install',
      '--enable', 'skip_host_skill_discovery', '-c', 'web_search="disabled"'
    ];
    const options = { env, ...(cwd !== undefined ? { cwd } : {}) };
    this.#group = !supervisor && supportedGroup;
    this.#supervised = Boolean(supervisor);
    this.#lossRecovery = lossRecovery;
    this.#child = supervisor ? supervisor.spawn({ command: supervisor.executable, args, ...options })
      : spawn(binary, args, { ...options, detached: this.#group, stdio: ['pipe', 'pipe', 'ignore'] });
    this.#child.stderr?.resume();
    this.#child.stdin.on('error', () => {
      if (this.#child.pid !== undefined) this.#transportFailed('transport_error');
    });
    this.#child.on('error', (error: NodeJS.ErrnoException) => {
      const kind = this.#child.pid === undefined
        ? error.code === 'ENOENT' || error.code === 'EACCES' ? 'runtime_missing' : 'spawn_failed'
        : 'transport_error';
      this.#fail(this.error(kind, kind !== 'runtime_missing', kind === 'spawn_failed' || kind === 'runtime_missing' ? 'launch' : this.stage));
    });
    this.#child.on('exit', (code, signal) => {
      this.#exitObserved = true;
      this.#exit = exitObservation(code, signal);
    });
    this.#child.on('close', () => {
      this.#closeObserved = true;
      this.#transportFailed('transport_closed');
    });
    const lines = createInterface({ input: this.#child.stdout });
    lines.on('error', () => this.#transportFailed('transport_error'));
    lines.on('close', () => this.#transportFailed('transport_closed'));
    lines.on('line', (line) => {
      this.#checkTime?.();
      if (line.length > 4_000_000) { this.#fail(); return; }
      try {
        const packet = record(JSON.parse(line));
        if (typeof packet['id'] === 'number' && !packet['method']) {
          const pending = this.#pending.get(packet['id']);
          this.#pending.delete(packet['id']);
          if (packet['error']) {
            // Pinned JSONRPCErrorError.data has no policy discriminator for
            // startup methods. A generic refusal cannot prove a sandbox denial.
            const rpcError = record(packet['error']);
            const missing = pending?.resumeId !== undefined && rpcError['code'] === -32600 &&
              rpcError['message'] === `no rollout found for thread id ${pending.resumeId}`;
            pending?.reject(missing ? new NativeResumeRefused('missing', false) : this.error('request_refused'));
          }
          else if (packet['result'] === null || typeof packet['result'] !== 'object' || Array.isArray(packet['result'])) {
            pending?.reject(this.error('invalid_protocol'));
          } else if (pending) {
            const result = record(packet['result']);
            const turnId = record(result['turn'])['id'];
            if (pending.turnStart && typeof turnId === 'string' && turnId && !this.#error) {
              this.#activityTurn = { threadId: pending.turnStart.threadId, turnId };
              // Some notifications precede the turn/start reply. Count only
              // the now-acknowledged turn, at each packet's arrival time.
              for (const queued of this.#notifications.slice(pending.turnStart.firstNotification)) {
                this.#observeActivity(queued.packet, queued.at);
              }
            }
            pending.resolve(result);
          }
        } else if (typeof packet['method'] === 'string') {
          // Never approve escalations, shell commands, edits, or dynamic tools.
          if (packet['id'] !== undefined) {
            this.#child.stdin.write(JSON.stringify({ id: packet['id'], error: { code: -32601, message: 'Interactive requests are disabled.' } }) + '\n');
            this.#fail();
          } else {
            if (this.#notifications.length >= 4096) { this.#fail(); return; }
            const at = performance.now();
            this.#observeActivity(packet, at);
            this.#notifications.push({ packet, at }); this.#wake?.();
          }
        }
      } catch { this.#fail(); }
    });
  }
  #observeActivity(packet: RecordValue, at: number): void {
    const method = packet['method'];
    if (this.#error || !this.#activityTurn || (method !== 'item/started' && method !== 'item/completed')) return;
    const params = record(packet['params']);
    if (params['threadId'] !== this.#activityTurn.threadId || params['turnId'] !== this.#activityTurn.turnId) return;
    const { type, id } = record(params['item']);
    if (typeof id !== 'string' || !id || (type !== 'commandExecution' && type !== 'fileChange' &&
        type !== 'agentMessage' && type !== 'reasoning')) return;
    const key = JSON.stringify([method, id]);
    if (this.#activityItems.has(key)) return;
    this.#activityItems.add(key);
    this.#activity = { at, kind: method === 'item/completed' ? 'waiting_for_model'
      : type === 'commandExecution' ? 'running_command' : type === 'fileChange' ? 'editing_files' : 'waiting_for_model' };
  }
  watch(timeoutMs: number, signal?: AbortSignal, startupTimeoutMs?: number, options: DeadlineOptions = {}, started = performance.now()): void {
    this.unwatch();
    this.#recoverTimeout = options.recoverTimeout === true;
    this.#activity = this.#activityTurn = undefined;
    this.#activityItems.clear();
    const remaining = (budget: number) => Math.max(0, budget - (performance.now() - started));
    const abort = () => this.#fail(this.#lossRecovery
      ? this.error('canceled', false) : new DOMException('Codex session was cancelled.', 'AbortError'));
    const timeout = (now: number) => {
      if (this.#error || this.#closed) return;
      const activity: CodexTimeoutActivity = {
        lastActivity: this.#activity?.kind ?? 'unknown',
        lastActivityAgeMs: this.#activity ? Math.max(0, now - this.#activity.at) : null
      };
      this.#fail(this.#lossRecovery || this.#recoverTimeout
        ? new CodexSessionError('timeout', this.stage, 'session_timeout')
        : new ProviderConnectionError('timeout', 'Codex app-server timed out.'), 'pre_submit_timeout');
      try { options.onSessionTimeout?.(activity); } catch { /* Observability cannot affect settlement. */ }
    };
    this.#checkTime = () => {
      const now = performance.now();
      const elapsed = now - started;
      if (signal?.aborted) abort();
      else if (elapsed >= timeoutMs) timeout(now);
      else if (startupTimeoutMs !== undefined && elapsed >= startupTimeoutMs) this.#fail(this.error('startup_no_reply'));
    };
    // Timers enforce the deadline even while there is no RPC or notification.
    // The monotonic check also makes cancellation and the full deadline win ties.
    const full = setTimeout(() => {
      if (signal?.aborted) abort();
      else timeout(performance.now());
    }, remaining(timeoutMs));
    if (startupTimeoutMs !== undefined && startupTimeoutMs < timeoutMs) {
      const startup = setTimeout(() => {
        if (signal?.aborted || performance.now() - started >= timeoutMs) this.#checkTime?.();
        else this.#fail(this.error('startup_no_reply'));
      }, remaining(startupTimeoutMs));
      this.#stopStartup = () => { clearTimeout(startup); startupTimeoutMs = undefined; };
    }
    this.#stopWatching = () => {
      clearTimeout(full);
      signal?.removeEventListener('abort', abort);
    };
    signal?.addEventListener('abort', abort, { once: true });
    this.#checkTime();
  }
  assertAvailable(): void {
    this.#checkTime?.();
    if (this.#error) throw this.#error;
    if (this.#closed) throw this.error('transport_closed');
  }
  acknowledgeTurn(): void {
    this.#checkTime?.();
    if (this.#error && (!(this.#error instanceof CodexSessionError) ||
        !['transport_closed', 'transport_error'].includes(this.#error.kind))) throw this.#error;
    this.#stopStartup?.();
    this.#stopStartup = undefined;
    this.stage = 'active_turn';
  }
  unwatch(): void {
    this.#stopWatching?.();
    this.#stopStartup?.();
    this.#stopWatching = this.#stopStartup = this.#checkTime = undefined;
  }
  error(kind: CodexSessionFailureKind, retry = true, stage = this.stage): CodexSessionError {
    return new CodexSessionError(this.#lossRecovery && retry ? 'codex_session_lost' : 'process_launch_failed', stage, kind, this.#exit);
  }
  #transportFailed(kind: 'transport_error' | 'transport_closed'): void {
    this.#checkTime?.();
    this.#fail(this.error(kind), kind);
  }
  #fail(error: Error = this.error('invalid_protocol'), reason: NativeResumeRefusalReason = 'transport_error'): void {
    if (!this.#error) this.#unavailable = reason;
    this.#error ??= error;
    for (const pending of this.#pending.values()) pending.reject(this.#error);
    this.#pending.clear(); this.#wake?.();
    this.close();
  }
  notify(method: string, params: RecordValue): void {
    this.assertAvailable();
    this.#child.stdin.write(JSON.stringify({ method, params }) + '\n');
  }
  rpc(method: string, params: RecordValue): Promise<RecordValue> {
    try { this.assertAvailable(); } catch (error) { return Promise.reject(error); }
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const wire = JSON.stringify({ id, method, params }) + '\n';
      this.#pending.set(id, { resolve, reject,
        ...(method === 'thread/resume' && typeof params['threadId'] === 'string' ? { resumeId: params['threadId'] } : {}),
        ...(method === 'turn/start' && typeof params['threadId'] === 'string'
          ? { turnStart: { threadId: params['threadId'], firstNotification: this.#notifications.length } } : {})
      });
      if (method === 'turn/start') this.#activity = { kind: 'waiting_for_model', at: performance.now() };
      this.#child.stdin.write(wire);
    });
  }
  assertTurnDeadline(): void {
    this.#checkTime?.();
    if ((this.#error instanceof ProviderConnectionError && this.#error.code === 'timeout') ||
        (this.#error instanceof CodexSessionError && this.#error.kind === 'canceled') ||
        this.#error?.name === 'AbortError') throw this.#error;
  }
  async next(): Promise<RecordValue> {
    for (;;) {
      this.assertTurnDeadline();
      const next = this.#notifications.shift();
      this.#wake = undefined;
      if (next) return next.packet;
      if (this.#error) throw this.#error;
      await new Promise<void>((resolve) => { this.#wake = resolve; });
    }
  }
  drainNotifications(): RecordValue[] {
    return this.#notifications.splice(0).map(({ packet }) => packet);
  }
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.unwatch();
    signalWriter(this.#child, this.#group, 'SIGTERM');
    // Resource disposal also stops idle retained clients and bounds escalation.
    void this.drain();
  }
  drain(): Promise<boolean> {
    return this.#drain ??= drainWriter(this.#child, this.#group,
      () => this.#closeObserved && (this.#exitObserved || this.#child.pid === undefined)).then(stopped => {
      if (!stopped) {
        this.#child.stdin.destroy();
        this.#child.stdout.destroy();
        this.#child.stderr?.destroy();
      }
      return stopped;
    });
  }
  async settleFailure(error: unknown): Promise<Error> {
    const deadline = this.#error instanceof CodexSessionError && this.#error.kind === 'session_timeout';
    const observed = interruption(deadline ? this.#error : error, this.stage);
    this.close();
    if (!this.#lossRecovery && !(deadline && this.#recoverTimeout)) return observed;
    // A supervised deadline still requires the host's writer release receipt.
    // Local bridge exit cannot prove release of the supervised descendant group.
    if (deadline && this.#recoverTimeout && this.#supervised) return observed;
    const drained = await this.drain();
    // Codex runs each command in its own process group and stops them only when it exits by
    // itself. After a forced kill, a command can still be writing to the workspace.
    const forced = deadline && this.#recoverTimeout && this.#exit.signal === 'SIGKILL';
    if (!drained || forced || (deadline && !this.#group && !this.#supervised && this.#child.pid !== undefined)) {
      return new CodexSessionError('runner_close_failed', this.stage, 'stop_unproved', this.#exit, deadline);
    }
    return observed instanceof CodexSessionError
      ? new CodexSessionError(observed.code, observed.stage, observed.kind, { ...this.#exit, ...observed.observation }, observed.sessionTimedOut)
      : observed;
  }
}

async function checkAccount(client: CodexAppServerClient, authMode: CodexAuthMode = 'enterprise_sign_in',
  verifyBinding?: (account: unknown) => Promise<boolean>, identify?: (account: RecordValue) => void): Promise<RecordValue> {
  const response = await client.rpc('account/read', { refreshToken: true });
  if (!Object.hasOwn(response, 'account')) throw client.error('invalid_protocol');
  const account = record(response['account']);
  if (!account['type']) throw new CodexAuthenticationError('missing_sign_in', 'codex', authMode);
  if (account['type'] !== 'chatgpt') throw new CodexAuthenticationError('account_mismatch', 'codex', authMode);
  if (verifyBinding && !await verifyBinding(account)) throw new CodexAuthenticationError('account_mismatch', 'codex', authMode);
  const allowedPlans = authMode === 'business_sign_in' ? ['team', 'business', 'self_serve_business_prolite'] : ['enterprise', 'enterprise_cbp_usage_based'];
  if (!allowedPlans.includes(String(account['planType']))) {
    throw new CodexAuthenticationError('disallowed_plan', 'codex', authMode);
  }
  // Custom upstreams would bypass the explicitly selected enterprise route.
  const rawConfig = (await client.rpc('config/read', { includeLayers: false }))['config'];
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) throw client.error('invalid_protocol');
  const config = record(rawConfig);
  if (Object.keys(record(record(config['model_providers'])['openai'])).length > 0) throw client.error('configuration_refused', false);
  const isolation: RecordValue = {};
  for (const name of Object.keys(record(config['mcp_servers']))) {
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw client.error('configuration_refused', false);
    isolation[`mcp_servers.${name}.enabled`] = false;
  }
  identify?.(account);
  return isolation;
}

function codexAccountFingerprint(account: RecordValue): string | undefined {
  const email = account['email'];
  if (typeof email !== 'string' || !email) return undefined;
  return createHash('sha256').update(JSON.stringify([email, account['planType']])).digest('hex');
}

export function codexAuthProbe(binary: string, authMode: CodexAuthMode = 'enterprise_sign_in'): CodexAuthProbe {
  return async (input) => {
    const client = await openCodexAppServer({ binary, env: input.env,
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.onSessionTimeout ? { onSessionTimeout: input.onSessionTimeout } : {}) });
    try {
      let accountFingerprint: string | undefined;
      await checkAccount(client, authMode, undefined, account => { accountFingerprint = codexAccountFingerprint(account); });
      return {
        status: 'authenticated', accountType: authMode === 'business_sign_in' ? 'business' : 'enterprise',
        ...(accountFingerprint ? { accountFingerprint } : {})
      };
    }
    catch (error) {
      if (error instanceof CodexAuthenticationError) return { status: 'unauthenticated', code: error.authFailureCode };
      throw error;
    } finally { client.close(); }
  };
}

export function codexSandboxPolicy(sandbox: 'read-only' | 'workspace-write', roots: readonly string[]): RecordValue {
  return sandbox === 'read-only'
    ? { type: 'readOnly', networkAccess: false }
    : { type: 'workspaceWrite', writableRoots: [...roots], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true };
}

/** Candidate config for Codex 0.171.0; release qualification is separate from config acceptance. */
function candidateCodexNetwork(policy: Readonly<ProjectAgentSandbox>): RecordValue {
  return {
    enabled: true,
    allow_local_binding: policy.allowLocalBinding,
    allow_upstream_proxy: false,
    dangerously_allow_non_loopback_proxy: false,
    // The pinned parser rejects a bare wildcard deny. Use an exact loopback
    // allowlist, not an empty table whose default could be unrestricted.
    domains: policy.network === 'off' ? { '127.0.0.1': 'allow' } : policy.network === 'full' ? { '*': 'allow' } :
      Object.fromEntries(agentSandboxRegistryHosts.map(host => [host, 'allow']))
  };
}

function codexSandboxOverride(config: RecordValue): boolean {
  return Object.keys(config).some(key =>
    /^(?:permissions|default_permissions|profiles?|sandbox(?:[_.]|$)|network(?:[_.]|$))/u.test(key)
  );
}

async function assertNoCodexSandboxOverrides(client: CodexAppServerClient, cwd: string, refusal: Error): Promise<void> {
  const [{ requirements }, { layers }] = await Promise.all([
    client.rpc('configRequirements/read', {}),
    client.rpc('config/read', { includeLayers: true, cwd })
  ]);
  // Even a clean app-server reports the runner's own forced ChatGPT login
  // requirement and an empty system layer. No additional admin policy qualifies.
  const onlyRunnerRequirements = requirements === null || (requirements !== undefined &&
    typeof requirements === 'object' && !Array.isArray(requirements) &&
    Object.entries(requirements).every(([key, value]) => value === null ||
      (key === 'allowedLoginMethods' && Array.isArray(value) && value.length === 1 && value[0] === 'chatgpt')));
  if (!onlyRunnerRequirements || !Array.isArray(layers) || layers.some(layer => {
    const entry = record(layer);
    const name = record(entry['name'])['type'];
    const rawConfig = entry['config'];
    if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) return true;
    const config = record(rawConfig);
    if (name === 'system') return Object.keys(config).length > 0;
    // Managed or unknown sources cannot qualify by an echoed profile name.
    if (!['packagedDefaults', 'user', 'project', 'sessionFlags'].includes(String(name))) return true;
    return codexSandboxOverride(config);
  })) throw refusal;
}

class CodexLiveThread {
  baseline: ReturnType<CodexUsage['baseline']> | undefined;
  constructor(readonly client: CodexAppServerClient, readonly fingerprint: string, readonly thread: RecordValue,
    readonly accountFingerprint: string | undefined) {}
  close(): void { this.client.close(); }
}

export function codexSessionLaunch(binary: string, observeProbeCommand?: (item: RecordValue) => void): CodexSessionLaunch {
  return async function* (options): AsyncIterable<CodexNativeEvent> {
    if (options.allowedTools !== undefined && !options.allowedTools.includes('shell')) {
      throw new UnsupportedProviderCapabilityError('tool_policy_unsupported', 'Codex requires a tool policy permitting its native shell.');
    }
    const retention = options.conversation?.mode === 'retained' ? options.conversation : undefined;
    const memory = options.conversation?.mode === 'in_memory' ? options.conversation : undefined;
    const previous = memory?.resource instanceof CodexLiveThread ? memory.resource : undefined;
    if (memory && !await memory.verifyLaunch()) {
      const refused = new NativeResumeRefused('workspace_unverified', false);
      throw previous && options.lossRecovery ? await previous.client.settleFailure(refused) : refused;
    }
    if (memory?.resource && !previous) throw new NativeResumeRefused('launch_changed', false);
    if (previous?.client.unavailable) {
      const refused = new NativeResumeRefused(previous.client.unavailable, false);
      throw options.lossRecovery ? await previous.client.settleFailure(refused) : refused;
    }
    const workspaceRoots = options.workspaceRoots ?? [];
    const workspaces = options.cwd ? [...new Set([options.cwd, ...workspaceRoots])] : workspaceRoots;
    const requestedProtection = options.conversation?.protectedHistoryRoots;
    const historyRoots = protectedHistoryRoots(requestedProtection, workspaces);
    if ((requestedProtection && !historyRoots) || (retention && (!historyRoots || !retention.verifyAccount ||
        !await retention.verifyLaunch()))) throw new CodexSessionError('process_launch_failed', 'launch', 'configuration_refused');
    const policy = options.agentSandbox?.policy;
    const candidate = policy && hasAgentSandboxOptIn(policy) ? policy : undefined;
    const sandboxFailure = candidate ? new CodexSandboxRefusal(candidate, 'launch') : undefined;
    const sandboxRefusal = (stage: CodexSessionStage) => candidate ? new CodexSandboxRefusal(candidate, stage)
      : new CodexSessionError('process_launch_failed', stage, 'sandbox_refused');
    if (sandboxFailure && (options.sandbox !== 'workspace-write' || !options.cwd || codexSandboxOverride(options.config ?? {}) ||
        (options.agentSandbox?.verifiedRuntime && options.agentSandbox.verifiedRuntime !== codexSandboxRuntime()))) {
      throw sandboxFailure;
    }
    const permissionId = 'autocatalyst-retained';
    const permissionBase = options.sandbox === 'read-only' ? ':read-only' : ':workspace';
    const protectedProfile = historyRoots || candidate ? {
      default_permissions: permissionId,
      permissions: { [permissionId]: {
        extends: permissionBase,
        network: candidate ? candidateCodexNetwork(candidate) : { enabled: false },
        filesystem: {
          ':tmpdir': 'read', ':slash_tmp': 'read',
          ...Object.fromEntries(workspaces.map(root => [root, options.sandbox === 'read-only' ? 'read' : 'write'])),
          ...Object.fromEntries((historyRoots ?? []).map(root => [root, 'deny']))
        }
      } }
    } : undefined;
    const client = previous?.client ?? await openCodexAppServer({ binary, ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(protectedProfile ? { experimentalApi: true } : {}),
      ...(retention?.supervisedProcess ? { supervisedProcess: retention.supervisedProcess } : {}),
      env: { ...options.env, ...retention?.scopeEnvironment }, timeoutMs: options.timeoutMs ?? 600_000,
      ...(options.lossRecovery ? { lossRecovery: true } : {}),
      ...(options.recoverTimeout ? { recoverTimeout: true } : {}),
      ...(options.onSessionTimeout ? { onSessionTimeout: options.onSessionTimeout } : {}),
      ...(options.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: options.startupTimeoutMs }),
      ...(options.signal !== undefined ? { signal: options.signal } : {}) });
    let accounting: CodexUsage | undefined;
    let liveThread: CodexLiveThread | undefined;
    let submitted = false;
    try {
      client.stage = 'account';
      if (previous) client.watch(options.timeoutMs ?? 600_000, options.signal,
        options.lossRecovery ? options.startupTimeoutMs ?? 30_000 : undefined, options);
      let accountFingerprint: string | undefined;
      const isolation = await checkAccount(client, options.auth.mode, retention?.verifyAccount, account => {
        accountFingerprint = codexAccountFingerprint(account);
      });
      client.stage = 'thread';
      if (candidate) await assertNoCodexSandboxOverrides(client, options.cwd!, sandboxRefusal('thread'));
      const expectedAccount = options.auth.accountFingerprint ?? previous?.accountFingerprint;
      if (memory && (previous || options.auth.accountFingerprint !== undefined) &&
          (!accountFingerprint || expectedAccount !== accountFingerprint)) {
        throw options.lossRecovery ? new CodexAuthenticationError('account_mismatch', 'codex', options.auth.mode)
          : new NativeResumeRefused('account_changed', false);
      }
      try {
        for (const skill of options.skills ?? []) {
          const actual = await realpath(skill.hostPath);
          const root = await realpath(runtimeSkillsCatalogRoot);
          if (!actual.startsWith(root + path.sep)) throw new Error();
          await readFile(path.join(actual, 'SKILL.md'), 'utf8');
        }
      } catch { throw client.error('configuration_refused', false); }
      const request = {
        cwd: options.cwd, model: options.model, modelProvider: 'openai',
        approvalPolicy: 'never',
        ...(protectedProfile ? { permissions: permissionId, workspaceRoots: workspaces } : { sandbox: options.sandbox }),
        baseInstructions: options.instructions,
        config: { ...options.config, ...isolation, ...(protectedProfile ?? {
          'sandbox_workspace_write.writable_roots': workspaceRoots,
          'sandbox_workspace_write.network_access': false, 'sandbox_workspace_write.exclude_slash_tmp': true,
          'sandbox_workspace_write.exclude_tmpdir_env_var': true
        }) }
      };
      const resumeId = retention?.resumeId;
      // App Server can return the same MCP configuration in a different key order.
      const fingerprint = memory ? createHash('sha256').update(JSON.stringify([
        request, codexProcessEnvironment(options.env), binary, options.auth.mode, accountFingerprint
      ], (_key, value: unknown) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left === right ? 0 : 1));
      })).digest('hex') : '';
      if (previous && previous.fingerprint !== fingerprint) throw new NativeResumeRefused('launch_changed', false);
      const response = previous?.thread ?? (resumeId ? await client.rpc('thread/resume', {
        ...request, threadId: resumeId, excludeTurns: true
      }) : await client.rpc('thread/start', { ...request, allowProviderModelFallback: false, ephemeral: !retention }));
      const thread = record(response['thread']);
      if (typeof thread['id'] !== 'string' || !thread['id'] || response['modelProvider'] !== 'openai' || response['model'] !== options.model) throw client.error('invalid_protocol');
      const sandbox = record(response['sandbox']);
      const expected = options.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite';
      if (sandbox['type'] !== expected) throw sandboxRefusal('thread');
      if (protectedProfile) {
        const permission = record(response['activePermissionProfile']);
        const writable = sandbox['writableRoots'];
        const wrongWorkspacePolicy = expected === 'workspaceWrite' && (
          sandbox['excludeSlashTmp'] !== true || sandbox['excludeTmpdirEnvVar'] !== true ||
          !Array.isArray(writable) || writable.some(root => !workspaces.includes(root)) ||
          workspaces.some(root => root !== options.cwd && !writable.includes(root))
        );
        if (!options.cwd || response['cwd'] !== options.cwd || response['approvalPolicy'] !== 'never' ||
            permission['id'] !== permissionId || permission['extends'] !== permissionBase ||
            sandbox['networkAccess'] !== Boolean(candidate) || wrongWorkspacePolicy ||
            (resumeId && thread['id'] !== resumeId)) throw sandboxRefusal('thread');
      }
      accounting = new CodexUsage(thread['id'], { provider: 'openai', model: options.model }, Boolean(resumeId || previous), previous?.baseline);
      if (memory && !await memory.verifyLaunch()) throw new NativeResumeRefused('workspace_unverified', false);
      options.signal?.throwIfAborted();
      if (memory && client.unavailable) throw new NativeResumeRefused(client.unavailable, false);
      if (previous) client.drainNotifications();
      memory?.submitting?.();
      if (options.conversation?.mode === 'fresh_only') options.conversation.submitting?.();
      client.stage = 'submit';
      submitted = true;
      const turnResponse = await client.rpc('turn/start', {
        threadId: thread['id'],
        ...(protectedProfile ? { permissions: permissionId } : { sandboxPolicy: codexSandboxPolicy(options.sandbox, workspaceRoots) }),
        input: [
          { type: 'text', text: options.prompt, text_elements: [] },
          ...(options.skills ?? []).map(skill => ({ type: 'skill', name: skill.ref, path: path.join(skill.hostPath, 'SKILL.md') }))
        ]
      });
      const turn = record(turnResponse['turn']);
      const turnId = turn['id'];
      if (typeof turnId !== 'string' || !turnId) throw client.error('invalid_protocol');
      accounting.ownTurn(turnId);
      client.acknowledgeTurn();
      yield { type: 'skills_delivered', refs: (options.skills ?? []).map(skill => skill.ref) };
      let finalText: string | undefined;
      const seen = new Set<string>();
      while (true) {
        const packet = await client.next(); const params = record(packet['params']);
        accounting.observe(packet['method'], params);
        if (params['threadId'] !== thread['id']) continue;
        const packetTurn = packet['method'] === 'turn/completed' ? record(params['turn'])['id'] : params['turnId'];
        if (packetTurn !== turnId) continue;
        if (packet['method'] === 'item/completed' || packet['method'] === 'item/started') {
          const item = record(params['item']);
          if (typeof item['id'] === 'string') {
            const key = JSON.stringify([packet['method'], item['id']]);
            if (seen.has(key)) continue;
            seen.add(key);
          } else if (resumeId) continue;
          if (packet['method'] === 'item/completed' && item['type'] === 'agentMessage' && typeof item['text'] === 'string') {
            finalText = item['text']; yield { type: 'agent_message', content: finalText };
          } else if (['commandExecution', 'fileChange', 'mcpToolCall'].includes(String(item['type']))) {
            if (packet['method'] === 'item/completed' && item['type'] === 'commandExecution') observeProbeCommand?.(item);
            yield { type: 'tool_call', tool: { name: String(item['type']) }, completed: packet['method'] === 'item/completed' };
          }
        } else if (packet['method'] === 'turn/completed') {
          client.assertTurnDeadline();
          options.signal?.throwIfAborted();
          const ownedTurn = record(params['turn']);
          const status = ownedTurn['status'];
          if (status !== 'completed') {
            const errorInfo = record(ownedTurn['error'])['codexErrorInfo'];
            const permanent = typeof errorInfo === 'string' && permanentTurnErrors.has(errorInfo);
            throw new CodexSessionError(options.lossRecovery
              ? permanent ? 'non_transient_provider_failure' : 'codex_session_lost'
              : 'process_launch_failed', 'active_turn',
              permanent ? 'permanent_turn_error' : status === 'failed' || status === 'interrupted' ? 'turn_failed' : 'invalid_protocol',
              { turnStatus: typeof status === 'string' && safeTurnStatuses.has(status) ? status : 'unknown' });
          }
          if (finalText === undefined) throw new ProviderProtocolError('missing_structured_result', 'Codex completed without a final assistant message.');
          let structuredOutput: unknown;
          if (options.structuredResult !== undefined) {
            try { structuredOutput = JSON.parse(finalText); }
            catch { throw new ProviderProtocolError('structured_result_invalid', 'Codex final output is not JSON.'); }
          }
          client.assertTurnDeadline();
          if (options.lossRecovery && !memory) {
            client.close();
            if (!await client.drain()) throw new CodexSessionError('runner_close_failed', client.stage, 'stop_unproved');
          }
          retention?.completed(thread['id']);
          if (memory) liveThread = previous ?? new CodexLiveThread(client, fingerprint, response, accountFingerprint);
          yield { type: 'result', ...(structuredOutput !== undefined ? { structuredOutput } : {}),
            result: { directive: 'advance', output: finalText } };
          return;
        }
      }
    } catch (error) {
      let terminal = error;
      if (memory && !submitted && !(error instanceof NativeResumeRefused) && !options.signal?.aborted) {
        if (!options.lossRecovery && client.unavailable) terminal = new NativeResumeRefused(client.unavailable, false);
        else if (!options.lossRecovery && previous && error instanceof CodexAuthenticationError) terminal = new NativeResumeRefused('account_changed', false);
      }
      if (!(terminal instanceof NativeResumeRefused || terminal instanceof CodexAuthenticationError ||
          terminal instanceof AgentSandboxPolicyUnsupportedError || terminal instanceof ProviderProtocolError ||
          terminal instanceof ProviderConnectionError || (terminal instanceof Error && terminal.name === 'AbortError'))) {
        terminal = client.error('unknown');
      }
      const settled = await client.settleFailure(terminal);
      if (candidate && submitted && settled instanceof CodexSessionError && settled.code === 'codex_session_lost') {
        throw new CodexSessionError('process_launch_failed', settled.stage, settled.kind, settled.observation);
      }
      throw settled;
    } finally {
      if (!liveThread) client.close();
      else client.unwatch();
      if (accounting !== undefined) {
        for (const packet of client.drainNotifications()) accounting.observe(packet['method'], packet['params']);
        if (liveThread) liveThread.baseline = accounting.baseline();
        options.onUsage?.(accounting.evidence(), [...accounting.anomalies]);
      }
      if (liveThread) memory?.ready(liveThread);
    }
  };
}
