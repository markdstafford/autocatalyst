import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import * as apiContract from '@autocatalyst/api-contract';
import type { OpenApiDocument } from '@autocatalyst/api-contract';
import * as core from '@autocatalyst/core';
import Fastify, { type FastifyInstance } from 'fastify';
import { parse, type DefaultTreeAdapterTypes as Dom } from 'parse5';
import { expect, it, onTestFinished, vi } from 'vitest';

import {
  createControlPlaneServer, startControlPlaneServer,
  type ControlPlaneServerOptions
} from './server.js';

const bearerToken = 'fixture-docs-valid-bearer';
const masterSecret = 'fixture-docs-master-secret';
const invalidToken = 'fixture-docs-invalid-bearer';
const jsonPath = '/v1/openapi.json';
const htmlPath = '/docs';
const spaShell = '<!doctype html><title>fixture client</title><p>SPA shell</p>';
const operationNames = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

type ObservedRoute = Parameters<NonNullable<ControlPlaneServerOptions['onRouteForTest']>>[0];

async function fixtureState() {
  const state: { directory: string; close?: () => Promise<void> } = {
    directory: await mkdtemp(join(tmpdir(), 'autocatalyst-api-docs-'))
  };
  onTestFinished(async () => {
    try {
      await state.close?.();
    } finally {
      await rm(state.directory, { recursive: true, force: true });
    }
  });
  return state;
}

function testOptions(directory: string) {
  return {
    databasePath: join(directory, 'control-plane.sqlite'),
    bearerToken,
    masterSecret,
    autoDispatch: { enabled: false }
  };
}

async function compose({
  withClient = false,
  setup,
  ...options
}: Partial<ControlPlaneServerOptions> & {
  withClient?: boolean;
  setup?: (app: FastifyInstance) => void;
} = {}) {
  const state = await fixtureState();
  let clientDirectory: string | undefined;
  if (withClient) {
    clientDirectory = join(state.directory, 'client');
    await mkdir(clientDirectory);
    await writeFile(join(clientDirectory, 'index.html'), spaShell);
  }
  const routes: ObservedRoute[] = [];
  const app = await createControlPlaneServer({
    ...testOptions(state.directory),
    ...(clientDirectory === undefined ? {} : { clientDirectory }),
    ...options,
    onRouteForTest: (route) => { routes.push(route); }
  });
  state.close = () => app.close();
  setup?.(app);
  await app.ready();
  return { app, routes };
}

function registeredOperations(routes: ObservedRoute[], withClient = false): Set<string> {
  const operations = new Set<string>();
  for (const { method, url } of routes) {
    for (const value of typeof method === 'string' ? [method] : method) {
      const verb = value.toUpperCase();
      if (withClient && verb === 'GET' && (url === '/' || url === '/*')) continue;
      // Preserve full paths, trailing slashes, and unsupported patterns (which surface as drift).
      const path = url.split('/').map(segment => segment.replace(/^:([A-Za-z0-9_]+)$/u, '{$1}')).join('/');
      operations.add(verb + ' ' + path);
    }
  }
  return operations;
}

function documentedOperations(doc: OpenApiDocument): Set<string> {
  return new Set(Object.entries(doc.paths).flatMap(([path, item]) =>
    Object.keys(item).filter(method => operationNames.has(method)).map(method => method.toUpperCase() + ' ' + path)
  ));
}

function difference(a: Set<string>, b: Set<string>): string[] {
  return [...a].filter(key => !b.has(key)).sort();
}

function assertRouteParity(registered: Set<string>, document: OpenApiDocument): void {
  const documented = documentedOperations(document);
  const undocumented = difference(registered, documented);
  const unregistered = difference(documented, registered);
  if (undocumented.length > 0 || unregistered.length > 0) {
    throw new Error([
      'registered but undocumented: ' + (undocumented.join(', ') || '(none)'),
      'documented but unregistered: ' + (unregistered.join(', ') || '(none)')
    ].join('\n'));
  }
}

async function servedDocument(app: FastifyInstance): Promise<OpenApiDocument> {
  const response = await app.inject({ method: 'GET', url: jsonPath });
  expect(response.statusCode).toBe(200);
  return response.json<OpenApiDocument>();
}

it.each([false, true])('matches the served OpenAPI to explicit registrations (client directory: %s)', async (withClient) => {
  const { app, routes } = await compose({ withClient, disableAutomaticHeadRoutesForTest: true });
  const document = await servedDocument(app);
  assertRouteParity(registeredOperations(routes, withClient), document);
  if (withClient) {
    const allRoutes = registeredOperations(routes);
    expect(allRoutes.has('GET /')).toBe(true);
    expect(allRoutes.has('GET /*')).toBe(true);
    expect((await app.inject('/')).body).toBe(spaShell);
    const html = await app.inject({ url: htmlPath, headers: { accept: 'text/html' } });
    expect(html.statusCode).toBe(200);
    expect(html.body).toContain(document.info.title);
    expect(html.body).not.toContain('SPA shell');
  }
});

it.each(['logger', 'loggerInstance'] as const)('preserves implicit HEAD unless explicitly disabled (%s constructor)', async (branch) => {
  const source = Fastify({ logger: { level: 'silent' } });
  onTestFinished(() => source.close());
  const loggerOptions = branch === 'loggerInstance' ? { loggerInstance: source.log } : { logger: false };
  const { routes: defaults } = await compose({ ...loggerOptions, withClient: true });
  const { routes: explicit } = await compose({ ...loggerOptions, withClient: true, disableAutomaticHeadRoutesForTest: true });
  const normal = registeredOperations(defaults);
  const overridden = registeredOperations(explicit);
  expect(normal.has('HEAD /health')).toBe(true);
  expect(overridden.has('HEAD /health')).toBe(false);
  expect(overridden.has('GET /health')).toBe(true);
  expect(difference(overridden, normal)).toEqual([]);
  for (const extra of difference(normal, overridden)) {
    expect(extra.startsWith('HEAD ')).toBe(true);
    expect(overridden.has('GET ' + extra.slice('HEAD '.length))).toBe(true);
  }
});

it('reports drift by method and path in both directions', async () => {
  const { app, routes } = await compose({
    withClient: true,
    disableAutomaticHeadRoutesForTest: true,
    setup(server) {
      server.post(htmlPath, () => '');
      server.route({ method: ['HEAD', 'OPTIONS'], url: '/explicit/', handler: () => '' });
    }
  });
  const registered = registeredOperations(routes, true);
  const document = await servedDocument(app);
  expect(() => assertRouteParity(registered, document)).toThrow(
    'registered but undocumented: HEAD /explicit/, OPTIONS /explicit/, POST /docs\ndocumented but unregistered: (none)'
  );

  const phantom = structuredClone(document);
  phantom.paths['/'] = { get: { responses: { 200: { description: 'Not an API operation.' } } } };
  expect(() => assertRouteParity(registered, phantom)).toThrow(
    'registered but undocumented: HEAD /explicit/, OPTIONS /explicit/, POST /docs\ndocumented but unregistered: GET /'
  );
});

it('serves the generated JSON object and standalone HTML with fixed media types and safety headers', async () => {
  const { app } = await compose();
  const json = await app.inject({ method: 'GET', url: jsonPath, headers: { accept: 'text/html' } });
  const html = await app.inject({ method: 'GET', url: htmlPath, headers: { accept: 'application/json' } });
  for (const response of [json, html]) {
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  }
  expect(json.headers['content-type']).toBe('application/json; charset=utf-8');
  expect(html.headers['content-type']).toBe('text/html; charset=utf-8');
  expect(html.headers['content-security-policy']).toBe("default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  expect(html.headers['referrer-policy']).toBe('no-referrer');
  const actual = json.json<OpenApiDocument>();
  expect(actual).toStrictEqual(apiContract.generateOpenApiDocument());
  expect(actual.openapi).toBe('3.0.3');
  for (const [path, type, schemaType] of [
    [jsonPath, 'application/json', 'object'],
    [htmlPath, 'text/html', 'string']
  ] as const) {
    expect(actual.paths[path]?.['get']).toMatchObject({
      security: [], responses: { 200: { content: { [type]: { schema: { type: schemaType } } } } }
    });
  }
  for (const alias of ['/documentation', '/openapi.json']) {
    expect((await app.inject(alias)).statusCode).toBe(404);
  }
});

it('validates the served JSON against the local OpenAPI 3.0 schema', async () => {
  const require = createRequire(import.meta.url);
  const Ajv = require('ajv') as typeof import('ajv');
  const { openapiV3 } = require('@apidevtools/openapi-schemas') as { openapiV3: object };
  const ajv = new Ajv({ allErrors: true, schemaId: 'auto' });
  ajv.addMetaSchema(require('ajv/lib/refs/json-schema-draft-04.json'));
  // Compile synchronously, with no loader. Validation cannot resolve external references.
  const validate = ajv.compile(openapiV3);
  const { app } = await compose();
  const document = await servedDocument(app);
  expect(validate(document), ajv.errorsText(validate.errors, { separator: '\n' })).toBe(true);
});

it.each(['generate', 'render'] as const)('fails before opening the database if documentation cannot %s', async stage => {
  const { directory } = await fixtureState();
  const options = testOptions(directory);
  const spy = stage === 'generate' ? vi.spyOn(apiContract, 'generateOpenApiDocument') : vi.spyOn(core, 'renderApiReference');
  spy.mockImplementationOnce(() => { throw new Error('private document payload'); });
  try {
    await expect(createControlPlaneServer(options)).rejects.toEqual(new Error('Could not prepare the API documentation.'));
    await expect(access(options.databasePath)).rejects.toHaveProperty('code', 'ENOENT');
  } finally {
    spy.mockRestore();
  }
});

it('serves the same public metadata without consuming, reflecting or logging credentials', async () => {
  const records: string[] = [];
  const { app } = await compose({ logger: {
    level: 'info',
    stream: new Writable({ write(chunk: Buffer, _encoding, done) {
      records.push(chunk.toString());
      done();
    } })
  } });
  const origin = 'https://fixture-foreign-origin.invalid';
  const querySentinel = 'fixture-docs-query-value';
  const cookieSentinel = 'fixture-docs-cookie-value';
  const hostSentinel = 'fixture-docs-host.invalid';
  const refererSentinel = 'https://fixture-docs-referer.invalid';
  const forbiddenValues = [bearerToken, invalidToken, masterSecret, origin, querySentinel, cookieSentinel, hostSentinel, refererSentinel];

  for (const path of [jsonPath, htmlPath]) {
    const baseline = await app.inject(path);
    for (const [url, headers] of [
      [path, {}],
      [path, { authorization: 'Bearer ' + invalidToken }],
      [path, { authorization: 'Bearer ' + bearerToken }],
      [path + '?sentinel=' + querySentinel, { cookie: 'sentinel=' + cookieSentinel, origin, host: hostSentinel, referer: refererSentinel }]
    ] as const) {
      const response = await app.inject({ url, headers });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(baseline.body);
      expect(response.headers.location).toBeUndefined();
      expect(Object.keys(response.headers).filter(name => name.startsWith('access-control-'))).toEqual([]);
      for (const value of forbiddenValues) {
        expect(response.body).not.toContain(value);
        expect(JSON.stringify(response.headers)).not.toContain(value);
      }
    }
  }
  const rawLogs = records.join('');
  for (const value of forbiddenValues) expect(rawLogs).not.toContain(value);
  const requestLogs = records.flatMap(chunk => chunk.trim().split('\n'))
    .map(line => JSON.parse(line) as { msg: string; req?: unknown }).filter(log => log.msg === 'incoming request');
  expect(requestLogs.map(log => log.req)).toEqual([
    ...Array.from({ length: 5 }, () => ({ method: 'GET', route: jsonPath })),
    ...Array.from({ length: 5 }, () => ({ method: 'GET', route: htmlPath }))
  ]);

  const principal = '/v1/principal';
  expect((await app.inject(principal)).statusCode).toBe(401);
  expect((await app.inject(principal + '?token=' + bearerToken)).statusCode).toBe(401);
  expect((await app.inject({ url: principal, headers: { cookie: 'token=' + bearerToken } })).statusCode).toBe(401);
  expect((await app.inject({ url: principal, headers: { authorization: 'Bearer ' + invalidToken } })).statusCode).toBe(401);
  expect((await app.inject({ url: principal, headers: { authorization: 'Bearer ' + bearerToken } })).statusCode).toBe(200);
});

function elements(node: Dom.Node): Dom.Element[] {
  return 'childNodes' in node
    ? [...('tagName' in node ? [node] : []), ...node.childNodes.flatMap(elements)]
    : [];
}

function textContent(node: Dom.Node): string {
  if ('value' in node) return node.value;
  return 'childNodes' in node ? node.childNodes.map(textContent).join('') : '';
}

function attribute(element: Dom.Element, name: string): string | undefined {
  return element.attrs.find(attr => attr.name === name)?.value;
}

it('renders the complete reference in the initial HTML, with only local links', async () => {
  const { app } = await compose();
  const document = await servedDocument(app);
  const html = await app.inject(htmlPath);
  // parse5 only constructs a DOM tree; it cannot execute scripts or load resources.
  const dom = elements(parse(html.body, { scriptingEnabled: false }));
  const links = dom.filter(element => element.tagName === 'a');
  const ids = dom.flatMap(element => {
    const id = attribute(element, 'id');
    return id === undefined ? [] : [id];
  });
  expect(new Set(ids).size).toBe(ids.length);
  const targets = new Map(dom.filter(element => attribute(element, 'id') !== undefined)
    .map(element => [attribute(element, 'id'), element]));
  const index = dom.find(element => element.tagName === 'nav')!;
  const indexLinks = elements(index).filter(element => element.tagName === 'a');
  const sections = dom.filter(element => element.tagName === 'section' && attribute(element, 'id') !== undefined);
  const label = (section: Dom.Element) => textContent(elements(section).find(element => element.tagName === 'h2')!);
  const expected = [...documentedOperations(document)].sort();
  expect(indexLinks.map(textContent).sort()).toEqual(expected);
  expect(sections.map(label).sort()).toEqual(expected);
  for (const link of indexLinks) expect(label(targets.get(attribute(link, 'href')?.slice(1))!)).toBe(textContent(link));

  expect(links.map(link => attribute(link, 'href')).filter(href => !href?.startsWith('#'))).toEqual([jsonPath]);
  const schemaLinks = links.filter(link => attribute(link, 'href')?.startsWith('#schema-'));
  expect(schemaLinks.length).toBeGreaterThan(0);
  for (const link of schemaLinks) {
    const target = targets.get(attribute(link, 'href')?.slice(1));
    expect(target?.tagName).toBe('details');
    const summary = target && elements(target).find(element => element.tagName === 'summary');
    expect(summary && textContent(summary)).toBe((JSON.parse(textContent(link)) as string).split('/').at(-1));
  }

  const sectionText = (operation: string) => textContent(sections.find(section => label(section) === operation)!);
  const write = sectionText('POST /v1/runs/{id}/pull-request/refresh');
  for (const detail of ['"name": "id"', '"in": "path"', 'Request body (required)', 'application/json',
    'RunPullRequestRefreshRequest', 'Persisted pull request and resulting run.', 'RunPullRequestRefreshResponse']) {
    expect(write).toContain(detail);
  }
  const events = sectionText('GET /v1/runs/{id}/events');
  for (const detail of ['"name": "id"', '"name": "replay"', 'No request body.', 'text/event-stream', 'SSE stream.', '"type": "string"']) {
    expect(events).toContain(detail);
  }
  expect(sectionText('DELETE /v1/configuration-records/{id}')).toContain('No response content.');
  expect(sectionText('GET /docs')).toContain('text/html');
  expect(textContent(dom.find(element => element.tagName === 'header')!)).toContain(document.info.version);
  for (const node of dom) {
    expect(['script', 'style', 'link', 'form', 'input', 'button', 'iframe', 'img', 'object', 'embed', 'base',
      'video', 'audio', 'source', 'track', 'svg']).not.toContain(node.tagName);
    for (const attr of node.attrs) expect(attr.name).not.toMatch(/^(?:on.*|src.*|style|action|http-equiv|ping)$/u);
  }
});

it('serves both URLs over loopback from the normal startup path', async () => {
  const state = await fixtureState();
  const handle = await startControlPlaneServer({ ...testOptions(state.directory), port: 0, runConcurrency: 1 });
  state.close = () => handle.close();
  const base = 'http://127.0.0.1:' + handle.port;
  const json = await fetch(base + jsonPath);
  expect(json.status).toBe(200);
  expect(await json.json()).toStrictEqual(apiContract.generateOpenApiDocument());
  const html = await fetch(base + htmlPath);
  expect(html.status).toBe(200);
  expect(await html.text()).toContain('Operation index');
});
