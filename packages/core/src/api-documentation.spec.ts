import { type OpenApiDocument } from '@autocatalyst/api-contract';
import { expect, it } from 'vitest';

import { renderApiReference } from './api-documentation.js';

it('escapes contract text and links only to existing local schema definitions', () => {
  const markup = '<script>someText()</script> & <img src="https://example.invalid">';
  const path = '/v1/example/<&"';
  const document: OpenApiDocument = {
    openapi: '3.0.3',
    info: { title: markup, version: '1<&' },
    paths: {
      [path]: {
        parameters: [{ name: 'q', in: 'query', description: markup, schema: { type: 'string' } }],
        get: {
          summary: "Operator's example",
          description: markup + ' [not a link](https://example.invalid)',
          responses: {
            200: { description: markup, content: {
              'application/json': { schema: { $ref: '#/components/schemas/Node' } }
            } },
            204: { description: 'Done.' }
          }
        },
        post: { responses: { 200: { description: 'OK' } } },
        'x-ignored': { get: {} }
      }
    },
    components: {
      schemas: {
        Node: {
          description: markup,
          properties: {
            child: { $ref: '#/components/schemas/Node' },
            absent: { $ref: '#/components/schemas/Absent' },
            remote: { $ref: 'https://example.invalid/schema' }
          }
        }
      }
    }
  };
  const html = renderApiReference(document);
  expect(renderApiReference(document)).toBe(html);
  expect(html).toContain('GET /v1/example/&lt;&amp;&quot;');
  expect(html).toContain('POST /v1/example/&lt;&amp;&quot;');
  expect(html).toContain('Operator&#39;s example');
  expect(html).toContain('&lt;script&gt;someText()&lt;/script&gt; &amp;');
  expect(html).toContain('[not a link](https://example.invalid)');
  expect(html).toContain('No operation description provided.');
  expect(html).toContain('No request body.');
  expect(html).toContain('No response content.');
  expect(html).toContain('&quot;name&quot;: &quot;q&quot;');
  expect(html).not.toMatch(/<(?:script|img)|href="https:|X-IGNORED/u);
  const schemaLinks = Array.from(html.matchAll(/href="#(schema-[^"]+)">&quot;#\/components\/schemas\/Node&quot;/gu));
  expect(schemaLinks).toHaveLength(2);
  expect(html).toContain('<details id="' + schemaLinks[0]?.[1] + '"><summary>Node</summary>');
  expect(html).toContain('&quot;$ref&quot;: &quot;#/components/schemas/Absent&quot;');
  expect(html).toContain('&quot;$ref&quot;: &quot;https://example.invalid/schema&quot;');
});
