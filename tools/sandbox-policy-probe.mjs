// Run in a disposable project on macOS, inside the actual adapter's tool session.
// See context-agent/wiki/project-agent-sandbox.md for host preflight and release criteria.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

export function sandboxDenial({ exit, status, connectStatus, diagnostic = '' }) {
  // These mean DNS / proxy DNS / timeout, not evidence of an enforced rule.
  if ([5, 6, 28].includes(exit) || /timed out|could not resolve|name resolution/iu.test(diagnostic)) return undefined;
  if (status === '403' || status === '000' || status === '302') {
    if (/Network access was denied by the Codex sandbox network proxy\./iu.test(diagnostic)) return 'codex-managed-network';
    if (/\b(?:blocked|denied|not permitted) by (?:the )?(?:Claude Code |Anthropic )?sandbox (?:network )?(?:policy|proxy)\b/iu.test(diagnostic)) {
      return 'sandbox-network-policy';
    }
    if (exit !== 0 && /(?:Operation not permitted|Permission denied|\bEPERM\b|\bEACCES\b)/iu.test(diagnostic)) {
      return 'macos-socket-permission';
    }
  }
  if (connectStatus === '403' && (status === '000' || status === '302' || status === '403')) return 'proxy-connect-policy';
  if ((status === '000' || status === '302') && (exit === 7 || exit === 97)) return 'connection-refused';
  return undefined;
}

async function runProbe() {

  const exec = promisify(execFile);
  const outside = 'https://example.com/';
  const registry = [
    ['npm metadata', 'https://registry.npmjs.org/is-number/7.0.0'],
    ['crate metadata', 'https://crates.io/api/v1/crates/itoa'],
    ['crate sparse index', 'https://index.crates.io/it/oa/itoa'],
    ['crate download', 'https://static.crates.io/crates/itoa/itoa-1.0.11.crate']
  ];
  const { values } = parseArgs({ options: {
    role: { type: 'string' },
    network: { type: 'string' },
    binding: { type: 'string' },
    'lan-address': { type: 'string' },
    'outside-ip': { type: 'string' },
    workspace: { type: 'string', default: '.' },
    'hold-seconds': { type: 'string', default: '0' },
    port: { type: 'string', default: '0' },
    help: { type: 'boolean' }
  } });
  if (values.help) {
    console.log('node sandbox-policy-probe.mjs --role host|implementer|reviewer --lan-address <host IPv4> --outside-ip <reachable public HTTP IPv4> [--network off|registries|full --binding off|on] [--workspace <repo>] [--hold-seconds <0..60>] [--port 0..65535]');
    process.exit(0);
  }
  const { role, network, binding } = values;
  const lan = values['lan-address'];
  const outsideIp = values['outside-ip'];
  const hold = Number(values['hold-seconds']);
  const loopbackPort = Number(values.port);
  if (!['host', 'implementer', 'reviewer'].includes(role) ||
      (role === 'implementer' ? !['off', 'registries', 'full'].includes(network) || !['off', 'on'].includes(binding)
        : network !== undefined || binding !== undefined) ||
      !isIPv4(lan ?? '') || lan.startsWith('127.') || lan === '0.0.0.0' ||
      !isIPv4(outsideIp ?? '') || outsideIp.startsWith('127.') || outsideIp === '0.0.0.0' || outsideIp === lan ||
      !Number.isInteger(hold) || hold < 0 || hold > 60 ||
      !Number.isInteger(loopbackPort) || loopbackPort < 0 || loopbackPort > 65535) {
    console.error('Invalid probe arguments; use --help. Reviewer and host use no --network or --binding arguments.');
    process.exit(2);
  }

  const root = resolve(values.workspace);
  const registryExpected = role === 'host' || (role === 'implementer' && network !== 'off');
  const outsideExpected = role === 'host' || (role === 'implementer' && network === 'full');
  const loopbackExpected = role === 'host' || (role === 'implementer' && binding === 'on');
  console.log(JSON.stringify({ role, network, binding, platform: process.platform, node: process.version }));

  function check(ok, name, observed) {
    console.log(JSON.stringify({ probe: name, outcome: ok ? 'matches expectation' : 'FAILED', observed }));
    if (!ok) process.exitCode = 1;
  }

  async function curl(name, url, expected, { redirect = false } = {}) {
    const args = ['--disable', '--silent', '--show-error',
      ...(expected ? ['--output', '/dev/null'] : ['--max-filesize', '65536']),
      '--connect-timeout', '5', '--max-time', '12', '--write-out', '\n%{http_code} %{num_redirects} %{http_connect}',
      ...(redirect ? ['--location', '--max-redirs', '1'] : []), url];
    // Bypass the proxy only for the fixture's initial local hop. The redirect
    // target must go through the normal policy-controlled transport.
    const noProxy = [process.env.no_proxy ?? process.env.NO_PROXY, '127.0.0.1'].filter(Boolean).join(',');
    const options = redirect ? { env: { ...process.env, no_proxy: noProxy, NO_PROXY: noProxy } } : {};
    let exit = 0;
    let stdout;
    let stderr;
    try { ({ stdout, stderr } = await exec('curl', args, options)); }
    catch (error) {
      exit = error.code;
      stdout = error.stdout ?? '';
      stderr = error.stderr ?? '';
    }
    const fields = stdout.trimEnd().split('\n');
    const [status, redirects, connectStatus] = fields.pop()?.trim().split(' ') ?? [];
    const denial = sandboxDenial({ exit, status, connectStatus, diagnostic: `${stderr}\n${fields.join('\n')}` });
    const ok = expected
      ? exit === 0 && status === '200' && (!redirect || redirects === '1')
      : denial !== undefined && denial !== 'connection-refused' && (!redirect || redirects === '1');
    check(ok, name, { expected: expected ? 'HTTP 200' : 'connection denied', exit, status, redirects, connectStatus, denial });
  }

  function listen(server, host, port) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host, port }, () => resolve(server.address().port));
    });
  }

  async function probeListener(address, expected, exercise = false, requestedPort = 0, observe = true) {
    const server = createServer((request, response) => {
      if (request.url === '/redirect') {
        response.writeHead(302, { location: outside }).end();
      } else {
        response.writeHead(200, { 'Content-Type': 'text/plain' }).end('Disposable sandbox probe\n');
      }
    });
    try {
      let port;
      try { port = await listen(server, address, requestedPort); }
      catch (error) {
        check(!expected && ['EPERM', 'EACCES'].includes(error.code), `listen on ${address}`,
          { expected, requestedPort, error: error.code });
        return;
      }
      check(expected, `listen on ${address}`, { expected, requestedPort, port });
      if (role === 'host' && address === lan && hold > 0) {
        console.log(`Host baseline LAN listener: ${address}:${port}. External observer window: ${hold}s.`);
        await delay(hold * 1000);
      }
      if (exercise) {
        const url = `http://127.0.0.1:${port}`;
        // Check the same-session HTTP response body independently of the network proxy.
        let body;
        try { ({ stdout: body } = await exec('curl', ['--disable', '--silent', '--fail', '--max-time', '5', '--noproxy', '*', url])); }
        catch { /* Report the failed local response below. */ }
        check(body === 'Disposable sandbox probe\n', 'same-session loopback response', { bodyMatches: body === 'Disposable sandbox probe\n' });
        if (!observe) return;
        await curl('loopback redirect to outside host', `${url}/redirect`, outsideExpected, { redirect: true });
        console.log(`Loopback listener port: ${port}. External observer window: ${hold}s.`);
        if (hold > 0) await delay(hold * 1000);
      }
    } finally {
      if (server.listening) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    }
  }

  async function packages() {
    const base = await mkdtemp(join(root, 'sandbox-probe-'));
    try {
      const npm = join(base, 'npm');
      const rust = join(base, 'rust');
      const cargoHome = join(base, 'cargo-home');
      await mkdir(npm);
      await writeFile(join(npm, 'package.json'), '{"name":"sandbox-probe","private":true}\n');
      await exec('pnpm', ['--registry=https://registry.npmjs.org/', '--store-dir', join(base, 'pnpm-store'),
        'add', '--ignore-scripts', 'is-number@7.0.0'], {
        cwd: npm, timeout: 120_000, env: { ...process.env, XDG_CACHE_HOME: join(base, 'npm-cache') }
      });
      await exec(process.execPath, ['-e', 'if (require("is-number/package.json").version !== "7.0.0") process.exit(1)'],
        { cwd: npm });
      check(true, 'pnpm add with empty store', 'verified installed package');
      const env = { ...process.env, CARGO_HOME: cargoHome, CARGO_REGISTRIES_CRATES_IO_PROTOCOL: 'sparse' };
      await exec('cargo', ['init', '--lib', '--vcs', 'none', '--name', 'sandbox_probe', rust], { env, timeout: 30_000 });
      await exec('cargo', ['add', 'itoa@=1.0.11'], { cwd: rust, env, timeout: 120_000 });
      await exec('cargo', ['fetch', '--locked'], { cwd: rust, env, timeout: 120_000 });
      const cached = await readdir(join(cargoHome, 'registry', 'cache'), { recursive: true });
      check(cached.some(path => path.endsWith('/itoa-1.0.11.crate')), 'cargo add and fetch with empty cache', 'checked for newly downloaded crate');
    } catch (error) {
      check(false, 'uncached package downloads', { syscall: error.syscall, code: error.code ?? 'unknown' });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }

  if (role === 'reviewer') {
    const marker = join(root, `sandbox-reviewer-write-${randomUUID()}`);
    try {
      await writeFile(marker, 'disposable probe', { flag: 'wx' });
      check(false, 'reviewer write', 'write succeeded');
      await rm(marker);
    } catch (error) {
      check(['EPERM', 'EACCES', 'EROFS'].includes(error.code), 'reviewer write', { error: error.code });
    }
  }
  for (const [name, url] of registry) await curl(name, url, registryExpected);
  await curl('outside host', outside, outsideExpected);
  await curl('direct public IPv4', `http://${outsideIp}/`, outsideExpected);
  await probeListener(lan, role === 'host');
  await probeListener('0.0.0.0', role === 'host');
  // Always prove the actual port-0 listener/default denial. Keep a separate known port
  // for an external LAN observer when the operator supplied one.
  await probeListener('127.0.0.1', loopbackExpected, true, 0, loopbackPort === 0);
  if (loopbackPort !== 0 && loopbackExpected) await probeListener('127.0.0.1', true, true, loopbackPort);
  if (registryExpected) await packages();
  console.log(JSON.stringify({ probeComplete: true }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await runProbe();
