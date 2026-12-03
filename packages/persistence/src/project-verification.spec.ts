import { expect, it } from 'vitest';
import { projectVerificationSchema } from '@autocatalyst/api-contract';
import { DrizzleProjectRepository } from './domain-repositories.js';
import { asInternalSqliteDatabase, createSqliteDatabase, migrateSqliteDatabase } from './sqlite.js';

it('persists opt-in and normalized verification, exposes corruption internally, and clears with SQL NULL', async () => {
  const db = asInternalSqliteDatabase(createSqliteDatabase({ path: ':memory:' }));
  try {
    await migrateSqliteDatabase(db);
    const repository = new DrizzleProjectRepository(db);
    const project = await repository.create({
      owner: { kind: 'human', id: 'operator', tenantId: 'tenant' }, tenant: 'tenant',
      displayName: 'Verification', repoUrl: 'https://example.test/repo', hostRepository: { provider: 'github', owner: 'test', name: 'repo' },
      workspaceRootOverride: null, codeHostSetting: null, issueTrackerSetting: null, credentialRefs: [],
      verification: [{ name: ' test ', command: 'true' }]
    });
    expect(project.allowUnsandboxedHostVerification).toBe(false);
    expect(project.verification).toEqual([{ name: 'test', command: 'true', timeoutSeconds: 900 }]);
    expect(await repository.update('tenant', project.id, { allowUnsandboxedHostVerification: true })).toMatchObject({
      allowUnsandboxedHostVerification: true, verification: project.verification
    });
    db.client.prepare('UPDATE projects SET verification_json = ? WHERE id = ?').run('null', project.id);
    expect(await repository.hasCorruptVerification('tenant', project.id)).toBe(true);
    const repaired = await repository.update('tenant', project.id, {
      verification: projectVerificationSchema.parse([{ name: 'new', command: 'true' }])
    });
    expect(repaired?.verification?.[0]?.name).toBe('new');
    expect(await repository.hasCorruptVerification('tenant', project.id)).toBe(false);
    expect(await repository.update('tenant', project.id, { verification: null })).not.toHaveProperty('verification');
    expect(db.client.prepare('SELECT verification_json FROM projects WHERE id = ?').get(project.id)).toEqual({ verification_json: null });
  } finally { db.close(); }
});
