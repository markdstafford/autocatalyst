import { TESTING_GUIDE_SCHEMA_ID, prFinalizeResultSchema, testingGuideAuthorResultSchema } from '@autocatalyst/api-contract';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { ResolvedSkill, RunnerEvent } from '@autocatalyst/api-contract';
import type {
  AgentConnection,
  AgentConnectionTelemetryContext,
  AgentProviderSessionInput,
  ProcessLaunchConfig,
  ProcessLaunchConfigInput,
  ProviderFetchTransport,
  ResolvedAgentRunnerProfile,
  StructuredAgentResultCapture
} from '@autocatalyst/execution';
import {
  AgentSandboxPolicyUnsupportedError,
  ClassifiedProviderFailureError,
  PR_FINALIZE_SCHEMA_ID,
  ProviderProtocolError,
  UnsupportedProviderCapabilityError,
  resolveSkills,
  type ProxyUpstreamFailureRecord
} from '@autocatalyst/execution';

import {
  claudeAgentAdapterId,
  claudeProviderKind,
  createClaudeAgentAdapter,
  realSDKLaunch,
  type ClaudeNativeEvent,
  type ClaudeSessionLaunch,
  type ClaudeSessionLaunchOptions
} from './claude-agent-adapter.js';

const sdkPreflight = vi.hoisted(() => ({ query: vi.fn(), resolveSettings: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => sdkPreflight);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

vi.mock('./subscription-auth.js', async importOriginal => ({
  ...await importOriginal<typeof import('./subscription-auth.js')>(),
  claudeSubscriptionIdentity: async () => 'fixture-account'
}));

const SECRET_TOKEN = 'sk-ant-secret-12345';
const verification = vi.hoisted(() => ({ enabled: false }));
vi.mock('@autocatalyst/api-contract', async importOriginal => {
  const actual = await importOriginal<typeof import('@autocatalyst/api-contract')>();
  return {
    ...actual,
    verifiedAgentSandboxRuntime: (...args: Parameters<typeof actual.verifiedAgentSandboxRuntime>) =>
      verification.enabled ? 'fixture-runtime' : actual.verifiedAgentSandboxRuntime(...args)
  };
});

const sandboxCases = [undefined, ...(['off', 'registries', 'full'] as const).flatMap(network =>
  [false, true].map(allowLocalBinding => ({ network, allowLocalBinding })))];

describe('Claude native conversation launch options', () => {
  it('sends verified policies only for explicitly writable implementers', async () => {
    const inspected = new Error('Inspected launch');
    verification.enabled = true;
    try {
      for (const role of ['implementer', 'reviewer', 'private', undefined] as const) {
        let baseline: string | undefined;
        for (const policy of sandboxCases) {
          const { input } = makeSessionInput({ allowedTools: role === 'private' || role === 'reviewer'
            ? ['Read', 'Glob', 'Grep'] : ['bash'] });
          const { environment } = input.runInput;
          const launchClaudeSession = vi.fn((_options: ClaudeSessionLaunchOptions) => { throw inspected; });
          const adapter = createClaudeAgentAdapter({ launchClaudeSession });
          const session = await adapter.startSession({
            ...input, telemetryContext: { ...input.telemetryContext, ...(role ? { role: role === 'private' ? 'implementer' : role } : {}) },
            ...(role === 'private' ? { structuredResultCapture: {
              step: 'pr.finalize', schemaId: PR_FINALIZE_SCHEMA_ID, schema: prFinalizeResultSchema,
              resultFile: 'pr-finalize-result.json', required: true
            } } : {}),
            runInput: { ...input.runInput, environment: { ...environment, toolPolicy: {
              ...environment.toolPolicy, accessMode: 'write', ...(policy ? { agentSandbox: policy } : {})
            } } }
          });
          await expect(collect(session.events)).rejects.toBe(inspected);
          const actual = launchClaudeSession.mock.calls[0]?.[0];
          if (role === 'reviewer' || role === 'private') expect(actual?.allowedTools).toEqual(['Read', 'Glob', 'Grep']);
          if (!policy) baseline = JSON.stringify(actual);
          if (role === 'implementer' && policy && (policy.network !== 'off' || policy.allowLocalBinding)) {
            expect(actual?.agentSandbox).toEqual({ policy, verifiedRuntime: 'fixture-runtime' });
          } else {
            expect(actual).not.toHaveProperty('agentSandbox');
            expect(JSON.stringify(actual)).toBe(baseline);
          }
        }
      }
    } finally { verification.enabled = false; }
  });

  it('encodes the exact sandbox settings on fresh and retained paths, preserving default bytes and history denies', async () => {
    const domains = { off: [], registries: ['registry.npmjs.org', 'crates.io', 'index.crates.io', 'static.crates.io'], full: ['*'] };
    const history = '/fixture/history';
    for (const conversation of [
      undefined,
      { mode: 'fresh_only', verifiedNonPersistence: true, protectedHistoryRoots: [history] },
      { mode: 'retained', protectedHistoryRoots: [history],
        resumeId: 'old-session', verifyLaunch: async () => true, lookupRootSession: async () => true, completed: () => undefined }
    ] as const) {
      let baseline: string | undefined;
      for (const policy of sandboxCases) {
        const calls: Array<Record<string, unknown> | undefined> = [];
        const query = async function* ({ options }: { options?: Record<string, unknown> }) {
          calls.push(options);
          yield { type: 'system', subtype: 'init', session_id: 'old-session' };
          yield { type: 'result', subtype: 'success', session_id: 'old-session', result: 'OK' };
        };
        for await (const event of realSDKLaunch({ prompt: 'Probe', cwd: '/fixture/repo', allowedTools: ['Bash'],
          ...(conversation ? { conversation } : {}), ...(policy ? { agentSandbox: { policy, verifiedRuntime: 'fixture-runtime' } } : {})
        }, query)) void event;
        expect(calls).toHaveLength(1);
        if (!policy) baseline = JSON.stringify(calls[0]);
        if (policy && (policy.network !== 'off' || policy.allowLocalBinding)) {
          expect(calls[0]).toMatchObject({ settingSources: [], tools: ['Bash'], strictMcpConfig: true, mcpServers: {},
            settings: { sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false,
              network: { allowedDomains: domains[policy.network], allowLocalBinding: policy.allowLocalBinding },
              ...(conversation ? { filesystem: { denyRead: [history], denyWrite: [history] } } : {})
            } } });
          if (conversation) {
            expect(calls[0]).toMatchObject({ settings: { permissions: { deny: expect.arrayContaining([
              'Read(//fixture/history/**)', 'Edit(//fixture/history/**)'
            ]) } } });
          }
        } else {
          expect(JSON.stringify(calls[0])).toBe(baseline);
        }
      }
    }
  });

  it('rejects a mismatched qualified runtime before consulting SDK settings or launching tools', async () => {
    for (const conversation of [
      undefined,
      { mode: 'retained', protectedHistoryRoots: ['/fixture/history'], resumeId: 'old-session',
        verifyLaunch: async () => true, lookupRootSession: async () => true, completed: () => undefined }
    ] as const) {
      await expect(collectSdkLaunch({
        prompt: 'Runtime identity fixture', cwd: '/fixture/repo', allowedTools: ['Bash'],
        ...(conversation ? { conversation } : {}),
        agentSandbox: { policy: { network: 'off', allowLocalBinding: true }, verifiedRuntime: 'different-runtime' }
      }, undefined)).rejects.toMatchObject({ code: 'agent_sandbox_policy_unsupported' });
    }
    expect(sdkPreflight.resolveSettings).not.toHaveBeenCalled();
    expect(sdkPreflight.query).not.toHaveBeenCalled();
  });

  it.each([
    { source: 'settings.sandbox', options: { settings: { sandbox: { enabled: false } } } },
    { source: 'sandbox', options: { sandbox: { enabled: false } } },
    { source: 'settings file', options: { settings: '/fixture/external-settings.json' } }
  ])('refuses a competing $source before fresh or retained SDK queries', async ({ options }) => {
    const query = vi.fn(() => { throw new Error('Unexpected SDK query'); });
    for (const conversation of [
      undefined,
      { mode: 'fresh_only', verifiedNonPersistence: true },
      { mode: 'retained', protectedHistoryRoots: ['/fixture/history'], resumeId: 'old-session',
        verifyLaunch: async () => true, lookupRootSession: async () => true, completed: () => undefined }
    ] as const) {
      await expect(collectSdkLaunch({ prompt: 'Check options', cwd: '/fixture/repo',
        ...(conversation ? { conversation } : {}), options }, query)).rejects.toMatchObject({
        code: 'unsupported_required_capability'
      });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    { network: 'off', allowLocalBinding: true },
    { network: 'registries', allowLocalBinding: false }, { network: 'registries', allowLocalBinding: true },
    { network: 'full', allowLocalBinding: false }, { network: 'full', allowLocalBinding: true }
  ] as const)('rejects unverified opt-ins on fresh and reused paths: $network/$allowLocalBinding', agentSandbox => {
    const { input, recorder } = makeSessionInput();
    const launch = vi.fn(() => { throw new Error('Unexpected native launch'); });
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
    const { environment } = input.runInput;
    for (const nativeConversation of [
      { mode: 'fresh_only', verifiedNonPersistence: false },
      { mode: 'in_memory', verifyLaunch: async () => true, ready: () => undefined },
      { mode: 'retained', resumeId: 'old-session', verifyLaunch: async () => true, completed: () => undefined }
    ] as const) {
      expect(() => adapter.startSession({
        ...input, telemetryContext: { ...input.telemetryContext, role: 'implementer' },
        runInput: { ...input.runInput, nativeConversation, environment: {
          ...environment, toolPolicy: { ...environment.toolPolicy, accessMode: 'write', agentSandbox }
        } }
      })).toThrow(AgentSandboxPolicyUnsupportedError);
    }
    expect(recorder.createProcessLaunchConfigCalls).toEqual([]);
    expect(launch).not.toHaveBeenCalled();
  });

  async function drain(input: AgentProviderSessionInput, query: NonNullable<Parameters<typeof createClaudeAgentAdapter>[0]>['queryClaudeSdk']) {
    const adapter = createClaudeAgentAdapter(query ? { queryClaudeSdk: query } : {});
    const session = await adapter.startSession(input);
    const events: RunnerEvent[] = [];
    try {
      for await (const event of session.events) events.push(event);
      return events;
    } finally { await session.close?.(); }
  }

  it.each(['unrelated', 'unverified', 'verified'] as const)('uses the correct fresh options for %s launch', async mode => {
    const { input } = makeSessionInput();
    const calls: unknown[] = [];
    await drain({
      ...input, runInput: {
        ...input.runInput, ...(mode !== 'unrelated' ? {
          nativeConversation: { mode: 'fresh_only' as const, verifiedNonPersistence: mode === 'verified' }
        } : {})
      }
    }, async function* ({ options }) {
      calls.push(options);
      yield { type: 'result', subtype: 'success', result: 'OK' };
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty('resume');
    expect(calls[0]).not.toHaveProperty('continue');
    if (mode === 'verified') expect(calls[0]).toHaveProperty('persistSession', false);
    else expect(calls[0]).not.toHaveProperty('persistSession');
  });

  it.each([true, false])('protects history on fresh work with verified non-persistence = %s', async verifiedNonPersistence => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'claude-fresh-conversation-'));
    const { input } = makeSessionInput({ repoRoot: cwd, scratchRoot: cwd });
    const root = cwd + '-private-history';
    const query = vi.fn(async function* ({ options }: { options?: Record<string, unknown> }) {
      expect(options).toMatchObject({
        settings: {
          sandbox: { enabled: true, failIfUnavailable: true, filesystem: { denyRead: [root], denyWrite: [root] } },
          permissions: { deny: expect.arrayContaining(['Read(/' + root + '/**)', 'Edit(/' + root + '/**)']) }
        }
      });
      expect(options).not.toHaveProperty('resume');
      if (verifiedNonPersistence) expect(options).toHaveProperty('persistSession', false);
      else expect(options).not.toHaveProperty('persistSession');
      yield { type: 'result', subtype: 'success', result: 'OK' };
    });
    try {
      await drain({ ...input, runInput: { ...input.runInput, nativeConversation: {
        mode: 'fresh_only', verifiedNonPersistence, protectedHistoryRoots: [root]
      } } }, query);
      expect(query).toHaveBeenCalledTimes(1);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });

  it.each(['missing', 'wrong-root', 'resume'] as const)('handles a %s root session without replaying work', async mode => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'claude-native-conversation-'));
    try {
      const { input } = makeSessionInput({ repoRoot: cwd, scratchRoot: cwd });
      const completed = vi.fn();
      const lookupRootSession = vi.fn(async () => mode !== 'missing');
      const query = vi.fn(async function* ({ options }: { options?: Record<string, unknown> }) {
        expect(options).toMatchObject({
          persistSession: true, resume: 'root-session', cwd, settingSources: [],
          settings: {
            permissions: { deny: [
              'Read(/' + cwd + '-history)', 'Read(/' + cwd + '-history/**)',
              'Edit(/' + cwd + '-history)', 'Edit(/' + cwd + '-history/**)'
            ] },
            sandbox: {
              enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false,
              filesystem: { denyRead: [cwd + '-history'], denyWrite: [cwd + '-history'] }
            }
          }
        });
        expect(options).not.toHaveProperty('continue');
        yield { type: 'system', subtype: 'init', session_id: mode === 'wrong-root' ? 'subagent' : 'root-session' };
        yield { type: 'assistant', session_id: 'root-session', isReplay: true,
          message: { id: 'previous', content: [{ type: 'text', text: 'HISTORICAL' }] } };
        const current = { type: 'assistant', session_id: 'root-session', parent_tool_use_id: null,
          message: { id: 'current', content: [{ type: 'text', text: 'CURRENT' }] } };
        yield current;
        yield current;
        yield { type: 'result', subtype: 'success', session_id: 'root-session', result: 'OK' };
      });
      const result = drain({
        ...input, runInput: { ...input.runInput, nativeConversation: {
          mode: 'retained', resumeId: 'root-session', verifyLaunch: async () => true,
          protectedHistoryRoots: [cwd + '-history'], lookupRootSession, completed
        } }
      }, query);
      if (mode === 'missing') {
        await expect(result).rejects.toMatchObject({ name: 'NativeResumeRefused', launched: false });
        expect(query).not.toHaveBeenCalled();
      } else if (mode === 'wrong-root') {
        await expect(result).rejects.toMatchObject({ code: 'invalid_provider_event' });
        expect(completed).not.toHaveBeenCalled();
      } else {
        const events = await result;
        expect(events.filter(event => event.type === 'runner_assistant_turn')).toHaveLength(1);
        expect(JSON.stringify(events)).not.toContain('HISTORICAL');
        expect(completed).toHaveBeenCalledExactlyOnceWith('root-session');
      }
      expect(lookupRootSession).toHaveBeenCalledExactlyOnceWith('root-session', cwd);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
});

async function collectSdkLaunch(input: ClaudeSessionLaunchOptions, query: Parameters<typeof realSDKLaunch>[1]): Promise<void> {
  for await (const _event of realSDKLaunch(input, query)) {
    throw new Error('Rejected launch unexpectedly yielded an SDK message.');
  }
}

function makeProfile(overrides?: Partial<ResolvedAgentRunnerProfile>): ResolvedAgentRunnerProfile {
  return {
    mode: 'agent',
    providerKind: claudeProviderKind,
    adapterId: claudeAgentAdapterId,
    profileName: 'default',
    model: { id: 'claude-sonnet-4-7', provider: 'anthropic' },
    inferenceSettings: {},
    endpoint: {},
    connectionMechanism: 'process_environment',
    ...overrides
  };
}

interface ConnectionRecorder {
  readonly connection: AgentConnection;
  readonly createProcessLaunchConfigCalls: ProcessLaunchConfigInput[];
  fetchTransportCalls: number;
}

function makeConnection(
  profile: ResolvedAgentRunnerProfile,
  extraEnv: Record<string, string> = {}
): ConnectionRecorder {
  const createProcessLaunchConfigCalls: ProcessLaunchConfigInput[] = [];
  const recorder: ConnectionRecorder = {
    connection: undefined as unknown as AgentConnection,
    createProcessLaunchConfigCalls,
    fetchTransportCalls: 0
  };
  const launchConfig: ProcessLaunchConfig = {
    environment: {
      ...extraEnv,
      ANTHROPIC_AUTH_TOKEN: SECRET_TOKEN,
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com'
    },
    secretVariableNames: ['ANTHROPIC_AUTH_TOKEN'],
    degradedCapabilities: [],
    redacted: {
      mechanism: 'process_environment',
      // intentionally not including the secret value
      hasAuthToken: true
    }
  };
  recorder.connection = {
    profile,
    credentialResolved: true,
    createFetchTransport(): ProviderFetchTransport {
      recorder.fetchTransportCalls += 1;
      throw new Error('createFetchTransport should not be called for the Claude adapter');
    },
    createProcessLaunchConfig(input: ProcessLaunchConfigInput): ProcessLaunchConfig {
      createProcessLaunchConfigCalls.push(input);
      return launchConfig;
    }
  };
  return recorder;
}

function makeTelemetry(): AgentConnectionTelemetryContext {
  return { runId: 'run_1', step: 'implement' };
}

function makeSessionInput(args: {
  profile?: ResolvedAgentRunnerProfile;
  prompt?: string;
  allowedTools?: string[];
  requestedSkills?: string[];
  resolvedSkills?: ResolvedSkill[];
  variables?: Record<string, string>;
  secretVariableNames?: string[];
  scratchRoot?: string;
  repoRoot?: string;
  taskInputs?: Record<string, unknown>;
} = {}): { input: AgentProviderSessionInput; recorder: ConnectionRecorder } {
  const profile = args.profile ?? makeProfile();
  const recorder = makeConnection(profile);
  const variables = args.variables ?? { CUSTOM_VAR: 'value' };
  const secretVariableNames = args.secretVariableNames ?? [];
  const workspace = args.scratchRoot
    ? args.repoRoot
      ? {
          shape: 'two_roots' as const,
          repoRoot: args.repoRoot,
          scratchRoot: args.scratchRoot,
          branchName: 'work',
          provisionedBaseRef: 'origin/main',
          workspaceRoots: [args.repoRoot, args.scratchRoot]
        }
      : {
          shape: 'scratch_only' as const,
          scratchRoot: args.scratchRoot,
          workspaceRoots: [args.scratchRoot]
        }
    : { shape: 'none' as const, workspaceRoots: [] };

  const input: AgentProviderSessionInput = {
    runInput: {
      environment: {
        context: {
          run: { id: 'run_1', workKind: 'feature', currentStep: 'implement', tenant: 'tenant_1' },
          task: { prompt: args.prompt ?? 'Build the feature', inputs: args.taskInputs ?? {} },
          workspaceIntent: { shape: 'none' },
          secretBindings: [],
          toolPolicy: { allowedTools: args.allowedTools ?? ['bash'], workspaceScope: 'declared_workspace' },
          skills: { requested: args.requestedSkills ?? ['stub_runner'], resolved: args.resolvedSkills ?? [] },
          capabilityRequirements: {
            shell: { kind: 'bash', required: false },
            paths: { canonicalWorkspacePaths: true },
            lsp: { requested: false }
          }
        },
        workspace,
        environment: { variables, secretVariableNames },
        toolPolicy: { allowedTools: args.allowedTools ?? ['bash'], workspaceRoots: workspace.workspaceRoots },
        skills: { requested: args.requestedSkills ?? ['stub_runner'], resolved: args.resolvedSkills ?? [] },
        capabilities: {
          shell: { kind: 'bash', available: true },
          paths: workspace.shape === 'two_roots'
            ? { repoRoot: workspace.repoRoot, scratchRoot: workspace.scratchRoot }
            : workspace.shape === 'scratch_only'
              ? { scratchRoot: workspace.scratchRoot }
              : {},
          lsp: { requested: false, available: false }
        }
      }
    },
    profile,
    connection: recorder.connection,
    telemetryContext: makeTelemetry()
  };
  return { input, recorder };
}

function fakeLaunch(events: ClaudeNativeEvent[]): {
  launch: ClaudeSessionLaunch;
  calls: ClaudeSessionLaunchOptions[];
} {
  const calls: ClaudeSessionLaunchOptions[] = [];
  const launch: ClaudeSessionLaunch = (options) => {
    calls.push(options);
    async function* gen(): AsyncIterable<ClaudeNativeEvent> {
      for (const ev of events) yield ev;
    }
    return gen();
  };
  return { launch, calls };
}

async function collect(stream: AsyncIterable<RunnerEvent>): Promise<RunnerEvent[]> {
  const out: RunnerEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

// ---------------------------------------------------------------------------
// Structured result helpers
// ---------------------------------------------------------------------------

async function* asyncIter(events: ClaudeNativeEvent[]): AsyncIterable<ClaudeNativeEvent> {
  for (const ev of events) yield ev;
}

function successfulResultStream(): AsyncIterable<ClaudeNativeEvent> {
  return asyncIter([
    {
      type: 'result',
      structuredOutput: { status: 'satisfied', findings: [] },
      result: { is_error: false, output: 'Done.' }
    }
  ]);
}

function makeReviewerCapture(resultFile = 'step-result.json'): StructuredAgentResultCapture {
  return {
    step: 'implementation.build',
    schemaId: 'autocatalyst.reviewer_result.v1',
    schema: z.object({ status: z.enum(['satisfied', 'changes_requested', 'rejected']), findings: z.array(z.any()).optional() }),
    resultFile,
    required: true
  };
}

interface RunAdapterCaptureOptions {
  allowedTools?: string[];
  scratchRoot?: string;
}

async function runAdapterWithCapture(
  adapter: ReturnType<typeof createClaudeAgentAdapter>,
  capture: StructuredAgentResultCapture,
  opts: RunAdapterCaptureOptions = {}
): Promise<RunnerEvent[]> {
  const { input } = makeSessionInput({
    allowedTools: opts.allowedTools,
    scratchRoot: opts.scratchRoot
  });
  const inputWithCapture: AgentProviderSessionInput = {
    ...input,
    structuredResultCapture: capture
  };
  const session = await adapter.startSession(inputWithCapture);
  return collect(session.events);
}

async function runAdapterNoCapture(
  adapter: ReturnType<typeof createClaudeAgentAdapter>,
  opts: RunAdapterCaptureOptions = {}
): Promise<RunnerEvent[]> {
  const { input } = makeSessionInput({
    allowedTools: opts.allowedTools,
    scratchRoot: opts.scratchRoot
  });
  const session = await adapter.startSession(input);
  return collect(session.events);
}

// ---------------------------------------------------------------------------
// Sentinel no-leak helper
// ---------------------------------------------------------------------------

function expectNoSentinels(serialized: string): void {
  expect(serialized).not.toContain('sk-test-secret');
  expect(serialized).not.toContain('authorization: Bearer');
  expect(serialized).not.toContain('/Users/mark/private');
  expect(serialized).not.toContain('sec_secret_handle_value');
  expect(serialized).not.toContain('raw SDK diagnostic');
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createClaudeAgentAdapter — identity', () => {
  it('uses anthropic / claude-agent-sdk / process_environment', () => {
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: fakeLaunch([]).launch });
    expect(adapter.providerKind).toBe('anthropic');
    expect(adapter.adapterId).toBe('claude-agent-sdk');
    expect(adapter.supportedConnectionMechanism).toBe('process_environment');
  });
});

describe('createClaudeAgentAdapter — connection mechanism', () => {
  it('calls createProcessLaunchConfig once and never createFetchTransport', async () => {
    const { input, recorder } = makeSessionInput();
    const { launch } = fakeLaunch([{ type: 'result', result: { output: '{}' } }]);
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
    const session = await adapter.startSession(input);
    await collect(session.events);
    expect(recorder.createProcessLaunchConfigCalls).toHaveLength(1);
    expect(recorder.fetchTransportCalls).toBe(0);
    // Verify the materialized environment passed through.
    expect(recorder.createProcessLaunchConfigCalls[0]!.materializedEnvironment).toBeDefined();
  });

  it('awaits async process launch config from the connection layer', async () => {
    const ASYNC_BASE_URL = 'http://127.0.0.1:45678';
    const profile = makeProfile();
    const asyncLaunchConfig: ProcessLaunchConfig = {
      environment: {
        ANTHROPIC_AUTH_TOKEN: SECRET_TOKEN,
        ANTHROPIC_BASE_URL: ASYNC_BASE_URL
      },
      secretVariableNames: ['ANTHROPIC_AUTH_TOKEN'],
      degradedCapabilities: [],
      redacted: {
        mechanism: 'process_environment',
        hasAuthToken: true
      }
    };
    // Build a connection where createProcessLaunchConfig returns a Promise.
    const asyncConnection: AgentConnection = {
      profile,
      credentialResolved: true,
      createFetchTransport(): ProviderFetchTransport {
        throw new Error('createFetchTransport should not be called');
      },
      createProcessLaunchConfig(_input: ProcessLaunchConfigInput): Promise<ProcessLaunchConfig> {
        return Promise.resolve(asyncLaunchConfig);
      }
    };
    const { launch, calls } = fakeLaunch([{ type: 'result', result: { output: '' } }]);
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
    const input: AgentProviderSessionInput = {
      runInput: (makeSessionInput({ profile }).input).runInput,
      profile,
      connection: asyncConnection,
      telemetryContext: makeTelemetry()
    };
    const session = await adapter.startSession(input);
    await collect(session.events);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.env?.ANTHROPIC_BASE_URL).toBe(ASYNC_BASE_URL);
    expect(calls[0]!.env?.ANTHROPIC_AUTH_TOKEN).toBe(SECRET_TOKEN);
  });
});

describe('createClaudeAgentAdapter — launch input mapping', () => {
  it('forwards prompt, cwd, allowedTools, and connection env', async () => {
    const scratchRoot = await mkdtemp(path.join(tmpdir(), 'claude-adapter-test-scratch-'));
    try {
      const { input } = makeSessionInput({
        prompt: 'Implement parser',
        allowedTools: ['bash', 'filesystem', 'lsp'],
        scratchRoot
      });
      const { launch, calls } = fakeLaunch([{ type: 'result', result: { output: '' } }]);
      const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
      const session = await adapter.startSession(input);
      await collect(session.events);
      expect(calls).toHaveLength(1);
      const opts = calls[0]!;
      expect(opts.prompt).toBe('Implement parser');
      expect(opts.cwd).toBe(scratchRoot);
      expect(opts.allowedTools).toEqual(['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep']);
      expect(opts.env?.ANTHROPIC_AUTH_TOKEN).toBe(SECRET_TOKEN);
      expect(opts.env?.ANTHROPIC_BASE_URL).toBe('https://api.anthropic.com');
    } finally { await rm(scratchRoot, { recursive: true, force: true }); }
  });

  it('deduplicates Claude tool names and preserves already concrete Claude tools', async () => {
    const { input } = makeSessionInput({
      allowedTools: ['bash', 'filesystem', 'Bash', 'Read']
    });
    const { launch, calls } = fakeLaunch([{ type: 'result', result: { output: '' } }]);
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
    const session = await adapter.startSession(input);
    await collect(session.events);

    expect(calls[0]?.allowedTools).toEqual(['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep']);
  });

  it('does not include options.skills when resolved skills list is empty', async () => {
    const { input } = makeSessionInput({ resolvedSkills: [] });
    const { launch, calls } = fakeLaunch([{ type: 'result', result: { output: '' } }]);
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
    const session = await adapter.startSession(input);
    await collect(session.events);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options).toBeUndefined();
  });

  it('passes final local plugins through options.plugins, preserves supplemental docs, and cleans up after completion', async () => {
    const resolvedSkills = (await resolveSkills(['mm:planning'])).resolved;
    const { input } = makeSessionInput({ resolvedSkills });
    let pluginPath = '';
    const launch: ClaudeSessionLaunch = (options) => {
      expect(options.options?.skills).toBe('all');
      const plugins = options.options?.plugins as Array<{ type: string; path: string }>;
      expect(plugins).toHaveLength(1);
      expect(plugins[0]!.type).toBe('local');
      pluginPath = plugins[0]!.path;
      const planning = path.join(pluginPath, 'skills/planning');
      expect(existsSync(path.join(planning, 'SKILL.md'))).toBe(true);
      for (const file of ['context-human/specs/enhancement-pause-before.md', '.eng-docs/specs/enhancement-spec-lifecycle-state.md']) {
        expect(readFileSync(path.resolve(planning, '../../../..', file), 'utf8').length).toBeGreaterThan(0);
      }
      return (async function* () { yield { type: 'result' as const, result: { output: '' } }; })();
    };
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
    const session = await adapter.startSession(input);
    await collect(session.events);
    expect(pluginPath).not.toBe('');
    expect(existsSync(pluginPath)).toBe(false);
    await session.close?.();
  });

  it('logs safe runtime skill diagnostics before SDK launch', async () => {
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const logger = {
      info: vi.fn((event: string, fields: unknown) => { logs.push({ event, fields: fields as Record<string, unknown> }); }),
      warn: vi.fn(),
      error: vi.fn()
    };
    const resolvedSkills: ResolvedSkill[] = [
      { ref: 'mm:writing-guidelines', assetPath: 'assets/mm/plugins/mm/skills/writing-guidelines', dependencies: [] },
      { ref: 'mm:planning', assetPath: 'assets/mm/plugins/mm/skills/planning', dependencies: ['mm:writing-guidelines'] }
    ];
    const { input } = makeSessionInput({ requestedSkills: ['mm:planning'], resolvedSkills });
    const { launch } = fakeLaunch([{ type: 'result', result: { output: '' } }]);
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch, logger });
    const session = await adapter.startSession(input);
    await collect(session.events);

    const skillLog = logs.find((entry) => entry.event === 'claude.adapter.runtime_skills_prepared');
    expect(skillLog).toBeDefined();
    expect(skillLog!.fields['requestedSkillRefs']).toEqual(['mm:planning']);
    expect(skillLog!.fields['resolvedSkillRefs']).toEqual(['mm:writing-guidelines', 'mm:planning']);
    expect(skillLog!.fields['localPluginCount']).toBe(1);
    expect(skillLog!.fields['localPluginNamespaces']).toEqual(['mm']);
    expect(skillLog!.fields['localPluginSkillRefs']).toEqual([['mm:writing-guidelines', 'mm:planning']]);
    expect(skillLog!.fields['sdkOptionsSkills']).toBe('all');
    expect(JSON.stringify(skillLog!.fields)).not.toContain('# Stage: Product requirements');
  });

  it('emits runtime skill diagnostics into the runner event stream', async () => {
    const resolvedSkills: ResolvedSkill[] = [
      { ref: 'mm:writing-guidelines', assetPath: 'assets/mm/plugins/mm/skills/writing-guidelines', dependencies: [] },
      { ref: 'mm:planning', assetPath: 'assets/mm/plugins/mm/skills/planning', dependencies: ['mm:writing-guidelines'] }
    ];
    const { input } = makeSessionInput({ requestedSkills: ['mm:planning'], resolvedSkills });
    const { launch } = fakeLaunch([{ type: 'result', result: { output: '' } }]);
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
    const session = await adapter.startSession(input);

    const events = await collect(session.events);

    expect(events[0]?.type).toBe('runner_notification');
    const notification = events[0];
    if (notification?.type !== 'runner_notification') throw new Error('expected notification');
    expect(notification.notification.severity).toBe('info');
    expect(notification.notification.message).toBe(
      'Runtime skills: requested=mm:planning resolved=mm:writing-guidelines,mm:planning handoff=local_plugins plugins=mm'
    );
  });
  it('reclaims local plugins on failure or close before consuming events', async () => {
    const resolvedSkills = (await resolveSkills(['mm:planning'])).resolved;
    const { input } = makeSessionInput({ resolvedSkills });
    let pluginPath = '';
    const launch: ClaudeSessionLaunch = (options) => {
      pluginPath = (options.options?.plugins as Array<{ path: string }>)[0]!.path;
      return (async function* () { throw new Error('test failure'); yield { type: 'assistant' as const, content: '' }; })();
    };
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
    const failed = await adapter.startSession(input);
    await expect(collect(failed.events)).rejects.toThrow('test failure');
    expect(existsSync(pluginPath)).toBe(false);
    const unused = await adapter.startSession(input);
    await unused.close?.();
    await unused.close?.();
  });

});

describe('createClaudeAgentAdapter — assistant turn mapping', () => {
  it('maps native assistant content to runner_assistant_turn', async () => {
    const { input } = makeSessionInput();
    const { launch } = fakeLaunch([
      { type: 'assistant', content: 'hello world' },
      { type: 'result', result: { output: '' } }
    ]);
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
    const session = await adapter.startSession(input);
    const events = await collect(session.events);
    const turn = events.find((e) => e.type === 'runner_assistant_turn');
    expect(turn).toBeDefined();
    if (turn?.type !== 'runner_assistant_turn') throw new Error('wrong event');
    expect(turn.message.role).toBe('assistant');
    expect(turn.message.content).toBe('hello world');
    expect(turn.runId).toBe('run_1');
    expect(turn.step).toBe('implement');
  });
});

describe('createClaudeAgentAdapter — generic tool call mapping', () => {
  it('maps unknown tool calls to runner_tool_activity', async () => {
    const { input } = makeSessionInput();
    const { launch } = fakeLaunch([
      { type: 'tool_use', tool: { name: 'grep', input: { pattern: 'foo' } } },
      { type: 'result', result: { output: '' } }
    ]);
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
    const session = await adapter.startSession(input);
    const events = await collect(session.events);
    const activity = events.find((e) => e.type === 'runner_tool_activity');
    expect(activity).toBeDefined();
    if (activity?.type !== 'runner_tool_activity') throw new Error('wrong event');
    expect(activity.tool.name).toBe('grep');
    expect(activity.tool.action).toBe('invoke');
    expect(activity.tool.status).toBe('started');
  });
});

describe('createClaudeAgentAdapter — progress tool mapping', () => {
  it('maps update_plan to a plan runner_progress event', async () => {
    const { input } = makeSessionInput();
    const { launch } = fakeLaunch([
      {
        type: 'tool_use',
        tool: { name: 'update_plan', input: { title: 'Plan A', steps: ['s1', 's2'] } }
      },
      { type: 'result', result: { output: '' } }
    ]);
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
    const session = await adapter.startSession(input);
    const events = await collect(session.events);
    const progress = events.find((e) => e.type === 'runner_progress');
    expect(progress).toBeDefined();
    if (progress?.type !== 'runner_progress') throw new Error('wrong event');
    expect(progress.progress.kind).toBe('plan');
    if (progress.progress.kind !== 'plan') throw new Error('wrong kind');
    expect(progress.progress.title).toBe('Plan A');
    expect(progress.progress.steps).toEqual(['s1', 's2']);
  });

  it('maps report_progress task_progress to runner_progress', async () => {
    const { input } = makeSessionInput();
    const { launch } = fakeLaunch([
      {
        type: 'tool_use',
        tool: { name: 'report_progress', input: { label: 'tests', completed: 1, total: 3 } }
      },
      { type: 'result', result: { output: '' } }
    ]);
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
    const session = await adapter.startSession(input);
    const events = await collect(session.events);
    const progress = events.find((e) => e.type === 'runner_progress');
    expect(progress).toBeDefined();
    if (progress?.type !== 'runner_progress') throw new Error('wrong event');
    expect(progress.progress.kind).toBe('task_progress');
    if (progress.progress.kind !== 'task_progress') throw new Error('wrong kind');
    expect(progress.progress.label).toBe('tests');
    expect(progress.progress.completed).toBe(1);
    expect(progress.progress.total).toBe(3);
  });
});

describe('createClaudeAgentAdapter — notify mapping', () => {
  it('maps notify tool to runner_notification', async () => {
    const { input } = makeSessionInput();
    const { launch } = fakeLaunch([
      {
        type: 'tool_use',
        tool: {
          name: 'notify',
          input: { message: 'heads up', severity: 'warn', importance: 'high' }
        }
      },
      { type: 'result', result: { output: '' } }
    ]);
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
    const session = await adapter.startSession(input);
    const events = await collect(session.events);
    const notification = events.find((e) => e.type === 'runner_notification' && e.notification.message === 'heads up');
    expect(notification).toBeDefined();
    if (notification?.type !== 'runner_notification') throw new Error('wrong event');
    expect(notification.notification.severity).toBe('warn');
    expect(notification.notification.message).toBe('heads up');
    expect(notification.importance).toBe('high');
  });
});

describe('createClaudeAgentAdapter — token usage metadata', () => {
  it('marks tokenUsage.available true when usage present', async () => {
    const { input } = makeSessionInput();
    const { launch } = fakeLaunch([
      {
        type: 'result',
        result: { output: '{}', total_tokens: 42, input_tokens: 30, output_tokens: 12 }
      }
    ]);
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
    const session = await adapter.startSession(input);
    await collect(session.events);
    const metadata = await session.metadata;
    expect(metadata.outcome).toBe('succeeded');
    expect(metadata.tokenUsage.available).toBe(true);
    expect(metadata.tokenUsage.tokens?.total).toBe(42);
    expect(metadata.tokenUsage.tokens?.input).toBe(30);
    expect(metadata.tokenUsage.tokens?.output).toBe(12);
  });
});

describe('createClaudeAgentAdapter — terminal result', () => {
  it('writes step-result.json to scratchRoot and emits runner_terminal_result advance', async () => {
    const scratchRoot = await mkdtemp(path.join(tmpdir(), 'claude-adapter-scratch-'));
    try {
      const { input } = makeSessionInput({ scratchRoot });
      const { launch } = fakeLaunch([
        { type: 'result', result: { output: '{"directive":"advance"}' } }
      ]);
      const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
      const session = await adapter.startSession(input);
      const events = await collect(session.events);
      const terminal = events.find((e) => e.type === 'runner_terminal_result');
      expect(terminal).toBeDefined();
      if (terminal?.type !== 'runner_terminal_result') throw new Error('wrong event');
      expect(terminal.result.directive).toBe('advance');
      const written = await readFile(path.join(scratchRoot, 'step-result.json'), 'utf8');
      expect(written).toBe('{"directive":"advance"}');
    } finally {
      await rm(scratchRoot, { recursive: true, force: true });
    }
  });

  it('does not overwrite an existing step-result.json when SDK final output is prose', async () => {
    const scratchRoot = await mkdtemp(path.join(tmpdir(), 'claude-adapter-scratch-'));
    try {
      const target = path.join(scratchRoot, 'step-result.json');
      await writeFile(target, '{"kind":"feature_spec","slug":"kept"}', 'utf8');
      const { input } = makeSessionInput({ scratchRoot });
      const { launch } = fakeLaunch([
        { type: 'result', result: { output: 'Done, I wrote the file.' } }
      ]);
      const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
      const session = await adapter.startSession(input);
      await collect(session.events);

      await expect(readFile(target, 'utf8')).resolves.toBe('{"kind":"feature_spec","slug":"kept"}');
    } finally {
      await rm(scratchRoot, { recursive: true, force: true });
    }
  });

  it('captures the final output into the per-round result file named by the output contract', async () => {
    const scratchRoot = await mkdtemp(path.join(tmpdir(), 'claude-adapter-scratch-'));
    try {
      const resultFile = 'implementation-build-round-1-reviewer-result.json';
      const { input } = makeSessionInput({
        scratchRoot,
        taskInputs: { role: 'reviewer', round: 1, outputContract: { resultFile } }
      });
      const { launch } = fakeLaunch([
        { type: 'result', result: { output: '{"status":"satisfied","findings":[]}' } }
      ]);
      const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
      const session = await adapter.startSession(input);
      await collect(session.events);

      await expect(readFile(path.join(scratchRoot, resultFile), 'utf8'))
        .resolves.toBe('{"status":"satisfied","findings":[]}');
      // The shared step-result.json is never created.
      await expect(readFile(path.join(scratchRoot, 'step-result.json'), 'utf8')).rejects.toThrow();
    } finally {
      await rm(scratchRoot, { recursive: true, force: true });
    }
  });

  it('writes SDK final output when step-result.json does not already exist', async () => {
    const scratchRoot = await mkdtemp(path.join(tmpdir(), 'claude-adapter-scratch-'));
    try {
      const { input } = makeSessionInput({ scratchRoot });
      const { launch } = fakeLaunch([
        { type: 'result', result: { output: '{"directive":"advance"}' } }
      ]);
      const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
      const session = await adapter.startSession(input);
      await collect(session.events);

      await expect(readFile(path.join(scratchRoot, 'step-result.json'), 'utf8'))
        .resolves.toBe('{"directive":"advance"}');
    } finally {
      await rm(scratchRoot, { recursive: true, force: true });
    }
  });
});

describe('createClaudeAgentAdapter — inference setting capability', () => {
  it('records degradation for unsupported optional inference setting (temperature)', async () => {
    const profile = makeProfile({ inferenceSettings: { temperature: 0.5 } });
    const { input } = makeSessionInput({ profile });
    const { launch } = fakeLaunch([{ type: 'result', result: { output: '' } }]);
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
    const session = await adapter.startSession(input);
    await collect(session.events);
    const metadata = await session.metadata;
    const tempDeg = metadata.degradedCapabilities.find(
      (d) => d.capability === 'inference_setting:temperature'
    );
    expect(tempDeg).toBeDefined();
    expect(tempDeg!.required).toBe(false);
  });

  it('throws UnsupportedProviderCapabilityError when temperature is in requiredAlterations', () => {
    const profile = makeProfile({
      inferenceSettings: { temperature: 0.5 },
      endpoint: { requiredAlterations: { inferenceSettings: ['temperature'] } }
    });
    const { input } = makeSessionInput({ profile });
    const { launch } = fakeLaunch([]);
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
    expect(() => adapter.startSession(input)).toThrowError(UnsupportedProviderCapabilityError);
  });
});

describe('createClaudeAgentAdapter — skill containment', () => {
  it('throws before calling launch when a resolved skill assetPath escapes the catalog via traversal', async () => {
    const resolvedSkills = [
      { ref: 'mm:planning', assetPath: '../../etc/passwd', dependencies: [] }
    ];
    const { input } = makeSessionInput({ resolvedSkills });
    const { launch, calls } = fakeLaunch([]);
    const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
    // startSession itself may throw synchronously, or the returned session may
    // throw on iteration — both are valid containment responses.
    let threw = false;
    try {
      const session = await adapter.startSession(input);
      // If startSession didn't throw, drain the stream to trigger any lazy throw.
      await collect(session.events);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe('createClaudeAgentAdapter — provider failure classification', () => {
  it('classifies SDK authentication failures without logging raw messages', async () => {
    const logs: unknown[] = [];
    const authError = Object.assign(new Error('raw anthropic body sk-test-secret /Users/mark/private authorization: Bearer sec_secret_handle_value raw SDK diagnostic'), {
      name: 'AuthenticationError',
      status: 401,
      code: 'authentication_error'
    });
    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: async function* () { yield await Promise.reject<ClaudeNativeEvent>(authError); },
      logger: {
        info: (event, fields) => logs.push({ level: 'info', event, fields }),
        warn: (event, fields) => logs.push({ level: 'warn', event, fields }),
        error: (event, fields) => logs.push({ level: 'error', event, fields })
      }
    });

    const { input } = makeSessionInput();
    const session = adapter.startSession(input);
    // Suppress unhandled rejection on metadata — we only care about the events stream here.
    session.metadata.catch(() => undefined);
    await expect(async () => {
      for await (const _event of session.events) {
        // drain generator
      }
    }).rejects.toSatisfy((err: unknown) => err instanceof ClassifiedProviderFailureError && err.failureReason === 'provider_auth_failed');

    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).toContain('provider_auth_failed');
    expect(serializedLogs).not.toContain('raw anthropic body');
    expectNoSentinels(serializedLogs);
  });

  it('does not copy sentinel-bearing code/name into safeDetails when 401 triggers status-based classification', async () => {
    const sentinelCode = 'sk-test-secret /Users/mark/private raw SDK diagnostic';
    const sentinelName = 'authorization: Bearer sec_secret_handle_value';
    const authError = Object.assign(new Error('raw body'), {
      name: sentinelName,
      status: 401,
      code: sentinelCode
    });
    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: async function* () { yield await Promise.reject<ClaudeNativeEvent>(authError); }
    });

    const { input } = makeSessionInput();
    const session = adapter.startSession(input);
    session.metadata.catch(() => undefined);
    let thrownErr: unknown;
    try {
      for await (const _event of session.events) { /* drain */ }
    } catch (e) {
      thrownErr = e;
    }
    expect(thrownErr).toBeInstanceOf(ClassifiedProviderFailureError);
    const classified = thrownErr as ClassifiedProviderFailureError;
    expect(classified.failureReason).toBe('provider_auth_failed');
    const serialized = JSON.stringify(classified);
    expect(serialized).not.toContain('sk-test-secret');
    expect(serialized).not.toContain('/Users/mark/private');
    expect(serialized).not.toContain('authorization: Bearer');
    expect(serialized).not.toContain('sec_secret_handle_value');
    expect(serialized).not.toContain('raw SDK diagnostic');
  });

  it('does not log sentinel-bearing err.name when classification is via status code (logger regression)', async () => {
    // When err.name is untrusted (e.g. contains a token or path) but the error
    // is classified through status: 401, the logger must not emit the raw name.
    const sentinelName = 'authorization: Bearer sec_secret_handle_value sk-test-secret /Users/mark/private raw SDK diagnostic';
    const logs: unknown[] = [];
    const authError = Object.assign(new Error('raw body'), {
      name: sentinelName,
      status: 401
    });
    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: async function* () { yield await Promise.reject<ClaudeNativeEvent>(authError); },
      logger: {
        info: (event, fields) => logs.push({ level: 'info', event, fields }),
        warn: (event, fields) => logs.push({ level: 'warn', event, fields }),
        error: (event, fields) => logs.push({ level: 'error', event, fields })
      }
    });
    const { input } = makeSessionInput();
    const session = adapter.startSession(input);
    session.metadata.catch(() => undefined);
    await collect(session.events).catch(() => undefined);
    const serializedLogs = JSON.stringify(logs);
    expectNoSentinels(serializedLogs);
    expect(serializedLogs).toContain('provider_auth_failed');
  });
});

describe('createClaudeAgentAdapter — structured result capture', () => {
  it('passes native Claude outputFormat for structured sessions without MCP tools', async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'test-claude-toolreg-'));
    try {
      const launchCalls: ClaudeSessionLaunchOptions[] = [];

      const adapter = createClaudeAgentAdapter({
        launchClaudeSession: (opts) => {
          launchCalls.push(opts);
          return successfulResultStream();
        }
      });

      const capture = makeReviewerCapture();
      await runAdapterWithCapture(adapter, capture, { scratchRoot: scratchDir });

      expect(launchCalls[0]!.allowedTools).not.toContain('submit_result');
      expect(launchCalls[0]!.structuredResult?.projection.mechanism).toBe('claude_structured_output');
      expect(launchCalls[0]!.structuredResult?.outputFormat).toEqual({
        type: 'json_schema',
        schema: launchCalls[0]!.structuredResult?.projection.schema
      });
    } finally {
      await rm(scratchDir, { recursive: true });
    }
  });

  it('captures native structured_output in read-only reviewer sessions without granting write tools', async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'test-claude-reviewer-'));
    try {
      const structuredOutput = { status: 'satisfied', findings: [] };

      const events: ClaudeNativeEvent[] = [
        {
          type: 'result',
          structuredOutput,
          result: { is_error: false, output: 'prose summary here' }
        }
      ];

      const launchCalls: ClaudeSessionLaunchOptions[] = [];
      const adapter = createClaudeAgentAdapter({
        launchClaudeSession: (opts) => {
          launchCalls.push(opts);
          return asyncIter(events);
        }
      });

      await runAdapterWithCapture(adapter, makeReviewerCapture('reviewer-result.json'), {
        allowedTools: ['Read', 'Glob', 'Grep'],
        scratchRoot: scratchDir
      });

      expect(launchCalls[0]!.allowedTools).toContain('Read');
      expect(launchCalls[0]!.allowedTools).not.toContain('Write');
      expect(launchCalls[0]!.allowedTools).not.toContain('Edit');
      expect(launchCalls[0]!.options).toMatchObject({
        outputFormat: launchCalls[0]!.structuredResult?.outputFormat
      });

      const resultText = await readFile(path.join(scratchDir, 'reviewer-result.json'), 'utf8');
      expect(JSON.parse(resultText)).toEqual(structuredOutput);
    } finally {
      await rm(scratchDir, { recursive: true });
    }
  });

  it('exposes exactly the guide read tools and captures the final guide in scratch', async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'test-claude-guide-'));
    try {
      const guide = { instructions: 'Inspect the build.', items: [{ text: 'Check it.' }] };
      const launch = vi.fn((_: ClaudeSessionLaunchOptions) => asyncIter([{
        type: 'result', structuredOutput: guide, result: { is_error: false }
      }]));
      const adapter = createClaudeAgentAdapter({ launchClaudeSession: launch });
      await runAdapterWithCapture(adapter, {
        step: 'implementation.testing_guide', schemaId: TESTING_GUIDE_SCHEMA_ID, schema: testingGuideAuthorResultSchema,
        resultFile: 'testing-guide-result-sess_test.json', required: true
      }, { scratchRoot: scratchDir, allowedTools: ['Read', 'Glob', 'Grep'] });
      expect(launch.mock.calls[0]?.[0]).toMatchObject({
        allowedTools: ['Read', 'Glob', 'Grep'],
        options: { tools: ['Read', 'Glob', 'Grep'], strictMcpConfig: true }
      });
      expect(JSON.parse(await readFile(path.join(scratchDir, 'testing-guide-result-sess_test.json'), 'utf8'))).toEqual(guide);
    } finally {
      await rm(scratchDir, { recursive: true, force: true });
    }
  });

  it('starts publication review inside the pinned workspace with only inspection tools', async () => {
    const scratchRoot = await mkdtemp(path.join(tmpdir(), 'test-claude-publication-'));
    try {
      const result = { directive: 'advance', findings: [] };
      const launch = vi.fn((_: ClaudeSessionLaunchOptions) => asyncIter([{
        type: 'result', structuredOutput: result, result: { is_error: false }
      }]));
      await runAdapterWithCapture(createClaudeAgentAdapter({ launchClaudeSession: launch }), {
        step: 'pr.finalize', schemaId: PR_FINALIZE_SCHEMA_ID, schema: prFinalizeResultSchema,
        resultFile: 'pr-finalize-result-sess_test.json', required: true
      }, { scratchRoot, allowedTools: ['Read', 'Glob', 'Grep'] });
      expect(launch.mock.calls[0]?.[0]).toMatchObject({
        cwd: scratchRoot, workspaceRoots: [scratchRoot], allowedTools: ['Read', 'Glob', 'Grep'],
        options: { tools: ['Read', 'Glob', 'Grep'], settingSources: [], mcpServers: {}, strictMcpConfig: true }
      });
      expect(JSON.parse(await readFile(path.join(scratchRoot, 'pr-finalize-result-sess_test.json'), 'utf8'))).toEqual(result);
    } finally {
      await rm(scratchRoot, { recursive: true, force: true });
    }
  });

  it('ignores result-event prose when structured_output provides a valid object', async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'test-claude-prose-'));
    try {
      const structuredResult = { status: 'satisfied', findings: [] };
      const events: ClaudeNativeEvent[] = [
        {
          type: 'result',
          structuredOutput: structuredResult,
          result: { is_error: false, output: 'Here is my prose summary of the review...' }
        }
      ];

      await runAdapterWithCapture(
        createClaudeAgentAdapter({ launchClaudeSession: () => asyncIter(events) }),
        makeReviewerCapture(),
        { scratchRoot: scratchDir }
      );

      const resultText = await readFile(path.join(scratchDir, 'step-result.json'), 'utf8');
      expect(JSON.parse(resultText)).toEqual(structuredResult);
      expect(resultText).not.toContain('prose summary');
    } finally {
      await rm(scratchDir, { recursive: true });
    }
  });

  it('throws missing_structured_result when session ends without structured_output', async () => {
    const events: ClaudeNativeEvent[] = [
      { type: 'result', result: { is_error: false, output: 'Done.' } }
    ];

    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: () => asyncIter(events)
    });

    await expect(runAdapterWithCapture(adapter, makeReviewerCapture())).rejects.toThrow(ProviderProtocolError);

    let err: ProviderProtocolError | undefined;
    try {
      await runAdapterWithCapture(adapter, makeReviewerCapture());
    } catch (e) {
      err = e as ProviderProtocolError;
    }
    expect(err?.code).toBe('missing_structured_result');
  });

  it('throws duplicate_structured_result on second structured_output result', async () => {
    const result = { status: 'satisfied', findings: [] };
    const events: ClaudeNativeEvent[] = [
      { type: 'result', structuredOutput: result, result: { is_error: false } },
      { type: 'result', structuredOutput: result, result: { is_error: false } }
    ];

    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: () => asyncIter(events)
    });

    let err: ProviderProtocolError | undefined;
    try {
      await runAdapterWithCapture(adapter, makeReviewerCapture());
    } catch (e) {
      err = e as ProviderProtocolError;
    }
    expect(err?.code).toBe('duplicate_structured_result');
  });

  it('no-contract sessions keep existing final-output behavior', async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'test-claude-legacy-'));
    try {
      const events: ClaudeNativeEvent[] = [
        { type: 'result', result: { is_error: false, output: '{"status":"ok"}' } }
      ];

      const adapter = createClaudeAgentAdapter({
        launchClaudeSession: () => asyncIter(events)
      });

      await runAdapterNoCapture(adapter, { scratchRoot: scratchDir });

      const resultText = await readFile(path.join(scratchDir, 'step-result.json'), 'utf8');
      expect(resultText).toContain('status');
    } finally {
      await rm(scratchDir, { recursive: true });
    }
  });
});

describe('createClaudeAgentAdapter — credential redaction', () => {
  it('does not leak the credential into adapter logs', async () => {
    const info = vi.fn();
    const warn = vi.fn();
    const error = vi.fn();
    const { input } = makeSessionInput();
    const { launch } = fakeLaunch([
      // Even if the SDK accidentally echoed the credential in assistant text,
      // the adapter should scrub it before emitting.
      { type: 'assistant', content: `oops the token is ${SECRET_TOKEN}` },
      { type: 'result', result: { output: '' } }
    ]);
    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: launch,
      logger: { info, warn, error }
    });
    const session = await adapter.startSession(input);
    const events = await collect(session.events);

    // Walk all logged calls and all emitted events; assert no raw secret.
    const allLogged = JSON.stringify([info.mock.calls, warn.mock.calls, error.mock.calls]);
    expect(allLogged.includes(SECRET_TOKEN)).toBe(false);
    const turn = events.find((e) => e.type === 'runner_assistant_turn');
    expect(turn).toBeDefined();
    if (turn?.type !== 'runner_assistant_turn') throw new Error('wrong event');
    expect(turn.message.content.includes(SECRET_TOKEN)).toBe(false);
    expect(turn.message.content.includes('[REDACTED]')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Read-only reviewer satisfied verdict regression (T-019)
//
// NOTE: The test 'captures native structured_output in read-only reviewer
// sessions without granting write tools' above already proves this contract
// end-to-end. This explicit test documents the exact satisfied verdict path as a
// named regression anchor for the implementation.build reviewer contract.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Structured result error-path no-leak tests (T-020)
// ---------------------------------------------------------------------------

describe('createClaudeAgentAdapter — structured result error paths no-leak', () => {
  const SENTINEL_SECRET = 'sk-ant-sentinel-leak-secret';
  const SENTINEL_PROMPT = 'raw result text sentinel prompt content';
  const SENTINEL_PATH = '/Users/sentinel/private/path';
  const SENTINEL_AUTH = 'authorization: Bearer sentinel-token';
  const SENTINEL_JSON = '{"raw":"json body sentinel"}';

  function expectNoStructuredSentinels(captured: string): void {
    expect(captured).not.toContain(SENTINEL_SECRET);
    expect(captured).not.toContain(SENTINEL_PROMPT);
    expect(captured).not.toContain(SENTINEL_PATH);
    expect(captured).not.toContain(SENTINEL_AUTH);
    expect(captured).not.toContain(SENTINEL_JSON);
  }

  it('does not leak sentinels in logger output when missing_structured_result fires', async () => {
    const logs: unknown[] = [];
    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: () => asyncIter([
        { type: 'result', result: { is_error: false, output: SENTINEL_PROMPT } }
      ]),
      logger: {
        info: (_e, f) => logs.push(f),
        warn: (_e, f) => logs.push(f),
        error: (_e, f) => logs.push(f)
      }
    });

    await runAdapterWithCapture(adapter, makeReviewerCapture()).catch(() => undefined);

    const captured = JSON.stringify(logs);
    expectNoStructuredSentinels(captured);
    // Safe structured-result diagnostics must be present
    expect(captured).toContain('autocatalyst.reviewer_result.v1');
    expect(captured).toContain('claude_structured_output');
  });

  it('does not leak sentinels in logger output when duplicate_structured_result fires', async () => {
    const logs: unknown[] = [];
    const result = { status: 'satisfied', findings: [] };
    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: () => asyncIter([
        { type: 'result', structuredOutput: result, result: { is_error: false } },
        { type: 'result', structuredOutput: result, result: { is_error: false } }
      ]),
      logger: {
        info: (_e, f) => logs.push(f),
        warn: (_e, f) => logs.push(f),
        error: (_e, f) => logs.push(f)
      }
    });

    await runAdapterWithCapture(adapter, makeReviewerCapture()).catch(() => undefined);

    const captured = JSON.stringify(logs);
    expectNoStructuredSentinels(captured);
    // Safe structured-result diagnostics must be present
    expect(captured).toContain('autocatalyst.reviewer_result.v1');
    expect(captured).toContain('claude_structured_output');
  });

  it('does not leak sentinels in logger output when SDK auth error fires during structured capture', async () => {
    const logs: unknown[] = [];
    const leakyError = Object.assign(
      new Error(`${SENTINEL_SECRET} ${SENTINEL_PATH} ${SENTINEL_AUTH} ${SENTINEL_JSON}`),
      // code uses 'authentication_error' (allowlisted) — the secret is in the error message only
      { code: 'authentication_error', status: 401, name: 'AuthenticationError' }
    );

    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: async function* () { yield await Promise.reject<ClaudeNativeEvent>(leakyError); },
      logger: {
        info: (_e, f) => logs.push(f),
        warn: (_e, f) => logs.push(f),
        error: (_e, f) => logs.push(f)
      }
    });

    await runAdapterWithCapture(adapter, makeReviewerCapture()).catch(() => undefined);

    const captured = JSON.stringify(logs);
    expectNoStructuredSentinels(captured);
  });

  it('does not log raw result-event prose in info/warn/error calls', async () => {
    const logs: unknown[] = [];
    const proseOutput = SENTINEL_PROMPT;
    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: () => asyncIter([
        { type: 'result', result: { is_error: false, output: proseOutput } }
      ]),
      logger: {
        info: (_e, f) => logs.push(f),
        warn: (_e, f) => logs.push(f),
        error: (_e, f) => logs.push(f)
      }
    });

    await runAdapterWithCapture(adapter, makeReviewerCapture()).catch(() => undefined);

    const captured = JSON.stringify(logs);
    expect(captured).not.toContain(proseOutput);
  });
});

describe('createClaudeAgentAdapter — read-only reviewer satisfied verdict regression', () => {
  it('read-only reviewer can return a satisfied verdict via structured_output', async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'test-reviewer-verdict-'));
    try {
      const verdict = { status: 'satisfied' as const, findings: [] };
      const events: ClaudeNativeEvent[] = [
        { type: 'result', structuredOutput: verdict, result: { is_error: false } }
      ];

      const adapter = createClaudeAgentAdapter({
        launchClaudeSession: () => asyncIter(events)
      });

      await runAdapterWithCapture(adapter, makeReviewerCapture('step-result.json'), {
        scratchRoot: scratchDir,
        allowedTools: ['Read', 'Glob', 'Grep']
      });

      const result = JSON.parse(await readFile(path.join(scratchDir, 'step-result.json'), 'utf8'));
      expect(result.status).toBe('satisfied');
      expect(result.findings).toEqual([]);
    } finally {
      await rm(scratchDir, { recursive: true });
    }
  });
});

describe('createClaudeAgentAdapter — safe session diagnostics and proxy-backed classification', () => {
  function makeLogger() {
    const logs: Array<{ level: string; event: string; fields: Record<string, unknown> }> = [];
    return {
      logs,
      logger: {
        info: (event: string, fields: unknown) => logs.push({ level: 'info', event, fields: fields as Record<string, unknown> }),
        warn: (event: string, fields: unknown) => logs.push({ level: 'warn', event, fields: fields as Record<string, unknown> }),
        error: (event: string, fields: unknown) => logs.push({ level: 'error', event, fields: fields as Record<string, unknown> })
      }
    };
  }

  function sessionFailedLog(logs: Array<{ event: string; fields: Record<string, unknown> }>): Record<string, unknown> | undefined {
    return logs.find((l) => l.event === 'claude.adapter.session_failed')?.fields;
  }

  function withProxyEvidence(
    input: AgentProviderSessionInput,
    evidence: ProxyUpstreamFailureRecord | undefined
  ): AgentProviderSessionInput {
    return {
      ...input,
      connection: { ...input.connection, getProxyFailureEvidence: () => evidence }
    };
  }

  async function drainExpectingThrow(session: { events: AsyncIterable<RunnerEvent>; metadata: Promise<unknown> }): Promise<unknown> {
    session.metadata.catch(() => undefined);
    try {
      for await (const _event of session.events) { /* drain */ }
    } catch (e) {
      return e;
    }
    return undefined;
  }

  it('enriches session_failed with safe scalar diagnostics (class, cause chain, errno/code, event counts)', async () => {
    const { logs, logger } = makeLogger();
    // Real subclasses: errorClass is derived from the constructor name (safe), never the mutable
    // `.name` property which could carry attacker-controlled text.
    class SocketError extends Error {}
    class RequestError extends Error {}
    const rootCause = new SocketError('socket hang up');
    const streamError = Object.assign(new RequestError('request failed'), {
      code: 'ECONNRESET',
      errno: -54,
      cause: rootCause
    });
    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: async function* () {
        yield { type: 'assistant', content: 'working' };
        yield await Promise.reject<ClaudeNativeEvent>(streamError);
      },
      logger
    });
    const { input } = makeSessionInput();
    const session = adapter.startSession(input);
    await drainExpectingThrow(session);

    const failed = sessionFailedLog(logs)!;
    expect(failed).toBeDefined();
    expect(failed['errorClass']).toBe('RequestError');
    expect(Array.isArray(failed['causeChain'])).toBe(true);
    expect(failed['causeChain']).toContain('SocketError');
    expect(failed['code']).toBe('ECONNRESET');
    expect(failed['errno']).toBe(-54);
    // One event was delivered before the stream rejected.
    expect(failed['sdkEventCount']).toBe(1);
    expect(failed['lastSdkEventType']).toBe('assistant');
    expect(typeof failed['elapsedMs']).toBe('number');
  });

  it('classifies an unclassified pre-terminal failure as transient when proxy evidence qualifies', async () => {
    const { logs, logger } = makeLogger();
    const evidence: ProxyUpstreamFailureRecord = {
      upstreamOrigin: 'https://gateway.example.test',
      attempt: 3,
      outcome: 'exhausted',
      elapsedMs: 60000,
      responseStarted: false,
      bodyBytesStreamed: 0
    };
    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: async function* () { yield await Promise.reject<ClaudeNativeEvent>(new Error('runner died')); },
      logger
    });
    const { input } = makeSessionInput();
    const thrown = await drainExpectingThrow(adapter.startSession(withProxyEvidence(input, evidence)));
    expect(thrown).toBeInstanceOf(ClassifiedProviderFailureError);
    expect((thrown as ClassifiedProviderFailureError).failureReason).toBe('transient_provider_failure');
    const failed = sessionFailedLog(logs)!;
    expect(failed['proxyFailureOutcome']).toBe('exhausted');
    expect(failed['failureReason']).toBe('transient_provider_failure');
  });

  it.each(['repair', 'implementation.build'] as const)('keeps the missing verdict distinct from observed proxy status for %s', async step => {
    const error = new ProviderProtocolError('missing_structured_result', 'No verdict.');
    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: async function* () { yield await Promise.reject<ClaudeNativeEvent>(error); }
    });
    const { input } = makeSessionInput();
    const { environment } = input.runInput;
    const scoped = { ...input, runInput: { ...input.runInput, environment: {
      ...environment, context: { ...environment.context, run: { ...environment.context.run, currentStep: step } }
    } } };
    const thrown = await drainExpectingThrow(adapter.startSession(withProxyEvidence(scoped, {
      upstreamOrigin: 'https://gateway.example.test', status: 503, attempt: 3, outcome: 'exhausted',
      elapsedMs: 60000, responseStarted: false, bodyBytesStreamed: 0
    })));
    if (step === 'repair') expect(thrown).toMatchObject({
      failureReason: 'structured_result_missing', safeDetails: { status: 503 }
    });
    else expect(thrown).toBe(error);
  });

  it('classifies a mid_stream proxy drop as transient', async () => {
    const evidence: ProxyUpstreamFailureRecord = {
      upstreamOrigin: 'https://gateway.example.test',
      attempt: 1,
      outcome: 'mid_stream',
      elapsedMs: 1200,
      responseStarted: true,
      bodyBytesStreamed: 4096
    };
    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: async function* () { yield await Promise.reject<ClaudeNativeEvent>(new Error('stream dropped')); }
    });
    const { input } = makeSessionInput();
    const thrown = await drainExpectingThrow(adapter.startSession(withProxyEvidence(input, evidence)));
    expect(thrown).toBeInstanceOf(ClassifiedProviderFailureError);
    expect((thrown as ClassifiedProviderFailureError).failureReason).toBe('transient_provider_failure');
  });

  it('does not classify as transient when there is no unrecovered proxy evidence (recovered blip then unrelated crash)', async () => {
    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: async function* () { yield await Promise.reject<ClaudeNativeEvent>(new Error('unrelated crash')); }
    });
    const { input } = makeSessionInput();
    const thrown = await drainExpectingThrow(adapter.startSession(withProxyEvidence(input, undefined)));
    expect(thrown).not.toBeInstanceOf(ClassifiedProviderFailureError);
  });

  it('does not treat a retrying record as qualifying evidence', async () => {
    const evidence: ProxyUpstreamFailureRecord = {
      upstreamOrigin: 'https://gateway.example.test',
      attempt: 1,
      outcome: 'retrying',
      elapsedMs: 250,
      responseStarted: false,
      bodyBytesStreamed: 0
    };
    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: async function* () { yield await Promise.reject<ClaudeNativeEvent>(new Error('crash')); }
    });
    const { input } = makeSessionInput();
    const thrown = await drainExpectingThrow(adapter.startSession(withProxyEvidence(input, evidence)));
    expect(thrown).not.toBeInstanceOf(ClassifiedProviderFailureError);
  });

  it('keeps a permanent classified failure even when proxy evidence exists', async () => {
    const evidence: ProxyUpstreamFailureRecord = {
      upstreamOrigin: 'https://gateway.example.test',
      attempt: 2,
      outcome: 'exhausted',
      elapsedMs: 60000,
      responseStarted: false,
      bodyBytesStreamed: 0
    };
    const authError = Object.assign(new Error('unauthorized'), { name: 'AuthenticationError', status: 401 });
    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: async function* () { yield await Promise.reject<ClaudeNativeEvent>(authError); }
    });
    const { input } = makeSessionInput();
    const thrown = await drainExpectingThrow(adapter.startSession(withProxyEvidence(input, evidence)));
    expect(thrown).toBeInstanceOf(ClassifiedProviderFailureError);
    expect((thrown as ClassifiedProviderFailureError).failureReason).toBe('provider_auth_failed');
  });

  it('redacts a sentinel secret in an error message from the session_failed log', async () => {
    const { logs, logger } = makeLogger();
    const leaky = Object.assign(new Error('provider error sk-test-secret /Users/mark/private raw SDK diagnostic'), { name: 'StreamError' });
    const adapter = createClaudeAgentAdapter({
      launchClaudeSession: async function* () { yield await Promise.reject<ClaudeNativeEvent>(leaky); },
      logger
    });
    const { input } = makeSessionInput();
    await drainExpectingThrow(adapter.startSession(input));
    const serialized = JSON.stringify(logs);
    expectNoSentinels(serialized);
  });
});


describe('Claude subscription authentication', () => {
  it('uses host sign-in with API/gateway settings masked even when inherited from the parent', async () => {
    const launches: ClaudeSessionLaunchOptions[] = [];
    vi.stubEnv('ANTHROPIC_API_KEY', 'parent-api-key');
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
    try {
      const adapter = createClaudeAgentAdapter({ authentication: 'subscription', probeSubscriptionAuth: async () => true,
        launchClaudeSession: async function* (options) { launches.push(options); yield { type: 'result', result: { output: 'OK' } }; } });
      expect(adapter.adapterId).toBe('claude-agent-sdk-subscription');
      expect(adapter.credentialRequirement).toBe('external');
      const { input } = makeSessionInput({ profile: makeProfile({ model: { provider: 'anthropic', model: 'sonnet' } }) });
      await collect((await adapter.startSession(input)).events);
      expect(launches).toHaveLength(1);
      for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK']) {
        expect(launches[0]?.env?.[key]).toBe('');
      }
      expect(launches[0]?.options).toMatchObject({ model: 'sonnet', settingSources: [], settings: { forceLoginMethod: 'claudeai', apiKeyHelper: '' } });
    } finally { vi.unstubAllEnvs(); }
  });
  it('fails before inference when subscription sign-in is unavailable', async () => {
    const launch = vi.fn(async function* () { yield { type: 'result' }; });
    const adapter = createClaudeAgentAdapter({ authentication: 'subscription', probeSubscriptionAuth: async () => false, launchClaudeSession: launch });
    const { input } = makeSessionInput();
    await expect(collect((await adapter.startSession(input)).events)).rejects.toMatchObject({ failureReason: 'provider_auth_failed' });
    expect(launch).not.toHaveBeenCalled();
  });
  it('rejects a gateway endpoint on a subscription profile', () => {
    const adapter = createClaudeAgentAdapter({ authentication: 'subscription' });
    const { input } = makeSessionInput({ profile: makeProfile({ endpoint: { baseUrl: 'https://gateway.invalid' } }) });
    expect(() => adapter.startSession(input)).toThrow('Subscription profiles cannot');
  });
});


describe('Claude reasoning effort', () => {
  it.each(['low', 'medium', 'high'] as const)('passes %s effort and adaptive thinking to the SDK without a degradation', async effort => {
    const profile = makeProfile({ inferenceSettings: { reasoningEffort: effort }, endpoint: { requiredAlterations: { inferenceSettings: ['reasoningEffort'] } } });
    const { input: baseInput } = makeSessionInput({ profile });
    const input = { ...baseInput, connection: makeConnection(profile, {
      CLAUDE_CODE_EFFORT_LEVEL: 'max', MAX_THINKING_TOKENS: '0', CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING: '1'
    }).connection };
    const { launch, calls } = fakeLaunch([{ type: 'result', result: { output: '' } }]);
    const session = await createClaudeAgentAdapter({ launchClaudeSession: launch }).startSession(input);
    await collect(session.events);
    expect(calls[0]?.options).toMatchObject({ effort, thinking: { type: 'adaptive' } });
    expect(calls[0]?.env?.CLAUDE_CODE_EFFORT_LEVEL).toBe(effort);
    expect(calls[0]?.env?.MAX_THINKING_TOKENS).toBe('');
    expect(calls[0]?.env?.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING).toBe('');
    const metadata = await session.metadata;
    expect(metadata.degradedCapabilities.some(d => d.capability === 'inference_setting:reasoningEffort')).toBe(false);
  });
  it('keeps unconfigured reasoning at the provider default', async () => {
    const { input } = makeSessionInput();
    const { launch, calls } = fakeLaunch([{ type: 'result', result: { output: '' } }]);
    const session = await createClaudeAgentAdapter({ launchClaudeSession: launch }).startSession(input);
    await collect(session.events);
    expect(calls[0]?.options?.effort).toBeUndefined();
    expect(calls[0]?.env?.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
  });
});

describe('Claude provider cancellation', () => {
  function gate() {
    let open!: () => void;
    const promise = new Promise<void>(resolve => { open = resolve; });
    return { promise, open };
  }

  it('aborts the existing launch signal before removing session-owned skills', async () => {
    const resolvedSkills = (await resolveSkills(['mm:planning'])).resolved;
    const { input } = makeSessionInput({ resolvedSkills });
    const entered = gate();
    const release = gate();
    let plugin!: string;
    let launchSignal: AbortSignal | undefined;
    let skillsPresentAtAbort = false;
    const adapter = createClaudeAgentAdapter({
      async *launchClaudeSession(opts) {
        plugin = (opts.options?.plugins as Array<{ path: string }>)[0]!.path;
        launchSignal = opts.signal;
        opts.signal?.addEventListener('abort', () => { skillsPresentAtAbort = existsSync(plugin); }, { once: true });
        expect(opts).not.toHaveProperty('abortController');
        entered.open();
        await release.promise;
        yield { type: 'result', result: { output: 'late' } };
      }
    });
    const session = await adapter.startSession(input);
    const stream = collect(session.events);
    const settled = stream.catch(() => undefined);
    try {
      await Promise.race([entered.promise, stream.then(() => { throw new Error('Launch did not run.'); })]);
      await session.close?.();
      expect(launchSignal?.aborted).toBe(true);
      expect(skillsPresentAtAbort).toBe(true);
      expect(existsSync(plugin)).toBe(false);
    } finally {
      release.open();
      await settled;
    }
  });

  it.each(['fresh_only', 'retained'] as const)('aborts the SDK query-local controller for %s', async mode => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'claude-stop-query-'));
    const entered = gate();
    const release = gate();
    let controller: AbortController | undefined;
    const { input } = makeSessionInput({ repoRoot: cwd, scratchRoot: cwd });
    const adapter = createClaudeAgentAdapter({
      async *queryClaudeSdk({ options }) {
        controller = options?.['abortController'] as AbortController;
        entered.open();
        await release.promise;
        yield { type: 'result', subtype: 'success', result: 'late' };
      }
    });
    const session = await adapter.startSession({ ...input, runInput: { ...input.runInput, nativeConversation: mode === 'retained'
      ? { mode, protectedHistoryRoots: [cwd + '-private'], verifyLaunch: async () => true, completed: vi.fn() }
      : { mode, verifiedNonPersistence: true } } });
    const stream = collect(session.events);
    const settled = stream.catch(() => undefined);
    try {
      await Promise.race([entered.promise, stream.then(() => { throw new Error('Query did not run.'); })]);
      expect(controller).toBeInstanceOf(AbortController);
      expect(controller?.signal.aborted).toBe(false);
      await session.close?.();
      expect(controller?.signal.aborted).toBe(true);
    } finally {
      release.open();
      await settled;
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('does not bill previous Claude requests or terminal aggregates when a live query is reused', async () => {
    const assistant = (requestId: string | undefined, messageId: string, read: number, write: number) => ({
      type: 'assistant', session_id: 'root', parent_tool_use_id: null, request_id: requestId,
      message: { id: messageId, model: 'claude-sonnet-4-6', content: [{ type: 'text', text: messageId }],
        usage: { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: read, cache_creation_input_tokens: write } }
    });
    const result = (read: number, write: number, input = 10, output = 20) => ({
      type: 'result', subtype: 'success', session_id: 'root', result: 'OK',
      usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: read, cache_creation_input_tokens: write },
      modelUsage: { 'claude-sonnet-4-6': { inputTokens: input, outputTokens: output, cacheReadInputTokens: read, cacheCreationInputTokens: write } }
    });
    const packets = [
      { type: 'system', subtype: 'init', session_id: 'root' },
      assistant('req-1', 'msg-1', 100, 50), result(100, 50),
      assistant(undefined, 'msg-1', 100, 50), assistant('req-1', 'alternate-old', 100, 50),
      { ...assistant('replayed', 'flagged', 100, 50), isReplay: true }, assistant('req-2', 'msg-2', 7, 9), result(107, 59),
      assistant('req-2', 'msg-2', 7, 9), result(200, 99),
      assistant('req-3', 'msg-3', 8, 4), result(208, 103, 12, 25)
    ];
    const query = vi.fn(() => ({
      close: vi.fn(),
      async next() { return { value: packets.shift(), done: false }; }
    }));
    vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({ query }));
    const { input } = makeSessionInput();
    const adapter = createClaudeAgentAdapter();
    let resource: { close(): void } | undefined;
    try {
      const usage = [];
      for (let turn = 0; turn < 4; turn++) {
        const session = await adapter.startSession({ ...input, runInput: { ...input.runInput,
          nativeConversation: { mode: 'in_memory', ...(resource ? { resource } : {}), verifyLaunch: async () => true,
            ready: live => { resource = live; } } } });
        const events = await collect(session.events);
        if (turn === 1) expect(events.filter(event => event.type === 'runner_assistant_turn')).toHaveLength(1);
        usage.push((await session.metadata).tokenUsage);
        await session.close?.();
      }
      expect(query).toHaveBeenCalledOnce();
      expect(usage[0]).toMatchObject({ usage: { coverage: 'complete', totals: { cacheRead: 100, cacheWrite: 50 } } });
      expect(usage[1]).toMatchObject({ usage: { coverage: 'partial', totals: { cacheRead: 7, cacheWrite: 9 } } });
      expect(usage[2]).toMatchObject({ available: false });
      expect(usage[3]).toMatchObject({ usage: { coverage: 'complete', totals: { freshInput: 2, cacheRead: 8, cacheWrite: 4, output: 5 } } });
    } finally {
      resource?.close();
      vi.doUnmock('@anthropic-ai/claude-agent-sdk');
    }
  });

  it('keeps a completed in-memory query for reuse and closes it on active-turn cancel', async () => {
    const entered = gate();
    const release = gate();
    const close = vi.fn(() => release.open());
    let controller: AbortController | undefined;
    let read = 0;
    const query = vi.fn(({ options }: { options: { abortController: AbortController } }) => {
      controller = options.abortController;
      return {
        close,
        async next() {
          if (++read === 1) return { value: { type: 'system', subtype: 'init', session_id: 'root' }, done: false };
          if (read === 2) return { value: { type: 'result', subtype: 'success', session_id: 'root', result: 'OK' }, done: false };
          entered.open();
          await release.promise;
          return { done: true };
        }
      };
    });
    vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({ query }));
    try {
      const { input } = makeSessionInput();
      const adapter = createClaudeAgentAdapter();
      const ready = vi.fn();
      const native = { mode: 'in_memory' as const, verifyLaunch: async () => true, ready };
      const first = await adapter.startSession({ ...input, runInput: { ...input.runInput, nativeConversation: native } });
      await collect(first.events);
      const resource = ready.mock.calls[0]?.[0];
      expect(resource).toBeDefined();
      await first.close?.();
      expect(controller?.signal.aborted).toBe(false);
      expect(close).not.toHaveBeenCalled();

      const second = await adapter.startSession({
        ...input, runInput: { ...input.runInput, nativeConversation: { ...native, resource } }
      });
      const stream = collect(second.events);
      const settled = stream.catch(() => undefined);
      try {
        await Promise.race([entered.promise, stream.then(() => { throw new Error('Reused query did not run.'); })]);
        await second.close?.();
        expect(controller?.signal.aborted).toBe(true);
        expect(close).toHaveBeenCalledOnce();
        expect(query).toHaveBeenCalledOnce();
      } finally {
        release.open();
        await settled;
      }
    } finally {
      vi.doUnmock('@anthropic-ai/claude-agent-sdk');
    }
  });
});
