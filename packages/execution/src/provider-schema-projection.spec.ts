import { TESTING_GUIDE_SCHEMA_ID, testingGuideAuthorResultSchema } from '@autocatalyst/api-contract';
import { decodeTestingGuideOpenAIResult } from './structured-result-capture.js';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';

import {
  reviewerResultSchema,
  implementerDispositionsResultSchema,
  specAuthorResultSchema,
  prFinalizeResultSchema
} from '@autocatalyst/api-contract';

import {
  projectStepResultSchemaForProvider,
  ProviderSchemaProjectionError
} from './provider-schema-projection.js';
import { UnsupportedProviderCapabilityError } from './agent-provider-adapter.js';

const coveredSchemaIds = [
  'autocatalyst.spec_author.v1',
  'autocatalyst.implementer_dispositions.v1',
  'autocatalyst.reviewer_result.v1',
  'autocatalyst.pr_finalize.v1'
] as const;

const schemaFixtures: Record<string, z.ZodTypeAny> = {
  'autocatalyst.spec_author.v1': specAuthorResultSchema,
  'autocatalyst.implementer_dispositions.v1': implementerDispositionsResultSchema,
  'autocatalyst.reviewer_result.v1': reviewerResultSchema,
  'autocatalyst.pr_finalize.v1': prFinalizeResultSchema
};

// ---------------------------------------------------------------------------
// OpenAI strict-mode compatibility helper (INIT-1)
//
// Recursively verifies that every object schema with properties lists all of
// its properties in required and sets additionalProperties: false, which are
// the two invariants required by OpenAI structured output strict mode.
// ---------------------------------------------------------------------------
type JsonSchema = Record<string, unknown>;

function collectStrictViolations(schema: unknown, path: string, violations: string[]): void {
  if (typeof schema !== 'object' || schema === null) return;
  const obj = schema as JsonSchema;

  if (obj['type'] === 'object' && typeof obj['properties'] === 'object' && obj['properties'] !== null) {
    const props = Object.keys(obj['properties'] as object);
    const required: string[] = Array.isArray(obj['required']) ? (obj['required'] as string[]) : [];
    const missing = props.filter((p) => !required.includes(p));
    if (missing.length > 0) {
      violations.push(`${path}: properties not in required: [${missing.join(', ')}]`);
    }
    if (obj['additionalProperties'] !== false) {
      violations.push(`${path}: additionalProperties is not false`);
    }
    for (const [key, value] of Object.entries(obj['properties'] as object)) {
      collectStrictViolations(value, `${path}.properties.${key}`, violations);
    }
  }

  // Recurse into anyOf / oneOf branches
  for (const keyword of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(obj[keyword])) {
      (obj[keyword] as unknown[]).forEach((branch, i) => {
        collectStrictViolations(branch, `${path}.${keyword}[${i}]`, violations);
      });
    }
  }

  // Recurse into array items
  if (typeof obj['items'] === 'object' && obj['items'] !== null) {
    collectStrictViolations(obj['items'], `${path}.items`, violations);
  }
}

function assertOpenAIStrictCompatible(schema: unknown, schemaId: string): void {
  const violations: string[] = [];
  collectStrictViolations(schema, `[${schemaId}]`, violations);
  expect(violations).toEqual([]);
}

// ---------------------------------------------------------------------------
// Basic projection shape
// ---------------------------------------------------------------------------

describe('projectStepResultSchemaForProvider', () => {
  describe('covered schema ids — openai_agents_output_type target', () => {
    for (const schemaId of coveredSchemaIds) {
      it(`projects ${schemaId} to openai_agents_output_type`, () => {
        const projection = projectStepResultSchemaForProvider({
          schemaId,
          schema: schemaFixtures[schemaId],
          target: 'openai_agents_output_type'
        });

        expect(projection.target).toBe('openai_agents_output_type');
        expect(projection.mechanism).toBe('openai_output_type');
        expect(projection.schemaId).toBe(schemaId);
        expect(projection.schema).toBeDefined();
        expect(projection.schema).not.toBeNull();
      });
    }
  });

  describe('covered schema ids — claude_output_format target', () => {
    for (const schemaId of coveredSchemaIds) {
      it(`projects ${schemaId} to claude_output_format`, () => {
        const projection = projectStepResultSchemaForProvider({
          schemaId,
          schema: schemaFixtures[schemaId],
          target: 'claude_output_format'
        });

        expect(projection.target).toBe('claude_output_format');
        expect(projection.mechanism).toBe('claude_structured_output');
        expect(projection.schemaId).toBe(schemaId);
        expect(projection.schema).toBeDefined();
        expect(projection.schema).not.toBeNull();
      });
    }
  });

  it('throws ProviderSchemaProjectionError for unknown schema id', () => {
    const schema = z.object({ value: z.string() });
    expect(() =>
      projectStepResultSchemaForProvider({
        schemaId: 'custom.unregistered.v1',
        schema,
        target: 'openai_agents_output_type'
      })
    ).toThrow(ProviderSchemaProjectionError);
  });

  it('unknown schema error is a UnsupportedProviderCapabilityError', () => {
    const schema = z.object({ value: z.string() });
    expect(() =>
      projectStepResultSchemaForProvider({
        schemaId: 'custom.unregistered.v1',
        schema,
        target: 'openai_agents_output_type'
      })
    ).toThrow(UnsupportedProviderCapabilityError);
  });

  it('unknown schema error has code structured_result_unsupported', () => {
    const schema = z.object({ value: z.string() });
    let err: ProviderSchemaProjectionError | undefined;
    try {
      projectStepResultSchemaForProvider({
        schemaId: 'custom.unregistered.v1',
        schema,
        target: 'openai_agents_output_type'
      });
    } catch (e) {
      err = e as ProviderSchemaProjectionError;
    }
    expect(err?.code).toBe('structured_result_unsupported');
    // Safe details should not contain raw schema internals or absolute paths
    const serialized = JSON.stringify(err?.safeDetails ?? {});
    expect(serialized).not.toContain('/Users/');
    expect(serialized).not.toContain('ZodObject');
  });
});

// ---------------------------------------------------------------------------
// INIT-1: OpenAI strict JSON schema compatibility
//
// OpenAI structured output strict mode requires:
//   1. Every object schema's properties are all listed in required.
//   2. additionalProperties: false on every object schema.
// Optional fields must be nullable (anyOf with null branch), not simply absent
// from required. Violations cause the OpenAI backend to reject the schema.
// ---------------------------------------------------------------------------

describe('OpenAI strict mode compatibility (INIT-1)', () => {
  for (const schemaId of coveredSchemaIds) {
    it(`${schemaId}: openai_agents_output_type projection is strict-mode compatible`, () => {
      const projection = projectStepResultSchemaForProvider({
        schemaId,
        schema: schemaFixtures[schemaId],
        target: 'openai_agents_output_type'
      });
      assertOpenAIStrictCompatible(projection.schema, schemaId);
    });
  }
});

// ---------------------------------------------------------------------------
// INIT-2: Discriminated union branch constraints
//
// Object-root transports describe branch constraints. Canonical validation at
// capture enforces rules that cannot be expressed in the flat projection.
// ---------------------------------------------------------------------------

describe('discriminated union branch constraints (INIT-2)', () => {
  describe('autocatalyst.reviewer_result.v1', () => {
    it('openai projection is a flat object schema with type: object at root', () => {
      const projection = projectStepResultSchemaForProvider({
        schemaId: 'autocatalyst.reviewer_result.v1',
        schema: reviewerResultSchema,
        target: 'openai_agents_output_type'
      });
      const schema = projection.schema as JsonSchema;
      // Root must be type: object (bare anyOf rejected by OpenAI Agents SDK)
      expect(schema['type']).toBe('object');
      expect(schema['anyOf']).toBeUndefined();
    });

    it('openai projection status has enum with both satisfied and findings', () => {
      const projection = projectStepResultSchemaForProvider({
        schemaId: 'autocatalyst.reviewer_result.v1',
        schema: reviewerResultSchema,
        target: 'openai_agents_output_type'
      });
      const schema = projection.schema as JsonSchema;
      const statusProp = (schema['properties'] as JsonSchema | undefined)?.['status'] as JsonSchema | undefined;
      expect(statusProp?.['enum']).toEqual(['satisfied', 'findings']);
    });

    it('openai projection findings has anyOf with array branch and null branch', () => {
      const projection = projectStepResultSchemaForProvider({
        schemaId: 'autocatalyst.reviewer_result.v1',
        schema: reviewerResultSchema,
        target: 'openai_agents_output_type'
      });
      const schema = projection.schema as JsonSchema;
      const findingsProp = (schema['properties'] as JsonSchema | undefined)?.['findings'] as JsonSchema | undefined;
      const anyOfBranches = (findingsProp?.['anyOf'] as JsonSchema[] | undefined) ?? [];
      const hasArrayBranch = anyOfBranches.some((b) => b['type'] === 'array');
      const hasNullBranch = anyOfBranches.some((b) => b['type'] === 'null');
      expect(hasArrayBranch).toBe(true);
      expect(hasNullBranch).toBe(true);
    });

    it('uses a tool-compatible Claude root while capture retains the reviewer branch rules', () => {
      const projection = projectStepResultSchemaForProvider({
        schemaId: 'autocatalyst.reviewer_result.v1', schema: reviewerResultSchema, target: 'claude_output_format'
      });
      const schema = projection.schema as JsonSchema;
      expect(schema['type']).toBe('object');
      expect(schema['anyOf']).toBeUndefined();
      expect(schema['oneOf']).toBeUndefined();
      expect(reviewerResultSchema.safeParse({ status: 'satisfied', findings: [] }).success).toBe(true);
      expect(reviewerResultSchema.safeParse({ status: 'findings', findings: [] }).success).toBe(false);
      expect(reviewerResultSchema.safeParse({ status: 'satisfied', findings: [{ title: 'Bad', body: 'Bad', severity: 'blocker' }] }).success).toBe(false);
    });

    it('projects optional ID-specific verification for implementation reviewers, not spec reviewers', () => {
      for (const target of ['openai_agents_output_type', 'claude_output_format'] as const) {
        const schemaId = 'autocatalyst.reviewer_result.v1';
        const schema = reviewerResultSchema;
        expect(projectStepResultSchemaForProvider({ schemaId, schema, target, step: 'implementation.build' }).schema)
          .toHaveProperty('properties.verifiedRevisionFindings');
        expect(projectStepResultSchemaForProvider({ schemaId, schema, target, step: 'spec.author' }).schema)
          .not.toHaveProperty('properties.verifiedRevisionFindings');
      }
      const verified = { feedbackId: 'old', verification: 'not_applicable', reason: 'The affected handler was removed.' };
      expect(reviewerResultSchema.parse({ status: 'satisfied', verifiedRevisionFindings: [verified] }))
        .toMatchObject({ verifiedRevisionFindings: [verified] });
      expect(reviewerResultSchema.safeParse({
        status: 'satisfied', verifiedRevisionFindings: [{ ...verified, reason: '  ' }]
      }).success).toBe(false);
    });

    it.each(['openai_agents_output_type', 'claude_output_format'] as const)('describes the reviewer rules in %s', target => {
      for (const [step, schemaId] of [
        ['implementation.build', 'autocatalyst.reviewer_result.v1'],
        ['repair', 'autocatalyst.repair.reviewer.v1'],
        ['spec.author', 'autocatalyst.reviewer_result.v1']
      ] as const) {
        const projected = projectStepResultSchemaForProvider({ step, schemaId, target, schema: reviewerResultSchema }).schema;
        const prefix = step === 'spec.author' ? 'properties.response.anyOf.0.' : '';
        for (const field of ['status', 'findings']) {
          expect(projected).toHaveProperty(`${prefix}properties.${field}.description`, expect.stringMatching(/satisfied.*info.*findings.*at least one/));
        }
        if (step === 'spec.author') {
          expect(projected).toHaveProperty('properties.response.anyOf.1.properties.directive.enum', ['needs_input']);
        }
      }
    });
  });

  describe('autocatalyst.implementer_dispositions.v1', () => {
    it('openai projection item branches require summary for fixed and reason for declined', () => {
      const projection = projectStepResultSchemaForProvider({
        schemaId: 'autocatalyst.implementer_dispositions.v1',
        schema: implementerDispositionsResultSchema,
        target: 'openai_agents_output_type'
      });
      const schema = projection.schema as JsonSchema;
      // dispositions is anyOf [array, null] for openai strict
      const dispositionsProp = (schema['properties'] as JsonSchema | undefined)?.['dispositions'] as JsonSchema | undefined;
      const anyOfBranches = (dispositionsProp?.['anyOf'] as JsonSchema[] | undefined) ?? [];
      const arrayBranch = anyOfBranches.find((b) => (b as JsonSchema)['type'] === 'array') as JsonSchema | undefined;
      const itemSchema = arrayBranch?.['items'] as JsonSchema | undefined;
      const itemBranches = (itemSchema?.['anyOf'] as JsonSchema[] | undefined) ?? [];

      const fixedBranch = itemBranches.find((b) => {
        const dispEnum = ((b['properties'] as JsonSchema | undefined)?.['disposition'] as JsonSchema | undefined)?.['enum'];
        return Array.isArray(dispEnum) && dispEnum.includes('fixed');
      });
      const declinedBranch = itemBranches.find((b) => {
        const dispEnum = ((b['properties'] as JsonSchema | undefined)?.['disposition'] as JsonSchema | undefined)?.['enum'];
        return Array.isArray(dispEnum) && dispEnum.includes('declined');
      });

      expect(fixedBranch).toBeDefined();
      expect(declinedBranch).toBeDefined();
      expect((fixedBranch?.['required'] as string[] | undefined)?.includes('summary')).toBe(true);
      expect((declinedBranch?.['required'] as string[] | undefined)?.includes('reason')).toBe(true);
      // fixed branch must NOT require reason; declined branch must NOT require summary
      expect((fixedBranch?.['required'] as string[] | undefined)?.includes('reason')).toBe(false);
      expect((declinedBranch?.['required'] as string[] | undefined)?.includes('summary')).toBe(false);
    });

    it('claude projection item branches require summary for fixed and reason for declined', () => {
      const projection = projectStepResultSchemaForProvider({
        schemaId: 'autocatalyst.implementer_dispositions.v1',
        schema: implementerDispositionsResultSchema,
        target: 'claude_output_format'
      });
      const schema = projection.schema as JsonSchema;
      const dispositionsProp = (schema['properties'] as JsonSchema | undefined)?.['dispositions'] as JsonSchema | undefined;
      const itemSchema = dispositionsProp?.['items'] as JsonSchema | undefined;
      const itemBranches = (itemSchema?.['anyOf'] as JsonSchema[] | undefined) ?? [];

      const fixedBranch = itemBranches.find((b) => {
        const dispEnum = ((b['properties'] as JsonSchema | undefined)?.['disposition'] as JsonSchema | undefined)?.['enum'];
        return Array.isArray(dispEnum) && dispEnum.includes('fixed');
      });
      const declinedBranch = itemBranches.find((b) => {
        const dispEnum = ((b['properties'] as JsonSchema | undefined)?.['disposition'] as JsonSchema | undefined)?.['enum'];
        return Array.isArray(dispEnum) && dispEnum.includes('declined');
      });

      expect(fixedBranch).toBeDefined();
      expect(declinedBranch).toBeDefined();
      expect((fixedBranch?.['required'] as string[] | undefined)?.includes('summary')).toBe(true);
      expect((declinedBranch?.['required'] as string[] | undefined)?.includes('reason')).toBe(true);
    });

    it('near-miss: fixed disposition without summary is rejected by schema structure', () => {
      // Verify no branch allows fixed disposition without summary in required
      for (const target of ['openai_agents_output_type', 'claude_output_format'] as const) {
        const projection = projectStepResultSchemaForProvider({
          schemaId: 'autocatalyst.implementer_dispositions.v1',
          schema: implementerDispositionsResultSchema,
          target
        });
        const schema = projection.schema as JsonSchema;
        // Find the array items via either path (strict: anyOf[array].items, non-strict: direct)
        let itemBranches: JsonSchema[] = [];
        const dispositionsProp = (schema['properties'] as JsonSchema | undefined)?.['dispositions'] as JsonSchema | undefined;
        if (Array.isArray(dispositionsProp?.['anyOf'])) {
          const arrayBranch = (dispositionsProp!['anyOf'] as JsonSchema[]).find((b) => b['type'] === 'array');
          itemBranches = (arrayBranch?.['items'] as JsonSchema | undefined)?.['anyOf'] as JsonSchema[] ?? [];
        } else {
          itemBranches = (dispositionsProp?.['items'] as JsonSchema | undefined)?.['anyOf'] as JsonSchema[] ?? [];
        }

        // No item branch should allow 'fixed' disposition without requiring 'summary'
        const fixedWithoutSummary = itemBranches.find((b) => {
          const dispEnum = ((b['properties'] as JsonSchema | undefined)?.['disposition'] as JsonSchema | undefined)?.['enum'];
          const required = b['required'] as string[] | undefined;
          return Array.isArray(dispEnum) && dispEnum.includes('fixed') && !required?.includes('summary');
        });
        expect(fixedWithoutSummary).toBeUndefined();
      }
    });
  });

  describe('autocatalyst.spec_author.v1', () => {
    it('openai projection has all top-level properties in required', () => {
      const projection = projectStepResultSchemaForProvider({
        schemaId: 'autocatalyst.spec_author.v1',
        schema: specAuthorResultSchema,
        target: 'openai_agents_output_type'
      });
      const schema = projection.schema as JsonSchema;
      const props = Object.keys((schema['properties'] as object) ?? {});
      const required = schema['required'] as string[] ?? [];
      expect(props.sort()).toEqual(required.sort());
    });

    it('openai projection frontmatter has all fields in required (optional ones nullable)', () => {
      const projection = projectStepResultSchemaForProvider({
        schemaId: 'autocatalyst.spec_author.v1',
        schema: specAuthorResultSchema,
        target: 'openai_agents_output_type'
      });
      const schema = projection.schema as JsonSchema;
      const frontmatter = (schema['properties'] as JsonSchema | undefined)?.['frontmatter'] as JsonSchema | undefined;
      const fmProps = Object.keys((frontmatter?.['properties'] as object) ?? {});
      const fmRequired = (frontmatter?.['required'] as string[]) ?? [];
      expect(fmProps.sort()).toEqual(fmRequired.sort());
    });
  });

  describe('autocatalyst.pr_finalize.v1', () => {
    it('openai projection has all top-level properties in required', () => {
      const projection = projectStepResultSchemaForProvider({
        schemaId: 'autocatalyst.pr_finalize.v1',
        schema: prFinalizeResultSchema,
        target: 'openai_agents_output_type'
      });
      const schema = projection.schema as JsonSchema;
      const props = Object.keys((schema['properties'] as object) ?? {});
      const required = schema['required'] as string[] ?? [];
      expect(props.sort()).toEqual(required.sort());
    });

    it('openai projection finding items have all fields in required (target nullable)', () => {
      const projection = projectStepResultSchemaForProvider({
        schemaId: 'autocatalyst.pr_finalize.v1',
        schema: prFinalizeResultSchema,
        target: 'openai_agents_output_type'
      });
      const schema = projection.schema as JsonSchema;
      const findings = (schema['properties'] as JsonSchema | undefined)?.['findings'] as JsonSchema | undefined;
      const itemSchema = findings?.['items'] as JsonSchema | undefined;
      const itemProps = Object.keys((itemSchema?.['properties'] as object) ?? {});
      const itemRequired = (itemSchema?.['required'] as string[]) ?? [];
      expect(itemProps.sort()).toEqual(itemRequired.sort());
    });
  });
});


it('gives every Claude output projection an object root accepted by the structured-output tool', () => {
  for (const schemaId of coveredSchemaIds) {
    const projection = projectStepResultSchemaForProvider({ schemaId, schema: schemaFixtures[schemaId], target: 'claude_output_format' });
    expect((projection.schema as JsonSchema)['type']).toBe('object');
  }
});

describe('testing guide output projection', () => {
  it.each(['claude_output_format', 'openai_agents_output_type'] as const)('projects only guide fields for %s', target => {
    const projection = projectStepResultSchemaForProvider({ target, schemaId: TESTING_GUIDE_SCHEMA_ID, schema: testingGuideAuthorResultSchema });
    expect(projection.schema).toMatchObject({
      type: 'object', additionalProperties: false, required: ['instructions', 'items'],
      properties: { items: { items: {
        additionalProperties: false, required: target === 'openai_agents_output_type' ? ['text', 'expected'] : ['text']
      } } }
    });
  });

  it('decodes OpenAI nullable expected results without accepting extras or collapsing empty strings', () => {
    const output = { instructions: 'Inspect the build.', items: [{ text: 'A', expected: null }, { text: 'A', expected: '' }] };
    expect(testingGuideAuthorResultSchema.safeParse(output).success).toBe(false);
    expect(testingGuideAuthorResultSchema.parse(decodeTestingGuideOpenAIResult(output))).toEqual({
      instructions: output.instructions, items: [{ text: 'A' }, { text: 'A', expected: '' }]
    });
    expect(testingGuideAuthorResultSchema.safeParse(decodeTestingGuideOpenAIResult({
      ...output, items: [{ text: 'A', expected: null, id: 'model-id' }]
    })).success).toBe(false);
  });
});
