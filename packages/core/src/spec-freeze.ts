import type { ArtifactKind, Run } from '@autocatalyst/api-contract';
import type { ArtifactRepository } from './domain-repositories.js';
import type { RunWorkspaceGitPort } from './run-workspace-git.js';
import type { WorkspaceFileSystemPort } from './spec-authoring-service.js';
import { parseSpecFrontmatter, renderCommittedSpecMarkdown } from './spec-frontmatter.js';

/**
 * Spec freeze runs after a clean pr.finalize review and before pr.open. It updates the spec
 * artifact frontmatter to a shipped status (`complete`) and the artifact's cached status to
 * `published`, then commits the change deterministically (host-side, no agent session).
 */

export type SpecFreezeErrorCode = 'spec_freeze_failed';

export class SpecFreezeError extends Error {
  readonly code: SpecFreezeErrorCode = 'spec_freeze_failed';
  override readonly cause?: unknown;
  readonly completedFreeze?: SpecFreezeResult;

  constructor(message: string, options: { cause?: unknown; completedFreeze?: SpecFreezeResult } = {}) {
    super(message);
    this.name = 'SpecFreezeError';
    if (options.cause !== undefined) this.cause = options.cause;
    if (options.completedFreeze !== undefined) this.completedFreeze = options.completedFreeze;
  }
}

export interface SpecFreezeInput {
  readonly run: Run;
  readonly workspaceRepoRoot: string;
  readonly requireIdempotent?: true;
}

export interface SpecFreezeDependencies {
  readonly artifacts: ArtifactRepository;
  readonly filesystem: WorkspaceFileSystemPort;
  readonly git: RunWorkspaceGitPort;
  readonly clock: () => string;
}

export interface SpecFreezeResult {
  readonly artifactPath: string;
  readonly shippedAt: string;
  readonly commitSha: string | null;
  readonly expectedContents?: string;
}

function expectedKindForRun(run: Run): 'feature_spec' | 'enhancement_spec' | null {
  if (run.workKind === 'feature') return 'feature_spec';
  if (run.workKind === 'enhancement') return 'enhancement_spec';
  return null;
}

/** Reproduce the same byte transform from the parent blob, never from the frozen child. */
export function renderSpecFreeze(existingContents: string, shippedAt: string): string | null {
  const frontmatter = parseSpecFrontmatter(existingContents);
  if (frontmatter.status === 'complete') return null;
  const header = /^---\n[\s\S]*?\n---(?:\n|$)/u.exec(existingContents);
  return renderCommittedSpecMarkdown({
    frontmatter: { ...frontmatter, status: 'complete', last_updated: shippedAt.slice(0, 10) },
    body: header ? existingContents.slice(header[0].length) : existingContents
  });
}

export async function freezeRunSpecForPullRequest(
  input: SpecFreezeInput,
  deps: SpecFreezeDependencies
): Promise<SpecFreezeResult> {
  const { run, workspaceRepoRoot } = input;
  const { artifacts, filesystem, git, clock } = deps;

  const expectedKind = expectedKindForRun(run);
  if (expectedKind === null) {
    throw new SpecFreezeError(`Run '${run.id}' workKind '${run.workKind}' does not correspond to a spec workflow.`);
  }
  const kind: ArtifactKind = expectedKind;

  // Step 1: locate the spec artifact for this run.
  let artifact;
  try {
    artifact = await artifacts.findByRunAndKind({ runId: run.id, kind });
  } catch (cause) {
    throw new SpecFreezeError('Failed to look up spec artifact for run.', { cause });
  }
  if (artifact === null) {
    throw new SpecFreezeError(`Spec artifact not found for run '${run.id}'.`);
  }
  const relativePath = artifact.location;

  // Step 2: read the current spec file.
  let existingContents: string;
  try {
    existingContents = await filesystem.readFile({ workspaceRepoRoot, relativePath });
  } catch (cause) {
    throw new SpecFreezeError('Failed to read spec file for freeze.', { cause });
  }

  const shippedAt = clock();
  let updatedContents: string | null;
  try {
    updatedContents = renderSpecFreeze(existingContents, shippedAt);
  } catch (cause) {
    throw new SpecFreezeError('Failed to render frozen spec markdown.', { cause });
  }
  if (updatedContents === null) {
    if (artifact.cachedStatus !== 'published') {
      await artifacts.updateCachedStatus({ artifactId: artifact.id, cachedStatus: 'published', updatedAt: shippedAt });
    }
    return { artifactPath: relativePath, shippedAt, commitSha: null };
  }

  if (input.requireIdempotent) {
    throw new SpecFreezeError('The retained spec is not already shipped; a replay cannot write another freeze.');
  }

  // Step 5: write the updated spec file.
  try {
    await filesystem.writeFile({ workspaceRepoRoot, relativePath, contents: updatedContents });
  } catch (cause) {
    throw new SpecFreezeError('Failed to write frozen spec file.', { cause });
  }

  // Step 6: commit only this file via the run-workspace git port.
  const slug = relativePath
    .replace(/^context-human\/specs\/(?:feature|enhancement)-/u, '')
    .replace(/\.md$/u, '');
  let commitSha: string | null = null;
  try {
    const commitResult = await git.commitFiles({
      runId: run.id,
      workspaceRepoRoot,
      message: `docs: freeze shipped spec ${slug}`,
      onlyPath: relativePath
    });
    commitSha = commitResult.commitSha;
  } catch (cause) {
    throw new SpecFreezeError('Failed to commit frozen spec file.', { cause });
  }

  const completedFreeze = { artifactPath: relativePath, shippedAt, commitSha, expectedContents: updatedContents };
  // The commit is already durable even if the cache update fails.
  try {
    await artifacts.updateCachedStatus({
      artifactId: artifact.id,
      cachedStatus: 'published',
      updatedAt: shippedAt
    });
  } catch (cause) {
    throw new SpecFreezeError('Failed to update spec artifact cached status after freeze.', { cause, completedFreeze });
  }
  return completedFreeze;
}
