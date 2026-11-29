// Use the production HTTP stack, SQLite and Git ports. Only the Docs producer
// is scripted; the default fixture process does not load this module.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readControlPlaneAppConfig } from '../../../control-plane/dist/src/config.js';
import { startControlPlaneServer } from '../../../control-plane/dist/src/server.js';

const config = readControlPlaneAppConfig();
if (!config.fakeMode) throw new Error('The Docs fixture requires fake mode.');
const server = await startControlPlaneServer({
  ...config,
  fakeDocsResult({ runId }) {
    if (!/^run_[a-f0-9-]+$/u.test(runId)) throw new Error('Not a fixture run id.');
    try {
      return JSON.parse(readFileSync(join(config.fakeMode.stateDir, 'docs-' + runId + '.json'), 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { agentEdits: [], humanEdits: [], dispositions: [] };
    }
  }
});
process.once('SIGTERM', () => void server.close());
