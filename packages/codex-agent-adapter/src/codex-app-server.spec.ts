import { createHash } from 'node:crypto';
import type { AgentTokenUsage, NativeConversationResource } from '@autocatalyst/execution';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { createReviewedSpecAuthorResultContract, runtimeSkillsCatalogRoot, type ResolvedAgentRunnerProfile } from '@autocatalyst/execution';

import { codexAuthProbe, codexProcessEnvironment, codexSandboxRuntime, codexSessionLaunch, openCodexAppServer } from './codex-app-server.js';
import { codexAgentAdapterId, codexProviderKind, createCodexAgentAdapter, type CodexNativeEvent, type CodexSessionLaunchOptions } from './codex-agent-adapter.js';

// A separate executable speaks the wire protocol. No native-session seam or paid model.
const fixture = `
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('codex-cli ' + (process.env.AC_MODE === 'version' ? '0.0.0' : '0.171.0')); process.exit(); }
if (process.argv.includes('--sandbox') || process.env.OPENAI_API_KEY) process.exit(7);
let initialized = false, ready = false, sandbox, selected, accountReads = 0;
let candidate;
function send(value) { process.stdout.write(JSON.stringify(value)+'\\n'); }
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const p=JSON.parse(line), v=p.params;
 const respond=result=>send({id:p.id,result});
 if (p.method === 'initialize') { initialized=true; respond({userAgent:'fixture'}); }
 else if (p.method === 'initialized') ready=true;
 else if (!initialized || !ready) process.exit(8);
 else if (p.method === 'configRequirements/read') respond({requirements:{
  allowedLoginMethods:['chatgpt'], network:process.env.AC_MODE==='managed-network' ? {} : null
 }});
 else if (p.method === 'account/read') {
  accountReads++;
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
 } else if (p.method === 'turn/start') {
  if (selected && (v.permissions !== selected || v.sandboxPolicy)) process.exit(16);
  if (process.env.AC_CAPTURE === 'yes') fs.writeFileSync('turn-start-wire', JSON.stringify(v));
  fs.writeFileSync('turn-started','yes');
  if (process.env.AC_MODE==='hang' || (accountReads > 1 && process.env.AC_MODE==='post-submit-timeout')) return;
  const counters={inputTokens:100,cachedInputTokens:60,outputTokens:10,reasoningOutputTokens:4};
  if (process.env.AC_MODE==='reviewed-spec' &&
      (sandbox !== 'read-only' || v.sandboxPolicy.type !== 'readOnly' || v.sandboxPolicy.networkAccess !== false)) process.exit(11);
  if (v.input.some(i=>i.type==='skill')) fs.writeFileSync('skill-input.json',JSON.stringify(v.input));
  send({method:'item/started',params:{threadId:v.threadId,turnId:'turn_fixture',item:{type:'commandExecution'}}});
  send({method:'item/completed',params:{threadId:v.threadId,turnId:'turn_fixture',item:{type:'commandExecution'}}});
  send({method:'item/completed',params:{threadId:v.threadId,turnId:'turn_fixture',item:{type:'agentMessage',id:'message',text:process.env.AC_MODE==='badjson'?'not JSON':(process.env.AC_SPEC_RESULT || '{"status":"satisfied","findings":[]}')}}});
  send({method:'thread/tokenUsage/updated',params:{threadId:v.threadId,turnId:'turn_fixture',tokenUsage:{total:counters,last:counters}}});
  if (process.env.AC_MODE==='timeout-with-usage') { respond({turn:{id:'turn_fixture'}}); return; }
  send({method:'turn/completed',params:{threadId:v.threadId,turn:{id:'turn_fixture',status:process.env.AC_MODE==='failed'?'failed':'completed'}}});
  respond({turn:{id:'turn_fixture'}});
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
    ['config-key-order', undefined], ['post-submit-timeout', undefined]
  ] as const)('handles %s before sending a second prompt', async (mode, decision) => {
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
            ...(mode === 'instructions-change' ? { instructions: 'Changed' } : {}),
            conversation: { ...conversation, resource: resource!, verifyLaunch: async () => mode !== 'workspace' }
          })) void event;
        };
        if (decision) await expect(attempt()).rejects.toMatchObject({ name: 'NativeResumeRefused', decision, launched: false });
        else if (mode === 'post-submit-timeout') {
          await expect(attempt()).rejects.toMatchObject({ name: 'ProviderConnectionError', code: 'timeout' });
        } else await attempt();
        expect(submissions).toBe(decision ? 1 : 2);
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
