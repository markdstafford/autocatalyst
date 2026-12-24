import { fileURLToPath } from 'node:url';

import { readMigrationFiles } from 'drizzle-orm/migrator';
import { expect, it } from 'vitest';

import { DrizzleProjectRepository } from './domain-repositories.js';
import { asInternalSqliteDatabase, createSqliteDatabase, migrateSqliteDatabase } from './sqlite.js';

it('adds the nullable sandbox column to existing projects without rewriting their rows', async () => {
  const db = asInternalSqliteDatabase(createSqliteDatabase({ path: ':memory:' }));
  const owner = { id: 'user-existing', kind: 'human', tenantId: 'tenant-existing', displayName: 'Operator' };
  const timestamp = '2026-11-01T00:00:00.000Z';
  try {
    const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
    const migrations = readMigrationFiles({ migrationsFolder });
    const sandboxMigration = migrations.findIndex(migration =>
      migration.sql.some(statement => statement.includes('ADD COLUMN `agent_sandbox_json`')));
    expect(sandboxMigration).toBeGreaterThan(0);
    const previous = migrations.slice(0, sandboxMigration);
    db.client.pragma('foreign_keys = OFF');
    db.client.exec('CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)');
    const journal = db.client.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)');
    for (const migration of previous) {
      for (const statement of migration.sql) db.client.exec(statement);
      journal.run(migration.hash, migration.folderMillis);
    }
    db.client.prepare(`
      INSERT INTO projects (id, owner_json, tenant, display_name, repo_url, host_repository_json,
        credential_refs_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?)
    `).run('proj-existing', JSON.stringify(owner), owner.tenantId, 'Existing', 'https://example.test/repo',
      '{"provider":"github","owner":"test","name":"repo"}', timestamp, timestamp);
    const before = db.client.prepare('SELECT rowid, * FROM projects').get() as Record<string, unknown>;
    expect(before).not.toHaveProperty('agent_sandbox_json');

    await migrateSqliteDatabase(db);
    await migrateSqliteDatabase(db);
    expect(db.client.prepare('SELECT rowid, * FROM projects').get()).toEqual({
      ...before, agent_sandbox_json: null, verification_json: null, allow_unsandboxed_host_verification: 0,
      repair_check_names_json: null, early_draft_pull_request_json: null, native_verification_concurrency: 1
    });
    expect(db.client.pragma('table_info(projects)')).toContainEqual(expect.objectContaining({
      name: 'agent_sandbox_json', type: 'TEXT', notnull: 0, dflt_value: null
    }));
    expect(db.client.pragma('index_list(projects)')).toHaveLength(1); // Only the primary key.
    const read = await new DrizzleProjectRepository(db).findByIdWithAgentSandboxState(owner.tenantId, 'proj-existing');
    expect(read?.agentSandboxState).toEqual({ kind: 'absent' });
    expect(read?.project).not.toHaveProperty('agentSandbox');
  } finally {
    db.close();
  }
});
