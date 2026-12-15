// Scripted wire trace only. It does not write to the worktree, spawn helpers,
// enforce a sandbox, or issue custody receipts.
const { appendFileSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');

if (process.argv[2] === '--version') {
  console.log('codex-cli 0.171.0');
} else if (process.argv[2] === 'app-server') {
  const trace = record => appendFileSync(join(__dirname, 'launch.jsonl'), JSON.stringify(record) + '\n');
  const send = packet => process.stdout.write(JSON.stringify(packet) + '\n');
  createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line);
    const reply = result => send({ id, result });
    const threadId = 'fixture-thread';
    const turnId = 'fixture-turn';
    switch (method) {
      case 'initialize':
        trace({ method, cwd: process.cwd(), home: process.env.CODEX_HOME ?? null, writer: process.env.AC_SCRIPTED_WRITER ?? null });
        reply({});
        break;
      case 'initialized': break;
      case 'account/read': reply({ account: { type: 'chatgpt', email: 'fixture@example.test', planType: 'business' } }); break;
      case 'config/read': reply({ config: {} }); break;
      case 'thread/start': {
        const protectedProfile = params.config.permissions?.[params.permissions];
        if (protectedProfile ? protectedProfile.extends !== ':workspace' : params.sandbox !== 'workspace-write') process.exit(2);
        trace({ method, ephemeral: params.ephemeral });
        reply({ thread: { id: threadId }, cwd: params.cwd, approvalPolicy: params.approvalPolicy, model: params.model,
          modelProvider: 'openai', activePermissionProfile: { id: params.permissions, extends: protectedProfile?.extends },
          sandbox: { type: 'workspaceWrite', networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true,
            writableRoots: params.workspaceRoots } });
        break;
      }
      case 'turn/start':
        if (!params.permissions && params.sandboxPolicy?.type !== 'workspaceWrite') process.exit(2);
        trace({ method, prompt: params.input[0].text });
        reply({ turn: { id: turnId } });
        send({ method: 'item/completed', params: { threadId, turnId,
          item: { type: 'agentMessage', id: 'fixture-message', text: '{}' } } });
        send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
        break;
      default: process.exit(2);
    }
  });
} else {
  process.exitCode = 2;
}
