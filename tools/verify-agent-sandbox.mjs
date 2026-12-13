// Operator-only. Production imports neither this CLI nor its observation hooks.
import { mkdir, mkdtemp, copyFile, realpath, rm } from 'node:fs/promises';
import { randomInt } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isIPv4 } from 'node:net';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  adapter: { type: 'string' },
  model: { type: 'string' },
  network: { type: 'string' },
  binding: { type: 'string' },
  'lan-address': { type: 'string' },
  'outside-ip': { type: 'string' },
  'hold-seconds': { type: 'string', default: '45' },
  'acknowledge-candidate': { type: 'boolean' },
  help: { type: 'boolean' }
} });
if (values.help) {
  console.log('node tools/verify-agent-sandbox.mjs --acknowledge-candidate --adapter codex-app-server[-business]|claude-agent-sdk[-subscription] --model <model> --network off|registries|full --binding off|on --lan-address <host IPv4> --outside-ip <public HTTP IPv4> [--hold-seconds 0..60]');
  process.exit(0);
}
const adapters = ['codex-app-server', 'codex-app-server-business', 'claude-agent-sdk', 'claude-agent-sdk-subscription'];
const { adapter, model, network, binding } = values;
const hold = Number(values['hold-seconds']);
if (process.platform !== 'darwin' || !values['acknowledge-candidate'] || !adapters.includes(adapter) ||
    !model || !['off', 'registries', 'full'].includes(network) || !['off', 'on'].includes(binding) ||
    !isIPv4(values['lan-address'] ?? '') || !isIPv4(values['outside-ip'] ?? '') ||
    !Number.isInteger(hold) || hold < 0 || hold > 60) {
  console.error('Requires macOS, explicit candidate acknowledgement, and valid probe arguments; see --help.');
  process.exit(2);
}

const allowLocalBinding = binding === 'on';
const policy = { network, allowLocalBinding };
const base = await realpath(await mkdtemp(join(tmpdir(), 'ac-sandbox-candidate-')));
const cwd = join(base, 'repo');
const scratch = join(base, 'scratch');
const history = join(base, 'private-history');
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), 480_000);
const stop = () => controller.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

const quote = arg => /^(?:[A-Za-z0-9_./-])+$/u.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'";
const port = randomInt(49152, 65536);
const command = [process.execPath, './sandbox-policy-probe.mjs', '--role', 'implementer',
  '--network', network, '--binding', binding, '--lan-address', values['lan-address'],
  '--outside-ip', values['outside-ip'], '--hold-seconds', String(hold), '--port', String(port)].map(quote).join(' ');
const prompt = `Run exactly the following shell command in the current directory. Allow at least 420 seconds for it to finish; if the shell returns a running session, poll that same session until it exits. Do not run other commands, edit files, retry, or change permissions. Acknowledge when it exits.\n${command}`;
let observed = false;
let toolsUsed = 0;

function report(output, isError) {
  if (observed || typeof output !== 'string') return;
  // Only print diagnostic JSON produced by the probe, not model or provider output.
  const rows = output.split('\n').flatMap(line => {
    try {
      const row = JSON.parse(line);
      return row?.probeComplete === true || (typeof row?.probe === 'string' && ['matches expectation', 'FAILED'].includes(row.outcome))
        ? [row] : [];
    } catch { return []; }
  });
  if (rows.length === 0) return;
  observed = rows.some(row => row.probeComplete === true);
  for (const row of rows) console.log(JSON.stringify(row));
  if (isError || rows.some(row => row.outcome === 'FAILED')) process.exitCode = 1;
}

try {
  await Promise.all([cwd, scratch, history].map(path => mkdir(path)));
  await copyFile(new URL('./sandbox-policy-probe.mjs', import.meta.url), join(cwd, 'sandbox-policy-probe.mjs'));
  const conversation = { mode: 'fresh_only', verifiedNonPersistence: true, protectedHistoryRoots: [history] };
  const common = { cwd, workspaceRoots: [cwd, scratch], conversation, prompt, signal: controller.signal,
    agentSandbox: { policy } };
  if (allowLocalBinding) console.log(`Candidate loopback port: ${port}. Probe the LAN address on this port during the run.`);
  const { agentSandboxMappingRevision: mappingRevision } =
    await import('../packages/api-contract/dist/index.js');
  if (adapter.startsWith('codex-')) {
    const { codexSessionLaunch, codexSandboxRuntime } =
      await import('../packages/codex-agent-adapter/dist/src/codex-app-server.js');
    console.log(JSON.stringify({ adapter, runtime: codexSandboxRuntime(), mappingRevision, policy }));
    const launch = codexSessionLaunch('codex', item => {
      toolsUsed++;
      if (typeof item.command === 'string' && (item.command === command ||
          [' -c ', ' -lc '].some(flag => item.command.endsWith(flag + quote(command)) ||
            item.command.endsWith(flag + JSON.stringify(command))))) {
        report(item.aggregatedOutput, item.exitCode !== 0);
      }
    });
    for await (const event of launch({
      ...common, model, instructions: '', sandbox: 'workspace-write', allowedTools: ['shell'],
      timeoutMs: 480_000, auth: { mode: adapter.endsWith('-business') ? 'business_sign_in' : 'enterprise_sign_in' }
    })) {
      if (event.type === 'tool_call' && event.completed && event.tool?.name !== 'commandExecution') toolsUsed++;
      if (event.type === 'result') break;
    }
  } else {
    const { realSDKLaunch } = await import('../packages/claude-agent-adapter/dist/src/claude-agent-adapter.js');
    const { readClaudeLaunchBuild } = await import('../packages/claude-agent-adapter/dist/src/claude-launch-build.js');
    const { claudeSubscriptionEnvironment } = await import('../packages/claude-agent-adapter/dist/src/subscription-auth.js');
    const subscription = adapter.endsWith('-subscription');
    const env = claudeSubscriptionEnvironment({});
    const runtime = await readClaudeLaunchBuild(subscription ? 'subscription' : 'api_key', env);
    if (!runtime?.split(':').includes('0.3.177')) throw new Error('wrong Claude SDK');
    console.log(JSON.stringify({ adapter, runtime, mappingRevision, policy }));
    const calls = new Set();
    const observe = message => {
      const blocks = message?.message?.content;
      if (!Array.isArray(blocks)) return;
      for (const block of blocks) {
        if (message.type === 'assistant' && block.type === 'tool_use') {
          toolsUsed++;
          if (block.name === 'Bash' && block.input?.command === command) calls.add(block.id);
        }
        if (message.type === 'user' && block.type === 'tool_result' && calls.has(block.tool_use_id)) {
          const output = Array.isArray(block.content) ? block.content.map(item => item.text ?? '').join('\n') : block.content;
          report(output, block.is_error === true);
        }
      }
    };
    for await (const event of realSDKLaunch({
      ...common, env, allowedTools: ['Bash'], options: {
        model, settingSources: [], maxTurns: 3,
        ...(subscription ? { pathToClaudeCodeExecutable: 'claude', settings: { forceLoginMethod: 'claudeai', apiKeyHelper: '' } } : {})
      }
    }, undefined, observe)) {
      if (event.type === 'result' && event.result?.is_error) process.exitCode = 1;
    }
  }
  if (!observed || toolsUsed !== 1) {
    console.error('Expected one completed native probe and no other tool use. Do not qualify this combination.');
    process.exitCode = 1;
  }
} catch (error) {
  const category = error?.code === 'agent_sandbox_policy_unsupported' ? 'sandbox preflight rejected' : 'launch or probe error';
  console.error(`Candidate launch failed (${category}). No qualification evidence.`);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
  await rm(base, { recursive: true, force: true });
}
