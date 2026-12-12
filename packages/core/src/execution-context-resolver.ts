import type { ExecutionContext, Project, SkillIntent } from '@autocatalyst/api-contract';
import { resolveSkills as defaultResolveSkills } from '@autocatalyst/execution';

import type { RunWorkInput } from './orchestrator.js';

// --- Error types ---

export type ExecutionContextResolutionErrorCode =
  | 'unsupported_work_kind'
  | 'unsupported_workspace_shape'
  | 'missing_project'
  | 'missing_workspace_settings'
  | 'invalid_secret_declaration'
  | 'resolver_unavailable'
  | 'issue_read_failed';

export class ExecutionContextResolutionError extends Error {
  readonly code: ExecutionContextResolutionErrorCode;
  readonly details?: unknown;

  constructor(code: ExecutionContextResolutionErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'ExecutionContextResolutionError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

// --- Resolver options ---

export interface WorkspaceResolverInput {
  readonly project?: Project;
  readonly roots?: { readonly reposRoot: string; readonly workspacesRoot: string };
  readonly topicSlug?: string;
  readonly shortRunId?: string;
  readonly defaultBranch?: string;
}

export type ResolveSkillsFn = (requestedRefs: readonly string[]) => Promise<SkillIntent>;

export type ExecutionContextPromptCallback = (input: RunWorkInput) => string | undefined | Promise<string | undefined>;
export type ExecutionContextTaskInputsCallback = (input: RunWorkInput) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>;

export interface CreateExecutionContextResolverOptions {
  readonly workspace?: WorkspaceResolverInput | ((input: RunWorkInput) => WorkspaceResolverInput);
  readonly secretBindings?: ReadonlyArray<{ readonly handle: string; readonly envName: string }>;
  readonly secretsAvailable?: boolean;
  readonly toolPolicy?: {
    readonly allowedTools?: readonly string[];
  };
  readonly capabilityRequirements?: {
    readonly shell?: { readonly required?: boolean };
    readonly paths?: { readonly canonicalWorkspacePaths?: boolean };
    readonly lsp?: { readonly requested?: boolean };
  };
  readonly prompt?: string | ExecutionContextPromptCallback;
  readonly taskInputs?: Record<string, unknown> | ExecutionContextTaskInputsCallback;
  /** Seam for skill resolution — defaults to the real `resolveSkills` from \`@autocatalyst/execution\`. */
  readonly resolveSkills?: ResolveSkillsFn;
  readonly skillRefs?: readonly string[];
}

export interface ExecutionContextResolver {
  resolve(input: RunWorkInput): Promise<ExecutionContext>;
}

// --- Work kind to workspace shape mapping ---

type WorkspaceShape = 'none' | 'scratch_only' | 'two_roots';

const WORK_KIND_SHAPE_MAP: Record<string, WorkspaceShape> = {
  feature: 'two_roots',
  enhancement: 'two_roots',
  bug: 'two_roots',
  chore: 'two_roots',
  question: 'none',
  file_issue: 'scratch_only'
};

// --- B1 skill mapper ---

const PLANNING_SKILL_WORKFLOWS = new Set(['feature', 'enhancement']);

function mapStepSkillRefs(workKind: string, currentStep: string): readonly string[] {
  if (currentStep === 'docs.update') return ['mm:compaction'];
  if (currentStep === 'spec.author' && PLANNING_SKILL_WORKFLOWS.has(workKind)) {
    return ['mm:planning'];
  }
  return [];
}

// --- Core resolver logic ---

async function resolveContext(
  input: RunWorkInput,
  options: CreateExecutionContextResolverOptions
): Promise<ExecutionContext> {
  const { run } = input;

  // 1. Map work kind to workspace shape
  const shape = WORK_KIND_SHAPE_MAP[run.workKind];
  if (shape === undefined) {
    throw new ExecutionContextResolutionError(
      'unsupported_work_kind',
      `Unsupported work kind: '${run.workKind}'.`
    );
  }

  // 2. Build workspace intent
  let workspaceIntent: ExecutionContext['workspaceIntent'];
  if (shape === 'none') {
    workspaceIntent = { shape: 'none' };
  } else {
    // scratch_only or two_roots need workspace input
    const workspaceInput: WorkspaceResolverInput =
      typeof options.workspace === 'function'
        ? options.workspace(input)
        : (options.workspace ?? {});

    if (workspaceInput.project === undefined) {
      throw new ExecutionContextResolutionError(
        'missing_project',
        `Workspace shape '${shape}' requires a project but none was provided.`
      );
    }
    if (
      workspaceInput.roots === undefined ||
      workspaceInput.topicSlug === undefined ||
      workspaceInput.shortRunId === undefined
    ) {
      throw new ExecutionContextResolutionError(
        'missing_workspace_settings',
        `Workspace shape '${shape}' requires roots, topicSlug, and shortRunId.`
      );
    }

    const provisioning = {
      project: workspaceInput.project,
      roots: workspaceInput.roots,
      topicSlug: workspaceInput.topicSlug,
      shortRunId: workspaceInput.shortRunId,
      ...(workspaceInput.defaultBranch !== undefined ? { defaultBranch: workspaceInput.defaultBranch } : {})
    };

    if (shape === 'scratch_only') {
      workspaceIntent = { shape: 'scratch_only', provisioning };
    } else if (shape === 'two_roots') {
      workspaceIntent = { shape: 'two_roots', provisioning };
    } else {
      throw new ExecutionContextResolutionError(
        'unsupported_workspace_shape',
        `Workspace shape '${shape as string}' is not supported.`,
        { shape }
      );
    }
  }

  // 3. Validate secret bindings
  const secretBindings = options.secretBindings ?? [];
  if (secretBindings.length > 0 && options.secretsAvailable !== true) {
    throw new ExecutionContextResolutionError(
      'invalid_secret_declaration',
      'Secret bindings declared but no secret resolver is available. Set secretsAvailable: true to enable secret bindings.'
    );
  }

  const envNamePattern = /^[A-Z_][A-Z0-9_]*$/u;
  for (const binding of secretBindings) {
    if (binding.handle.trim().length === 0) {
      throw new ExecutionContextResolutionError(
        'invalid_secret_declaration',
        `Invalid secret binding: handle must be a non-empty string.`
      );
    }
    if (!envNamePattern.test(binding.envName)) {
      throw new ExecutionContextResolutionError(
        'invalid_secret_declaration',
        `Invalid envName '${binding.envName}': must match /^[A-Z_][A-Z0-9_]*$/u.`
      );
    }
  }

  const envNames = secretBindings.map((b) => b.envName);
  const uniqueEnvNames = new Set(envNames);
  if (uniqueEnvNames.size !== envNames.length) {
    throw new ExecutionContextResolutionError(
      'invalid_secret_declaration',
      'Duplicate envName values found in secret bindings.'
    );
  }

  // 4. Build tool policy
  const allowedTools = options.toolPolicy?.allowedTools
    ? [...options.toolPolicy.allowedTools]
    : ['bash', 'filesystem', 'lsp'];
  const toolPolicy: ExecutionContext['toolPolicy'] = {
    allowedTools,
    workspaceScope: 'declared_workspace'
  };

  // 5. Resolve skills via B1 mapper and seam
  const resolveSkillsFn = options.resolveSkills ?? defaultResolveSkills;
  const mappedRefs = options.skillRefs ?? mapStepSkillRefs(run.workKind, run.currentStep);
  const skills: SkillIntent =
    mappedRefs.length > 0
      ? await resolveSkillsFn(mappedRefs)
      : { requested: [], resolved: [] };

  // 6. Build capability requirements
  const capReqs = options.capabilityRequirements;
  const capabilityRequirements: ExecutionContext['capabilityRequirements'] = {
    shell: {
      kind: 'bash',
      required: capReqs?.shell?.required ?? false
    },
    paths: {
      canonicalWorkspacePaths: capReqs?.paths?.canonicalWorkspacePaths ?? true
    },
    lsp: {
      requested: capReqs?.lsp?.requested ?? true
    }
  };

  // 7. Build task prompt
  const promptRaw =
    typeof options.prompt === 'function'
      ? await options.prompt(input)
      : options.prompt;
  const prompt = promptRaw ?? `Complete the ${run.currentStep} step.`;

  // 8. Build task inputs
  const taskInputsRaw =
    typeof options.taskInputs === 'function'
      ? await options.taskInputs(input)
      : options.taskInputs;
  const taskInputs: Record<string, unknown> = taskInputsRaw ?? {};

  // 9. Return declarative ExecutionContext
  return {
    run: {
      id: run.id,
      workKind: run.workKind,
      currentStep: run.currentStep,
      tenant: run.tenant
    },
    task: {
      prompt,
      inputs: taskInputs
    },
    workspaceIntent,
    secretBindings: secretBindings.map((b) => ({ handle: b.handle, envName: b.envName })),
    toolPolicy,
    skills,
    capabilityRequirements
  };
}

// --- Public factory ---

export function createExecutionContextResolver(
  options: CreateExecutionContextResolverOptions
): ExecutionContextResolver {
  return {
    resolve: async (input: RunWorkInput): Promise<ExecutionContext> => resolveContext(input, options)
  };
}
