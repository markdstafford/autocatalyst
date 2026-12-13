import { describe, expect, it, vi } from 'vitest';

import type { CreateProjectRequest, Principal, Project, UpdateProjectRequest } from '@autocatalyst/api-contract';

import type { ProjectRepository } from './domain-repositories.js';
import { ProjectServiceError, createProject, getProject, listProjects, updateProject } from './project.js';
import type { SecretExistenceChecker } from './secret.js';

const humanPrincipal: Principal = { id: 'user_1', kind: 'human', tenantId: 'tenant_1', displayName: 'Ada' };
const modelPrincipal: Principal = { id: 'model_1', kind: 'model', tenantId: 'tenant_1' };

const now = '2026-06-08T00:00:00.000Z';

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'proj_1',
    owner: { id: 'user_1', kind: 'human', tenantId: 'tenant_1', displayName: 'Ada' },
    tenant: 'tenant_1',
    displayName: 'Autocatalyst',
    repoUrl: 'https://github.com/example/repo',
    hostRepository: { provider: 'github', owner: 'example', name: 'repo' },
    workspaceRootOverride: null,
    issueTrackerSetting: null,
    codeHostSetting: null,
    credentialRefs: [],
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

function makeRepository(overrides: Partial<ProjectRepository> = {}): ProjectRepository {
  return {
    create: vi.fn(async (input) => makeProject({ owner: input.owner, tenant: input.tenant, displayName: input.displayName, repoUrl: input.repoUrl, hostRepository: input.hostRepository, workspaceRootOverride: input.workspaceRootOverride, issueTrackerSetting: input.issueTrackerSetting, codeHostSetting: input.codeHostSetting, credentialRefs: input.credentialRefs })),
    // Default: the target project exists in the caller's tenant. Update tests that need
    // a missing/cross-tenant target override findById to return null.
    findById: vi.fn(async () => makeProject()) as ProjectRepository['findById'],
    list: vi.fn(async () => []),
    update: vi.fn(async () => makeProject()),
    ...overrides
  };
}

/**
 * Fake secret-existence checker. By default every handle exists; pass a set of
 * known handles to make any other handle dangling. Records every checked handle.
 */
function makeSecretExistence(options: { known?: readonly string[]; all?: boolean } = {}): SecretExistenceChecker & { readonly checked: string[] } {
  const checked: string[] = [];
  const all = options.all ?? options.known === undefined;
  const known = new Set(options.known ?? []);
  return {
    checked,
    hasSecret: vi.fn(async (handle: string) => {
      checked.push(handle);
      return all ? true : known.has(handle);
    })
  };
}

const secHandle = (suffix: string): string => `sec_${suffix.padEnd(32, '0').slice(0, 32)}`;

const createRequest: CreateProjectRequest = {
  displayName: 'Autocatalyst',
  repoUrl: 'https://github.com/example/repo',
  hostRepository: { provider: 'github', owner: 'example', name: 'repo' }
};

describe('early draft project policy', () => {
  const credential = secHandle('draft');
  const setting = { provider: 'github', credentialRef: { id: credential, purpose: 'code_host' as const } };
  const policy = { requiredCheckNames: ['Tests'] };

  it('rejects a GitHub-looking binding that would send committed code to a different remote', async () => {
    for (const repoUrl of ['https://mirror.example/repo', 'https://github.com/example/another']) {
      const repository = makeRepository();
      await expect(createProject(repository, makeSecretExistence(), { principal: humanPrincipal, request: {
        ...createRequest, repoUrl, codeHostSetting: setting, earlyDraftPullRequest: policy
      } })).rejects.toMatchObject({ code: 'invalid_early_draft_binding' });
      expect(repository.create).not.toHaveBeenCalled();
    }
  });

  it('validates the unchanged credential on opt-in but preserves omission and explicit clearing', async () => {
    const repository = makeRepository({ findById: vi.fn(async () => makeProject({ codeHostSetting: setting })) as ProjectRepository['findById'] });
    const principal = humanPrincipal;
    const id = 'proj_1';
    const absent = makeSecretExistence({ known: [] });
    await expect(updateProject(repository, absent, { principal, id, request: { earlyDraftPullRequest: policy } }))
      .rejects.toMatchObject({ code: 'unknown_credential_reference' });
    expect(repository.update).not.toHaveBeenCalled();
    await updateProject(repository, makeSecretExistence(), { principal, id, request: { earlyDraftPullRequest: policy } });
    expect(repository.update).toHaveBeenLastCalledWith('tenant_1', id, { earlyDraftPullRequest: policy });
    await updateProject(repository, absent, { principal, id, request: { displayName: 'Renamed' } });
    expect(repository.update).toHaveBeenLastCalledWith('tenant_1', id, { displayName: 'Renamed' });
    await updateProject(repository, absent, { principal, id, request: { earlyDraftPullRequest: null } });
    expect(repository.update).toHaveBeenLastCalledWith('tenant_1', id, { earlyDraftPullRequest: null });
  });
});

describe('createProject', () => {
  it('rejects model principals with a forbidden error', async () => {
    const repository = makeRepository();
    await expect(createProject(repository, makeSecretExistence(), { principal: modelPrincipal, request: createRequest }))
      .rejects.toMatchObject({ code: 'forbidden' });
    expect(repository.create).not.toHaveBeenCalled();
  });

  it('sets owner and tenant from the principal and workspaceRootOverride to null', async () => {
    const create = vi.fn(async (input) => makeProject(input as Partial<Project>));
    const repository = makeRepository({ create: create as ProjectRepository['create'] });
    await createProject(repository, makeSecretExistence(), { principal: humanPrincipal, request: createRequest });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      owner: humanPrincipal,
      tenant: 'tenant_1',
      workspaceRootOverride: null,
      issueTrackerSetting: null,
      codeHostSetting: null,
      credentialRefs: []
    }));
  });

  it('returns 409 conflict when the host repository already exists in the tenant', async () => {
    const repository = makeRepository({ list: vi.fn(async () => [makeProject()]) });
    await expect(createProject(repository, makeSecretExistence(), { principal: humanPrincipal, request: createRequest }))
      .rejects.toMatchObject({ code: 'conflict' });
  });

  it('allows the same host repository identity in a different tenant', async () => {
    // list() is scoped to the caller tenant, so an empty list means no duplicate.
    const repository = makeRepository({ list: vi.fn(async () => []) });
    await expect(createProject(repository, makeSecretExistence(), { principal: humanPrincipal, request: createRequest })).resolves.toBeDefined();
  });

  it('validates all three credential locations when they reference existing secrets', async () => {
    const issue = secHandle('issue');
    const code = secHandle('code');
    const repo = secHandle('repo');
    const repository = makeRepository();
    const secretExistence = makeSecretExistence({ known: [issue, code, repo] });
    const request: CreateProjectRequest = {
      ...createRequest,
      issueTrackerSetting: { provider: 'jira', credentialRef: { id: issue, purpose: 'issue_tracker' } },
      codeHostSetting: { provider: 'github', credentialRef: { id: code, purpose: 'code_host' } },
      credentialRefs: [{ id: repo, purpose: 'repo' }]
    };
    await expect(createProject(repository, secretExistence, { principal: humanPrincipal, request })).resolves.toBeDefined();
    expect(secretExistence.checked).toEqual(expect.arrayContaining([issue, code, repo]));
    expect(repository.create).toHaveBeenCalled();
  });

  it('rejects with unknown_credential_reference reporting every missing field path and leaves the repository untouched', async () => {
    const good = secHandle('good');
    const missingIssue = secHandle('missingissue');
    const missingRef = secHandle('missingref');
    const repository = makeRepository();
    const secretExistence = makeSecretExistence({ known: [good] });
    const request: CreateProjectRequest = {
      ...createRequest,
      issueTrackerSetting: { provider: 'jira', credentialRef: { id: missingIssue, purpose: 'issue_tracker' } },
      codeHostSetting: { provider: 'github', credentialRef: { id: good, purpose: 'code_host' } },
      credentialRefs: [{ id: good, purpose: 'repo' }, { id: missingRef, purpose: 'other' }]
    };
    await expect(createProject(repository, secretExistence, { principal: humanPrincipal, request }))
      .rejects.toMatchObject({
        code: 'unknown_credential_reference',
        details: { fields: ['issueTrackerSetting.credentialRef', 'credentialRefs[1]'] }
      });
    expect(repository.create).not.toHaveBeenCalled();
    expect(repository.list).not.toHaveBeenCalled();
  });
});

describe('listProjects / getProject', () => {
  it('lists by the caller tenant', async () => {
    const list = vi.fn(async () => [makeProject()]);
    const repository = makeRepository({ list });
    await listProjects(repository, { principal: humanPrincipal });
    expect(list).toHaveBeenCalledWith('tenant_1');
  });

  it('reads scoped by tenant and id', async () => {
    const findById = vi.fn(async () => makeProject()) as ProjectRepository['findById'];
    const repository = makeRepository({ findById });
    await getProject(repository, { principal: humanPrincipal, id: 'proj_1' });
    expect(findById).toHaveBeenCalledWith('tenant_1', 'proj_1');
  });
});

describe('updateProject', () => {
  it('rejects model principals', async () => {
    const repository = makeRepository();
    await expect(updateProject(repository, makeSecretExistence(), { principal: modelPrincipal, id: 'proj_1', request: { displayName: 'x' } }))
      .rejects.toBeInstanceOf(ProjectServiceError);
    expect(repository.update).not.toHaveBeenCalled();
  });

  it('passes only present mutable fields and scopes by tenant', async () => {
    const update = vi.fn(async () => makeProject());
    const repository = makeRepository({ update });
    const request: UpdateProjectRequest = { issueTrackerSetting: null };
    await updateProject(repository, makeSecretExistence(), { principal: humanPrincipal, id: 'proj_1', request });
    expect(update).toHaveBeenCalledWith('tenant_1', 'proj_1', { issueTrackerSetting: null });
  });

  it('returns null for missing/cross-tenant ids', async () => {
    const findById = vi.fn(async () => null) as ProjectRepository['findById'];
    const update = vi.fn(async () => null);
    const repository = makeRepository({ findById, update });
    await expect(updateProject(repository, makeSecretExistence(), { principal: humanPrincipal, id: 'proj_missing', request: { displayName: 'x' } }))
      .resolves.toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it('keeps a 404 (null) for a missing id even when the patch also supplies an unknown credential handle', async () => {
    // Regression: existence is checked before credential validation, so a nonexistent
    // project stays 404 (null) instead of surfacing a 422 unknown_credential_reference.
    const findById = vi.fn(async () => null) as ProjectRepository['findById'];
    const update = vi.fn(async () => null);
    const repository = makeRepository({ findById, update });
    const secretExistence = makeSecretExistence({ known: [] });
    const request: UpdateProjectRequest = { credentialRefs: [{ id: secHandle('missingmiss'), purpose: 'repo' }] };
    await expect(updateProject(repository, secretExistence, { principal: humanPrincipal, id: 'proj_missing', request }))
      .resolves.toBeNull();
    expect(findById).toHaveBeenCalledWith('tenant_1', 'proj_missing');
    expect(secretExistence.hasSecret).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('keeps a 404 (null) for a cross-tenant id even when the patch also supplies an unknown credential handle', async () => {
    // A cross-tenant project resolves to null via the tenant-scoped findById, so the
    // unknown handle must not promote the response to a 422.
    const findById = vi.fn(async () => null) as ProjectRepository['findById'];
    const update = vi.fn(async () => null);
    const repository = makeRepository({ findById, update });
    const secretExistence = makeSecretExistence({ known: [] });
    const request: UpdateProjectRequest = {
      issueTrackerSetting: { provider: 'jira', credentialRef: { id: secHandle('crosstenant'), purpose: 'issue_tracker' } }
    };
    await expect(updateProject(repository, secretExistence, { principal: humanPrincipal, id: 'proj_other_tenant', request }))
      .resolves.toBeNull();
    expect(findById).toHaveBeenCalledWith('tenant_1', 'proj_other_tenant');
    expect(secretExistence.hasSecret).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('still returns 422 with every offending field path for an existing, accessible project', async () => {
    // With the project present, an unknown written handle remains a 422 that reports all
    // offending paths.
    const good = secHandle('goodpatch');
    const missingIssue = secHandle('missingissuepatch');
    const missingRef = secHandle('missingrefpatch');
    const repository = makeRepository();
    const secretExistence = makeSecretExistence({ known: [good] });
    const request: UpdateProjectRequest = {
      issueTrackerSetting: { provider: 'jira', credentialRef: { id: missingIssue, purpose: 'issue_tracker' } },
      codeHostSetting: { provider: 'github', credentialRef: { id: good, purpose: 'code_host' } },
      credentialRefs: [{ id: good, purpose: 'repo' }, { id: missingRef, purpose: 'other' }]
    };
    await expect(updateProject(repository, secretExistence, { principal: humanPrincipal, id: 'proj_1', request }))
      .rejects.toMatchObject({
        code: 'unknown_credential_reference',
        details: { fields: ['issueTrackerSetting.credentialRef', 'credentialRefs[1]'] }
      });
    expect(repository.update).not.toHaveBeenCalled();
  });

  it('validates only credential fields supplied by the patch', async () => {
    const codeRef = secHandle('codeonly');
    const repository = makeRepository();
    const secretExistence = makeSecretExistence({ known: [codeRef] });
    const request: UpdateProjectRequest = { codeHostSetting: { provider: 'github', credentialRef: { id: codeRef, purpose: 'code_host' } } };
    await updateProject(repository, secretExistence, { principal: humanPrincipal, id: 'proj_1', request });
    // Only the supplied code-host ref is checked; untouched settings are not revalidated.
    expect(secretExistence.checked).toEqual([codeRef]);
    expect(repository.update).toHaveBeenCalled();
  });

  it('rejects an update whose written credential handle is unknown and leaves the repository untouched', async () => {
    const missing = secHandle('missingpatch');
    const repository = makeRepository();
    const secretExistence = makeSecretExistence({ known: [] });
    const request: UpdateProjectRequest = { credentialRefs: [{ id: missing, purpose: 'repo' }] };
    await expect(updateProject(repository, secretExistence, { principal: humanPrincipal, id: 'proj_1', request }))
      .rejects.toMatchObject({ code: 'unknown_credential_reference', details: { fields: ['credentialRefs[0]'] } });
    expect(repository.update).not.toHaveBeenCalled();
  });

  it('skips existence checks for a rename-only patch so a project with dangling handles can be renamed', async () => {
    const update = vi.fn(async () => makeProject({ displayName: 'Renamed' }));
    const repository = makeRepository({ update });
    const secretExistence = makeSecretExistence({ known: [] });
    const result = await updateProject(repository, secretExistence, { principal: humanPrincipal, id: 'proj_1', request: { displayName: 'Renamed' } });
    expect(result?.displayName).toBe('Renamed');
    expect(secretExistence.hasSecret).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalled();
  });

  it('clearing a setting with null performs no secret check', async () => {
    const repository = makeRepository();
    const secretExistence = makeSecretExistence({ known: [] });
    await updateProject(repository, secretExistence, { principal: humanPrincipal, id: 'proj_1', request: { issueTrackerSetting: null, codeHostSetting: null } });
    expect(secretExistence.hasSecret).not.toHaveBeenCalled();
  });
});
