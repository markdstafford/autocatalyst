import type { CodeHostCiObservation, RequiredCheckEvidence } from '@autocatalyst/core';

type DraftCheck = NonNullable<CodeHostCiObservation['draftChecks']>[number];

const maxPages = 20;
const maxEvidence = 20;

// Query the exact commit, not the branch rollup. Requiredness comes from the PR-scoped resolver.
const query = `query($owner: String!, $name: String!, $oid: GitObjectID!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) { ... on Commit {
      oid
      statusCheckRollup { contexts(first: 100, after: $after) {
        totalCount
        pageInfo { endCursor hasNextPage }
        nodes {
          __typename
          ... on CheckRun {
            id name status conclusion startedAt completedAt isRequired(pullRequestNumber: $number)
            checkSuite { id app { id } workflowRun { id } }
          }
          ... on StatusContext { id context state createdAt isRequired(pullRequestNumber: $number) }
        }
      } }
    } }
  }
}`;

const jobLookupQuery = query.replace('id name status', 'id databaseId name status')
  .replace('workflowRun { id }', 'workflowRun { id databaseId }');

export interface ActionsCheckLookup {
  readonly checkRunId: string;
  readonly workflowRunId: string;
}

export function positiveId(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
}

type ObjectValue = Record<string, unknown>;
function object(value: unknown): ObjectValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('ci_response_invalid');
  return value as ObjectValue;
}

function boundedString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || /\p{C}/u.test(value)) throw new Error('ci_field_invalid');
  return value;
}

function safeName(value: string): string {
  // Names are display text only. Drop token-shaped strings and unsafe/absolute-path-like names.
  return /(?:gh[pousr]_|github_pat_|sk-|AKIA)[a-z\d_-]{8,}|(?:^|\s)\/[^\s]|[A-Z]:\\/iu.test(value)
    ? '(redacted check name)' : value.slice(0, 160);
}

function checkName(value: unknown): string {
  const name = boundedString(value).trim();
  if (!name) throw new Error('ci_field_invalid');
  return name;
}

export interface ActionsRollupCheck {
  id: string;
  name: string;
  required: boolean;
  key: string;
  time: number;
  incompleteGrouping?: string;
  value: string;
  kind: 'check_run' | 'legacy_status';
  lookup?: ActionsCheckLookup;
}

const checkStatuses = new Set(['COMPLETED', 'IN_PROGRESS', 'QUEUED', 'PENDING', 'REQUESTED', 'WAITING', 'STALE']);
const conclusions = new Set(['ACTION_REQUIRED', 'CANCELLED', 'FAILURE', 'NEUTRAL', 'SKIPPED', 'STALE', 'STARTUP_FAILURE', 'SUCCESS', 'TIMED_OUT']);
const statusStates = new Set(['SUCCESS', 'PENDING', 'EXPECTED', 'FAILURE', 'ERROR']);

function parseCheck(raw: unknown, jobLookup: boolean, draft: boolean): ActionsRollupCheck {
  const node = object(raw);
  const id = boundedString(node['id']);
  if (!/^[a-zA-Z0-9_+=/-]{1,180}$/u.test(id)) throw new Error('ci_id_invalid');
  const required = draft ? false : node['isRequired'];
  if (typeof required !== 'boolean') throw new Error('ci_requiredness_unavailable');
  if (node['__typename'] === 'StatusContext') {
    const name = checkName(node['context']);
    const time = Date.parse(boundedString(node['createdAt']));
    const value = boundedString(node['state']);
    if (!Number.isFinite(time) || !statusStates.has(value)) throw new Error('ci_status_invalid');
    return { id, name, required, value, time, key: JSON.stringify(['legacy_status', name]), kind: 'legacy_status' };
  }
  if (node['__typename'] !== 'CheckRun') throw new Error('ci_result_unsupported');
  const name = checkName(node['name']);
  const status = boundedString(node['status']);
  if (!checkStatuses.has(status)) throw new Error('ci_status_invalid');
  const suite = object(node['checkSuite']);
  const app = boundedString(object(suite['app'])['id']);
  const workflowRun = suite['workflowRun'];
  // Actions keeps the same workflow-run identity across rerun attempts, but
  // separate runs of the same workflow can report different checks on one SHA.
  const run = workflowRun == null ? null : boundedString(object(workflowRun)['id']);
  const scope = run === null ? ['suite', boundedString(suite['id'])] : ['workflow_run', run];
  const when = node['startedAt'] ?? node['completedAt'];
  const time = when == null ? Infinity : Date.parse(boundedString(when));
  const value = status === 'COMPLETED' ? boundedString(node['conclusion']) : 'PENDING';
  if (Number.isNaN(time) || (status === 'COMPLETED' && (!Number.isFinite(time) || !conclusions.has(value)))) throw new Error('ci_status_invalid');
  const checkRunId = jobLookup && positiveId(node['databaseId']);
  const workflowRunId = jobLookup && workflowRun != null && positiveId(object(workflowRun)['databaseId']);
  return {
    id, name, required, value, time, key: JSON.stringify(['check_run', app, scope, name]), kind: 'check_run',
    ...(checkRunId && workflowRunId ? { lookup: { checkRunId, workflowRunId } } : {}),
    ...(run === null ? { incompleteGrouping: JSON.stringify([app, name]) } : {})
  };
}

interface CheckReadInput {
  owner: string; name: string; oid: string; number: number;
  allChecks?: true; checkNames?: readonly string[]; draftCheckNames?: readonly string[]; recoveryCheckNames?: readonly string[]; jobLookup?: true;
  read: (args: readonly string[], jobLookup: boolean) => Promise<string>;
}

interface CheckReadResult {
  failures: readonly RequiredCheckEvidence[];
  requiredPending: boolean;
  repairPending?: boolean;
  draftChecks?: readonly DraftCheck[];
  recoveryChecks?: CodeHostCiObservation['recoveryChecks'];
  rerun?: { selected: readonly ActionsRollupCheck[]; history: readonly ActionsRollupCheck[] };
  lookups?: ReadonlyMap<string, ActionsCheckLookup>;
}

function lookupFieldsRejected(errors: unknown): boolean {
  return Array.isArray(errors) && errors.length > 0 && errors.every(error => {
    const extension = error?.extensions;
    return extension?.code === 'undefinedField' && extension.fieldName === 'databaseId' &&
      (extension.typeName === 'CheckRun' || extension.typeName === 'WorkflowRun');
  });
}

function draftChecks(names: readonly string[], checks: readonly ActionsRollupCheck[]): DraftCheck[] {
  return names.map(name => {
    const outcomes = [...new Set(checks.filter(check => check.name === name).map(check => check.value.toLowerCase()))].sort();
    const state = outcomes.length === 0 ? 'missing'
      : outcomes.some(value => !['success', 'pending', 'expected'].includes(value)) ? 'non_success'
      : outcomes.some(value => value !== 'success') ? 'pending' : 'success';
    // Values have already been validated against the provider outcome allowlists.
    return { name, state, outcomes: outcomes as DraftCheck['outcomes'] };
  });
}

function recoveryChecks(names: readonly string[], checks: readonly ActionsRollupCheck[]): NonNullable<CodeHostCiObservation['recoveryChecks']> {
  const selected = checks.filter(check => check.required || names.includes(check.name));
  return (['check_run', 'legacy_status'] as const).flatMap(kind => {
    const typed = selected.filter(check => check.kind === kind);
    return draftChecks([...new Set(typed.map(check => check.name))], typed).map(row => ({ ...row, kind }));
  });
}

class UnsupportedLookupFields extends Error {}

export async function readGitHubRequiredChecks(input: CheckReadInput): Promise<CheckReadResult> {
  try {
    return await readPages(input, input.jobLookup === true);
  } catch (error) {
    if (!(error instanceof UnsupportedLookupFields)) throw error;
    // Restart the observation, not just the failed page, under the same caller deadline.
    return readPages(input, false);
  }
}

async function readPages(input: CheckReadInput, jobLookup: boolean): Promise<CheckReadResult> {
  const filter = input.checkNames && new Set(input.checkNames);
  const expected = input.draftCheckNames && new Set(input.draftCheckNames);
  const selectedName = (name: string) => (!filter || filter.has(name)) && (!expected || expected.has(name));
  const included = (check: ActionsRollupCheck) => (input.allChecks || check.required) && selectedName(check.name);
  const isPending = (check: ActionsRollupCheck) => check.value === 'PENDING' || check.value === 'EXPECTED';
  const repairPending = (checks: readonly ActionsRollupCheck[]) => {
    const reported = new Set(checks.map(check => check.name));
    return checks.some(check => included(check) && isPending(check)) ||
      input.draftCheckNames?.some(name => selectedName(name) && !reported.has(name)) === true;
  };
  const draft = input.draftCheckNames !== undefined;
  const document = jobLookup ? jobLookupQuery : query;
  const checksQuery = draft ? document.replace(', $number: Int!', '').replaceAll(' isRequired(pullRequestNumber: $number)', '') : document;
  const history: ActionsRollupCheck[] = [];
  const effective = new Map<string, ActionsRollupCheck>();
  const seen = new Set<string>();
  const uncertainScopes = new Map<string, string>();
  const cursors = new Set<string>();
  let after: string | undefined;
  let count: number | undefined;
  for (let page = 0; page < maxPages; page++) {
    const output: unknown = JSON.parse(await input.read([
      'api', 'graphql', '-f', `query=${checksQuery}`,
      '-f', `owner=${input.owner}`, '-f', `name=${input.name}`,
      '-f', `oid=${input.oid}`, ...(!draft ? ['-F', `number=${input.number}`] : []),
      ...(after !== undefined ? ['-f', `after=${after}`] : [])
    ], jobLookup));
    const response = object(output);
    if (jobLookup && lookupFieldsRejected(response['errors'])) throw new UnsupportedLookupFields();
    if (response['errors'] !== undefined) throw new Error('ci_response_partial');
    const commit = object(object(object(response['data'])['repository'])['object']);
    if (commit['oid'] !== input.oid) throw new Error('ci_head_changed');
    if (commit['statusCheckRollup'] === null && page === 0) return { failures: [], requiredPending: false,
      ...(input.allChecks ? { repairPending: repairPending([]), rerun: { selected: [], history: [] } } : {}),
      ...(input.draftCheckNames ? { draftChecks: draftChecks(input.draftCheckNames, []) } : {}),
      ...(input.recoveryCheckNames ? { recoveryChecks: [] } : {}) };
    const contexts = object(object(commit['statusCheckRollup'])['contexts']);
    const total = contexts['totalCount'];
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0 || total > maxPages * 100 ||
        (count !== undefined && count !== total)) throw new Error('ci_response_partial');
    count = total;
    const nodes = contexts['nodes'];
    if (!Array.isArray(nodes) || nodes.length > 100) throw new Error('ci_response_partial');
    for (const raw of nodes) {
      const check = parseCheck(raw, jobLookup, draft);
      if (seen.has(check.id)) throw new Error('ci_page_changed');
      seen.add(check.id);
      if (included(check)) history.push(check);
      if (check.incompleteGrouping !== undefined && (included(check) || input.draftCheckNames?.includes(check.name) || input.recoveryCheckNames?.includes(check.name))) {
        const known = uncertainScopes.get(check.incompleteGrouping);
        if (known !== undefined && known !== check.key) throw new Error('ci_rerun_ambiguous');
        uncertainScopes.set(check.incompleteGrouping, check.key);
      }
      const current = effective.get(check.key);
      if (current !== undefined && (current.required !== check.required ||
          (current.time === check.time && current.value !== check.value))) throw new Error('ci_rerun_ambiguous');
      if (current === undefined || current.time < check.time) effective.set(check.key, check);
    }
    const info = object(contexts['pageInfo']);
    if (info['hasNextPage'] === false) {
      if (seen.size !== count) throw new Error('ci_response_partial');
      const failures = [...effective.values()].filter(included).flatMap(check => {
        const evidence = actionsFailure(check, input.allChecks === true);
        return evidence ? [evidence] : [];
      });
      const selected = failures.sort((a, b) => a.id.localeCompare(b.id)).slice(0, maxEvidence);
      const selectedIds = new Set(selected.map(check => check.id));
      const lookups = new Map([...effective.values()].flatMap(check =>
        check.lookup && selectedIds.has(check.id) ? [[check.id, check.lookup] as const] : []));
      return {
        failures: selected,
        ...(input.allChecks ? { rerun: { selected: [...effective.values()].filter(included), history } } : {}),
        ...(input.draftCheckNames ? { draftChecks: draftChecks(input.draftCheckNames, [...effective.values()]) } : {}),
        ...(lookups.size > 0 ? { lookups } : {}),
        ...(input.recoveryCheckNames ? { recoveryChecks: recoveryChecks(input.recoveryCheckNames, [...effective.values()]) } : {}),
        ...(input.allChecks ? { repairPending: repairPending([...effective.values()]) } : {}),
        requiredPending: [...effective.values()].some(check => check.required && isPending(check))
      };
    }
    if (info['hasNextPage'] !== true || nodes.length === 0 || seen.size >= count) throw new Error('ci_response_partial');
    after = boundedString(info['endCursor']);
    if (cursors.has(after)) throw new Error('ci_response_partial');
    cursors.add(after);
  }
  throw new Error('ci_response_partial');
}


export function actionsFailure(check: ActionsRollupCheck, allChecks = true): RequiredCheckEvidence | undefined {
  const conclusion = check.value.toLowerCase();
  const metadata = { id: check.id, name: safeName(check.name) };
  if (check.kind === 'check_run' && (conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'action_required' ||
      (allChecks && conclusion === 'startup_failure'))) return { ...metadata, kind: 'check_run', conclusion };
  if (check.kind === 'legacy_status' && (conclusion === 'failure' || conclusion === 'error')) {
    return { ...metadata, kind: 'legacy_status', conclusion };
  }
  return undefined;
}
