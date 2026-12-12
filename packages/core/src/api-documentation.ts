import { openApiDocumentPath, type OpenApiDocument } from '@autocatalyst/api-contract';

const httpMethods = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : {};
}

function paragraph(value: unknown): string {
  return typeof value === 'string' && value.length > 0 ? '<p>' + escapeHtml(value) + '</p>' : '';
}

function anchor(kind: 'operation' | 'schema', key: string): string {
  return kind + '-' + Buffer.from(JSON.stringify(key)).toString('base64url');
}

function schemaTarget(ref: string, schemas: Fields): string | undefined {
  const prefix = '#/components/schemas/';
  if (!ref.startsWith(prefix)) return undefined;
  let pointer: string;
  try {
    pointer = decodeURIComponent(ref.slice(prefix.length));
  } catch {
    return undefined;
  }
  if (pointer.includes('/') || /~(?![01])/u.test(pointer)) return undefined;
  const name = pointer.replaceAll('~1', '/').replaceAll('~0', '~');
  return Object.hasOwn(schemas, name) ? anchor('schema', name) : undefined;
}

function renderJson(value: unknown, schemas: Fields): string {
  // Match only a $ref property in the serialized JSON, never links in arbitrary text.
  const lines = JSON.stringify(value, null, 2).split('\n').map((line) => {
    const match = /^( *"\$ref": )("(?:[^"\\]|\\.)*")(,?)$/u.exec(line);
    if (!match) return escapeHtml(line);
    const [, key = '', quotedRef = '""', comma = ''] = match;
    const target = schemaTarget(JSON.parse(quotedRef) as string, schemas);
    return target === undefined ? escapeHtml(line)
      : escapeHtml(key) + '<a href="#' + target + '">' + escapeHtml(quotedRef) + '</a>' + comma;
  });
  return '<pre>' + lines.join('\n') + '</pre>';
}

function renderContent(content: unknown, schemas: Fields, emptyMessage: string): string {
  const entries = Object.entries(fields(content));
  if (entries.length === 0) return '<p>' + emptyMessage + '</p>';
  return entries.map(([media, value]) => {
    const { schema } = fields(value);
    return '<p>Media type: <code>' + escapeHtml(media) + '</code></p>' +
      (schema === undefined ? '<p>No schema documented.</p>'
        : '<details><summary>Schema</summary>' + renderJson(schema, schemas) + '</details>');
  }).join('');
}

function renderRequest(pathItem: Fields, operation: Fields, schemas: Fields): string {
  const { parameters: pathParameters } = pathItem;
  const { parameters: operationParameters, requestBody } = operation;
  const pathParams: unknown[] = Array.isArray(pathParameters) ? pathParameters : [];
  const operationParams: unknown[] = Array.isArray(operationParameters) ? operationParameters : [];
  const parameterKey = (value: unknown) => {
    const { in: location, name, $ref } = fields(value);
    return JSON.stringify([location, name, $ref]);
  };
  const overridden = new Set(operationParams.map(parameterKey));
  const parameters = [...pathParams.filter(value => !overridden.has(parameterKey(value))), ...operationParams];
  const { $ref, required, description, content } = fields(requestBody);

  return '<h3>Request</h3>' +
    (parameters.length === 0 ? '<p>No parameters.</p>'
      : '<details><summary>Parameters</summary>' + renderJson(parameters, schemas) + '</details>') +
    (requestBody === undefined ? '<p>No request body.</p>'
      : typeof $ref === 'string' ? renderJson(requestBody, schemas)
        : '<p>Request body (' + (required === true ? 'required' : 'optional') + ').</p>' +
          paragraph(description) + renderContent(content, schemas, 'No request body content documented.'));
}

function renderResponses(operation: Fields, schemas: Fields): string {
  return '<h3>Responses</h3>' + Object.entries(fields(operation['responses'])).map(([status, value]) => {
    const { $ref, description, content, headers } = fields(value);
    return '<h4>' + escapeHtml(status) + '</h4>' +
      (typeof $ref === 'string' ? renderJson(value, schemas)
        : paragraph(description) + renderContent(content, schemas, 'No response content.') +
          (headers === undefined ? ''
            : '<details><summary>Response headers</summary>' + renderJson(headers, schemas) + '</details>'));
  }).join('');
}

/** Render the bundled contract as an inert, server-rendered reference. */
export function renderApiReference(document: OpenApiDocument): string {
  const schemas = fields(document.components?.['schemas']);
  const operations = Object.entries(document.paths).flatMap(([path, pathItem]) =>
    httpMethods.filter(method => Object.hasOwn(pathItem, method)).map(method => ({
      id: anchor('operation', method + ' ' + path),
      label: escapeHtml(method.toUpperCase() + ' ' + path),
      pathItem,
      operation: fields(pathItem[method])
    }))
  );
  const title = escapeHtml(document.info.title);
  const index = operations.map(({ id, label }) =>
    '<li><a href="#' + id + '"><code>' + label + '</code></a></li>').join('\n');
  const sections = operations.map(({ id, label, operation, pathItem }) => [
    '<section id="' + id + '">',
    '<h2><code>' + label + '</code></h2>',
    paragraph(operation['summary']),
    paragraph(operation['description']) || '<p>No operation description provided.</p>',
    renderRequest(pathItem, operation, schemas),
    renderResponses(operation, schemas),
    '</section>'
  ].join('\n')).join('\n');
  const definitions = Object.entries(schemas).map(([name, schema]) =>
    '<details id="' + anchor('schema', name) + '"><summary>' + escapeHtml(name) +
    '</summary>' + renderJson(schema, schemas) + '</details>').join('\n');

  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><title>' + title + ' reference</title></head>',
    '<body>',
    '<header>',
    '<h1>' + title + '</h1>',
    '<p>Contract version: ' + escapeHtml(document.info.version) + '</p>',
    '<p><a href="' + openApiDocumentPath + '">OpenAPI JSON</a></p>',
    '<p>You can browse this reference without signing in. Protected operations still require an <code>Authorization: Bearer …</code> header in an API client.</p>',
    '</header>',
    '<nav aria-label="Operation index"><h2>Operations</h2><ul>',
    index,
    '</ul></nav>',
    '<main>',
    sections,
    '<section><h2>Schemas</h2>' + definitions + '</section>',
    '</main>',
    '</body>',
    '</html>'
  ].join('\n');
}
