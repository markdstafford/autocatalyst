// Test-only stand-in for an App Server or Git post-commit hook. The
// descendant does nothing except write a fixed marker to a disposable checkout.
const { spawn } = require('node:child_process');
const { closeSync, existsSync, openSync, writeFileSync, writeSync } = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');

const root = __dirname;
const scratch = path.join(root, 'scratch');
const signal = name => path.join(scratch, name);

async function waitFor(predicate) {
  const deadline = Date.now() + 15_000;
  while (!predicate()) {
    if (!existsSync(scratch) || Date.now() >= deadline) throw new Error('Fixture barrier closed or expired');
    await delay(10);
  }
}

async function writer() {
  // Open without truncation, before acknowledging readiness. The very same
  // handle is used after the stream closes or the hook exits.
  const fd = openSync(path.join(root, 'repo', 'sentinel.txt'), 'r+');
  try {
    writeFileSync(signal('writer-ready'), '');
    await waitFor(() => existsSync(signal('release')) || existsSync(signal('cancel')));
    if (!existsSync(signal('cancel'))) writeSync(fd, 'late\n');
  } finally {
    closeSync(fd);
    if (existsSync(scratch)) writeFileSync(signal('writer-closed'), '');
  }
}

async function startWriter() {
  writeFileSync(signal('parent-pid'), String(process.pid));
  // A detached test process with no transport descriptors models a helper
  // whose lifetime is independent of its immediate parent.
  const child = spawn(process.execPath, [__filename, '--writer'], { detached: true, stdio: 'ignore' });
  child.unref();
  await waitFor(() => existsSync(signal('writer-ready')));
}

function appServer() {
  let turns = 0;
  const send = packet => process.stdout.write(JSON.stringify(packet) + '\n');
  createInterface({ input: process.stdin }).on('line', async line => {
    const { id, method, params } = JSON.parse(line);
    const reply = result => send({ id, result });
    const threadId = 'fixture-thread';
    switch (method) {
      case 'initialize': reply({}); break;
      case 'initialized': break;
      case 'account/read': reply({ account: { type: 'chatgpt', email: 'fixture@example.test', planType: 'enterprise' } }); break;
      case 'config/read': reply({ config: {} }); break;
      case 'thread/start':
        if (!params.ephemeral || params.sandbox !== 'workspace-write' ||
            path.resolve(params.cwd) !== path.join(root, 'repo')) process.exit(2);
        reply({ thread: { id: threadId }, model: params.model, modelProvider: 'openai',
          sandbox: { type: 'workspaceWrite', networkAccess: false } });
        break;
      case 'turn/start': {
        if (params.sandboxPolicy?.type !== 'workspaceWrite' || params.sandboxPolicy.networkAccess !== false) process.exit(2);
        const turnId = `fixture-turn-${++turns}`;
        if (turns === 1) await startWriter();
        writeFileSync(signal(turnId), String(process.pid));
        reply({ turn: { id: turnId } });
        const mode = process.env.AC_WRITER_FIXTURE_MODE;
        if (mode === 'wait') return;
        if (mode === 'transport-loss') {
          await waitFor(() => existsSync(signal('drop-transport')));
          process.exit(3);
        }
        send({ method: 'item/completed', params: { threadId, turnId,
          item: { type: 'agentMessage', id: 'fixture-message', text: '{}' } } });
        send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
        break;
      }
      default: process.exit(2);
    }
  });
}

if (process.argv[2] === '--writer') {
  void writer();
} else if (process.argv[2] === '--git-hook') {
  void startWriter();
} else if (process.argv[2] === '--version') {
  console.log('codex-cli 0.171.0');
} else if (process.argv[2] === 'app-server') {
  appServer();
} else {
  process.exitCode = 2;
}
