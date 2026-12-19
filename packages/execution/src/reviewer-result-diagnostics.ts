import { REPAIR_REVIEWER_SCHEMA_ID, REVIEWER_RESULT_SCHEMA_ID } from './result-contracts.js';
import type { ResultValidationIssue } from './result-tolerance.js';

export function isReviewerResultContract(step: string, schemaId: string): boolean {
  return step === 'repair' ? schemaId === REPAIR_REVIEWER_SCHEMA_ID
    : (step === 'implementation.build' || step === 'spec.author') && schemaId === REVIEWER_RESULT_SCHEMA_ID;
}

const schemaKeys = new Set([
  'status', 'findings', 'title', 'body', 'severity', 'externalId', 'scope', 'passageQuote',
  'anchor', 'kind', 'artifactId', 'path', 'from', 'to', 'startLine', 'endLine', 'messageId', 'runStepId', 'url',
  'verifiedRevisionFindings', 'feedbackId', 'verification', 'reason'
]);

function safePath(path: ResultValidationIssue['path']): string {
  return path.map((key, index) => typeof key === 'number' ? `[${key}]`
    : `${index ? '.' : ''}${schemaKeys.has(key) ? key : '<unknown>'}`).join('') || '<root>';
}

function safeMessage(issue: ResultValidationIssue): string {
  const field = issue.path.at(-1);
  switch (issue.code) {
    case 'invalid_literal':
      if (field === 'severity') return 'Expected severity "info" on a satisfied verdict.';
      return 'Expected the schema-defined literal.';
    case 'invalid_union_discriminator':
      if (field === 'status') return 'Expected status "satisfied" or "findings".';
      if (field === 'scope') return 'Expected scope "document" or "passage".';
      return 'Expected a supported discriminator.';
    case 'invalid_enum_value': return 'Expected a supported enum value.';
    case 'unrecognized_keys': return 'Remove fields not defined by the schema.';
    case 'invalid_type': return 'A required field is missing or has the wrong type.';
    case 'invalid_string': return field === 'url' ? 'Expected a valid URL.' : 'Invalid string format.';
    case 'too_small': return field === 'findings' ? 'A findings verdict requires at least one item.'
      : 'Value is below the schema minimum.';
    case 'custom':
      if (field === 'endLine') return 'endLine must be greater than or equal to startLine.';
      if (field === 'to') return 'to must be greater than from.';
      break;
  }
  return 'Value does not match the reviewer result schema.';
}

export function formatReviewerResultIssues(issues: readonly ResultValidationIssue[]): string {
  const parts: string[] = [];
  const omission = 'Additional issues omitted.';
  for (const issue of issues.slice(0, 5)) {
    const part = `${safePath(issue.path)}: ${safeMessage(issue)}`;
    const next = [...parts, part].join(' ');
    if (next.length + (issues.length > parts.length + 1 ? omission.length + 1 : 0) > 512) break;
    parts.push(part);
  }
  if (parts.length < issues.length) parts.push(omission);
  return parts.join(' ');
}
