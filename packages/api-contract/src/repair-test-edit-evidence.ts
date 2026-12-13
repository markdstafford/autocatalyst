import { z } from 'zod';
import { verificationShaSchema } from './verification-activity.js';

export const testEditEvidenceLimits = {
  gitBytes: 1024 * 1024,
  paths: 50,
  excerpts: 120,
  excerptBytes: 512,
  recordBytes: 48 * 1024,
  timeoutMs: 2000
} as const;

const encoder = new TextEncoder();
const bytes = (value: string) => encoder.encode(value).length;

export function recognizedTestEditPathV1(path: string): boolean {
  const parts = path.split('/');
  const basename = parts.pop()!;
  return parts.some(part => ['test', 'tests', '__tests__', 'spec'].includes(part)) ||
    basename.includes('.test.') || basename.includes('.spec.') ||
    (basename.startsWith('test_') && basename.endsWith('.py')) || basename.endsWith('_test.py') || basename.endsWith('_test.go');
}

const signalExtensionsV1 = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts']);
export const supportsTestEditSignalsV1 = (path: string) => signalExtensionsV1.has(path.slice(path.lastIndexOf('.')));
const unique = (values: readonly string[]) => new Set(values).size === values.length;
const safeText = (value: string) => !/[\p{C}\u2028\u2029]/u.test(value.replaceAll('\t', ''));

export const testEditReasonSchema = z.enum([
  'missing_record', 'invalid_record', 'journal_unreconciled', 'range_unavailable', 'diff_error',
  'capture_timeout', 'output_limit', 'path_limit', 'excerpt_limit', 'unsupported_content',
  'redacted', 'merge_attribution_uncertain'
]);
export const testEditSignalSchema = z.enum(['possible_removal', 'possible_loosening', 'possible_bypass']);
const reasons = z.array(testEditReasonSchema).max(testEditReasonSchema.options.length).refine(unique);
const rangeCoverage = z.enum(['complete', 'partial', 'unavailable']);

const excerptSchema = z.object({
  side: z.enum(['before', 'after']),
  line: z.number().int().safe().positive(),
  text: z.string().max(testEditEvidenceLimits.excerptBytes)
    .refine(value => bytes(value) <= testEditEvidenceLimits.excerptBytes && safeText(value))
}).strict();

const pathSchema = z.object({
  path: z.string().min(1).max(testEditEvidenceLimits.recordBytes).refine(value =>
    safeText(value) && !value.includes('\t') && value.split('/').every(part => part && part !== '.' && part !== '..')),
  change: z.enum(['added', 'modified', 'deleted', 'type_changed']),
  signalSupport: z.enum(['eligible', 'excerpts_only']),
  signals: z.array(testEditSignalSchema).max(testEditSignalSchema.options.length).refine(unique),
  excerpts: z.array(excerptSchema).max(testEditEvidenceLimits.excerpts)
}).strict().refine(path => {
  if (path.signalSupport === 'excerpts_only' && path.signals.length) return false;
  return path.signals.every(signal => {
    const before = path.excerpts.some(line => line.side === 'before');
    const after = path.excerpts.some(line => line.side === 'after');
    return signal === 'possible_removal' ? before : signal === 'possible_bypass' ? after : before && after;
  });
});

const rangeSchema = z.object({
  round: z.number().int().safe().positive(),
  parentSha: verificationShaSchema,
  sha: verificationShaSchema,
  coverage: rangeCoverage,
  reasons,
  paths: z.array(pathSchema).max(testEditEvidenceLimits.paths)
}).strict().refine(range =>
  (range.coverage === 'complete') === (range.reasons.length === 0) &&
  (range.coverage !== 'unavailable' || range.paths.length === 0) &&
  (range.coverage !== 'partial' || range.paths.length > 0 || range.reasons.includes('merge_attribution_uncertain')) &&
  (!range.reasons.includes('merge_attribution_uncertain') || range.paths.every(path => !path.signals.length)) &&
  (range.reasons.includes('redacted') || (unique(range.paths.map(path => path.path)) && range.paths.every(path =>
    recognizedTestEditPathV1(path.path) && supportsTestEditSignalsV1(path.path) === (path.signalSupport === 'eligible')))));

export function testEditRangeKey({ round, parentSha, sha }: { round: number; parentSha: string; sha: string }): string {
  return [round, parentSha, sha].join(':');
}

export const testEditEvidenceSchema = z.object({
  version: z.literal(1),
  coverage: z.enum(['complete', 'partial', 'unavailable', 'no_commit']),
  reasons,
  ranges: z.array(rangeSchema).max(Math.floor(testEditEvidenceLimits.recordBytes / 150))
}).strict().refine(record => {
  const paths = record.ranges.flatMap(range => range.paths);
  if (paths.length > testEditEvidenceLimits.paths ||
      paths.reduce((sum, path) => sum + path.excerpts.length, 0) > testEditEvidenceLimits.excerpts ||
      bytes(JSON.stringify(record)) > testEditEvidenceLimits.recordBytes || !unique(record.ranges.map(testEditRangeKey)) ||
      record.ranges.some((range, index) => index > 0 && range.round < record.ranges[index - 1]!.round)) return false;
  if (record.coverage === 'no_commit') return !record.ranges.length && !record.reasons.length;
  if (record.coverage === 'complete') {
    return record.ranges.length > 0 && !record.reasons.length && record.ranges.every(range => range.coverage === 'complete');
  }
  if (!record.reasons.length) return false;
  if (record.ranges.length) {
    const rangeReasons = new Set(record.ranges.flatMap(range => range.reasons));
    if (rangeReasons.size !== record.reasons.length || record.reasons.some(reason => !rangeReasons.has(reason))) return false;
  }
  return (record.coverage === 'partial') === record.ranges.some(range => range.coverage !== 'unavailable');
});

export type TestEditEvidence = z.infer<typeof testEditEvidenceSchema>;
export type TestEditRange = z.infer<typeof rangeSchema>;
export type TestEditPath = z.infer<typeof pathSchema>;
export type TestEditExcerpt = z.infer<typeof excerptSchema>;
export type TestEditSignal = z.infer<typeof testEditSignalSchema>;
export type TestEditReason = z.infer<typeof testEditReasonSchema>;
