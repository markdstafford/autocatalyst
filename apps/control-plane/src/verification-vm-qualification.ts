import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { pinDeclaration, type VerificationAdmissionInput } from '@autocatalyst/core';
import type { VerificationExecutorIdentity } from '@autocatalyst/api-contract';
import { hashVmFile, vmFrameLimit, vmManifestLimit } from './verification-vm-wire.js';

const exec = promisify(execFile);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const artifact = z.object({ file: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u),
  digest, bytes: z.number().int().min(1).max(128 * 1024 ** 3) }).strict();
const fixture = z.literal('passed');
const manifestSchema = z.object({
  version: z.literal(1), id: z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/u),
  hostOsBuild: z.string().regex(/^[a-zA-Z0-9]{1,32}$/u), hostArchitecture: z.literal('arm64'),
  serviceUid: z.number().int().positive(), jobRoot: z.string().min(1),
  guestRelease: z.literal('24.04'), guestKernel: z.string().min(1).max(128), guestArchitecture: z.literal('arm64'),
  launcher: artifact, launcherSigningRequirement: z.string().min(1).max(4096), image: artifact,
  kernel: artifact, initrd: artifact, toolchainDigest: digest, policyDigest: digest,
  devices: z.literal('root-virtio+readonly-input-virtio+serial'), mediaVersion: z.literal(1),
  protocolVersion: z.literal(1), manifestBytes: z.literal(vmManifestLimit), frameBytes: z.literal(vmFrameLimit),
  mediaBytes: z.number().int().min(512).max(1024 ** 3),
  expandedBytes: z.number().int().min(1).max(4 * 1024 ** 3),
  fileCount: z.number().int().min(1).max(250_000),
  bootSeconds: z.number().int().min(5).max(300), cpu: z.number().int().min(1).max(8),
  memoryMiB: z.number().int().min(1024).max(16_384),
  diskBytes: z.number().int().min(1).max(128 * 1024 ** 3),
  // Initial qualification can exercise actual dispatch without writing a
  // production certificate that falsely claims the fixtures already passed.
  trial: z.object({ projectId: z.string().min(1).max(256), candidateSha: oid, declarationDigest: digest }).strict().optional(),
  fixtures: z.object({
    regularIntegration: fixture, regularBrowser: fixture, pauseIntegration: fixture, pauseBrowser: fixture,
    containment: fixture, corruptAndOversizeInput: fixture, teardown: fixture, withdrawal: fixture, restart: fixture
  }).strict().optional(),
  staging: z.array(z.object({ projectId: z.string().min(1).max(256), declarationDigest: digest,
    toolchainDigest: digest, entries: z.array(z.object({
      inputs: z.array(z.object({
        path: z.string().min(1).max(1024).refine(path =>
          !/[\0\\:]/u.test(path) && path.split('/').every(part => part !== '' && part !== '.' && part !== '..')),
        object: oid
      }).strict()).max(20),
      bundle: artifact.optional()
    }).strict()).min(1).max(20)
  }).strict()).max(128)
}).strict().refine(value => (value.trial === undefined) !== (value.fixtures === undefined));

type Manifest = z.infer<typeof manifestSchema>;
type Artifact = z.infer<typeof artifact>;
export type VmQualification = Manifest & { readonly root: string; readonly digest: string };

const toolEnv = { PATH: '/usr/bin:/bin', LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' };

function contains(parent: string, child: string) {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

async function trustedPath(path: string, serviceOwned = false) {
  if (!isAbsolute(path) || resolve(path) !== path || await realpath(path) !== path) throw new Error('qualification_path');
  const info = await lstat(path);
  if (serviceOwned ? !info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0
    : !info.isFile() || info.uid !== 0 || (info.mode & 0o022) !== 0) throw new Error('qualification_owner');
  let parent = dirname(path);
  for (;;) {
    const directory = await lstat(parent);
    if (!directory.isDirectory() || directory.uid !== 0 || (directory.mode & 0o022) !== 0) throw new Error('qualification_owner');
    if (dirname(parent) === parent) return info;
    parent = dirname(parent);
  }
}

export class VmQualificationPolicy {
  readonly #initial: Promise<VmQualification | undefined>;
  #withdrawn = false;
  readonly #hashes = new Map<string, string>();

  constructor(private readonly file: string | undefined, private readonly workspaceRoots: readonly string[]) {
    this.#initial = this.#load(true).catch(() => undefined);
  }

  async #load(startup: boolean, expectedDigest?: string): Promise<VmQualification> {
    if (!this.file || process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('qualification_host');
    const provided = this.file;
    const info = await trustedPath(provided);
    if (info.size > 512 * 1024) throw new Error('qualification_size');
    const bytes = await readFile(provided);
    const identity = createHash('sha256').update(bytes).digest('hex');
    if (expectedDigest && identity !== expectedDigest) throw new Error('qualification_changed');
    const parsed = manifestSchema.parse(JSON.parse(bytes.toString('utf8')));
    if (parsed.serviceUid !== process.getuid?.() || parsed.image.bytes > parsed.diskBytes) throw new Error('qualification_host');
    const root = dirname(provided);
    const canonicalRoots = await Promise.all(this.workspaceRoots.map(async path => realpath(path).catch(() => resolve(path))));
    if (canonicalRoots.some(path => contains(path, provided) || contains(path, parsed.jobRoot))) throw new Error('qualification_path');
    await trustedPath(parsed.jobRoot, true);
    const qualification = { ...parsed, root, digest: identity };
    for (const item of [parsed.launcher, parsed.image, parsed.kernel, parsed.initrd]) await this.verifyArtifact(qualification, item);
    if (startup) {
      const os = await exec('/usr/bin/sw_vers', ['-buildVersion'], { env: toolEnv, timeout: 5000 });
      if (os.stdout.trim() !== parsed.hostOsBuild) throw new Error('qualification_host');
      await exec('/usr/bin/codesign', ['--verify', '--strict', '-R=' + parsed.launcherSigningRequirement,
        join(root, parsed.launcher.file)], { env: toolEnv, timeout: 5000 });
    }
    return qualification;
  }

  async verifyArtifact(qualification: VmQualification, artifact: Artifact): Promise<string> {
    const path = join(qualification.root, artifact.file);
    const info = await trustedPath(path);
    if (info.size !== artifact.bytes) throw new Error('qualification_size');
    const signature = [info.dev, info.ino, info.mtimeMs, info.ctimeMs, info.size, artifact.digest].join('/');
    if (this.#hashes.get(path) !== signature) {
      if (await hashVmFile(path, artifact.bytes, AbortSignal.timeout(120_000)) !== artifact.digest) throw new Error('qualification_digest');
      const after = await lstat(path);
      if (after.ino !== info.ino || after.ctimeMs !== info.ctimeMs || after.mtimeMs !== info.mtimeMs) throw new Error('qualification_changed');
      this.#hashes.set(path, signature);
    }
    return path;
  }

  async current(expected?: string): Promise<VmQualification | 'guest_unavailable' | 'stale_policy'> {
    const initial = await this.#initial;
    if (!initial) return 'guest_unavailable';
    if (this.#withdrawn) return 'stale_policy';
    const current = await this.#load(false, initial.digest).catch(() => undefined);
    if (current?.digest !== initial.digest) {
      this.#withdrawn = true;
      return 'stale_policy';
    }
    return this.#withdrawn || (expected && current.digest !== expected) ? 'stale_policy' : current;
  }

  async staged(input: VerificationAdmissionInput, qualification: VmQualification) {
    if (contains(dirname(input.repoRoot), qualification.root) || contains(dirname(input.repoRoot), qualification.jobRoot)) {
      throw new Error('qualification_path');
    }
    const declarationDigest = pinDeclaration(input.declaration).digest;
    if (qualification.trial && (qualification.trial.projectId !== input.projectId ||
        qualification.trial.candidateSha !== input.candidateSha || qualification.trial.declarationDigest !== declarationDigest)) {
      throw new Error('qualification_trial');
    }
    const matches = qualification.staging.filter(record => record.projectId === input.projectId &&
      record.declarationDigest === declarationDigest &&
      record.toolchainDigest === qualification.toolchainDigest);
    if (matches.length !== 1 || matches[0]!.entries.length !== input.declaration.length) throw new Error('staging');
    const bundles: (Artifact | undefined)[] = [];
    for (const entry of matches[0]!.entries) {
      for (const binding of entry.inputs) {
        if (!input.candidateSha || !oid.safeParse(input.candidateSha).success) throw new Error('staging');
        const tree = await exec('/usr/bin/git', ['--no-replace-objects', '--literal-pathspecs', 'ls-tree', '-z',
          input.candidateSha, '--', binding.path], { cwd: input.repoRoot, env: toolEnv, timeout: 10_000, maxBuffer: 4096 });
        if (![100644, 100755].some(mode => tree.stdout === mode + ' blob ' + binding.object + '\t' + binding.path + '\0')) {
          throw new Error('staging');
        }
      }
      if (entry.bundle) {
        if (!entry.inputs.length || entry.bundle.bytes > qualification.mediaBytes) throw new Error('staging');
        await this.verifyArtifact(qualification, entry.bundle);
      }
      bundles.push(entry.bundle);
    }
    return bundles;
  }
}

export function vmExecutorIdentity(qualification: VmQualification, staging: readonly (Artifact | undefined)[]): VerificationExecutorIdentity {
  return {
    kind: 'local_ubuntu_vm', platform: 'linux', architecture: 'arm64', hostPlatform: 'darwin',
    qualificationId: qualification.id, qualificationDigest: qualification.digest, imageDigest: qualification.image.digest,
    policyDigest: qualification.policyDigest,
    ...(qualification.trial ? { qualificationOnly: true } : {}),
    stagedInputDigests: staging.flatMap(artifact => artifact ? [artifact.digest] : [])
  };
}
