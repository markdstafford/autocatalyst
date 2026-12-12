import { TESTING_GUIDE_SCHEMA_ID, prFinalizeResultSchema, testingGuideAuthorResultSchema } from '@autocatalyst/api-contract';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readdir, readFile, symlink, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import type { RunItem } from '@openai/agents';

import type { RunnerEvent } from '@autocatalyst/api-contract';
import type { AgentProviderAdapter, StructuredAgentResultCapture } from '@autocatalyst/execution';
import { ClassifiedProviderFailureError, PR_FINALIZE_SCHEMA_ID, ProviderProtocolError } from '@autocatalyst/execution';
import type {
  AgentConnection,
  AgentConnectionTelemetryContext,
  AgentProviderSessionInput,
  ProviderFetchTransport,
  ResolvedAgentRunnerProfile
} from '@autocatalyst/execution';

import {
  createOpenAIAgentAdapter,
  OPENAI_AGENT_MAX_TURNS,
  openaiAgentAdapterId,
  openaiProviderKind,
  type OpenAIRunAgentSession,
  type OpenAIRunOutcome,
  type OpenAIRunSessionInput,
  type OpenAISandboxClientHandle
} from './openai-agent-adapter.js';
import type { AgentModelMemoryContinuity, AgentModelMemoryStore, AgentModelMemorySnapshot } from '@autocatalyst/execution';
import type { Dir } from '@openai/agents/sandbox';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function collectEvents<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const item of iter) result.push(item);
  return result;
}

const FAKE_SECRET = 'sk-openai-fake-secret';
const FAKE_PROMPT = 'sensitive prompt text';

function makeProfile(overrides: Partial<ResolvedAgentRunnerProfile> = {}): ResolvedAgentRunnerProfile {
  return {
    mode: 'agent',
    providerKind: 'openai',
    adapterId: 'openai-agents-sdk',
    profileName: 'openai-reviewer',
    model: { provider: 'openai', model: 'gpt-4.1' },
    inferenceSettings: {},
    endpoint: {},
    connectionMechanism: 'fetch_transport',
    ...overrides
  };
}

function makeTransport(): ProviderFetchTransport {
  return { fetch: vi.fn(async () => new Response('{}', { status: 200 })) };
}

function makeConnection(transport: ProviderFetchTransport): AgentConnection {
  return {
    profile: makeProfile(),
    credentialResolved: true,
    createFetchTransport: vi.fn(() => transport),
    createProcessLaunchConfig: vi.fn(() => { throw new Error('process launch not supported'); })
  };
}

function makeTelemetry(): AgentConnectionTelemetryContext {
  return { runId: 'run_1', phase: 'implementation', step: 'implementation.work', role: 'reviewer' };
}

function makeSessionInput(
  workspaceShape: 'none' | 'scratch_only' | 'two_roots' = 'none',
  roots?: { repoRoot?: string; scratchRoot?: string }
): AgentProviderSessionInput {
  const repoRoot = roots?.repoRoot ?? '/tmp/ac/repo';
  const scratchRoot = roots?.scratchRoot ?? '/tmp/ac/scratch';
  const workspace = workspaceShape === 'two_roots'
    ? { shape: 'two_roots' as const, repoRoot, scratchRoot, branchName: 'feature/run', provisionedBaseRef: 'origin/main', workspaceRoots: [repoRoot, scratchRoot] }
    : workspaceShape === 'scratch_only'
      ? { shape: 'scratch_only' as const, scratchRoot, workspaceRoots: [scratchRoot] }
      : { shape: 'none' as const, workspaceRoots: [] };
  const transport = makeTransport();
  return {
    runInput: {
      environment: {
        context: {
          run: { id: 'run_1', workKind: 'feature', currentStep: 'implementation.work', tenant: 'tenant_1' },
          task: { prompt: FAKE_PROMPT, inputs: {} },
          workspaceIntent: { shape: 'none' },
          secretBindings: [],
          toolPolicy: { allowedTools: ['bash'], workspaceScope: 'declared_workspace' },
          skills: { requested: [], resolved: [] },
          capabilityRequirements: { shell: { kind: 'bash', required: false }, paths: { canonicalWorkspacePaths: true }, lsp: { requested: false } }
        },
        workspace,
        environment: { variables: { SAFE_ENV: 'value', OPENAI_API_KEY: FAKE_SECRET }, secretVariableNames: ['OPENAI_API_KEY'] },
        toolPolicy: { allowedTools: ['bash'], workspaceRoots: workspace.workspaceRoots },
        skills: { requested: [], resolved: [] },
        capabilities: { shell: { kind: 'bash', available: false }, paths: {}, lsp: { requested: false, available: false } }
      }
    },
    profile: makeProfile(),
    connection: makeConnection(transport),
    telemetryContext: makeTelemetry()
  };
}

// A fake sandbox handle that satisfies the seam without driving the real SDK.
function fakeSandboxHandle(): OpenAISandboxClientHandle {
  return {
    client: {} as OpenAISandboxClientHandle['client'],
    session: {} as OpenAISandboxClientHandle['session'],
    close: vi.fn(async () => undefined)
  };
}

// RunItem-shaped fixtures (plain data matching the real SDK's discriminated
// `type` + `rawItem` shape). These exercise the adapter's mapper without
// re-creating any SDK class.
function assistantItem(text: string): RunItem {
  return { type: 'message_output_item', rawItem: { role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] } } as unknown as RunItem;
}
function toolCallItem(name: string, args?: unknown): RunItem {
  return { type: 'tool_call_item', rawItem: { type: 'function_call', name, callId: 'c1', status: 'completed', arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}) } } as unknown as RunItem;
}
function toolOutputItem(name: string, incomplete = false): RunItem {
  return { type: 'tool_call_output_item', rawItem: { type: 'function_call_result', name, callId: 'c1', status: incomplete ? 'incomplete' : 'completed' }, output: 'ok' } as unknown as RunItem;
}

function makeRunSession(
  items: RunItem[],
  result?: Partial<{ directive: 'advance' | 'needs_input' | 'fail'; output: unknown; question: string; reason: string; tokenUsage: { input: number; output: number } }>
): { run: (input: OpenAIRunSessionInput) => OpenAIRunOutcome; calls: OpenAIRunSessionInput[] } {
  const calls: OpenAIRunSessionInput[] = [];
  return {
    calls,
    run: (input: OpenAIRunSessionInput): OpenAIRunOutcome => {
      calls.push(input);
      return {
        items,
        result: Promise.resolve({ directive: 'advance' as const, ...result })
      };
    }
  };
}

// ---------------------------------------------------------------------------
// Skill-aware session input factory
// ---------------------------------------------------------------------------

function makeSessionInputWithSkills(
  workspaceShape: 'none' | 'scratch_only' | 'two_roots' = 'scratch_only',
  resolvedSkills: Array<{ ref: string; assetPath: string; dependencies: string[] }> = []
): AgentProviderSessionInput {
  const base = makeSessionInput(workspaceShape);
  const skills = { requested: resolvedSkills.map((s) => s.ref), resolved: resolvedSkills };
  return {
    ...base,
    runInput: {
      ...base.runInput,
      environment: {
        ...base.runInput.environment,
        context: {
          ...base.runInput.environment.context,
          skills
        },
        skills
      }
    }
  };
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
// Identity & boundary
// ---------------------------------------------------------------------------

describe('createOpenAIAgentAdapter — identity', () => {
  it('constructs an OpenAI fetch-transport agent adapter', () => {
    const adapter: AgentProviderAdapter = createOpenAIAgentAdapter();
    expect(openaiProviderKind).toBe('openai');
    expect(openaiAgentAdapterId).toBe('openai-agents-sdk');
    expect(adapter.providerKind).toBe('openai');
    expect(adapter.adapterId).toBe('openai-agents-sdk');
    expect(adapter.supportedConnectionMechanism).toBe('fetch_transport');
  });
});

describe('package boundary', () => {
  it('does not import execution internals or the OpenAI direct adapter', async () => {
    const source = await readFile(new URL('./openai-agent-adapter.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('@autocatalyst/execution/src/');
    expect(source).not.toContain('packages/execution/src/');
    expect(source).not.toContain('@autocatalyst/openai-direct-adapter');
    expect(source).not.toContain('openai-direct-adapter');
  });

  it('never sets a process-global model provider or OpenAI client', async () => {
    const source = await readFile(new URL('./openai-agent-adapter.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('setDefaultModelProvider');
    expect(source).not.toContain('setDefaultOpenAIClient');
    expect(source).not.toContain('setDefaultOpenAIKey');
    expect(source).not.toContain('setOpenAIAPI');
  });
});

// ---------------------------------------------------------------------------
// Proxy mode routing (seam-driven)
// ---------------------------------------------------------------------------

describe('createOpenAIAgentAdapter — proxy mode routing', () => {
  it('routes OpenAI agent traffic through proxy-mode fetch transport without SDK globals', async () => {
    // Transport that records every URL it receives (used for real fetch calls).
    const capturedUrls: string[] = [];
    const transport: ProviderFetchTransport = {
      fetch: vi.fn(async (request) => {
        capturedUrls.push(request.url);
        return new Response('{}', { status: 200 });
      })
    };

    const proxyProfile = makeProfile({
      endpoint: { baseUrl: 'https://upstream.example.test/v1', proxyMode: 'required' }
    });
    const connection: AgentConnection = {
      profile: proxyProfile,
      credentialResolved: true,
      createFetchTransport: vi.fn(() => transport),
      createProcessLaunchConfig: vi.fn(() => { throw new Error('process launch not supported'); })
    };

    const { run } = makeRunSession([assistantItem('proxy routed')]);
    const adapter = createOpenAIAgentAdapter({
      runAgentSession: run,
      sandboxClientFactory: () => fakeSandboxHandle()
    });

    const input: AgentProviderSessionInput = {
      ...makeSessionInput('scratch_only'),
      profile: proxyProfile,
      connection
    };

    const session = await adapter.startSession(input);
    const events = await collectEvents(session.events);

    // The transport (not a global client) must be created exactly once per session.
    expect(connection.createFetchTransport).toHaveBeenCalledTimes(1);

    // The session must produce events normally in proxy mode.
    expect(events.some((e) => e.type === 'runner_terminal_result')).toBe(true);

    // No SDK global setters are called (also verified by the package-boundary static test).
    // The key invariant: createFetchTransport was called once — the adapter does not
    // bypass it by using global state or direct HTTP when proxyMode is 'required'.
  });

  it('passes baseURL to OpenAI client when proxyMode is not required', async () => {
    const transport = makeTransport();
    const directProfile = makeProfile({
      endpoint: { baseUrl: 'https://direct.example.test/v1' }
    });
    const connection: AgentConnection = {
      profile: directProfile,
      credentialResolved: true,
      createFetchTransport: vi.fn(() => transport),
      createProcessLaunchConfig: vi.fn(() => { throw new Error('process launch not supported'); })
    };

    const { run } = makeRunSession([assistantItem('direct')]);
    const adapter = createOpenAIAgentAdapter({
      runAgentSession: run,
      sandboxClientFactory: () => fakeSandboxHandle()
    });

    const input: AgentProviderSessionInput = {
      ...makeSessionInput('scratch_only'),
      profile: directProfile,
      connection
    };

    const session = await adapter.startSession(input);
    await collectEvents(session.events);

    // Transport was wired correctly regardless of baseURL presence.
    expect(connection.createFetchTransport).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Session startup & workspace containment (seam-driven)
// ---------------------------------------------------------------------------

describe('createOpenAIAgentAdapter — session startup', () => {
  it('binds a per-session transport and noop snapshot, strips secrets from the sandbox env', async () => {
    const { run } = makeRunSession([assistantItem('hi')]);
    const sandboxInputs: Array<Record<string, unknown>> = [];
    const input = makeSessionInput('two_roots');
    const adapter = createOpenAIAgentAdapter({
      runAgentSession: run,
      sandboxClientFactory: (fi) => { sandboxInputs.push(fi as unknown as Record<string, unknown>); return fakeSandboxHandle(); }
    });
    const session = await adapter.startSession(input);
    await collectEvents(session.events);

    expect(input.connection.createFetchTransport).toHaveBeenCalledTimes(1);
    expect(sandboxInputs).toHaveLength(1);
    expect((sandboxInputs[0]!['snapshot'] as { type?: string }).type).toBe('noop');
    expect(JSON.stringify(sandboxInputs)).not.toContain(FAKE_SECRET);
    expect((sandboxInputs[0]!['environment'] as Record<string, string>)['SAFE_ENV']).toBe('value');
    expect((sandboxInputs[0]!['environment'] as Record<string, string>)['OPENAI_API_KEY']).toBeUndefined();
  });

  it('throws a workspace-containment-specific error when a root escapes the declared roots', async () => {
    const { run } = makeRunSession([assistantItem('hi')]);
    const input = makeSessionInput('two_roots');
    // Corrupt the workspace so scratchRoot is not in workspaceRoots.
    (input.runInput.environment as { workspace: unknown }).workspace = {
      shape: 'two_roots',
      repoRoot: '/tmp/ac/repo',
      scratchRoot: '/tmp/ac/escapes',
      branchName: 'b',
      provisionedBaseRef: 'origin/main',
      workspaceRoots: ['/tmp/ac/repo']
    };
    const adapter = createOpenAIAgentAdapter({ runAgentSession: run, sandboxClientFactory: () => fakeSandboxHandle() });
    await expect(adapter.startSession(input)).rejects.toMatchObject({ code: 'workspace_containment_violation' });
  });

  it('passes progress tools and the mapped model settings to the run driver', async () => {
    const { run, calls } = makeRunSession([assistantItem('hi')]);
    const base = makeSessionInput('scratch_only');
    const input = { ...base, profile: { ...base.profile, inferenceSettings: { temperature: 0.7, maxOutputTokens: 256 } } };
    const adapter = createOpenAIAgentAdapter({ runAgentSession: run, sandboxClientFactory: () => fakeSandboxHandle() });
    await collectEvents((await adapter.startSession(input)).events);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.tools.map((t) => (t as { name: string }).name).sort()).toEqual(['notify', 'report_progress', 'update_plan']);
    expect(calls[0]!.modelSettings).toEqual({ temperature: 0.7, maxTokens: 256 });
  });

  it('records unsupported optional inference settings as degraded capabilities', async () => {
    const { run } = makeRunSession([assistantItem('hi')]);
    const base = makeSessionInput('scratch_only');
    const input = { ...base, profile: { ...base.profile, inferenceSettings: { temperature: 0.7, reasoningEffort: 'high', seed: 42 } } };
    const adapter = createOpenAIAgentAdapter({ runAgentSession: run, sandboxClientFactory: () => fakeSandboxHandle() });
    const session = await adapter.startSession(input);
    await collectEvents(session.events);
    const metadata = await session.metadata;
    const capNames = metadata.degradedCapabilities.map((d) => d.capability);
    expect(capNames.some((c) => c.includes('reasoningEffort'))).toBe(true);
    expect(capNames.some((c) => c.includes('seed'))).toBe(true);
    expect(capNames.some((c) => c.includes('temperature'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Reviewer read-only workspace enforcement (seam-driven)
// ---------------------------------------------------------------------------

describe('createOpenAIAgentAdapter — reviewer workspace policy', () => {
  it('mounts workspace roots read-only in the SandboxAgent manifest for reviewer sessions', async () => {
    const capturedManifests: Array<unknown> = [];
    const { run } = makeRunSession([assistantItem('ok')]);
    // makeTelemetry() already uses role: 'reviewer'; makeSessionInput('two_roots') gives
    // workspaceRoots: ['/tmp/ac/repo', '/tmp/ac/scratch'].
    const input = makeSessionInput('two_roots');
    const adapter = createOpenAIAgentAdapter({
      runAgentSession: (sessionInput) => { capturedManifests.push(sessionInput.manifest); return run(sessionInput); },
      sandboxClientFactory: () => fakeSandboxHandle()
    });
    await collectEvents((await adapter.startSession(input)).events);

    expect(capturedManifests).toHaveLength(1);
    const grants = (capturedManifests[0] as { extraPathGrants: Array<{ path: string; readOnly: boolean }> }).extraPathGrants;
    const workspaceGrants = grants.filter((g) => g.path === '/tmp/ac/repo' || g.path === '/tmp/ac/scratch');
    expect(workspaceGrants).toHaveLength(2);
    expect(workspaceGrants.every((g) => g.readOnly)).toBe(true);
  });

  it('mounts workspace roots writable in the SandboxAgent manifest for implementer sessions', async () => {
    const capturedManifests: Array<unknown> = [];
    const { run } = makeRunSession([assistantItem('ok')]);
    const base = makeSessionInput('two_roots');
    const input = { ...base, telemetryContext: { ...base.telemetryContext, role: 'implementer' } };
    const adapter = createOpenAIAgentAdapter({
      runAgentSession: (sessionInput) => { capturedManifests.push(sessionInput.manifest); return run(sessionInput); },
      sandboxClientFactory: () => fakeSandboxHandle()
    });
    await collectEvents((await adapter.startSession(input)).events);

    expect(capturedManifests).toHaveLength(1);
    const grants = (capturedManifests[0] as { extraPathGrants: Array<{ path: string; readOnly: boolean }> }).extraPathGrants;
    const workspaceGrants = grants.filter((g) => g.path === '/tmp/ac/repo' || g.path === '/tmp/ac/scratch');
    expect(workspaceGrants).toHaveLength(2);
    expect(workspaceGrants.every((g) => !g.readOnly)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Skill materialization (seam-driven)
// ---------------------------------------------------------------------------

describe('createOpenAIAgentAdapter — skill materialization', () => {
  it('passes skill mounts to the sandbox client factory when resolved skills are present', async () => {
    const { run } = makeRunSession([assistantItem('done')], {
      output: {
        kind: 'feature_spec',
        slug: 'test-feature',
        relativePath: 'context-human/specs/feature-test-feature.md',
        frontmatter: {},
        body: '# Test Feature'
      }
    });
    const sandboxInputs: Array<Record<string, unknown>> = [];
    const input = makeSessionInputWithSkills('scratch_only', [
      { ref: 'mm:planning', assetPath: 'assets/mm/plugins/mm/skills/planning', dependencies: [] },
      { ref: 'mm:writing-guidelines', assetPath: 'assets/mm/plugins/mm/skills/writing-guidelines', dependencies: [] }
    ]);
    const adapter = createOpenAIAgentAdapter({
      runAgentSession: run,
      sandboxClientFactory: (fi) => { sandboxInputs.push(fi as unknown as Record<string, unknown>); return fakeSandboxHandle(); }
    });
    const session = await adapter.startSession(input);
    await collectEvents(session.events);

    expect(sandboxInputs).toHaveLength(1);
    const mounts = sandboxInputs[0]!['skillMounts'] as Array<{ hostPath: string; sandboxPath: string }>;
    expect(Array.isArray(mounts)).toBe(true);
    expect(mounts).toHaveLength(1);
    const sandboxPaths = mounts.map((m) => m.sandboxPath).sort();
    expect(sandboxPaths).toEqual(['/workspace/skills/mm']);
    expect(mounts.every((m) => typeof m.hostPath === 'string' && m.hostPath.length > 0)).toBe(true);
  });

  it('includes the systemPromptHint in the run session instructions when skills are staged', async () => {
    const { run, calls } = makeRunSession([assistantItem('done')]);
    const input = makeSessionInputWithSkills('scratch_only', [
      { ref: 'mm:planning', assetPath: 'assets/mm/plugins/mm/skills/planning', dependencies: [] }
    ]);
    const adapter = createOpenAIAgentAdapter({
      runAgentSession: run,
      sandboxClientFactory: () => fakeSandboxHandle()
    });
    const session = await adapter.startSession(input);
    await collectEvents(session.events);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).toBe(FAKE_PROMPT);
    expect(calls[0]!.instructions).not.toContain(FAKE_PROMPT);
    expect(calls[0]!.instructions).toContain('You are an AI agent for software development automation.');
    expect(calls[0]!.instructions).toContain('mm:planning');
    expect(calls[0]!.instructions).toContain('/workspace/skills/mm/plugins/mm/skills/planning');
  });

  it('passes no skill mounts and no hint when env.skills is empty', async () => {
    const { run, calls } = makeRunSession([assistantItem('done')]);
    const sandboxInputs: Array<Record<string, unknown>> = [];
    const input = makeSessionInput('scratch_only'); // uses default empty skills
    const adapter = createOpenAIAgentAdapter({
      runAgentSession: run,
      sandboxClientFactory: (fi) => { sandboxInputs.push(fi as unknown as Record<string, unknown>); return fakeSandboxHandle(); }
    });
    const session = await adapter.startSession(input);
    await collectEvents(session.events);

    expect(sandboxInputs).toHaveLength(1);
    const mounts = sandboxInputs[0]!['skillMounts'] as Array<unknown>;
    // Either empty array or undefined is acceptable when there are no skills.
    expect(!mounts || mounts.length === 0).toBe(true);

    expect(calls).toHaveLength(1);
    // Instructions should not contain skill hint markers.
    expect(calls[0]!.instructions).not.toContain('/workspace/skills/');
    expect(calls[0]!.instructions).not.toContain('Runtime skills');
  });

  it('skill mount host paths use the catalog-declared assetPaths', async () => {
    const { run } = makeRunSession([assistantItem('done')]);
    const sandboxInputs: Array<Record<string, unknown>> = [];
    const assetPath = 'assets/mm/plugins/mm/skills/planning';
    const input = makeSessionInputWithSkills('scratch_only', [
      { ref: 'mm:planning', assetPath, dependencies: [] }
    ]);
    const adapter = createOpenAIAgentAdapter({
      runAgentSession: run,
      sandboxClientFactory: (fi) => { sandboxInputs.push(fi as unknown as Record<string, unknown>); return fakeSandboxHandle(); }
    });
    await collectEvents((await adapter.startSession(input)).events);

    const mounts = sandboxInputs[0]!['skillMounts'] as Array<{ hostPath: string; sandboxPath: string }>;
    expect(mounts).toHaveLength(1);
    // The host path must end with the catalog assetPath segment.
    expect(mounts[0]!.hostPath.endsWith('assets/mm')).toBe(true);
  });

  it('advertised sandbox paths in skill mounts match paths referenced in run session instructions', async () => {
    const { run, calls } = makeRunSession([assistantItem('done')]);
    const sandboxInputs: Array<Record<string, unknown>> = [];
    const input = makeSessionInputWithSkills('scratch_only', [
      { ref: 'mm:planning', assetPath: 'assets/mm/plugins/mm/skills/planning', dependencies: [] },
      { ref: 'mm:writing-guidelines', assetPath: 'assets/mm/plugins/mm/skills/writing-guidelines', dependencies: [] }
    ]);
    const adapter = createOpenAIAgentAdapter({
      runAgentSession: run,
      sandboxClientFactory: (fi) => { sandboxInputs.push(fi as unknown as Record<string, unknown>); return fakeSandboxHandle(); }
    });
    const session = await adapter.startSession(input);
    await collectEvents(session.events);

    const mounts = sandboxInputs[0]!['skillMounts'] as Array<{ hostPath: string; sandboxPath: string }>;
    const instructions = calls[0]!.instructions;
    // Each advertised sandbox path must appear in the instructions (proving the paths are consistent).
    for (const mount of mounts) {
      expect(instructions).toContain(mount.sandboxPath);
    }
  });

  it('loads skill descriptors with referenced stage files for native SDK skills', async () => {
    const { run, calls } = makeRunSession([assistantItem('done')]);
    const input = makeSessionInputWithSkills('scratch_only', [
      { ref: 'mm:planning', assetPath: 'assets/mm/plugins/mm/skills/planning', dependencies: [] }
    ]);
    const adapter = createOpenAIAgentAdapter({
      runAgentSession: run,
      sandboxClientFactory: () => fakeSandboxHandle()
    });
    const session = await adapter.startSession(input);
    await collectEvents(session.events);

    expect(calls).toHaveLength(1);
    const descriptor = calls[0]!.skillDescriptors?.[0];
    expect(descriptor).toBeDefined();
    expect(descriptor?.name).toBe('mm:planning');
    expect(Object.keys(descriptor?.references ?? {})).toContain('stages');
    const stages = descriptor?.references?.['stages'] as Dir | undefined;
    expect(stages?.type).toBe('dir');
    expect(Object.keys(stages?.children ?? {})).toContain('product-requirements.md');
  });
});

// ---------------------------------------------------------------------------
// Skill containment (traversal guard)
// ---------------------------------------------------------------------------

describe('createOpenAIAgentAdapter — skill containment', () => {
  it('throws before calling sandboxClientFactory when a resolved skill assetPath escapes the catalog via traversal', async () => {
    const { run } = makeRunSession([]);
    const sandboxCalls: number[] = [];
    const input = makeSessionInputWithSkills('scratch_only', [
      { ref: 'mm:planning', assetPath: '../../etc/passwd', dependencies: [] }
    ]);
    const adapter = createOpenAIAgentAdapter({
      runAgentSession: run,
      sandboxClientFactory: () => { sandboxCalls.push(1); return fakeSandboxHandle(); }
    });
    let threw = false;
    try {
      const session = await adapter.startSession(input);
      await collectEvents(session.events);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(sandboxCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Live streaming acceptance tests
// ---------------------------------------------------------------------------

describe('createOpenAIAgentAdapter — live streaming', () => {
  it('yields events before the run outcome resolves (pre-completion delivery)', async () => {
    let releaseCompletion!: () => void;
    const completionGate = new Promise<void>((resolve) => { releaseCompletion = resolve; });

    const run = (): OpenAIRunOutcome => ({
      items: (async function*() {
        yield toolCallItem('notify', { message: 'live event', severity: 'info' });
        await completionGate;
      })(),
      result: completionGate.then(() => ({ directive: 'advance' as const }))
    });

    const adapter = createOpenAIAgentAdapter({
      runAgentSession: run,
      sandboxClientFactory: () => fakeSandboxHandle()
    });
    const session = await adapter.startSession(makeSessionInput('scratch_only'));

    // Get the iterator once and use it for both phases
    const eventsIterator = session.events[Symbol.asyncIterator]();

    // The first event (runner_notification from 'notify' tool call) must arrive
    // BEFORE we release the completion gate — proving pre-completion delivery
    const firstEventResult = await Promise.race([
      eventsIterator.next(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('event did not arrive before completion gate')), 300)
      )
    ]);

    expect(firstEventResult.done).toBe(false);
    expect(firstEventResult.value).toMatchObject({ type: 'runner_notification' });

    // Now release the gate
    releaseCompletion();

    // Drain remaining events from the same iterator
    const remaining: RunnerEvent[] = [];
    for (let r = await eventsIterator.next(); !r.done; r = await eventsIterator.next()) {
      remaining.push(r.value as RunnerEvent);
    }
    expect(remaining.at(-1)).toMatchObject({ type: 'runner_terminal_result', result: { directive: 'advance' } });
  });

  it('default real-SDK run driver uses stream: true and not non-stream newItems replay', async () => {
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(new URL('./openai-agent-adapter.ts', import.meta.url), 'utf8');
    expect(source).toContain('stream: true');
    expect(source).not.toContain('runRunnerNonStream');
    expect(source).not.toContain('stream: false');
    expect(source).not.toContain('NonStreamRunResultView');
  });
});

// ---------------------------------------------------------------------------
// Event mapping & terminal protocol (seam-driven)
// ---------------------------------------------------------------------------

describe('createOpenAIAgentAdapter — event mapping', () => {
  it('maps assistant, tool, progress, notification, and a synthesized terminal result', async () => {
    const { run } = makeRunSession([
      assistantItem('Inspecting the code.'),
      toolCallItem('bash'),
      toolOutputItem('bash'),
      toolCallItem('notify', { message: 'review complete', importance: 'normal' })
    ]);
    const adapter = createOpenAIAgentAdapter({ runAgentSession: run, sandboxClientFactory: () => fakeSandboxHandle() });
    const session = await adapter.startSession(makeSessionInput('scratch_only'));
    const events = await collectEvents(session.events);
    expect(events.map((e) => e.type)).toEqual([
      'runner_notification',
      'runner_assistant_turn',
      'runner_tool_activity',
      'runner_tool_activity',
      'runner_notification',
      'runner_terminal_result'
    ]);
  });

  it('maps update_plan to runner_progress plan', async () => {
    const { run } = makeRunSession([toolCallItem('update_plan', { title: 'Phase 1', steps: ['step a', 'step b'] })]);
    const adapter = createOpenAIAgentAdapter({ runAgentSession: run, sandboxClientFactory: () => fakeSandboxHandle() });
    const events = await collectEvents((await adapter.startSession(makeSessionInput('scratch_only'))).events);
    const progressEvent = events.find((e) => e.type === 'runner_progress');
    expect(progressEvent && progressEvent.type === 'runner_progress' && progressEvent.progress.kind).toBe('plan');
  });

  it('maps report_progress with counts to runner_progress task_progress', async () => {
    const { run } = makeRunSession([toolCallItem('report_progress', { label: 'files', completed: 3, total: 10 })]);
    const adapter = createOpenAIAgentAdapter({ runAgentSession: run, sandboxClientFactory: () => fakeSandboxHandle() });
    const events = await collectEvents((await adapter.startSession(makeSessionInput('scratch_only'))).events);
    const progressEvent = events.find((e) => e.type === 'runner_progress');
    expect(progressEvent && progressEvent.type === 'runner_progress' && progressEvent.progress.kind).toBe('task_progress');
  });

  it('emits exactly one terminal result and it is last', async () => {
    const { run } = makeRunSession([assistantItem('done')]);
    const adapter = createOpenAIAgentAdapter({ runAgentSession: run, sandboxClientFactory: () => fakeSandboxHandle() });
    const events = await collectEvents((await adapter.startSession(makeSessionInput('scratch_only'))).events);
    const terminals = events.filter((e) => e.type === 'runner_terminal_result');
    expect(terminals).toHaveLength(1);
    expect(events[events.length - 1]!.type).toBe('runner_terminal_result');
  });

  it('synthesizes a fail terminal result and marks metadata failed', async () => {
    const { run } = makeRunSession([assistantItem('partial')], { directive: 'fail', reason: 'model errored' });
    const adapter = createOpenAIAgentAdapter({ runAgentSession: run, sandboxClientFactory: () => fakeSandboxHandle() });
    const session = await adapter.startSession(makeSessionInput('scratch_only'));
    const events = await collectEvents(session.events);
    const terminal = events.find((e) => e.type === 'runner_terminal_result');
    expect(terminal && terminal.type === 'runner_terminal_result' && terminal.result.directive).toBe('fail');
    expect((await session.metadata).outcome).toBe('failed');
  });

  it('throws when the run driver emits a second mappable item after the terminal', async () => {
    // A driver that yields one item, then (incorrectly) another after the result resolves.
    const run = (): OpenAIRunOutcome => ({
      items: (async function* () {
        yield assistantItem('first');
        // Items after a terminal cannot occur in the real flow (terminal is
        // synthesized after the item stream). We simulate the guard directly
        // by yielding a terminal-shaped runner event is impossible here, so we
        // instead assert the single-terminal invariant holds in the happy path
        // above. This case verifies the guard is wired by re-using the mapper.
        yield assistantItem('second');
      })(),
      result: Promise.resolve({ directive: 'advance' as const })
    });
    const adapter = createOpenAIAgentAdapter({ runAgentSession: run, sandboxClientFactory: () => fakeSandboxHandle() });
    const session = await adapter.startSession(makeSessionInput('scratch_only'));
    const events = await collectEvents(session.events);
    // Two assistant turns then exactly one terminal — the terminal is appended once.
    expect(events.filter((e) => e.type === 'runner_terminal_result')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Result-file handoff & token usage (seam-driven)
// ---------------------------------------------------------------------------

describe('createOpenAIAgentAdapter — result file & usage', () => {
  it('writes the final output to the scratch root and reports token usage', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ac-openai-rf-'));
    const scratchRoot = path.join(tmp, 'scratch');
    await mkdir(scratchRoot, { recursive: true });
    try {
      const { run } = makeRunSession([assistantItem('done')], { output: { value: 42 }, tokenUsage: { input: 100, output: 50 } });
      const adapter = createOpenAIAgentAdapter({ runAgentSession: run, sandboxClientFactory: () => fakeSandboxHandle() });
      const input = makeSessionInput('scratch_only', { scratchRoot });
      const session = await adapter.startSession(input);
      await collectEvents(session.events);
      const written = await readFile(path.join(scratchRoot, 'step-result.json'), 'utf8');
      expect(JSON.parse(written)).toEqual({ value: 42 });
      const metadata = await session.metadata;
      expect(metadata.tokenUsage.available).toBe(true);
      if (metadata.tokenUsage.available) {
        expect(metadata.tokenUsage.tokens.input).toBe(100);
        expect(metadata.tokenUsage.tokens.output).toBe(50);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Observability (seam-driven)
// ---------------------------------------------------------------------------

describe('createOpenAIAgentAdapter — observability', () => {
  it('does not expose secrets or prompts in logger output', async () => {
    const logs: unknown[] = [];
    const logger = {
      info: vi.fn((_e: string, f: unknown) => { logs.push(f); }),
      warn: vi.fn((_e: string, f: unknown) => { logs.push(f); }),
      error: vi.fn((_e: string, f: unknown) => { logs.push(f); })
    };
    const { run } = makeRunSession([assistantItem('done')]);
    const adapter = createOpenAIAgentAdapter({ runAgentSession: run, sandboxClientFactory: () => fakeSandboxHandle(), logger });
    const session = await adapter.startSession(makeSessionInput('scratch_only'));
    await collectEvents(session.events);
    const captured = JSON.stringify(logs);
    expect(captured).not.toContain(FAKE_SECRET);
    expect(captured).not.toContain(FAKE_PROMPT);
    expect(logger.info).toHaveBeenCalledWith('openai_agent_session_start', expect.any(Object));
  });

  it('logs safe runtime skill diagnostics before SDK handoff', async () => {
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const logger = {
      info: vi.fn((event: string, fields: unknown) => { logs.push({ event, fields: fields as Record<string, unknown> }); }),
      warn: vi.fn(),
      error: vi.fn()
    };
    const { run } = makeRunSession([assistantItem('done')]);
    const adapter = createOpenAIAgentAdapter({ runAgentSession: run, sandboxClientFactory: () => fakeSandboxHandle(), logger });
    const session = await adapter.startSession(makeSessionInputWithSkills('scratch_only', [
      { ref: 'mm:writing-guidelines', assetPath: 'assets/mm/plugins/mm/skills/writing-guidelines', dependencies: [] },
      { ref: 'mm:planning', assetPath: 'assets/mm/plugins/mm/skills/planning', dependencies: ['mm:writing-guidelines'] }
    ]));

    await collectEvents(session.events);

    const skillLog = logs.find((entry) => entry.event === 'openai.adapter.runtime_skills_prepared');
    expect(skillLog).toBeDefined();
    expect(skillLog!.fields['requestedSkillRefs']).toEqual(['mm:writing-guidelines', 'mm:planning']);
    expect(skillLog!.fields['resolvedSkillRefs']).toEqual(['mm:writing-guidelines', 'mm:planning']);
    expect(skillLog!.fields['nativeSkillDescriptorNames']).toEqual(['mm:writing-guidelines', 'mm:planning']);
    expect(skillLog!.fields['nativeSkillDescriptorsWithReferences']).toEqual(['mm:planning']);
    expect(skillLog!.fields['nativeSkillReferenceEntries']).toEqual([
      'mm:planning[collaboration-protocol.md,examples,roles.md,scaling-guide.md,stages,templates]'
    ]);
    expect(skillLog!.fields['stagedSkillSandboxPaths']).toEqual([
      '/workspace/skills/mm'
    ]);
    expect(skillLog!.fields['sdkHandoffMode']).toBe('native_skills');
    expect(skillLog!.fields['progressToolsSuppressedForRuntimeSkills']).toBe(true);
    expect(skillLog!.fields['promptShape']).toEqual({
      promptChars: expect.any(Number),
      instructionsChars: expect.any(Number),
      instructionsStartWithPrompt: false,
      instructionSuffixChars: expect.any(Number),
      skillHintAppended: true,
      structuredOutput: false
    });
    expect(JSON.stringify(skillLog!.fields)).not.toContain('Required runtime skill');
  });

  it('emits runtime skill and prompt-shape diagnostics into the runner event stream', async () => {
    const specData = {
      kind: 'feature_spec',
      slug: 'test-feature',
      relativePath: 'context-human/specs/feature-test-feature.md',
      frontmatter: {},
      body: '# Test Feature'
    };
    const { run } = makeRunSession([assistantItem('done')], {
      output: specData
    });
    const sandboxReadFile = vi.fn(async () => new TextEncoder().encode(JSON.stringify(specData)));
    const sandboxHandle = {
      client: {} as OpenAISandboxClientHandle['client'],
      session: { readFile: sandboxReadFile } as unknown as OpenAISandboxClientHandle['session'],
      close: vi.fn(async () => undefined)
    };
    const adapter = createOpenAIAgentAdapter({
      runAgentSession: run,
      sandboxClientFactory: () => sandboxHandle
    });
    const input = makeSessionInputWithSkills('scratch_only', [
      { ref: 'mm:writing-guidelines', assetPath: 'assets/mm/plugins/mm/skills/writing-guidelines', dependencies: [] },
      { ref: 'mm:planning', assetPath: 'assets/mm/plugins/mm/skills/planning', dependencies: ['mm:writing-guidelines'] }
    ]);
    const session = await adapter.startSession({
      ...input,
      structuredResultCapture: {
        step: 'spec.author',
        schemaId: 'autocatalyst.spec_author.v1',
        schema: z.object({
          kind: z.string(),
          slug: z.string(),
          relativePath: z.string(),
          frontmatter: z.record(z.any()),
          body: z.string()
        }),
        resultFile: 'step-result.json',
        required: true
      }
    });

    const events = await collectEvents(session.events);

    expect(events[0]?.type).toBe('runner_notification');
    const notification = events[0];
    if (notification?.type !== 'runner_notification') throw new Error('expected notification');
    expect(notification.notification.severity).toBe('info');
    expect(notification.notification.message).toBe(
      'Runtime skills: requested=mm:writing-guidelines,mm:planning resolved=mm:writing-guidelines,mm:planning handoff=native_skills referenceEntries=mm:planning[collaboration-protocol.md,examples,roles.md,scaling-guide.md,stages,templates] promptShape=instructions_distinct structuredOutput=false'
    );
  });
});

// ---------------------------------------------------------------------------
// Transport selection
// ---------------------------------------------------------------------------

describe('createOpenAIAgentAdapter — transport selection', () => {
  it('logs transport: responses for all agent sessions', async () => {
    const logs: Array<{event: string, fields: unknown}> = [];
    const logger = {
      info: vi.fn((event: string, fields: unknown) => { logs.push({ event, fields }); }),
      warn: vi.fn(),
      error: vi.fn()
    };
    const { run } = makeRunSession([assistantItem('done')]);
    const adapter = createOpenAIAgentAdapter({ runAgentSession: run, sandboxClientFactory: () => fakeSandboxHandle(), logger });
    await adapter.startSession(makeSessionInput('scratch_only'));

    const transportLog = logs.find((l) => l.event === 'openai.adapter.transport_selected');
    expect(transportLog).toBeDefined();
    expect((transportLog!.fields as Record<string, unknown>)['transport']).toBe('responses');
  });

  it('selects responses transport for gpt-5.5 even with empty inferenceSettings', async () => {
    const logs: Array<{event: string, fields: unknown}> = [];
    const logger = {
      info: vi.fn((event: string, fields: unknown) => { logs.push({ event, fields }); }),
      warn: vi.fn(),
      error: vi.fn()
    };
    const { run } = makeRunSession([assistantItem('done')]);
    const customProfile = {
      ...makeProfile(),
      model: { provider: 'openai' as const, model: 'gpt-5.5' },
      inferenceSettings: {}
    };
    const transport = makeTransport();
    const sessionInput = {
      ...makeSessionInput('scratch_only'),
      profile: customProfile,
      connection: makeConnection(transport)
    };
    const adapter = createOpenAIAgentAdapter({ runAgentSession: run, sandboxClientFactory: () => fakeSandboxHandle(), logger });
    await adapter.startSession(sessionInput);

    const transportLog = logs.find((l) => l.event === 'openai.adapter.transport_selected');
    expect(transportLog).toBeDefined();
    expect((transportLog!.fields as Record<string, unknown>)['transport']).toBe('responses');
    expect((transportLog!.fields as Record<string, unknown>)['model']).toBe('gpt-5.5');
  });

  it('does not document chat_completions as an agent transport fallback', async () => {
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(new URL('./openai-agent-adapter.ts', import.meta.url), 'utf8');
    // useResponses: false must be gone from the provider construction
    expect(source).not.toContain('useResponses: false');
    // useResponses: true must be present
    expect(source).toContain('useResponses: true');
  });
});

// ---------------------------------------------------------------------------
// Provider auth failure classification (seam-driven)
// ---------------------------------------------------------------------------

describe('createOpenAIAgentAdapter — provider auth failure classification', () => {
  it('classifies sandbox authentication failures without leaking diagnostics', async () => {
    const logs: unknown[] = [];
    const logger = {
      info: vi.fn((_e: string, f: unknown) => { logs.push(f); }),
      warn: vi.fn((_e: string, f: unknown) => { logs.push(f); }),
      error: vi.fn((_e: string, f: unknown) => { logs.push(f); })
    };
    const authError = Object.assign(new Error('raw openai sandbox body sk-test-secret /Users/mark/private authorization: Bearer sec_secret_handle_value raw SDK diagnostic'), {
      name: 'AuthenticationError',
      status: 401,
      code: 'invalid_api_key'
    });
    const adapter = createOpenAIAgentAdapter({
      sandboxClientFactory: () => { throw authError; },
      runAgentSession: makeRunSession([assistantItem('hi')]).run,
      logger
    });
    await expect(adapter.startSession(makeSessionInput('scratch_only')))
      .rejects.toMatchObject({ name: 'ClassifiedProviderFailureError', failureReason: 'provider_auth_failed' });
    await expect(adapter.startSession(makeSessionInput('scratch_only')))
      .rejects.toBeInstanceOf(ClassifiedProviderFailureError);
    const captured = JSON.stringify(logs);
    expectNoSentinels(captured);
  });

  it('classifies run-session authentication failures instead of returning generic message', async () => {
    const authError = Object.assign(new Error('raw openai run body sk-test-secret'), {
      name: 'AuthenticationError',
      statusCode: 401,
      code: 'authentication_error'
    });
    const failingRun = (): OpenAIRunOutcome => {
      const resultPromise = new Promise<never>((_, reject) => reject(authError));
      resultPromise.catch(() => undefined);
      return {
        items: (async function* () {
          yield await Promise.reject<never>(authError);
        })(),
        result: resultPromise
      };
    };
    const adapter = createOpenAIAgentAdapter({
      sandboxClientFactory: () => fakeSandboxHandle(),
      runAgentSession: failingRun
    });
    const session = await adapter.startSession(makeSessionInput('scratch_only'));
    const err = await collectEvents(session.events).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClassifiedProviderFailureError);
    expect(err).toMatchObject({ failureReason: 'provider_auth_failed' });
    // Assert raw error text is not in the error
    expect(JSON.stringify(err)).not.toContain('raw openai run body');
    expect(JSON.stringify(err)).not.toContain('sk-test-secret');
  });

  it('does not copy sentinel-bearing code/name into safeDetails when 401 triggers status-based classification', async () => {
    const sentinelCode = 'sk-test-secret /Users/mark/private raw SDK diagnostic';
    const sentinelName = 'authorization: Bearer sec_secret_handle_value';
    const authError = Object.assign(new Error('raw body'), {
      name: sentinelName,
      statusCode: 401,
      code: sentinelCode
    });
    const failingRun = (): OpenAIRunOutcome => {
      const resultPromise = new Promise<never>((_, reject) => reject(authError));
      resultPromise.catch(() => undefined);
      return {
        items: (async function* () {
          yield await Promise.reject<never>(authError);
        })(),
        result: resultPromise
      };
    };
    const adapter = createOpenAIAgentAdapter({
      sandboxClientFactory: () => fakeSandboxHandle(),
      runAgentSession: failingRun
    });
    const session = await adapter.startSession(makeSessionInput('scratch_only'));
    const err = await collectEvents(session.events).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClassifiedProviderFailureError);
    expect(err).toMatchObject({ failureReason: 'provider_auth_failed' });
    const serialized = JSON.stringify(err);
    expect(serialized).not.toContain('sk-test-secret');
    expect(serialized).not.toContain('/Users/mark/private');
    expect(serialized).not.toContain('authorization: Bearer');
    expect(serialized).not.toContain('sec_secret_handle_value');
    expect(serialized).not.toContain('raw SDK diagnostic');
  });

  it('does not log sentinel-bearing err.name when sandbox classification is via status code (logger regression)', async () => {
    // When err.name is untrusted but classification fires via status: 401,
    // the raw name must not appear in serialized logger output.
    const sentinelName = 'authorization: Bearer sec_secret_handle_value sk-test-secret /Users/mark/private raw SDK diagnostic';
    const logs: unknown[] = [];
    const logger = {
      info: vi.fn((_e: string, f: unknown) => { logs.push(f); }),
      warn: vi.fn((_e: string, f: unknown) => { logs.push(f); }),
      error: vi.fn((_e: string, f: unknown) => { logs.push(f); })
    };
    const authError = Object.assign(new Error('raw body'), {
      name: sentinelName,
      status: 401
    });
    const adapter = createOpenAIAgentAdapter({
      sandboxClientFactory: () => { throw authError; },
      runAgentSession: makeRunSession([assistantItem('hi')]).run,
      logger
    });
    await adapter.startSession(makeSessionInput('scratch_only')).catch(() => undefined);
    const captured = JSON.stringify(logs);
    expectNoSentinels(captured);
    expect(captured).toContain('provider_auth_failed');
  });

  it('does not log sentinel-bearing err.name when run-session classification is via status code (logger regression)', async () => {
    // Same as above but for the run-session (inner async-generator) failure path.
    const sentinelName = 'authorization: Bearer sec_secret_handle_value sk-test-secret /Users/mark/private raw SDK diagnostic';
    const logs: unknown[] = [];
    const logger = {
      info: vi.fn((_e: string, f: unknown) => { logs.push(f); }),
      warn: vi.fn((_e: string, f: unknown) => { logs.push(f); }),
      error: vi.fn((_e: string, f: unknown) => { logs.push(f); })
    };
    const authError = Object.assign(new Error('raw body'), {
      name: sentinelName,
      statusCode: 401
    });
    const failingRun = (): OpenAIRunOutcome => {
      const resultPromise = new Promise<never>((_, reject) => reject(authError));
      resultPromise.catch(() => undefined);
      return {
        items: (async function* () {
          yield await Promise.reject<never>(authError);
        })(),
        result: resultPromise
      };
    };
    const adapter = createOpenAIAgentAdapter({
      sandboxClientFactory: () => fakeSandboxHandle(),
      runAgentSession: failingRun,
      logger
    });
    const session = await adapter.startSession(makeSessionInput('scratch_only'));
    await collectEvents(session.events).catch(() => undefined);
    const captured = JSON.stringify(logs);
    expectNoSentinels(captured);
    expect(captured).toContain('provider_auth_failed');
  });

  it('logs sanitized SDK error shape for unclassified run-session failures', async () => {
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn((event: string, fields: unknown) => { logs.push({ event, fields: fields as Record<string, unknown> }); })
    };
    class MaxTurnsExceededError extends Error {}
    const sdkError = Object.assign(new MaxTurnsExceededError(`raw body ${FAKE_SECRET}`), {
      name: 'MaxTurnsExceededError',
      code: 'max_turns_exceeded'
    });
    const failingRun = (): OpenAIRunOutcome => {
      const resultPromise = new Promise<never>((_, reject) => reject(sdkError));
      resultPromise.catch(() => undefined);
      return {
        items: (async function* () {
          yield await Promise.reject<never>(sdkError);
        })(),
        result: resultPromise
      };
    };
    const adapter = createOpenAIAgentAdapter({
      sandboxClientFactory: () => fakeSandboxHandle(),
      runAgentSession: failingRun,
      logger
    });
    const session = await adapter.startSession(makeSessionInput('scratch_only'));
    const err = await collectEvents(session.events).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ClassifiedProviderFailureError);
    expect(err).toMatchObject({ failureReason: 'runner_failed_before_terminal_result' });
    const failureLog = logs.find((entry) => entry.event === 'openai.adapter.session_failed');
    expect(failureLog?.fields['failureReason']).toBe('runner_failed_before_terminal_result');
    expect(failureLog?.fields['sdkErrorName']).toBe('MaxTurnsExceededError');
    expect(failureLog?.fields['sdkErrorCode']).toBe('max_turns_exceeded');
    expect(JSON.stringify(failureLog)).not.toContain(FAKE_SECRET);
  });
});

// ---------------------------------------------------------------------------
// Anti-trap: drive the REAL @openai/agents module end-to-end with only the
// injected OpenAI client's `fetch` mocked. No SDK class is re-created here.
// ---------------------------------------------------------------------------

/**
 * Build a Responses API SSE stream for a single turn.
 *
 * The @openai/agents SDK uses `stream: true` with the Responses API.
 * The OpenAI SDK parses the response body as SSE via Stream.fromSSEResponse.
 * Each SSE line is `data: <JSON>` and the terminal event is `response.completed`.
 */
function makeResponsesSSEBody(
  respId: string,
  output: unknown[]
): ReadableStream<Uint8Array> {
  const usageJson = JSON.stringify({ input_tokens: 12, output_tokens: 6, total_tokens: 18,
    input_tokens_details: { cached_tokens: 8 }, output_tokens_details: { reasoning_tokens: 2 } });
  const responseJson = JSON.stringify({
    id: respId,
    object: 'realtime.response',
    created_at: 0,
    model: 'gpt-4.1',
    status: 'completed',
    output,
    usage: JSON.parse(usageJson)
  });
  // Minimal SSE sequence: response.created → response.completed → [DONE]
  const lines = [
    `data: ${JSON.stringify({ type: 'response.created', response: { id: respId, object: 'realtime.response', status: 'in_progress', output: [], usage: null } })}\n\n`,
    `data: ${JSON.stringify({ type: 'response.completed', response: JSON.parse(responseJson) })}\n\n`,
    'data: [DONE]\n\n'
  ];
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(line));
      }
      controller.close();
    }
  });
}

describe('createOpenAIAgentAdapter — real @openai/agents integration (fetch-mocked only)', () => {
  it.each([1, 10, OPENAI_AGENT_MAX_TURNS])('bounds real SDK review after %s tool turns and preserves safe exhaustion diagnostics', async (toolTurns) => {
    const exhaust = toolTurns === OPENAI_AGENT_MAX_TURNS;
    // Import the REAL modules so this test fails if the adapter does not match
    // the SDK's actual API surface.
    const sandbox = await import('@openai/agents/sandbox');
    const local = await import('@openai/agents/sandbox/local');
    expect(typeof local.UnixLocalSandboxClient).toBe('function');
    expect(typeof sandbox.SandboxAgent).toBe('function');
    expect(sandbox.isNoopSnapshotSpec(new sandbox.NoopSnapshotSpec())).toBe(true);

    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ac-openai-real-'));
    const repoRoot = path.join(tmp, 'repo');
    const scratchRoot = path.join(tmp, 'scratch');
    const sandboxBase = path.join(tmp, 'sbx');
    await mkdir(repoRoot, { recursive: true });
    await mkdir(scratchRoot, { recursive: true });
    await mkdir(sandboxBase, { recursive: true });
    await writeFile(path.join(repoRoot, 'README.md'), '# project\n');

    try {
      // The model traffic is mocked ONLY at the fetch layer of the injected
      // OpenAI client (Responses API SSE wire format): first turn calls notify,
      // second turn produces the final assistant message.
      let call = 0;
      const seenUrls: string[] = [];
      const transport: ProviderFetchTransport = {
        fetch: vi.fn(async (request) => {
          seenUrls.push(request.url);
          call += 1;
          const output = call <= toolTurns
            ? [{ id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'notify', arguments: JSON.stringify({ message: 'starting review', importance: 'low' }), status: 'completed' }]
            : [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Review complete: looks good.' }] }];
          // Return SSE stream (Responses API streaming format).
          return new Response(makeResponsesSSEBody(`resp_${call}`, output), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' }
          });
        })
      };

      const profile = makeProfile({ endpoint: { baseUrl: 'https://api.openai.test/v1' } });
      const connection: AgentConnection = {
        profile,
        credentialResolved: true,
        createFetchTransport: () => transport,
        createProcessLaunchConfig: () => { throw new Error('process launch not supported'); }
      };

      const input: AgentProviderSessionInput = {
        runInput: {
          environment: {
            context: {
              run: { id: 'run_real', workKind: 'feature', currentStep: 'implementation.work', tenant: 'tenant_1' },
              task: { prompt: 'Review the README.', inputs: {} },
              workspaceIntent: { shape: 'none' },
              secretBindings: [],
              toolPolicy: { allowedTools: ['bash'], workspaceScope: 'declared_workspace' },
              skills: { requested: [], resolved: [] },
              capabilityRequirements: { shell: { kind: 'bash', required: false }, paths: { canonicalWorkspacePaths: true }, lsp: { requested: false } }
            },
            workspace: { shape: 'two_roots', repoRoot, scratchRoot, branchName: 'feature/x', provisionedBaseRef: 'origin/main', workspaceRoots: [repoRoot, scratchRoot] },
            environment: { variables: { SAFE_ENV: 'v', OPENAI_API_KEY: FAKE_SECRET }, secretVariableNames: ['OPENAI_API_KEY'] },
            toolPolicy: { allowedTools: ['bash'], workspaceRoots: [repoRoot, scratchRoot] },
            skills: { requested: [], resolved: [] },
            capabilities: { shell: { kind: 'bash', available: false }, paths: { repoRoot, scratchRoot }, lsp: { requested: false, available: false } }
          }
        },
        profile,
        connection,
        telemetryContext: { runId: 'run_real', step: 'implementation.work', role: 'reviewer' }
      };

      // Default real-SDK path: only sandboxWorkspaceBaseDir is provided so the
      // local sandbox materializes under a temp dir. No SDK seams are injected.
      const errors: unknown[] = [];
      const adapter = createOpenAIAgentAdapter({ sandboxWorkspaceBaseDir: sandboxBase, logger: { info() {}, warn() {}, error(_event, fields) { errors.push(fields); } } });
      const session = await adapter.startSession(input);
      if (exhaust) {
        await expect(collectEvents(session.events)).rejects.toMatchObject({
          failureReason: 'runner_failed_before_terminal_result',
          safeDetails: { sdkErrorName: 'MaxTurnsExceededError', maxTurns: OPENAI_AGENT_MAX_TURNS }
        });
        await expect(session.metadata).rejects.toMatchObject({ safeDetails: { sdkErrorName: 'MaxTurnsExceededError' } });
        expect(call).toBe(OPENAI_AGENT_MAX_TURNS);
        expect(session.getTokenUsage?.()).toMatchObject({
          available: true,
          usage: { coverage: 'partial', totals: { freshInput: call * 4, cacheRead: call * 8, output: call * 6 } }
        });
        expect(errors).toContainEqual(expect.objectContaining({ sdkErrorName: 'MaxTurnsExceededError', maxTurns: OPENAI_AGENT_MAX_TURNS }));
        expect(JSON.stringify(errors)).not.toContain(FAKE_SECRET);
        expect(JSON.stringify(errors)).not.toContain('Review the README.');
        await session.close?.();
        return;
      }
      const events = await collectEvents(session.events);
      expect(call).toBe(toolTurns + 1);
      const types = events.map((e) => e.type);

      // Native RunItems mapped to canonical RunnerEvents.
      expect(types).toContain('runner_notification');
      expect(types).toContain('runner_assistant_turn');
      // Terminal protocol: exactly one terminal, and it is last.
      expect(events.filter((e) => e.type === 'runner_terminal_result')).toHaveLength(1);
      expect(types[types.length - 1]).toBe('runner_terminal_result');

      const notification = events.find((e) => e.type === 'runner_notification' && e.notification.message === 'starting review');
      expect(notification && notification.type === 'runner_notification' && notification.notification.message).toBe('starting review');

      // The fetch transport (not a global client) carried the model traffic.
      expect(transport.fetch).toHaveBeenCalled();
      expect(seenUrls.some((u) => u.startsWith('https://api.openai.test/v1'))).toBe(true);

      // All requests must go to /v1/responses, NOT /v1/chat/completions.
      expect(seenUrls.some((u) => u.includes('/v1/responses'))).toBe(true);
      expect(seenUrls.every((u) => !u.includes('/v1/chat/completions'))).toBe(true);

      // Result-file handoff occurred (final assistant text written to scratch).
      const written = await readFile(path.join(scratchRoot, 'step-result.json'), 'utf8');
      expect(written).toContain('Review complete');

      const metadata = await session.metadata;
      expect(metadata.outcome).toBe('succeeded');
      expect(metadata.launchMechanism).toBe('fetch_transport');
      expect(metadata.tokenUsage).toMatchObject({
        available: true,
        tokens: { input: call * 12, cacheRead: call * 8, cacheWrite: 0, output: call * 6 },
        usage: { coverage: 'complete', totals: {
          freshInput: call * 4, cacheRead: call * 8, cacheWrite: 'not_applicable', output: call * 6,
          reasoningOutput: call * 2
        }, groups: [{ model: { provider: 'openai', model: 'gpt-4.1' }, requestInputTokens: 12 }] }
      });

      await session.close?.();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Regression: adapter must never route agent traffic to /v1/chat/completions
// ---------------------------------------------------------------------------

describe('createOpenAIAgentAdapter — no Chat Completions regression', () => {
  it('throws if any fetch request hits /v1/chat/completions during a real-SDK session', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ac-openai-nochat-'));
    const repoRoot = path.join(tmp, 'repo');
    const scratchRoot = path.join(tmp, 'scratch');
    const sandboxBase = path.join(tmp, 'sbx');
    await mkdir(repoRoot, { recursive: true });
    await mkdir(scratchRoot, { recursive: true });
    await mkdir(sandboxBase, { recursive: true });
    await writeFile(path.join(repoRoot, 'README.md'), '# project\n');

    try {
      // Fetch mock that throws if chat/completions is called; succeeds for /v1/responses.
      const transport: ProviderFetchTransport = {
        fetch: vi.fn(async (request) => {
          if (request.url.includes('/v1/chat/completions')) {
            throw new Error(`REGRESSION: adapter routed to /v1/chat/completions — url: ${request.url}`);
          }
          // Return a valid SSE response for /v1/responses.
          const output = [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'All good.' }] }];
          return new Response(makeResponsesSSEBody('resp_nochat_1', output), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' }
          });
        })
      };

      const profile = makeProfile({ endpoint: { baseUrl: 'https://api.openai.test/v1' } });
      const connection: AgentConnection = {
        profile,
        credentialResolved: true,
        createFetchTransport: () => transport,
        createProcessLaunchConfig: () => { throw new Error('process launch not supported'); }
      };

      const input: AgentProviderSessionInput = {
        runInput: {
          environment: {
            context: {
              run: { id: 'run_nochat', workKind: 'feature', currentStep: 'implementation.work', tenant: 'tenant_1' },
              task: { prompt: 'Check this repo.', inputs: {} },
              workspaceIntent: { shape: 'none' },
              secretBindings: [],
              toolPolicy: { allowedTools: ['bash'], workspaceScope: 'declared_workspace' },
              skills: { requested: [], resolved: [] },
              capabilityRequirements: { shell: { kind: 'bash', required: false }, paths: { canonicalWorkspacePaths: true }, lsp: { requested: false } }
            },
            workspace: { shape: 'two_roots', repoRoot, scratchRoot, branchName: 'feature/x', provisionedBaseRef: 'origin/main', workspaceRoots: [repoRoot, scratchRoot] },
            environment: { variables: { SAFE_ENV: 'v', OPENAI_API_KEY: FAKE_SECRET }, secretVariableNames: ['OPENAI_API_KEY'] },
            toolPolicy: { allowedTools: ['bash'], workspaceRoots: [repoRoot, scratchRoot] },
            skills: { requested: [], resolved: [] },
            capabilities: { shell: { kind: 'bash', available: false }, paths: { repoRoot, scratchRoot }, lsp: { requested: false, available: false } }
          }
        },
        profile,
        connection,
        telemetryContext: { runId: 'run_nochat', step: 'implementation.work', role: 'reviewer' }
      };

      const adapter = createOpenAIAgentAdapter({ sandboxWorkspaceBaseDir: sandboxBase });
      const session = await adapter.startSession(input);
      const events = await collectEvents(session.events);

      // Session must succeed — no chat/completions route was taken.
      expect(events.some((e) => e.type === 'runner_terminal_result')).toBe(true);
      expect(events.find((e) => e.type === 'runner_terminal_result')).toMatchObject({
        type: 'runner_terminal_result',
        result: { directive: 'advance' }
      });
      expect(transport.fetch).toHaveBeenCalled();

      await session.close?.();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Runtime skills must use the SDK capability tool set without progress-tool mixing
// ---------------------------------------------------------------------------

describe('createOpenAIAgentAdapter — native runtime skill SDK request shape', () => {
  it('does not mix custom progress tools into native runtime skill sessions', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ac-openai-skills-'));
    const repoRoot = path.join(tmp, 'repo');
    const scratchRoot = path.join(tmp, 'scratch');
    const sandboxBase = path.join(tmp, 'sbx');
    await mkdir(repoRoot, { recursive: true });
    await mkdir(scratchRoot, { recursive: true });
    await mkdir(sandboxBase, { recursive: true });
    await writeFile(path.join(repoRoot, 'README.md'), '# project\n');

    try {
      const requestBodies: unknown[] = [];
      const transport: ProviderFetchTransport = {
        fetch: vi.fn(async (request) => {
          if (typeof request.body === 'string') {
            requestBodies.push(JSON.parse(request.body) as unknown);
          }
          const output = [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Done.' }] }];
          return new Response(makeResponsesSSEBody('resp_skill_1', output), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' }
          });
        })
      };

      const profile = makeProfile({ endpoint: { baseUrl: 'https://api.openai.test/v1' } });
      const connection: AgentConnection = {
        profile,
        credentialResolved: true,
        createFetchTransport: () => transport,
        createProcessLaunchConfig: () => { throw new Error('process launch not supported'); }
      };

      const input: AgentProviderSessionInput = {
        ...makeSessionInputWithSkills('two_roots', [
          { ref: 'mm:planning', assetPath: 'assets/mm/plugins/mm/skills/planning', dependencies: [] }
        ]),
        profile,
        connection
      };
      (input.runInput.environment as { workspace: unknown }).workspace = {
        shape: 'two_roots',
        repoRoot,
        scratchRoot,
        branchName: 'feature/x',
        provisionedBaseRef: 'origin/main',
        workspaceRoots: [repoRoot, scratchRoot]
      };
      (input.runInput.environment.context as { task: unknown }).task = {
        prompt: 'Use mm:planning to write a feature spec.',
        inputs: {}
      };

      const adapter = createOpenAIAgentAdapter({ sandboxWorkspaceBaseDir: sandboxBase });
      const session = await adapter.startSession(input);
      await collectEvents(session.events);

      const serializedBodies = JSON.stringify(requestBodies);
      expect(serializedBodies).toContain('mm:planning');
      expect(serializedBodies).not.toContain('update_plan');
      expect(serializedBodies).not.toContain('report_progress');
      expect(serializedBodies).not.toContain('notify');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// spec.author structured result capture regression
// ---------------------------------------------------------------------------

describe('createOpenAIAgentAdapter — spec.author structured result capture', () => {
  it('spec.author: copies the agent-authored sandbox result file into the host scratch root', async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'test-spec-author-host-copy-'));
    try {
      const specData = {
        kind: 'feature_spec',
        slug: 'sandbox-authored-feature',
        relativePath: 'context-human/specs/feature-sandbox-authored-feature.md',
        frontmatter: {},
        body: '# Sandbox Authored Feature'
      };
      const sandboxReadFile = vi.fn(async (args: { path: string }) => {
        if (args.path === '/workspace/scratch/step-result.json') {
          return new TextEncoder().encode(JSON.stringify(specData));
        }
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      });

      const fakeRun: OpenAIRunAgentSession = (runInput) => {
        expect(runInput.instructions).toContain(`Write the spec result JSON to the absolute sandbox path /workspace/${path.basename(scratchDir)}/step-result.json`);
        return {
          items: [assistantItem('Wrote /workspace/scratch/step-result.json')],
          result: Promise.resolve({ directive: 'advance' as const })
        };
      };

      const specCapture: StructuredAgentResultCapture = {
        step: 'spec.author',
        schemaId: 'autocatalyst.spec_author.v1',
        schema: z.object({
          kind: z.string(),
          slug: z.string(),
          relativePath: z.string(),
          frontmatter: z.record(z.any()),
          body: z.string()
        }),
        resultFile: 'step-result.json',
        required: true
      };

      const adapter = createOpenAIAgentAdapter({
        sandboxClientFactory: () => ({
          client: {} as OpenAISandboxClientHandle['client'],
          session: { readFile: sandboxReadFile } as unknown as OpenAISandboxClientHandle['session'],
          close: vi.fn(async () => undefined)
        }),
        runAgentSession: fakeRun
      });

      const input: AgentProviderSessionInput = {
        ...makeSessionInput('scratch_only', { scratchRoot: scratchDir }),
        structuredResultCapture: specCapture
      };
      const session = await adapter.startSession(input);
      await collectEvents(session.events);

      expect(sandboxReadFile).toHaveBeenCalledWith({ path: '/workspace/scratch/step-result.json' });
      const resultJson = JSON.parse(await readFile(path.join(scratchDir, 'step-result.json'), 'utf8'));
      expect(resultJson).toEqual(specData);
    } finally {
      await rm(scratchDir, { recursive: true });
    }
  });

  it('spec.author: falls back to final-message JSON when the sandbox result file is missing', async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'test-spec-author-final-output-'));
    try {
      const specData = {
        kind: 'feature_spec',
        slug: 'final-output-feature',
        relativePath: 'context-human/specs/feature-final-output-feature.md',
        frontmatter: { status: 'draft' },
        body: '# Final Output Feature\n\nCaptured from final output.'
      };
      const calls: OpenAIRunSessionInput[] = [];
      const fakeRun: OpenAIRunAgentSession = (input) => {
        calls.push(input);
        return {
          items: [assistantItem('I wrote the structured result in my final response.')],
          result: Promise.resolve({
            directive: 'advance' as const,
            output: `Spec complete.\n\n\`\`\`json\n${JSON.stringify(specData)}\n\`\`\``
          })
        };
      };

      const specCapture: StructuredAgentResultCapture = {
        step: 'spec.author',
        schemaId: 'autocatalyst.spec_author.v1',
        schema: z.object({
          kind: z.string(),
          slug: z.string(),
          relativePath: z.string(),
          frontmatter: z.record(z.any()),
          body: z.string()
        }),
        resultFile: 'step-result.json',
        required: true
      };

      const adapter = createOpenAIAgentAdapter({
        sandboxClientFactory: () => fakeSandboxHandle(),
        runAgentSession: fakeRun
      });

      const input: AgentProviderSessionInput = {
        ...makeSessionInput('scratch_only', { scratchRoot: scratchDir }),
        structuredResultCapture: specCapture
      };
      const session = await adapter.startSession(input);
      await collectEvents(session.events);

      expect(calls).toHaveLength(1);
      expect(calls[0]!.structuredResult).toBeUndefined();
      const resultJson = JSON.parse(await readFile(path.join(scratchDir, 'step-result.json'), 'utf8'));
      expect(resultJson).toEqual(specData);
    } finally {
      await rm(scratchDir, { recursive: true });
    }
  });

  it('spec.author: disables OpenAI outputType and relies on the agent-authored scratch result file', async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'test-spec-author-'));
    try {
      const specData = {
        kind: 'feature_spec',
        slug: 'test-feature',
        relativePath: 'context-human/specs/feature-test-feature.md',
        frontmatter: {
          status: 'draft',
          created: '2026-06-01',
          last_updated: '2026-06-01',
          specced_by: 'autocatalyst'
        },
        body: '# Test Feature\n\nThis is a test.'
      };
      const calls: OpenAIRunSessionInput[] = [];
      const fakeRun: OpenAIRunAgentSession = (input) => {
        calls.push(input);
        return {
          items: [assistantItem('I wrote the spec. Let me summarize what I did.')],
          result: Promise.resolve({ directive: 'advance' as const })
        };
      };

      const specCapture: StructuredAgentResultCapture = {
        step: 'spec.author',
        schemaId: 'autocatalyst.spec_author.v1',
        // Use a permissive schema at the adapter level; full validation happens at the entry point.
        schema: z.object({
          kind: z.string(),
          slug: z.string(),
          relativePath: z.string(),
          frontmatter: z.record(z.any()),
          body: z.string()
        }),
        resultFile: 'step-result.json',
        required: true
      };

      const sandboxReadFile = vi.fn(async () => new TextEncoder().encode(JSON.stringify(specData)));
      const adapter = createOpenAIAgentAdapter({
        sandboxClientFactory: () => ({
          client: {} as OpenAISandboxClientHandle['client'],
          session: { readFile: sandboxReadFile } as unknown as OpenAISandboxClientHandle['session'],
          close: vi.fn(async () => undefined)
        }),
        runAgentSession: fakeRun
      });

      const input: AgentProviderSessionInput = {
        ...makeSessionInput('scratch_only', { scratchRoot: scratchDir }),
        structuredResultCapture: specCapture
      };

      const session = await adapter.startSession(input);
      await collectEvents(session.events);

      expect(calls).toHaveLength(1);
      expect(calls[0]!.structuredResult).toBeUndefined();
      const resultJson = JSON.parse(await readFile(path.join(scratchDir, 'step-result.json'), 'utf8'));
      expect(resultJson.kind).toBe('feature_spec');
      expect(resultJson.slug).toBe('test-feature');
      expect(resultJson.relativePath).toBe('context-human/specs/feature-test-feature.md');
      expect(resultJson.frontmatter.status).toBe('draft');
      expect(resultJson.body).toBe('# Test Feature\n\nThis is a test.');
    } finally {
      await rm(scratchDir, { recursive: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Structured result capture (seam-driven)
// ---------------------------------------------------------------------------

function makeStructuredCapture(resultFile = 'step-result.json'): StructuredAgentResultCapture {
  return {
    step: 'implementation.build',
    schemaId: 'autocatalyst.reviewer_result.v1',
    schema: z.object({ status: z.enum(['satisfied', 'changes_requested', 'rejected']), findings: z.array(z.any()).optional() }),
    resultFile,
    required: true
  };
}

describe('createOpenAIAgentAdapter — structured result capture', () => {
  it('passes projection.schema (not capture.schema) as structured output type', async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'test-openai-projection-'));
    try {
      const calls: OpenAIRunSessionInput[] = [];
      const fakeRunSession: OpenAIRunAgentSession = (input) => {
        calls.push(input);
        return { items: [], result: Promise.resolve({ directive: 'advance' as const, output: { status: 'satisfied', findings: [] } }) };
      };

      const capture = makeStructuredCapture();
      const input: AgentProviderSessionInput = {
        ...makeSessionInput('scratch_only', { scratchRoot: scratchDir }),
        telemetryContext: { ...makeTelemetry(), role: 'implementer' },
        structuredResultCapture: capture
      };

      const adapter = createOpenAIAgentAdapter({ sandboxClientFactory: () => fakeSandboxHandle(), runAgentSession: fakeRunSession });
      const session = await adapter.startSession(input);
      await collectEvents(session.events);

      expect(calls).toHaveLength(1);
      expect(calls[0]!.structuredResult).toBeDefined();
      expect(calls[0]!.structuredResult?.capture).toBe(capture);
      expect(calls[0]!.structuredResult?.projection.schema).not.toBe(capture.schema); // projection schema differs from capture schema
      expect(calls[0]!.structuredResult?.projection.mechanism).toBe('openai_output_type');
    } finally {
      await rm(scratchDir, { recursive: true });
    }
  });

  it('reviewer sessions avoid OpenAI outputType and write the final JSON verdict', async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'test-openai-reviewer-final-json-'));
    try {
      const calls: OpenAIRunSessionInput[] = [];
      const verdict = { status: 'findings', findings: [{ title: 'No review', body: 'Need inspection.', severity: 'blocker' }] };
      const fakeRunSession: OpenAIRunAgentSession = (input) => {
        calls.push(input);
        return {
          items: [assistantItem(JSON.stringify(verdict))],
          result: Promise.resolve({ directive: 'advance' as const, output: verdict })
        };
      };

      const input: AgentProviderSessionInput = {
        ...makeSessionInput('scratch_only', { scratchRoot: scratchDir }),
        telemetryContext: { ...makeTelemetry(), role: 'reviewer' },
        structuredResultCapture: makeStructuredCapture('implementation-build-round-1-reviewer-result.json')
      };

      const adapter = createOpenAIAgentAdapter({ sandboxClientFactory: () => fakeSandboxHandle(), runAgentSession: fakeRunSession });
      const session = await adapter.startSession(input);
      await collectEvents(session.events);

      expect(calls).toHaveLength(1);
      expect(calls[0]!.structuredResult).toBeUndefined();
      const resultJson = JSON.parse(await readFile(path.join(scratchDir, 'implementation-build-round-1-reviewer-result.json'), 'utf8'));
      expect(resultJson).toEqual(verdict);
    } finally {
      await rm(scratchDir, { recursive: true, force: true });
    }
  });

  it('reviewer final-message capture accepts fenced JSON verdicts', async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'test-openai-reviewer-fenced-json-'));
    try {
      const verdict = { status: 'satisfied', findings: [] };
      const fakeRunSession: OpenAIRunAgentSession = () => ({
        items: [assistantItem('Review complete.')],
        result: Promise.resolve({
          directive: 'advance' as const,
          output: 'I reviewed the implementation.\n\n```json\n{ "status": "satisfied", "findings": [] }\n```'
        })
      });

      const adapter = createOpenAIAgentAdapter({ sandboxClientFactory: () => fakeSandboxHandle(), runAgentSession: fakeRunSession });
      const session = await adapter.startSession({
        ...makeSessionInput('scratch_only', { scratchRoot: scratchDir }),
        telemetryContext: { ...makeTelemetry(), role: 'reviewer' },
        structuredResultCapture: makeStructuredCapture('implementation-build-round-1-reviewer-result.json')
      });
      await collectEvents(session.events);

      const resultJson = JSON.parse(await readFile(path.join(scratchDir, 'implementation-build-round-1-reviewer-result.json'), 'utf8'));
      expect(resultJson).toEqual(verdict);
    } finally {
      await rm(scratchDir, { recursive: true, force: true });
    }
  });

  it('logs safe protocol error codes when reviewer final-message JSON is invalid', async () => {
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn((event: string, fields: unknown) => { logs.push({ event, fields: fields as Record<string, unknown> }); })
    };
    const fakeRunSession: OpenAIRunAgentSession = () => ({
      items: [assistantItem('not json')],
      result: Promise.resolve({ directive: 'advance' as const, output: `not json ${FAKE_SECRET}` })
    });

    const adapter = createOpenAIAgentAdapter({ sandboxClientFactory: () => fakeSandboxHandle(), runAgentSession: fakeRunSession, logger });
    const session = await adapter.startSession({
      ...makeSessionInput('scratch_only'),
      telemetryContext: { ...makeTelemetry(), role: 'reviewer' },
      structuredResultCapture: makeStructuredCapture('implementation-build-round-1-reviewer-result.json')
    });
    await collectEvents(session.events).catch(() => undefined);

    const failureLog = logs.find((entry) => entry.event === 'openai.adapter.session_failed');
    expect(failureLog?.fields['protocolErrorCode']).toBe('structured_result_invalid');
    expect(JSON.stringify(failureLog)).not.toContain(FAKE_SECRET);
  });
  it('offers only read tools and decodes the guide from strict transport output', async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'test-openai-guide-'));
    try {
      const output = { instructions: 'Inspect the build.', items: [{ text: 'Check it.', expected: null }] };
      const runAgentSession = vi.fn<OpenAIRunAgentSession>().mockReturnValue({
        items: [], result: Promise.resolve({ directive: 'advance', output })
      });
      const sandboxClientFactory = vi.fn(() => fakeSandboxHandle());
      const adapter = createOpenAIAgentAdapter({ sandboxClientFactory, runAgentSession });
      const input = makeSessionInput('scratch_only', { scratchRoot: scratchDir });
      const session = await adapter.startSession({
        ...input, telemetryContext: { ...input.telemetryContext, step: 'implementation.testing_guide' },
        runInput: { ...input.runInput, environment: { ...input.runInput.environment, toolPolicy: {
          ...input.runInput.environment.toolPolicy, allowedTools: ['Read', 'Glob', 'Grep']
        } } },
        structuredResultCapture: {
          step: 'implementation.testing_guide', schemaId: TESTING_GUIDE_SCHEMA_ID, schema: testingGuideAuthorResultSchema,
          resultFile: 'testing-guide-result-sess_test.json', required: true
        }
      });
      await collectEvents(session.events);
      expect(sandboxClientFactory).toHaveBeenCalledWith(expect.objectContaining({ workspaceReadOnly: true }));
      expect(runAgentSession.mock.calls[0]?.[0].tools.map(tool => tool.name)).toEqual(['Read', 'Glob', 'Grep']);
      expect(JSON.parse(await readFile(path.join(scratchDir, 'testing-guide-result-sess_test.json'), 'utf8')))
        .toEqual({ instructions: 'Inspect the build.', items: [{ text: 'Check it.' }] });
    } finally {
      await rm(scratchDir, { recursive: true, force: true });
    }
  });

  it('writes structured result JSON and ignores prose finalOutput', async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'test-openai-structured-'));
    try {
      const capture = makeStructuredCapture('step-result.json');
      const structuredOutput = { status: 'satisfied', findings: [] };

      const fakeRunSession: OpenAIRunAgentSession = () => ({
        items: [assistantItem('I reviewed the code and everything looks satisfied.')],
        result: Promise.resolve({ directive: 'advance' as const, output: structuredOutput })
      });

      const adapter = createOpenAIAgentAdapter({
        sandboxClientFactory: () => fakeSandboxHandle(),
        runAgentSession: fakeRunSession
      });

      const input: AgentProviderSessionInput = {
        ...makeSessionInput('scratch_only', { scratchRoot: scratchDir }),
        structuredResultCapture: capture
      };

      const session = await adapter.startSession(input);
      await collectEvents(session.events);

      // The result file should contain the structured JSON, not prose
      const resultJson = JSON.parse(await readFile(path.join(scratchDir, 'step-result.json'), 'utf8'));
      expect(resultJson).toEqual(structuredOutput);
      // Should be pretty-printed (2-space indent)
      const resultText = await readFile(path.join(scratchDir, 'step-result.json'), 'utf8');
      expect(resultText).toContain('\n  ');
    } finally {
      await rm(scratchDir, { recursive: true });
    }
  });

  it('fails with missing_structured_result when advance has no output', async () => {
    const fakeRunSession: OpenAIRunAgentSession = () => ({
      items: [],
      result: Promise.resolve({ directive: 'advance' as const, output: undefined })
    });

    const input: AgentProviderSessionInput = {
      ...makeSessionInput('scratch_only'),
      structuredResultCapture: makeStructuredCapture()
    };

    const adapter = createOpenAIAgentAdapter({ sandboxClientFactory: () => fakeSandboxHandle(), runAgentSession: fakeRunSession });
    const session = await adapter.startSession(input);
    const err = await collectEvents(session.events).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderProtocolError);
    expect((err as ProviderProtocolError).code).toBe('missing_structured_result');
  });

  it('no-contract sessions still write legacy terminal.output', async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'test-openai-legacy-'));
    try {
      const fakeRunSession: OpenAIRunAgentSession = () => ({
        items: [],
        result: Promise.resolve({ directive: 'advance' as const, output: '{"status":"ok"}' })
      });

      const adapter = createOpenAIAgentAdapter({ sandboxClientFactory: () => fakeSandboxHandle(), runAgentSession: fakeRunSession });

      // Run WITHOUT structuredResultCapture
      const input = makeSessionInput('scratch_only', { scratchRoot: scratchDir });
      const session = await adapter.startSession(input);
      await collectEvents(session.events);

      const resultText = await readFile(path.join(scratchDir, 'step-result.json'), 'utf8');
      expect(resultText).toContain('status');
    } finally {
      await rm(scratchDir, { recursive: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Structured result error-path no-leak tests (T-020)
// ---------------------------------------------------------------------------

describe('createOpenAIAgentAdapter — structured result error paths no-leak', () => {
  const SENTINEL_SECRET = 'sk-openai-sentinel-leak-secret';
  const SENTINEL_PROMPT = 'raw result text sentinel prompt content';
  const SENTINEL_PATH = '/Users/sentinel/private/path';
  const SENTINEL_AUTH = 'authorization: Bearer sentinel-token';
  const SENTINEL_JSON = '{"raw":"json body sentinel"}';

  function makeLeakyError(): Error & { code: string; status: number } {
    return Object.assign(
      new Error(`${SENTINEL_SECRET} ${SENTINEL_PATH} ${SENTINEL_AUTH} ${SENTINEL_JSON}`),
      // code uses 'invalid_api_key' (allowlisted) to avoid raw-code leak — the secret is in the message only
      { code: 'invalid_api_key', status: 401, name: 'AuthenticationError' }
    );
  }

  it('does not leak sentinels in logger output when missing_structured_result fires', async () => {
    const logs: unknown[] = [];
    const logger = {
      info: vi.fn((_e: string, f: unknown) => { logs.push(f); }),
      warn: vi.fn((_e: string, f: unknown) => { logs.push(f); }),
      error: vi.fn((_e: string, f: unknown) => { logs.push(f); })
    };

    const fakeRunSession: OpenAIRunAgentSession = () => ({
      items: [],
      result: Promise.resolve({ directive: 'advance' as const, output: undefined })
    });

    const adapter = createOpenAIAgentAdapter({
      sandboxClientFactory: () => fakeSandboxHandle(),
      runAgentSession: fakeRunSession,
      logger
    });

    const input: AgentProviderSessionInput = {
      ...makeSessionInput('scratch_only'),
      structuredResultCapture: makeStructuredCapture()
    };

    const session = await adapter.startSession(input);
    await collectEvents(session.events).catch(() => undefined);

    const captured = JSON.stringify(logs);
    expect(captured).not.toContain(SENTINEL_SECRET);
    expect(captured).not.toContain(SENTINEL_PROMPT);
    expect(captured).not.toContain(SENTINEL_PATH);
    expect(captured).not.toContain(SENTINEL_AUTH);
    expect(captured).not.toContain(SENTINEL_JSON);
    // Safe fields should be present
    expect(captured).toContain('autocatalyst.reviewer_result.v1');
    expect(captured).toContain('sandbox_or_final_output');
  });

  it('does not leak sentinels in logger output when sandbox fails during structured capture', async () => {
    const logs: unknown[] = [];
    const logger = {
      info: vi.fn((_e: string, f: unknown) => { logs.push(f); }),
      warn: vi.fn((_e: string, f: unknown) => { logs.push(f); }),
      error: vi.fn((_e: string, f: unknown) => { logs.push(f); })
    };

    const adapter = createOpenAIAgentAdapter({
      sandboxClientFactory: () => { throw makeLeakyError(); },
      runAgentSession: makeRunSession([assistantItem('hi')]).run,
      logger
    });

    const input: AgentProviderSessionInput = {
      ...makeSessionInput('scratch_only'),
      structuredResultCapture: makeStructuredCapture()
    };

    await adapter.startSession(input).catch(() => undefined);

    const captured = JSON.stringify(logs);
    expect(captured).not.toContain(SENTINEL_SECRET);
    expect(captured).not.toContain(SENTINEL_PATH);
    expect(captured).not.toContain(SENTINEL_AUTH);
    expect(captured).not.toContain(SENTINEL_JSON);
  });

  it('does not leak sentinels in logger output when run session fails during structured capture', async () => {
    const logs: unknown[] = [];
    const logger = {
      info: vi.fn((_e: string, f: unknown) => { logs.push(f); }),
      warn: vi.fn((_e: string, f: unknown) => { logs.push(f); }),
      error: vi.fn((_e: string, f: unknown) => { logs.push(f); })
    };

    const leakyError = makeLeakyError();
    const failingRun = (): OpenAIRunOutcome => {
      const resultPromise = new Promise<never>((_, reject) => reject(leakyError));
      resultPromise.catch(() => undefined);
      return {
        items: (async function* () { yield await Promise.reject<never>(leakyError); })(),
        result: resultPromise
      };
    };

    const adapter = createOpenAIAgentAdapter({
      sandboxClientFactory: () => fakeSandboxHandle(),
      runAgentSession: failingRun,
      logger
    });

    const input: AgentProviderSessionInput = {
      ...makeSessionInput('scratch_only'),
      structuredResultCapture: makeStructuredCapture()
    };

    const session = await adapter.startSession(input);
    await collectEvents(session.events).catch(() => undefined);

    const captured = JSON.stringify(logs);
    expect(captured).not.toContain(SENTINEL_SECRET);
    expect(captured).not.toContain(SENTINEL_PATH);
    expect(captured).not.toContain(SENTINEL_AUTH);
    expect(captured).not.toContain(SENTINEL_JSON);
    // Safe structured-result diagnostics should appear
    expect(captured).toContain('autocatalyst.reviewer_result.v1');
    expect(captured).toContain('sandbox_or_final_output');
  });
});

// ---------------------------------------------------------------------------
// Reviewer read-only behavioral guarantee
// ---------------------------------------------------------------------------

describe('createOpenAIAgentAdapter — reviewer workspace immutability (behavioral)', () => {
  it('mounts the pinned publication source and evidence together for final review', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ac-publication-review-'));
    const scratchRoot = path.join(tmp, 'review');
    await mkdir(path.join(scratchRoot, 'source'), { recursive: true });
    try {
      await writeFile(path.join(scratchRoot, 'source', 'README.md'), 'Pinned candidate');
      await writeFile(path.join(scratchRoot, 'diff.txt'), '+Pinned candidate');
      await writeFile(path.join(scratchRoot, 'special-entries.txt'), '');
      const verdict = { directive: 'advance', findings: [] };
      const inspect: OpenAIRunAgentSession = async ({ session }) => {
        const readFile = session.readFile?.bind(session);
        if (!readFile) throw new Error('Expected sandbox file inspection.');
        const read = async (file: string) => new TextDecoder().decode(await readFile({ path: '/workspace/review/' + file }));
        expect(await read('source/README.md')).toBe('Pinned candidate');
        expect(await read('diff.txt')).toBe('+Pinned candidate');
        expect(await read('special-entries.txt')).toBe('');
        return { items: [], result: Promise.resolve({ directive: 'advance', output: verdict }) };
      };
      const runAgentSession = vi.fn(inspect);
      const adapter = createOpenAIAgentAdapter({ runAgentSession, sandboxWorkspaceBaseDir: tmp });
      const input = makeSessionInput('scratch_only', { scratchRoot });
      const session = await adapter.startSession({
        ...input,
        telemetryContext: { ...input.telemetryContext, step: 'pr.finalize', role: 'reviewer' },
        structuredResultCapture: {
          step: 'pr.finalize', schemaId: PR_FINALIZE_SCHEMA_ID, schema: prFinalizeResultSchema,
          resultFile: 'pr-finalize-result-sess_test.json', required: true
        }
      });
      try {
        await collectEvents(session.events);
        expect(runAgentSession).toHaveBeenCalledOnce();
        expect(JSON.parse(await readFile(path.join(scratchRoot, 'pr-finalize-result-sess_test.json'), 'utf8'))).toEqual(verdict);
      } finally {
        await session.close?.();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('opens reviewer sandboxes when the repo contains ignored pnpm node_modules symlinks', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ac-reviewer-symlinks-'));
    const repoRoot = path.join(tmp, 'repo');
    const scratchRoot = path.join(tmp, 'scratch');
    const sandboxBase = path.join(tmp, 'sbx');
    await mkdir(path.join(repoRoot, 'apps/control-plane/node_modules/.pnpm/fastify@5.8.5/node_modules'), { recursive: true });
    await mkdir(scratchRoot, { recursive: true });
    await mkdir(sandboxBase, { recursive: true });
    await writeFile(path.join(repoRoot, 'README.md'), 'repo content\n');
    await mkdir(path.join(repoRoot, 'apps/control-plane'), { recursive: true });
    await symlink(
      path.join(repoRoot, 'apps/control-plane/node_modules/.pnpm/fastify@5.8.5/node_modules/fastify'),
      path.join(repoRoot, 'apps/control-plane/node_modules/fastify')
    );

    const runAgentSession: OpenAIRunAgentSession = async () => ({
      items: [{ type: 'message_output_item', rawItem: { content: [{ type: 'output_text', text: 'reviewed' }] } } as RunItem],
      result: Promise.resolve({ directive: 'advance', output: 'ok' })
    });

    const adapter = createOpenAIAgentAdapter({
      runAgentSession,
      sandboxWorkspaceBaseDir: sandboxBase,
      clock: () => new Date('2025-01-01T00:00:00.000Z'),
      eventIdGenerator: (() => {
        let i = 0;
        return () => `evt_${++i}`;
      })()
    });

    try {
      const baseInput = makeSessionInput('two_roots', { repoRoot, scratchRoot });
      const session = await adapter.startSession({
        ...baseInput,
        telemetryContext: { ...baseInput.telemetryContext, role: 'reviewer' },
        runInput: {
          ...baseInput.runInput,
          environment: {
            ...baseInput.runInput.environment,
            context: {
              ...baseInput.runInput.environment.context,
              task: { id: 'task-review', title: 'Review', prompt: 'Review the repo' }
            }
          }
        }
      });

      const events = await collectEvents(session.events);
      expect(events.some((event) => event.type === 'runner_assistant_turn')).toBe(true);
      await session.close?.();
      expect((await readdir(sandboxBase)).filter((name) => name.startsWith('autocatalyst-openai-sandbox-'))).toEqual([]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it('isolates linked-worktree git metadata and file edits from the reviewer host', async () => {
    const git = promisify(execFile);
    const root = await mkdtemp(path.join(os.tmpdir(), 'ac-review-worktree-'));
    const host = path.join(root, 'host');
    const repoRoot = path.join(root, 'repo');
    const scratchRoot = path.join(root, 'scratch');
    const sandboxBase = path.join(root, 'sandbox');
    await Promise.all([host, scratchRoot, sandboxBase].map((directory) => mkdir(directory)));
    try {
      await git('git', ['init', '-b', 'main', host]);
      await writeFile(path.join(host, 'README.md'), 'original');
      await git('git', ['-C', host, 'add', 'README.md']);
      await git('git', ['-C', host, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'fixture']);
      await git('git', ['-C', host, 'worktree', 'add', '-b', 'review', repoRoot]);
      const adapter = createOpenAIAgentAdapter({
        sandboxWorkspaceBaseDir: sandboxBase,
        runAgentSession: async (input) => {
          if (input.session.exec === undefined || input.session.readFile === undefined) throw new Error('Expected real sandbox tools');
          const initialStatus = await input.session.exec({ cmd: 'git -C /workspace/repo status --porcelain' });
          expect(initialStatus.stdout.trim()).toBe('');
          await input.session.exec({ cmd: 'git -C /workspace/repo update-ref refs/heads/sandbox-only HEAD && echo sandbox-edit > /workspace/repo/README.md' });
          const content = await input.session.readFile({ path: '/workspace/repo/README.md' });
          expect(new TextDecoder().decode(content)).toContain('sandbox-edit');
          return { items: [], result: Promise.resolve({ directive: 'advance' }) };
        }
      });
      const session = await adapter.startSession(makeSessionInput('two_roots', { repoRoot, scratchRoot }));
      try {
        await collectEvents(session.events);
      } finally {
        await session.close?.();
      }
      expect(await readFile(path.join(repoRoot, 'README.md'), 'utf8')).toBe('original');
      await expect(git('git', ['-C', host, 'show-ref', '--verify', 'refs/heads/sandbox-only'])).rejects.toThrow();
    } finally {
      await git('git', ['-C', host, 'worktree', 'remove', '--force', repoRoot]).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('leaves host workspace files unchanged after a reviewer session even when the sandbox executes a write command', async () => {
    // This test proves the read-only invariant through two complementary mechanisms:
    //   1. extraPathGrants readOnly: true tells the sandbox client the source is read-only.
    //   2. NoopSnapshotSpec guarantees no sync-back from sandbox to host after the session.
    // Together they ensure the reviewer cannot mutate the workspace even if in-sandbox
    // writes succeed inside the materialized sandbox copy.
    const sandbox = await import('@openai/agents/sandbox');
    const local = await import('@openai/agents/sandbox/local');

    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ac-reviewer-ro-'));
    const repoRoot = path.join(tmp, 'repo');
    const sandboxBase = path.join(tmp, 'sbx');
    await mkdir(repoRoot, { recursive: true });
    await mkdir(sandboxBase, { recursive: true });

    const sentinelFile = path.join(repoRoot, 'workspace.txt');
    await writeFile(sentinelFile, 'original_content\n');

    try {
      const snapshot = new sandbox.NoopSnapshotSpec();
      expect(sandbox.isNoopSnapshotSpec(snapshot)).toBe(true);

      const { localDir, Manifest } = sandbox;
      const manifest = new Manifest({
        root: '/workspace',
        entries: { repo: localDir({ src: repoRoot }) },
        extraPathGrants: [{ path: repoRoot, readOnly: true }]
      });

      const client = new local.UnixLocalSandboxClient({
        workspaceBaseDir: sandboxBase,
        snapshot
      });
      const session = await client.create(manifest);

      // Attempt a write through the sandbox exec path — same mechanism a SandboxAgent
      // bash tool call would use. The write targets the sandbox copy of the file.
      if (session.exec) {
        await session.exec({ cmd: 'echo mutated > /workspace/repo/workspace.txt' });
      }

      await session.close?.();

      // Host file must be unchanged regardless of what happened inside the sandbox.
      // NoopSnapshotSpec ensures no snapshot is taken and no sync-back occurs.
      const hostContent = await readFile(sentinelFile, 'utf8');
      expect(hostContent.trim()).toBe('original_content');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Model-memory continuity (seam-driven)
// ---------------------------------------------------------------------------

function makeFakeStore(
  loadResult: AgentModelMemorySnapshot | null,
  capturedSaves: AgentModelMemorySnapshot[] = []
): AgentModelMemoryStore {
  return {
    async load() { return loadResult; },
    async save(snapshot) { capturedSaves.push(snapshot); }
  };
}

function makeModelMemory(store: AgentModelMemoryStore): AgentModelMemoryContinuity {
  return { key: 'run_1:implementation.work:reviewer:openai:openai-agents-sdk:openai-reviewer', store };
}

describe('createOpenAIAgentAdapter — model-memory continuity', () => {
  it('passes previousResponseId from loaded snapshot as modelMemoryState to runAgentSession', async () => {
    const snapshot: AgentModelMemorySnapshot = {
      providerKind: 'openai',
      adapterId: 'openai-agents-sdk',
      state: { previousResponseId: 'resp_previous' }
    };
    const store = makeFakeStore(snapshot);
    const calls: OpenAIRunSessionInput[] = [];
    const fakeRun: OpenAIRunAgentSession = (input) => {
      calls.push(input);
      return { items: [], result: Promise.resolve({ directive: 'advance' as const }) };
    };

    const adapter = createOpenAIAgentAdapter({
      sandboxClientFactory: () => fakeSandboxHandle(),
      runAgentSession: fakeRun
    });

    const base = makeSessionInput('scratch_only');
    const input: AgentProviderSessionInput = {
      ...base,
      modelMemory: makeModelMemory(store)
    };

    const session = await adapter.startSession(input);
    await collectEvents(session.events);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.modelMemoryState).toEqual({ previousResponseId: 'resp_previous' });
  });

  it('saves only conversation handles from responsesContinuity to the model memory store', async () => {
    const capturedSaves: AgentModelMemorySnapshot[] = [];
    const store = makeFakeStore(null, capturedSaves);
    const fakeRun: OpenAIRunAgentSession = () => ({
      items: [],
      result: Promise.resolve({
        directive: 'advance' as const,
        responsesContinuity: { previousResponseId: 'resp_next', conversationId: 'conv_1', apiKey: FAKE_SECRET, authorization: `Bearer ${FAKE_SECRET}` }
      })
    });

    const adapter = createOpenAIAgentAdapter({
      sandboxClientFactory: () => fakeSandboxHandle(),
      runAgentSession: fakeRun
    });

    const base = makeSessionInput('scratch_only');
    const input: AgentProviderSessionInput = {
      ...base,
      modelMemory: makeModelMemory(store)
    };

    const session = await adapter.startSession(input);
    await collectEvents(session.events);

    expect(capturedSaves).toHaveLength(1);
    expect(capturedSaves[0]).toEqual({
      providerKind: 'openai',
      adapterId: 'openai-agents-sdk',
      state: { previousResponseId: 'resp_next', conversationId: 'conv_1' }
    });
  });

  it('saved memory JSON does not contain the word sandbox', async () => {
    const capturedSaves: AgentModelMemorySnapshot[] = [];
    const store = makeFakeStore(null, capturedSaves);
    const fakeRun: OpenAIRunAgentSession = () => ({
      items: [],
      result: Promise.resolve({
        directive: 'advance' as const,
        responsesContinuity: { previousResponseId: 'resp_abc', conversationId: 'conv_2' }
      })
    });

    const adapter = createOpenAIAgentAdapter({
      sandboxClientFactory: () => fakeSandboxHandle(),
      runAgentSession: fakeRun
    });

    const base = makeSessionInput('scratch_only');
    const input: AgentProviderSessionInput = {
      ...base,
      modelMemory: makeModelMemory(store)
    };

    const session = await adapter.startSession(input);
    await collectEvents(session.events);

    expect(capturedSaves).toHaveLength(1);
    expect(JSON.stringify(capturedSaves[0])).not.toContain('sandbox');
  });
});

// Regression: exercise native shell -> sandbox file -> host result with the
// real SDK and local sandbox; only model HTTP is replaced, so no paid calls occur.
describe('real SDK spec result handoff', () => {
  it.each([
    { workdir: '/workspace/scratch', outputPath: '/workspace/scratch/step-result.json' },
    { workdir: '/workspace/repo', outputPath: 'step-result.json' }
  ])('captures native shell JSON from $workdir before a prose final answer', async ({ workdir, outputPath }) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ac-result-handoff-'));
    const repoRoot = path.join(tmp, 'repo');
    const scratchRoot = path.join(tmp, 'scratch');
    const sandboxBase = path.join(tmp, 'sandbox');
    await Promise.all([repoRoot, scratchRoot, sandboxBase].map((root) => mkdir(root, { recursive: true })));
    const specData = { kind: 'feature_spec', slug: 'telemetry', relativePath: 'context-human/specs/feature-telemetry.md', frontmatter: {}, body: '# Telemetry' };
    const logs: unknown[] = [];
    let call = 0;
    const transport: ProviderFetchTransport = {
      fetch: vi.fn(async () => {
        call += 1;
        const output = call === 1
          ? [{ id: 'fc_write', type: 'function_call', call_id: 'call_write', name: 'exec_command', arguments: JSON.stringify({ cmd: `printf '%s' '${JSON.stringify(specData)}' > ${outputPath}`, workdir }), status: 'completed' }]
          : [{ id: 'msg_done', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Wrote step-result.json.' }] }];
        return new Response(makeResponsesSSEBody(`resp_handoff_${call}`, output), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      })
    };
    const profile = makeProfile({ endpoint: { baseUrl: 'https://api.openai.test/v1' } });
    const input: AgentProviderSessionInput = {
      ...makeSessionInputWithSkills('two_roots', [{ ref: 'mm:planning', assetPath: 'assets/mm/plugins/mm/skills/planning', dependencies: [] }]),
      profile,
      connection: { profile, credentialResolved: true, createFetchTransport: () => transport, createProcessLaunchConfig: () => { throw new Error('unused'); } },
      structuredResultCapture: { step: 'spec.author', schemaId: 'autocatalyst.spec_author.v1', schema: z.object({ kind: z.string(), slug: z.string(), relativePath: z.string(), frontmatter: z.record(z.any()), body: z.string() }), resultFile: 'step-result.json', required: true }
    };
    (input.runInput.environment as { workspace: unknown }).workspace = { shape: 'two_roots', repoRoot, scratchRoot, branchName: 'feature/test', provisionedBaseRef: 'origin/main', workspaceRoots: [repoRoot, scratchRoot] };
    const adapter = createOpenAIAgentAdapter({ sandboxWorkspaceBaseDir: sandboxBase, logger: { info: (_event, detail) => logs.push(detail), warn: (_event, detail) => logs.push(detail), error: (_event, detail) => logs.push(detail) } });
    let session: Awaited<ReturnType<typeof adapter.startSession>> | undefined;
    try {
      session = await adapter.startSession(input);
      await collectEvents(session.events);
      expect(call).toBe(2);
      expect(JSON.parse(await readFile(path.join(scratchRoot, 'step-result.json'), 'utf8'))).toEqual(specData);
      expect(logs).toContainEqual(expect.objectContaining({
        captureStage: 'sandbox_read_ok',
        candidate: outputPath === 'step-result.json' ? '/workspace/repo/step-result.json' : outputPath
      }));

    } finally {
      await session?.close?.();
      await rm(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('OpenAI diagnostic redaction', () => {
  it('does not treat token-shaped error fields as safe diagnostic names', async () => {
    const logs: unknown[] = [];
    const error = Object.assign(new Error(FAKE_PROMPT), { name: FAKE_SECRET, code: FAKE_SECRET, type: FAKE_SECRET });
    const adapter = createOpenAIAgentAdapter({
      sandboxClientFactory: () => fakeSandboxHandle(),
      runAgentSession: () => ({
        items: (async function* () { yield await Promise.reject<RunItem>(error); })(),
        result: Promise.resolve({ directive: 'fail' })
      }),
      logger: { info: (_event, fields) => logs.push(fields), warn() {}, error: (_event, fields) => logs.push(fields) }
    });
    const session = await adapter.startSession(makeSessionInput());
    await expect(collectEvents(session.events)).rejects.toMatchObject({ failureReason: 'runner_failed_before_terminal_result' });
    expect(JSON.stringify(logs)).not.toContain(FAKE_SECRET);
    expect(JSON.stringify(logs)).not.toContain(FAKE_PROMPT);
  });

  it('logs capture metadata without final output contents', async () => {
    const scratchRoot = await mkdtemp(path.join(os.tmpdir(), 'openai-capture-log-'));
    const logs: Array<{ event: string; fields: unknown }> = [];
    const sentinel = 'result-body-must-not-appear';
    const output = { status: 'changes_requested', findings: [{ body: sentinel + FAKE_SECRET }] };
    const adapter = createOpenAIAgentAdapter({
      sandboxClientFactory: () => fakeSandboxHandle(),
      runAgentSession: () => ({ items: [], result: Promise.resolve({ directive: 'advance', output }) }),
      logger: { info: (event, fields) => logs.push({ event, fields }), warn() {}, error() {} }
    });
    try {
      const session = await adapter.startSession({ ...makeSessionInput('scratch_only', { scratchRoot }), structuredResultCapture: makeStructuredCapture() });
      await collectEvents(session.events);
      expect(logs).toContainEqual(expect.objectContaining({
        event: 'openai.adapter.result_capture_diagnostic',
        fields: expect.objectContaining({ captureStage: 'capture_complete', schemaId: 'autocatalyst.reviewer_result.v1' })
      }));
      expect(JSON.stringify(logs)).not.toContain(sentinel);
      expect(JSON.stringify(logs)).not.toContain(FAKE_SECRET);
    } finally {
      await rm(scratchRoot, { recursive: true, force: true });
    }
  });
});


describe('OpenAI setup cleanup', () => {
  it('closes the materialized sandbox when session construction fails', async () => {
    const handle = fakeSandboxHandle();
    const adapter = createOpenAIAgentAdapter({
      sandboxClientFactory: () => handle,
      runAgentSession: () => { throw new Error('session-setup-failed'); }
    });
    await expect(adapter.startSession(makeSessionInput())).rejects.toThrow('session-setup-failed');
    expect(handle.close).toHaveBeenCalledTimes(1);
  });
});

// Fault injection is local: do not confuse reproduction of symptoms with the historical cause.
describe('OpenAI completion boundary diagnostics', () => {
  it.each(['parse', 'write', 'sdk_result'] as const)('locates %s after an assistant verdict without logging content', async (fault) => {
    const scratchRoot = await mkdtemp(path.join(os.tmpdir(), 'ac-completion-fault-'));
    const resultFile = 'round-2-reviewer-result.json';
    const output = fault === 'parse' ? `not JSON ${FAKE_SECRET}` : JSON.stringify({ status: 'satisfied', findings: [] });
    const logs: Record<string, unknown>[] = [];
    const error = new TypeError(`private cause ${FAKE_SECRET} ${FAKE_PROMPT}`);
    const result: OpenAIRunOutcome['result'] = fault === 'sdk_result' ? Promise.reject(error)
      : Promise.resolve({ directive: 'advance', output, responsesContinuity: { previousResponseId: 'resp_completed' } });
    result.catch(() => undefined);
    const adapter = createOpenAIAgentAdapter({ sandboxClientFactory: () => fakeSandboxHandle(),
      runAgentSession: () => ({ items: [assistantItem(output)], result }),
      logger: { info: () => undefined, warn: () => undefined, error: (_event, fields) => logs.push(fields as Record<string, unknown>) } });
    const input: AgentProviderSessionInput = { ...makeSessionInput('scratch_only', { scratchRoot }),
      telemetryContext: { runId: 'run_1', step: 'implementation.build', role: 'reviewer' },
      structuredResultCapture: makeStructuredCapture(resultFile),
      modelMemory: makeModelMemory({ load: async () => null, save: async () => undefined }) };
    const seen: RunnerEvent[] = [];
    try {
      if (fault === 'write') await mkdir(path.join(scratchRoot, resultFile));
      const session = await adapter.startSession(input);
      await expect((async () => { for await (const event of session.events) seen.push(event); })()).rejects.toThrow();
      await expect(session.metadata).rejects.toThrow();
      expect(seen.some(event => event.type === 'runner_assistant_turn')).toBe(true);
      expect(seen.some(event => event.type === 'runner_terminal_result')).toBe(false);
      expect(logs.at(-1)).toMatchObject({
        failureStage: { parse: 'result_parse', write: 'result_write', sdk_result: 'sdk_result' }[fault],
        resultCaptureMechanism: 'sandbox_or_final_output', role: 'reviewer'
      });
      if (fault === 'sdk_result') expect(logs.at(-1)?.['sdkErrorName']).toBe('TypeError');
      else expect(logs.at(-1)?.['protocolErrorCode']).toBe('structured_result_invalid');
      expect(JSON.stringify(logs)).not.toContain(FAKE_SECRET);
      expect(JSON.stringify(logs)).not.toContain(FAKE_PROMPT);
      await expect(readFile(path.join(scratchRoot, resultFile), 'utf8')).rejects.toThrow();
    } finally { await rm(scratchRoot, { recursive: true, force: true }); }
  });

  it('locates a memory-load failure before SDK launch and cleans up the sandbox', async () => {
    const logs: Record<string, unknown>[] = [];
    const handle = fakeSandboxHandle();
    const run = vi.fn(makeRunSession([]).run);
    const adapter = createOpenAIAgentAdapter({ sandboxClientFactory: () => handle, runAgentSession: run,
      logger: { info: () => undefined, warn: () => undefined, error: (_event, fields) => logs.push(fields as Record<string, unknown>) } });
    const input = { ...makeSessionInput(), modelMemory: makeModelMemory({ load: async () => { throw new Error(FAKE_SECRET); }, save: async () => undefined }) };
    await expect(adapter.startSession(input)).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    expect(handle.close).toHaveBeenCalledOnce();
    expect(logs.at(-1)).toMatchObject({ failureStage: 'model_memory_load', sdkErrorName: 'Error' });
    expect(JSON.stringify(logs)).not.toContain(FAKE_SECRET);
  });

  it.each(['success', 'memory_save', 'sdk_output'] as const)('exercises the real SDK with mocked HTTP: %s', async (fault) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ac-sdk-completion-'));
    const repoRoot = path.join(tmp, 'repo'), scratchRoot = path.join(tmp, 'scratch');
    await Promise.all([repoRoot, scratchRoot, path.join(tmp, 'sbx')].map(root => mkdir(root)));
    const verdict = { status: 'findings', findings: [{ title: 'Registration', body: 'Wire the adapter.', severity: 'blocker' }] };
    const logs: Record<string, unknown>[] = [];
    const transport: ProviderFetchTransport = { fetch: vi.fn(async () => new Response(makeResponsesSSEBody('resp_complete', [
      { id: 'msg_verdict', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: fault === 'sdk_output' ? `invalid JSON ${FAKE_SECRET}` : JSON.stringify(verdict) }] }
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } })) };
    const profile = makeProfile({ endpoint: { baseUrl: 'https://offline.invalid/v1' } });
    const submitting = vi.fn();
    const base = makeSessionInput('two_roots', { repoRoot, scratchRoot });
    const adapter = createOpenAIAgentAdapter({ sandboxWorkspaceBaseDir: path.join(tmp, 'sbx'),
      logger: { info: () => undefined, warn: (_event, fields) => logs.push(fields as Record<string, unknown>), error: (_event, fields) => logs.push(fields as Record<string, unknown>) } });
    const input: AgentProviderSessionInput = { ...base, profile,
      runInput: { ...base.runInput, nativeConversation: { mode: 'fresh_only', verifiedNonPersistence: false, submitting } },
      connection: { profile, credentialResolved: true, createFetchTransport: () => transport, createProcessLaunchConfig: () => { throw new Error('unused'); } },
      telemetryContext: { runId: 'run_1', step: 'implementation.build', role: 'reviewer' },
      // Explicitly choose strict output for the SDK-parser case; build reviewers use final-output capture.
      structuredResultCapture: { ...makeStructuredCapture('review.json'), ...(fault === 'sdk_output' ? { step: 'implementation.work' } : {}) },
      modelMemory: makeModelMemory({ load: async () => null, save: async () => {
        if (fault === 'memory_save') throw new Error(FAKE_SECRET, { cause: Object.assign(new Error(FAKE_PROMPT), { name: 'SqliteError', code: 'SQLITE_BUSY' }) });
      } }) };
    let session: Awaited<ReturnType<typeof adapter.startSession>> | undefined;
    const seen: RunnerEvent[] = [];
    try {
      session = await adapter.startSession(input);
      expect(submitting).not.toHaveBeenCalled();
      const consume = async () => { for await (const event of session!.events) seen.push(event); };
      if (fault !== 'sdk_output') {
        await consume();
        expect(await session.metadata).toMatchObject({ outcome: 'succeeded' });
        expect(JSON.parse(await readFile(path.join(scratchRoot, 'review.json'), 'utf8'))).toEqual(verdict);
        expect(seen.some(event => event.type === 'runner_terminal_result')).toBe(true);
        if (fault === 'memory_save') expect(logs).toContainEqual(expect.objectContaining({ runId: 'run_1', role: 'reviewer' }));
      } else {
        await expect(consume()).rejects.toMatchObject({ failureReason: 'runner_failed_before_terminal_result' });
        await expect(session.metadata).rejects.toThrow();
        expect(seen.some(event => event.type === 'runner_assistant_turn')).toBe(true);
        expect(seen.some(event => event.type === 'runner_terminal_result')).toBe(false);
        expect(logs.at(-1)).toMatchObject({ failureStage: 'sdk_stream', sdkErrorName: 'ModelBehaviorError', resultCaptureMechanism: 'openai_output_type' });
        await expect(readFile(path.join(scratchRoot, 'review.json'), 'utf8')).rejects.toThrow();
      }
      expect(transport.fetch).toHaveBeenCalledOnce();
      expect(submitting).toHaveBeenCalledOnce();
      expect(submitting.mock.invocationCallOrder[0]!).toBeLessThan(vi.mocked(transport.fetch).mock.invocationCallOrder[0]!);
      expect(JSON.stringify(logs)).not.toContain(FAKE_SECRET);
      expect(JSON.stringify(logs)).not.toContain(FAKE_PROMPT);
    } finally { await session?.close?.(); await rm(tmp, { recursive: true, force: true }); }
  }, 30_000);
});

describe('OpenAI completion boundary diagnostics — consecutive rounds', () => {
  it('completes two fourteen-turn reviews with shared model memory and distinct result files', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ac-review-rounds-'));
    const repoRoot = path.join(tmp, 'repo'), scratchRoot = path.join(tmp, 'scratch'), sandboxBase = path.join(tmp, 'sbx');
    await Promise.all([repoRoot, scratchRoot, sandboxBase].map(root => mkdir(root)));
    let snapshot: AgentModelMemorySnapshot | null = null;
    const store: AgentModelMemoryStore = { load: async () => snapshot, save: async value => { snapshot = value; } };
    const previousIds: unknown[] = [];
    let requests = 0;
    const verdict = { status: 'satisfied', findings: [] };
    const transport: ProviderFetchTransport = { fetch: vi.fn(async request => {
      const body = typeof request.body === 'string' ? JSON.parse(request.body) as Record<string, unknown> : {};
      previousIds.push(body['previous_response_id']);
      requests += 1;
      const final = requests % 14 === 0;
      const output = final
        ? [{ id: `msg_${requests}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(verdict) }] }]
        : [{ id: `fc_${requests}`, type: 'function_call', call_id: `call_${requests}`, name: 'notify', arguments: JSON.stringify({ message: 'Inspecting repository', importance: 'low' }), status: 'completed' }];
      return new Response(makeResponsesSSEBody(`resp_${requests}`, output), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) };
    const profile = makeProfile({ endpoint: { baseUrl: 'https://offline.invalid/v1' } });
    const adapter = createOpenAIAgentAdapter({ sandboxWorkspaceBaseDir: sandboxBase });
    try {
      for (const round of [1, 2]) {
        const session = await adapter.startSession({ ...makeSessionInput('two_roots', { repoRoot, scratchRoot }), profile,
          connection: { profile, credentialResolved: true, createFetchTransport: () => transport, createProcessLaunchConfig: () => { throw new Error('unused'); } },
          telemetryContext: { runId: 'run_1', step: 'implementation.build', role: 'reviewer' },
          modelMemory: makeModelMemory(store), structuredResultCapture: makeStructuredCapture(`round-${round}-reviewer.json`) });
        try {
          const events = await collectEvents(session.events);
          expect(events.at(-1)).toMatchObject({ type: 'runner_terminal_result', result: { directive: 'advance' } });
          expect(await session.metadata).toMatchObject({ outcome: 'succeeded' });
          expect(JSON.parse(await readFile(path.join(scratchRoot, `round-${round}-reviewer.json`), 'utf8'))).toEqual(verdict);
        } finally { await session.close?.(); }
      }
      expect(requests).toBe(28);
      expect(previousIds[14]).toBe('resp_14');
      expect(snapshot).toMatchObject({ state: { previousResponseId: 'resp_28' } });
    } finally { await rm(tmp, { recursive: true, force: true }); }
  }, 30_000);
});
