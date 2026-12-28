import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { AgentTokenUsage, NativeConversationResource } from '@autocatalyst/execution';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as realDelay } from 'node:timers/promises';

import { describe, expect, it, vi } from 'vitest';
import { createReviewedSpecAuthorResultContract, runtimeSkillsCatalogRoot, type ResolvedAgentRunnerProfile } from '@autocatalyst/execution';

import { codexAuthProbe, codexProcessEnvironment, codexSandboxRuntime, codexSessionLaunch, openCodexAppServer } from './codex-app-server.js';
import { codexAgentAdapterId, codexProviderKind, createCodexAgentAdapter, type CodexNativeEvent, type CodexSessionLaunchOptions } from './codex-agent-adapter.js';

// A separate executable speaks the wire protocol. No native-session seam or paid model.
const fixture = `
const fs = require('node:fs');
if (process.argv.includes('--version')) { if (process.env.AC_MODE === 'probe-failed') { process.stderr.write('PRIVATE_RPC_SENTINEL'); process.exit(23); } console.log('codex-cli ' + (process.env.AC_MODE === 'version' ? '0.0.0' : '0.171.0')); process.exit(); }
if (process.argv.includes('--sandbox') || process.env.OPENAI_API_KEY) process.exit(7);
let initialized = false, ready = false, sandbox, selected, accountReads = 0;
let candidate;
function send(value) { process.stdout.write(JSON.stringify(value)+'\\n'); }
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const p=JSON.parse(line), v=p.params;
 const respond=result=>send({id:p.id,result});
 if (p.method === 'initialize') {
  if (process.env.AC_MODE === 'init-close') process.exit(17);
  if (process.env.AC_MODE === 'init-hang') { fs.writeFileSync('initialize-received', 'yes'); return; }
  initialized=true; respond({userAgent:'fixture'});
 }
 else if (p.method === 'initialized') ready=true;
 else if (!initialized || !ready) process.exit(8);
 else if (p.method === 'configRequirements/read' && process.env.AC_MODE === 'config-close') process.exit(18);
 else if (p.method === 'configRequirements/read') respond({requirements:{
  allowedLoginMethods:['chatgpt'], network:process.env.AC_MODE==='managed-network' ? {} : null
 }});
 else if (p.method === 'account/read') {
  accountReads++;
  if (process.env.AC_MODE === 'account-refused') { send({id:p.id,error:{code:-32600,message:'PRIVATE_RPC_SENTINEL'}}); return; }
  if (accountReads > 1 && process.env.AC_MODE==='pre-submit-timeout') return;
  if (accountReads > 1 && process.env.AC_MODE==='pre-submit-close') process.exit(0);
  if (accountReads > 1 && process.env.AC_MODE==='pre-submit-error') { process.stdout.write('invalid JSON\\n'); return; }
  respond({account:process.env.AC_MODE==='noauth'?null:{type:'chatgpt',
    email:process.env.AC_PLAN ? undefined :
      accountReads > 1 && process.env.AC_MODE==='account-change' ? 'changed@example.test' : 'fixture@example.test',
    planType:process.env.AC_PLAN || (process.env.AC_MODE==='plan'?'free':'enterprise_cbp_usage_based')}});
 }
 else if (p.method === 'config/read') {
  const personal = {command:'must-not-run'};
  const extra = {command:'also-must-not-run'};
  const mode = process.env.AC_MODE;
  const repeated = accountReads > 1;
  const servers = mode === 'config-key-order'
    ? (repeated ? {extra, personal} : {personal, extra})
    : mode === 'config-change' && repeated ? {personal, extra} : {personal};
  respond({config:{mcp_servers:servers}, ...(v.includeLayers ? {layers:[
    {name:{type:'user'}, config:{}}, {name:{type:'system'}, config:{}}
  ]} : {})});
 }
 else if (p.method === 'thread/start') {
  if (process.env.AC_MODE === 'thread-refused') { send({id:p.id,error:{code:-32600,message:'PRIVATE_RPC_SENTINEL'}}); return; }
  if (fs.realpathSync(v.cwd) !== fs.realpathSync(process.cwd()) || v.approvalPolicy !== 'never' || v.allowProviderModelFallback !== false) process.exit(9);
  if (v.config['mcp_servers.personal.enabled'] !== false) process.exit(10);
  if (process.env.AC_MODE === 'config-key-order' && v.config['mcp_servers.extra.enabled'] !== false) process.exit(10);
  if (v.ephemeral !== (process.env.AC_MODE !== 'retained')) process.exit(12);
  selected=v.permissions;
  sandbox=v.sandbox || 'read-only';
  candidate=selected && v.config.permissions[selected].network.enabled === true;
  if (process.env.AC_CAPTURE === 'yes') fs.writeFileSync('thread-start-wire', JSON.stringify(v));
  if (selected && !candidate && (v.sandbox || v.config.permissions[selected].network.enabled !== false ||
                   v.config.permissions[selected].filesystem[v.cwd+'-history'] !== 'deny')) process.exit(15);
  respond({thread:{id:'thread_fixture'},model:process.env.AC_MODE==='mismatch'?'unexpected':v.model,
    ...(process.env.AC_MODE==='absent' ? {} : {modelProvider:'openai'}), cwd:v.cwd,approvalPolicy:v.approvalPolicy,
    ...(selected ? {activePermissionProfile:{id:selected,extends:candidate ? ':workspace' : ':read-only'}} : {}),
    sandbox:candidate ? {type:'workspaceWrite',networkAccess:process.env.AC_MODE!=='wrong-network',
      writableRoots:v.workspaceRoots,excludeSlashTmp:true,excludeTmpdirEnvVar:true} :
      {type:sandbox==='read-only'?'readOnly':'workspaceWrite',networkAccess:false}});
 } else if (p.method === 'thread/resume') {
  selected=v.permissions;
  candidate=selected && v.config.permissions[selected].network.enabled === true;
  if (process.env.AC_CAPTURE === 'yes') fs.writeFileSync('thread-resume-wire', JSON.stringify(v));
  if (v.excludeTurns !== true || selected !== 'autocatalyst-retained' || v.sandbox || v.approvalPolicy !== 'never') process.exit(13);
  if (process.env.AC_MODE==='missing') {
   send({id:p.id,error:{code:-32600,message:'no rollout found for thread id '+v.threadId}});
  } else {
   send({method:'item/completed',params:{threadId:v.threadId,turnId:'old_turn',item:{type:'agentMessage',id:'old',text:'old output'}}});
   respond({thread:{id:process.env.AC_MODE==='wrong-thread'?'wrong':v.threadId},model:v.model,modelProvider:'openai',
     cwd:v.cwd,approvalPolicy:v.approvalPolicy,sandbox:candidate ? {type:'workspaceWrite',networkAccess:true,
     writableRoots:v.workspaceRoots,excludeSlashTmp:true,excludeTmpdirEnvVar:true} : {type:'readOnly',networkAccess:false},
     ...(process.env.AC_MODE==='wrong-permissions' ? {} : {activePermissionProfile:{id:selected,extends:candidate ? ':workspace' : ':read-only'}})});
  }
 } else if (p.method === 'fixture/packets') {
  for (const packet of v.packets) send(packet);
  respond({});
 } else if (p.method === 'turn/start') {
  if (process.env.AC_MODE === 'activity-wire') { respond({turn:{id:'current-turn'}}); return; }
  if (selected && (v.permissions !== selected || v.sandboxPolicy)) process.exit(16);
  if (process.env.AC_CAPTURE === 'yes') fs.writeFileSync('turn-start-wire', JSON.stringify(v));
  fs.writeFileSync('turn-started','yes');
  if (process.env.AC_MODE==='forced-kill') process.on('SIGTERM', () => {});
  if (process.env.AC_MODE==='forced-kill' || process.env.AC_MODE==='hang' || (accountReads > 1 && process.env.AC_MODE==='post-submit-timeout')) return;
  if (process.env.AC_MODE==='active-close') {
   respond({turn:{id:'turn_fixture'}});
   send({method:'item/started',params:{threadId:v.threadId,turnId:'turn_fixture',item:{type:'commandExecution'}}});
   process.exit(19);
  }
  if (process.env.AC_MODE==='foreign-failure') send({method:'turn/completed',params:{threadId:'unowned',
    turn:{id:'turn_fixture',status:'failed',error:{codexErrorInfo:'badRequest'}}}});
  const counters={inputTokens:100,cachedInputTokens:60,outputTokens:10,reasoningOutputTokens:4};
  if (process.env.AC_MODE==='reviewed-spec' &&
      (sandbox !== 'read-only' || v.sandboxPolicy.type !== 'readOnly' || v.sandboxPolicy.networkAccess !== false)) process.exit(11);
  if (v.input.some(i=>i.type==='skill')) fs.writeFileSync('skill-input.json',JSON.stringify(v.input));
  send({method:'item/started',params:{threadId:v.threadId,turnId:'turn_fixture',item:{type:'commandExecution'}}});
  send({method:'item/completed',params:{threadId:v.threadId,turnId:'turn_fixture',item:{type:'commandExecution'}}});
  send({method:'item/completed',params:{threadId:v.threadId,turnId:'turn_fixture',item:{type:'agentMessage',id:'message',text:process.env.AC_MODE==='badjson'?'not JSON':(process.env.AC_SPEC_RESULT || '{"status":"satisfied","findings":[]}')}}});
  send({method:'thread/tokenUsage/updated',params:{threadId:v.threadId,turnId:'turn_fixture',tokenUsage:{total:counters,last:counters}}});
  if (process.env.AC_MODE==='timeout-with-usage') { respond({turn:{id:'turn_fixture'}}); return; }
  const kind=process.env.AC_TURN_ERROR;
  send({method:'turn/completed',params:{threadId:v.threadId,turn:{id:'turn_fixture',
   status:process.env.AC_MODE==='failed'||kind?'failed':'completed',
   ...(kind?{error:{message:'PRIVATE_RPC_SENTINEL',codexErrorInfo:kind,additionalDetails:null,misalignment:null}}:{})}}});
  respond({turn:{id:'turn_fixture'}});
  if (process.env.AC_MODE==='completed-close') process.exit(0);
 } else send({id:p.id,error:{code:-32601,message:'Unexpected method'}});
});
`;

async function withCli(action: (binary: string, cwd: string) => Promise<void>): Promise<void> {
  const cwd = await mkdtemp(path.join(tmpdir(), 'codex-wire-'));
  const binary = path.join(cwd, 'codex.cjs');
  await writeFile(binary, `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
  try { await action(binary, cwd); } finally { await rm(cwd, { recursive: true, force: true }); }
}

function launchOptions(cwd: string, mode = ''): CodexSessionLaunchOptions {
  return { cwd, prompt: 'Review', instructions: 'Return JSON.', model: 'test-model', sandbox: 'read-only',
    auth: { mode: 'enterprise_sign_in' }, env: { AC_MODE: mode }, workspaceRoots: [cwd],
    structuredResult: { schemaId: 'review', resultFile: 'review.json', mechanism: 'codex_app_server_structured_output' } };
}

describe('Codex app-server wire boundary', () => {
  const exactRegistryRules = {
    'registry.npmjs.org': 'allow', 'crates.io': 'allow', 'index.crates.io': 'allow', 'static.crates.io': 'allow'
  };
  it.each((['off', 'registries', 'full'] as const).flatMap(network => [false, true].map(allowLocalBinding =>
    ({ network, allowLocalBinding }))).filter(policy => policy.network !== 'off' || policy.allowLocalBinding))(
    'encodes $network/$allowLocalBinding on both thread paths and uses the same profile at turn start', async policy => {
      await withCli(async (binary, cwd) => {
        const native = codexSessionLaunch(binary);
        const launch = { ...launchOptions(cwd, 'retained'), sandbox: 'workspace-write' as const,
          env: { AC_MODE: 'retained', AC_CAPTURE: 'yes' }, agentSandbox: { policy, verifiedRuntime: codexSandboxRuntime() } };
        const conversation = { mode: 'retained' as const, verifyLaunch: async () => true, verifyAccount: async () => true,
          protectedHistoryRoots: [cwd + '-history'], completed: () => undefined };
        for (const resumeId of [undefined, 'thread_fixture']) {
          for await (const event of native({ ...launch, conversation: { ...conversation, ...(resumeId ? { resumeId } : {}) } })) void event;
          const request = JSON.parse(await readFile(path.join(cwd, resumeId ? 'thread-resume-wire' : 'thread-start-wire'), 'utf8'));
          const turn = JSON.parse(await readFile(path.join(cwd, 'turn-start-wire'), 'utf8'));
          expect(request).toMatchObject({ approvalPolicy: 'never', permissions: 'autocatalyst-retained', workspaceRoots: [cwd] });
          expect(request).not.toHaveProperty('sandbox');
          const nativeProfile = request.config.permissions['autocatalyst-retained'];
          expect(nativeProfile).toEqual({
            extends: ':workspace',
            network: {
              enabled: true, allow_local_binding: policy.allowLocalBinding, allow_upstream_proxy: false,
              dangerously_allow_non_loopback_proxy: false,
              domains: policy.network === 'registries' ? exactRegistryRules :
                policy.network === 'off' ? { '127.0.0.1': 'allow' } : { '*': 'allow' }
            },
            filesystem: { ':tmpdir': 'read', ':slash_tmp': 'read', [cwd]: 'write', [cwd + '-history']: 'deny' }
          });
          expect(turn.permissions).toBe(request.permissions);
          expect(turn).not.toHaveProperty('sandboxPolicy');
        }
      });
    });

  it('keeps explicitly default and absent policies byte-identical on the wire', async () => {
    await withCli(async (binary, cwd) => {
      const options = { ...launchOptions(cwd), env: { AC_CAPTURE: 'yes' } };
      const native = codexSessionLaunch(binary);
      const observe = async (options: CodexSessionLaunchOptions) => {
        for await (const event of native(options)) void event;
        return Promise.all(['thread-start-wire', 'turn-start-wire'].map(file => readFile(path.join(cwd, file), 'utf8')));
      };
      expect(await observe({ ...options, agentSandbox: { policy: { network: 'off', allowLocalBinding: false } } }))
        .toEqual(await observe(options));
    });
  });

  it.each(['wrong-network', 'managed-network', 'wrong-pin'])('does not submit with %s', async mode => {
    await withCli(async (binary, cwd) => {
      const native = codexSessionLaunch(binary)({ ...launchOptions(cwd, mode), sandbox: 'workspace-write',
        agentSandbox: { policy: { network: 'registries', allowLocalBinding: true },
          verifiedRuntime: mode === 'wrong-pin' ? 'wrong-runtime' : codexSandboxRuntime() } });
      await expect(native[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: 'agent_sandbox_policy_unsupported' });
      await expect(readFile(path.join(cwd, 'turn-started'))).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('rejects an in-memory thread on a policy downgrade before another prompt', async () => {
    await withCli(async (binary, cwd) => {
      const launch = codexSessionLaunch(binary);
      let resource: NativeConversationResource | undefined;
      const conversation = {
        mode: 'in_memory' as const, verifyLaunch: async () => true,
        ready(next: NativeConversationResource) { resource = next; }
      };
      const options = { ...launchOptions(cwd), sandbox: 'workspace-write' as const,
        auth: { mode: 'enterprise_sign_in' as const,
          accountFingerprint: createHash('sha256').update(JSON.stringify(['fixture@example.test', 'enterprise_cbp_usage_based'])).digest('hex') } };
      try {
        for await (const event of launch({ ...options, conversation,
          agentSandbox: { policy: { network: 'registries', allowLocalBinding: true } } })) void event;
        expect(resource).toBeDefined();
        const second = launch({ ...options, conversation: { ...conversation, resource: resource! } });
        await expect(second[Symbol.asyncIterator]().next()).rejects.toMatchObject({
          name: 'NativeResumeRefused', decision: 'launch_changed', launched: false
        });
      } finally { resource?.close(); }
    });
  });

  it('applies the named history deny profile to an ephemeral turn', async () => {
    await withCli(async (binary, cwd) => {
      const events: CodexNativeEvent[] = [];
      for await (const event of codexSessionLaunch(binary)({
        ...launchOptions(cwd), conversation: {
          mode: 'fresh_only', verifiedNonPersistence: true, protectedHistoryRoots: [cwd + '-history']
        }
      })) events.push(event);
      expect(events.some(event => event.type === 'result')).toBe(true);
    });
  });

  it('starts a persisted thread and uses only the acknowledged turn after resume', async () => {
    await withCli(async (binary, cwd) => {
      const completed: string[] = [];
      const retained = { mode: 'retained', verifyLaunch: async () => true, verifyAccount: async () => true,
        protectedHistoryRoots: [cwd + '-history'],
        completed: (id: string) => { completed.push(id); } } as const;
      const launch = codexSessionLaunch(binary);
      for await (const _ of launch({ ...launchOptions(cwd, 'retained'), conversation: retained })) { /* drain */ }
      expect(completed).toEqual(['thread_fixture']);
      const resumed: CodexNativeEvent[] = [];
      for await (const event of launch({ ...launchOptions(cwd), conversation: { ...retained, resumeId: completed[0]! } })) resumed.push(event);
      expect(resumed.filter(event => event.type === 'agent_message')).toHaveLength(1);
      expect(JSON.stringify(resumed)).not.toContain('old output');
      expect(completed).toEqual(['thread_fixture', 'thread_fixture']);
    });
  });

  it.each(['missing', 'wrong-thread', 'wrong-permissions'] as const)('does not start a turn on %s', async mode => {
    await withCli(async (binary, cwd) => {
      const drain = async () => {
        for await (const _ of codexSessionLaunch(binary)({ ...launchOptions(cwd, mode),
          conversation: { mode: 'retained', resumeId: 'thread_fixture', verifyLaunch: async () => true,
            verifyAccount: async () => true, protectedHistoryRoots: [cwd + '-history'],
            completed() { throw new Error('Unexpected completion'); } }
        })) { /* drain */ }
      };
      const error = await drain().catch((error: unknown) => error);
      if (mode === 'missing') expect(error).toMatchObject({ name: 'NativeResumeRefused', decision: 'missing', launched: false });
      else expect(error).not.toMatchObject({ name: 'NativeResumeRefused' });
      await expect(readFile(path.join(cwd, 'turn-started'))).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it.each([
    ['workspace', 'workspace_unverified'], ['closed', 'transport_closed'], ['pre-submit-close', 'transport_closed'],
    ['pre-submit-error', 'transport_error'], ['pre-submit-timeout', 'pre_submit_timeout'], ['account-change', 'account_changed'],
    ['instructions-change', 'launch_changed'], ['config-change', 'launch_changed'],
    ['config-key-order', undefined], ['post-submit-timeout', undefined],
    ['pre-submit-timeout', undefined, true]
  ] as const)('handles %s before sending a second prompt (refusal=%s, recovery=%s)', async (mode, decision, recoverTimeout) => {
    await withCli(async (binary, cwd) => {
      const launch = codexSessionLaunch(binary);
      let resource: NativeConversationResource | undefined;
      let submissions = 0;
      const conversation = {
        mode: 'in_memory' as const, ready: (next: NativeConversationResource) => { resource = next; },
        submitting() { submissions++; }, verifyLaunch: async () => true
      };
      const options = { ...launchOptions(cwd, mode), auth: { mode: 'enterprise_sign_in' as const,
        accountFingerprint: createHash('sha256').update(JSON.stringify(['fixture@example.test', 'enterprise_cbp_usage_based'])).digest('hex') } };
      try {
        for await (const event of launch({ ...options, conversation })) void event;
        expect(resource).toBeDefined();
        if (mode === 'closed') resource?.close();
        const attempt = async () => {
          for await (const event of launch({ ...options, timeoutMs: 250,
            ...(recoverTimeout ? { recoverTimeout } : {}),
            ...(mode === 'instructions-change' ? { instructions: 'Changed' } : {}),
            conversation: { ...conversation, resource: resource!, verifyLaunch: async () => mode !== 'workspace' }
          })) void event;
        };
        if (decision) await expect(attempt()).rejects.toMatchObject({ name: 'NativeResumeRefused', decision, launched: false });
        else if (recoverTimeout) await expect(attempt()).rejects.toMatchObject({ name: 'CodexSessionError', code: 'timeout', kind: 'session_timeout' });
        else if (mode === 'post-submit-timeout') {
          await expect(attempt()).rejects.toMatchObject({ name: 'ProviderConnectionError', code: 'timeout' });
        } else await attempt();
        expect(submissions).toBe(decision || recoverTimeout ? 1 : 2);
      } finally { resource?.close(); }
    });
  });

  it('uses version/initialize/account/thread/turn and retains notifications before the RPC reply', async () => {
    await withCli(async (binary, cwd) => {
      const events: CodexNativeEvent[] = [];
      let usage: AgentTokenUsage | undefined;
      for await (const event of codexSessionLaunch(binary)({ ...launchOptions(cwd), onUsage: (observed) => { usage = observed; } })) events.push(event);
      expect(events.map(event => event.type)).toEqual(['skills_delivered', 'tool_call', 'tool_call', 'agent_message', 'result']);
      expect(events.at(-1)?.structuredOutput).toEqual({ status: 'satisfied', findings: [] });
      expect(usage).toMatchObject({ tokens: { input: 100, output: 10, cacheRead: 60, cacheWrite: 0 },
        usage: { coverage: 'complete', totals: { freshInput: 40, cacheRead: 60, cacheWrite: 'not_applicable', output: 10, reasoningOutput: 4 },
          groups: [{ model: { provider: 'openai', model: 'test-model' }, requestInputTokens: 100 }] } });
    });
  });
  it.each(['absent', 'mismatch'])('does not start a turn when launch confirmation is %s', async (mode) => {
    await withCli(async (binary, cwd) => {
      await expect((async () => {
        for await (const event of codexSessionLaunch(binary)(launchOptions(cwd, mode))) void event;
      })()).rejects.toThrow();
      await expect(readFile(path.join(cwd, 'turn-started'))).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });
  it('authors a reviewed spec through the native launcher under read-only, network-disabled permissions', async () => {
    await withCli(async (binary, repoRoot) => {
      const scratchRoot = path.join(repoRoot, 'scratch');
      await mkdir(scratchRoot);
      const workspaceRoots = [repoRoot, scratchRoot];
      const allowedTools = ['Read', 'Glob', 'Grep'];
      const skills = { requested: [], resolved: [] };
      const draft = {
        spec: {
          kind: 'feature_spec',
          slug: 'reviewed-draft',
          relativePath: 'context-human/specs/feature-reviewed-draft.md',
          frontmatter: {},
          body: '# Draft\n'
        },
        dispositions: []
      };
      const profile: ResolvedAgentRunnerProfile = {
        mode: 'agent',
        adapterId: codexAgentAdapterId,
        providerKind: codexProviderKind,
        profileName: 'test',
        model: { provider: 'openai', model: 'test-model' },
        inferenceSettings: {},
        endpoint: {},
        connectionMechanism: 'process_environment'
      };
      const adapter = createCodexAgentAdapter({ launchCodexSession: codexSessionLaunch(binary), probeCodexAuth: codexAuthProbe(binary) });
      const session = adapter.startSession({
        profile,
        connection: {
          profile,
          credentialResolved: false,
          createFetchTransport() { throw new Error('Codex uses the subprocess transport'); },
          createProcessLaunchConfig() {
            return {
              environment: { AC_MODE: 'reviewed-spec', AC_SPEC_RESULT: JSON.stringify(draft) },
              secretVariableNames: [], degradedCapabilities: [], redacted: {}
            };
          }
        },
        telemetryContext: { runId: 'run-1', step: 'spec.author', role: 'implementer' },
        structuredResultCapture: {
          step: 'spec.author',
          schemaId: 'autocatalyst.reviewed_spec_author.v1',
          schema: createReviewedSpecAuthorResultContract({ kind: 'feature_spec' }).schema,
          required: true,
          resultFile: 'author.json'
        },
        runInput: {
          environment: {
            context: {
              run: { id: 'run-1', tenant: 'test', workKind: 'feature', currentStep: 'spec.author' },
              task: { prompt: 'Return the draft as JSON.', inputs: {} },
              workspaceIntent: { shape: 'none' },
              secretBindings: [],
              toolPolicy: { allowedTools, workspaceScope: 'declared_workspace' },
              capabilityRequirements: { shell: { kind: 'bash', required: false }, paths: { canonicalWorkspacePaths: true }, lsp: { requested: false } },
              skills
            },
            workspace: { shape: 'two_roots', repoRoot, scratchRoot, workspaceRoots, branchName: 'work', provisionedBaseRef: 'origin/main' },
            environment: { variables: {}, secretVariableNames: [] },
            toolPolicy: { allowedTools, workspaceRoots },
            capabilities: { shell: { kind: 'bash', available: true }, paths: { repoRoot, scratchRoot }, lsp: { requested: false, available: false } },
            skills
          }
        }
      });
      const events = [];
      for await (const event of session.events) events.push(event);
      expect(events.at(-1)).toMatchObject({ result: { directive: 'advance' } });
      expect(JSON.parse(await readFile(path.join(scratchRoot, 'author.json'), 'utf8'))).toEqual(draft);
    });
  });

  it('rejects a native launch whose policy does not permit shell', async () => {
    await withCli(async (binary, cwd) => {
      const options = { ...launchOptions(cwd), allowedTools: ['Read'] };
      await expect(codexSessionLaunch(binary)(options)[Symbol.asyncIterator]().next())
        .rejects.toMatchObject({ code: 'tool_policy_unsupported' });
    });
  });

  it('passes a real runtime catalog SKILL.md through native skill input', async () => {
    await withCli(async (binary, cwd) => {
      const hostPath = path.join(runtimeSkillsCatalogRoot, 'assets/mm/plugins/mm/skills/writing-guidelines');
      const options = { ...launchOptions(cwd), skills: [{ ref: 'mm:writing-guidelines', hostPath, sandboxPath: hostPath }] };
      for await (const event of codexSessionLaunch(binary)(options)) void event;
      const inputs = JSON.parse(await readFile(path.join(cwd, 'skill-input.json'), 'utf8'));
      expect(inputs).toContainEqual({ type: 'skill', name: 'mm:writing-guidelines', path: path.join(hostPath, 'SKILL.md') });
    });
  });
  it.each(['failed', 'badjson'])('rejects %s without reporting advance', async mode => {
    await withCli(async (binary, cwd) => {
      const events: CodexNativeEvent[] = [];
      await expect((async () => {
        for await (const event of codexSessionLaunch(binary)(launchOptions(cwd, mode))) events.push(event);
      })()).rejects.toThrow();
      expect(events.some(event => event.type === 'result')).toBe(false);
    });
  });
  it('checks the installed version before opening a session', async () => {
    await withCli(async (binary, cwd) => {
      await expect(openCodexAppServer({ binary, cwd, env: { AC_MODE: 'version' } })).rejects.toThrow();
    });
  });
  it.each([['noauth', 'missing_sign_in'], ['plan', 'disallowed_plan']])('fails closed for %s', async (mode, code) => {
    await withCli(async (binary, cwd) => {
      expect(await codexAuthProbe(binary)({ cwd, env: { AC_MODE: mode ?? '' } })).toEqual({ status: 'unauthenticated', code });
    });
  });
  it('times out and cancels a subprocess that never completes a turn', async () => {
    await withCli(async (binary, cwd) => {
      await expect((async () => {
        for await (const event of codexSessionLaunch(binary)({ ...launchOptions(cwd, 'hang'), timeoutMs: 300 })) void event;
      })()).rejects.toThrow();
      const cancellation = new AbortController();
      const launch = codexSessionLaunch(binary)({ ...launchOptions(cwd, 'hang'), signal: cancellation.signal });
      const pending = launch.next();
      cancellation.abort();
      await expect(pending).rejects.toThrow();
    });
  });
  it('retains owned counters when the turn times out without closure', async () => {
    await withCli(async (binary, cwd) => {
      let usage: AgentTokenUsage | undefined;
      await expect((async () => {
        for await (const event of codexSessionLaunch(binary)({ ...launchOptions(cwd, 'timeout-with-usage'), timeoutMs: 500,
          onUsage: (observed) => { usage = observed; } })) void event;
      })()).rejects.toMatchObject({ code: 'timeout' });
      expect(usage?.usage).toMatchObject({ coverage: 'partial', totals: { freshInput: 40, cacheRead: 60, output: 10 } });
    });
  });
  it('strips API credentials from explicitly supplied process environment', () => {
    const env = codexProcessEnvironment({ OPENAI_API_KEY: 'do-not-forward', OPENAI_BASE_URL: 'https://invalid', CODEX_ACCESS_TOKEN: 'do-not-forward', KEEP: 'safe' });
    expect(env['OPENAI_API_KEY']).toBeUndefined();
    expect(env['OPENAI_BASE_URL']).toBeUndefined();
    expect(env['CODEX_ACCESS_TOKEN']).toBeUndefined();
    expect(env['KEEP']).toBe('safe');
  });
});


describe('Codex Business authentication', () => {
  it.each(['team', 'business', 'self_serve_business_prolite'])('accepts the explicitly selected Business login (%s)', async plan => {
    await withCli(async (binary, cwd) => {
      expect(await codexAuthProbe(binary, 'business_sign_in')({ cwd, env: { AC_PLAN: plan } })).toEqual({ status: 'authenticated', accountType: 'business' });
      const options = { ...launchOptions(cwd), auth: { mode: 'business_sign_in' as const }, env: { AC_PLAN: plan, OPENAI_API_KEY: 'must-not-forward' } };
      const events: CodexNativeEvent[] = [];
      for await (const event of codexSessionLaunch(binary)(options)) events.push(event);
      expect(events.at(-1)?.type).toBe('result');
    });
  });
  it.each(['free', 'pro', 'enterprise'])('refuses to switch to another plan (%s)', async plan => {
    await withCli(async (binary, cwd) => {
      expect(await codexAuthProbe(binary, 'business_sign_in')({ cwd, env: { AC_PLAN: plan } })).toEqual({ status: 'unauthenticated', code: 'disallowed_plan' });
    });
  });
  it('preserves the Enterprise adapter restriction for existing profiles', async () => {
    await withCli(async (binary, cwd) => {
      expect(await codexAuthProbe(binary)({ cwd, env: { AC_PLAN: 'team' } })).toEqual({ status: 'unauthenticated', code: 'disallowed_plan' });
    });
  });
});

describe('Codex startup and turn loss evidence', () => {
  const consume = async (binary: string, options: CodexSessionLaunchOptions) => {
    const events: CodexNativeEvent[] = [];
    for await (const event of codexSessionLaunch(binary)({ ...options, lossRecovery: true })) events.push(event);
    return events;
  };

  it.each([
    ['probe-failed', 'launch', 'spawn_failed', 23],
    ['init-close', 'initialize', 'transport_closed', 17],
    ['account-refused', 'account', 'request_refused', undefined],
    ['thread-refused', 'thread', 'request_refused', undefined],
    ['config-close', 'thread', 'transport_closed', 18],
    ['active-close', 'active_turn', 'transport_closed', 19],
    ['failed', 'active_turn', 'turn_failed', undefined]
  ] as const)('preserves the safe stage and kind for %s after drain', async (mode, stage, kind, exitCode) => {
    await withCli(async (binary, cwd) => {
      // Exercise startup failure before any policy check, and loss during the
      // opted-in sandbox configuration read. Do not weaken the policy.
      const optedIn = mode === 'init-close' || mode === 'config-close';
      const result = await consume(binary, {
        ...launchOptions(cwd, mode),
        ...(optedIn ? { sandbox: 'workspace-write', agentSandbox: {
          policy: { network: 'registries', allowLocalBinding: true }, verifiedRuntime: codexSandboxRuntime()
        } } : {})
      }).catch(error => error);
      expect(result).toMatchObject({ code: 'codex_session_lost', stage, kind,
        ...(exitCode === undefined ? {} : { observation: { exitCode } }) });
      expect(JSON.stringify(result) + String(result)).not.toContain('PRIVATE_RPC_SENTINEL');
    });
  });

  it.each(['usageLimitExceeded', 'contextWindowExceeded', 'unauthorized', 'badRequest', 'sandboxError',
    'cyberPolicy', 'futureVariant'] as const)('uses pinned v2/TurnError.codexErrorInfo variant %s', async variant => {
    await withCli(async (binary, cwd) => {
      const options = launchOptions(cwd);
      const failed = await consume(binary, { ...options, env: { AC_TURN_ERROR: variant } }).catch(error => error);
      expect(failed).toMatchObject({ stage: 'active_turn', observation: { turnStatus: 'failed' },
        ...(variant === 'futureVariant' ? { kind: 'turn_failed', code: 'codex_session_lost' } :
          { kind: 'permanent_turn_error', code: 'non_transient_provider_failure' }) });
      expect(JSON.stringify(failed) + String(failed)).not.toContain('PRIVATE_RPC_SENTINEL');
    });
  });

  it.each(['startup', 'full timer', 'cancel'] as const)('settles an unanswered initialize by %s', async scenario => {
    await withCli(async (binary, cwd) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      // The paired clock and timers step together; the real child stays real.
      let now = performance.now();
      const monotonic = vi.spyOn(performance, 'now').mockImplementation(() => now);
      const controller = new AbortController();
      const onSessionTimeout = vi.fn();
      try {
        const result = consume(binary, { ...launchOptions(cwd, 'init-hang'), signal: controller.signal,
          onSessionTimeout,
          timeoutMs: scenario === 'full timer' ? 30_000 : 60_000 }).catch(error => error);
        for (let i = 0; i < 200; i++) {
          if (await readFile(path.join(cwd, 'initialize-received')).then(() => true, () => false)) break;
          await realDelay(10);
        }
        expect(await readFile(path.join(cwd, 'initialize-received'), 'utf8')).toBe('yes');
        if (scenario === 'cancel') controller.abort();
        else {
          now += 30_000;
          await vi.advanceTimersByTimeAsync(30_000);
        }
        expect(await result).toMatchObject({ stage: 'initialize',
          ...(scenario === 'startup' ? { kind: 'startup_no_reply', code: 'codex_session_lost' } :
            scenario === 'full timer' ? { kind: 'session_timeout', code: 'timeout' } :
              { kind: 'canceled', code: 'process_launch_failed' }) });
        expect(onSessionTimeout.mock.calls).toEqual(scenario === 'full timer'
          ? [[{ lastActivity: 'unknown', lastActivityAgeMs: null }]] : []);
      } finally { controller.abort(); monotonic.mockRestore(); vi.useRealTimers(); }
    });
  });

  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'does not mark a lost turn retryable while its process group is still observed', async () => {
      await withCli(async (binary, cwd) => {
        const kill = process.kill.bind(process);
        const now = performance.now.bind(performance);
        let probeTime: number | undefined;
        const group = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
          if (pid < 0 && signal === 0 && existsSync(path.join(cwd, 'turn-started'))) { probeTime ??= now(); return true; }
          return kill(pid, signal);
        });
        const fastDeadline = vi.spyOn(performance, 'now').mockImplementation(() =>
          probeTime === undefined ? now() : probeTime + 2_100);
        try {
          await expect(consume(binary, launchOptions(cwd, 'active-close'))).rejects
            .toMatchObject({ stage: 'active_turn', kind: 'stop_unproved', code: 'runner_close_failed' });
        } finally { group.mockRestore(); fastDeadline.mockRestore(); }
      });
    }
  );

  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'logs one full deadline and preserves usage when group shutdown cannot be proved', async () => {
      await withCli(async (binary, cwd) => {
        const kill = process.kill.bind(process);
        const now = performance.now.bind(performance);
        let probeTime: number | undefined;
        const group = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
          if (pid < 0 && signal === 0) { probeTime ??= now(); return true; }
          return kill(pid, signal);
        });
        const fastDrain = vi.spyOn(performance, 'now').mockImplementation(() =>
          probeTime === undefined ? now() : probeTime + 2_100);
        const onSessionTimeout = vi.fn();
        const onUsage = vi.fn();
        try {
          // Turn deadline protection alone must not opt a build into loss recovery.
          const attempt = (async () => {
            for await (const event of codexSessionLaunch(binary)({ ...launchOptions(cwd, 'timeout-with-usage'),
              timeoutMs: 600, recoverTimeout: true, onSessionTimeout, onUsage })) {
              expect(event.type).not.toBe('result');
            }
          })();
          await expect(attempt).rejects.toMatchObject({ code: 'runner_close_failed', kind: 'stop_unproved', sessionTimedOut: true });
          expect(onSessionTimeout).toHaveBeenCalledExactlyOnceWith({ lastActivity: 'waiting_for_model', lastActivityAgeMs: expect.any(Number) });
          expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({
            usage: expect.objectContaining({ coverage: 'partial', totals: expect.objectContaining({ freshInput: 40, cacheRead: 60, output: 10, reasoningOutput: 4 }) })
          }), expect.any(Array));
        } finally { group.mockRestore(); fastDrain.mockRestore(); }
      });
    }
  );

  it('gives a build full deadline proof without classifying startup or turn loss as retryable', async () => {
    await withCli(async (binary, cwd) => {
      const onSessionTimeout = vi.fn();
      async function run(mode: string) {
        for await (const event of codexSessionLaunch(binary)({ ...launchOptions(cwd, mode),
          recoverTimeout: true, onSessionTimeout, timeoutMs: 500 })) void event;
      }
      await expect(run('init-close')).rejects.toMatchObject({ code: 'process_launch_failed', kind: 'transport_closed' });
      await expect(run('active-close')).rejects.toMatchObject({ code: 'process_launch_failed', kind: 'transport_closed' });
      expect(onSessionTimeout).not.toHaveBeenCalled();
      await expect(run('hang')).rejects.toMatchObject({ code: 'timeout', kind: 'session_timeout', sessionTimedOut: true });
      expect(onSessionTimeout).toHaveBeenCalledExactlyOnceWith({ lastActivity: 'waiting_for_model', lastActivityAgeMs: expect.any(Number) });
    });
  });

  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'does not prove a deadline stop when Codex had to be force-killed', async () => {
      await withCli(async (binary, cwd) => {
        const attempt = (async () => {
          for await (const event of codexSessionLaunch(binary)({ ...launchOptions(cwd, 'forced-kill'),
            recoverTimeout: true, timeoutMs: 500 })) void event;
        })();
        await expect(attempt).rejects.toMatchObject({ code: 'runner_close_failed', kind: 'stop_unproved',
          sessionTimedOut: true, observation: { signal: 'SIGKILL' } });
      });
    }
  );

  it('keeps proved runtime, account, and requested sandbox refusals permanent', async () => {
    await withCli(async (binary, cwd) => {
      await expect(consume(binary + '-missing', launchOptions(cwd))).rejects.toMatchObject({ stage: 'launch', kind: 'runtime_missing' });
      await expect(consume(binary, launchOptions(cwd, 'version'))).rejects.toMatchObject({ stage: 'launch', kind: 'unsupported_version' });
      await expect(consume(binary, launchOptions(cwd, 'noauth'))).rejects.toMatchObject({ failureReason: 'provider_auth_failed' });
      await expect(consume(binary, { ...launchOptions(cwd, 'wrong-network'), sandbox: 'workspace-write', agentSandbox: {
        policy: { network: 'registries', allowLocalBinding: true }, verifiedRuntime: codexSandboxRuntime()
      } })).rejects.toMatchObject({ stage: 'thread', kind: 'sandbox_refused', code: 'agent_sandbox_policy_unsupported' });
    });
  });

  it.each(['foreign-failure', 'completed-close'])('does not reject an accepted turn for %s', async mode => {
    await withCli(async (binary, cwd) => {
      expect((await consume(binary, launchOptions(cwd, mode))).at(-1)?.type).toBe('result');
    });
  });
});

describe('Codex deadline activity at the wire', () => {
  const item = (method: string, type: string, id: string, threadId = 'current-thread', turnId = 'current-turn') => ({
    method, params: { threadId, turnId, item: { type, id, command: 'PRIVATE_COMMAND', path: '/PRIVATE_PATH', text: 'PRIVATE_OUTPUT' } }
  });
  it.each([
    { type: 'commandExecution', method: 'item/started', kind: 'running_command' },
    { type: 'fileChange', method: 'item/started', kind: 'editing_files' },
    { type: 'commandExecution', method: 'item/completed', kind: 'waiting_for_model' },
    { type: 'fileChange', method: 'item/completed', kind: 'waiting_for_model' },
    { type: 'agentMessage', method: 'item/started', kind: 'waiting_for_model' },
    { type: 'reasoning', method: 'item/completed', kind: 'waiting_for_model' }
  ])('snapshots $type $method with its exact age, ignoring foreign and duplicate packets', async ({ type, method, kind }) => {
    await withCli(async (binary, cwd) => {
      const client = await openCodexAppServer({ binary, cwd, env: { AC_MODE: 'activity-wire' } });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let now = 1_000;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
      const log = vi.fn();
      try {
        client.watch(100, undefined, undefined, { onSessionTimeout: log });
        await client.rpc('turn/start', { threadId: 'current-thread' });
        now += 20;
        const accepted = item(method, type, 'accepted');
        await client.rpc('fixture/packets', { packets: [accepted] });
        now += 30;
        await client.rpc('fixture/packets', { packets: [
          accepted, item('item/started', 'fileChange', 'foreign-thread', 'foreign'),
          item('item/started', 'fileChange', 'foreign-turn', 'current-thread', 'older'),
          item('item/started', 'unknown-item', 'unknown'),
          { method: 'thread/tokenUsage/updated', params: { threadId: 'current-thread', turnId: 'current-turn' } },
          { method: 'turn/completed', params: { threadId: 'current-thread', turn: { id: 'current-turn', status: 'completed' } } }
        ] });
        now = 1_100;
        await vi.advanceTimersByTimeAsync(100);
        // The deadline wins over the buffered completion and stops further activity observations.
        await expect(client.next()).rejects.toMatchObject({ code: 'timeout' });
        expect(log).toHaveBeenCalledExactlyOnceWith({ lastActivity: kind, lastActivityAgeMs: 80 });
        expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE_');
      } finally { client.close(); clock.mockRestore(); vi.useRealTimers(); await client.drain(); }
    });
  });

  it('clears prior activity on the same live client before any current turn starts', async () => {
    await withCli(async (binary, cwd) => {
      const client = await openCodexAppServer({ binary, cwd, env: { AC_MODE: 'activity-wire' } });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const log = vi.fn();
      try {
        client.watch(100);
        await client.rpc('turn/start', { threadId: 'current-thread' });
        await client.rpc('fixture/packets', { packets: [item('item/started', 'commandExecution', 'first-turn')] });
        client.watch(100, undefined, undefined, { onSessionTimeout: log });
        await client.rpc('fixture/packets', { packets: [item('item/started', 'fileChange', 'late-first-turn')] });
        await vi.advanceTimersByTimeAsync(100);
        await expect(client.next()).rejects.toMatchObject({ code: 'timeout' });
        expect(log).toHaveBeenCalledExactlyOnceWith({ lastActivity: 'unknown', lastActivityAgeMs: null });
      } finally { client.close(); vi.useRealTimers(); await client.drain(); }
    });
  });
});
