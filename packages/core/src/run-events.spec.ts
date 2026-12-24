import { describe, expect, it } from 'vitest';

import {
  createRunStateTransitionEvent,
  InMemoryRetainedRunEventStore
} from './run-events.js';
import { runStateTransitionEventSchema } from '@autocatalyst/api-contract';

const owner = { id: 'user_1', kind: 'human' as const, tenantId: 'tenant_1', displayName: 'Ada' };
const timestamp = '2026-06-08T00:00:00.000Z';

const validRun = {
  id: 'run_1',
  topicId: 'topic_1',
  owner,
  tenant: 'tenant_1',
  workKind: 'feature',
  currentStep: 'intake',
  terminal: false,
  createdAt: timestamp,
  updatedAt: timestamp
};

const validRunStep = {
  id: 'step_1',
  runId: 'run_1',
  phase: 'intake',
  step: 'intake',
  role: 'none' as const,
  startedAt: timestamp,
  endedAt: null,
  durationMs: null,
  occurrence: { index: 0, attempt: 1 },
  checkpointResult: null
};

function makeEvent(id: string, directive: 'start' | 'advance' = 'advance', tenant = 'tenant_1', runId = 'run_1') {
  return createRunStateTransitionEvent({
    runId,
    directive,
    ...(directive === 'advance' ? { fromStep: 'intake' } : {}),
    toStep: 'spec.author',
    run: { ...validRun, id: runId, tenant },
    runStep: { ...validRunStep, runId },
    tenant,
    idGenerator: () => id,
    clock: () => timestamp
  });
}

describe('createRunStateTransitionEvent', () => {
  it('creates a start event without fromStep', () => {
    const event = createRunStateTransitionEvent({
      runId: 'run_1', directive: 'start', toStep: 'intake',
      run: validRun, runStep: validRunStep, tenant: 'tenant_1'
    });
    expect(event.type).toBe('run_state_transition');
    expect(event.transition.fromStep).toBeUndefined();
    expect(() => runStateTransitionEventSchema.parse(event)).not.toThrow();
  });

  it('keeps the private CI settle checkpoint out of client transition events', () => {
    const event = createRunStateTransitionEvent({
      runId: 'run_1', directive: 'advance', toStep: 'pr.human_review',
      run: { ...validRun, currentStep: 'pr.human_review' }, tenant: 'tenant_1',
      runStep: { ...validRunStep, step: 'pr.human_review', checkpointResult: {
        ciRepairSettle: { headSha: 'a'.repeat(40), waiting: true }, publishedCiGeneration: 42, confirmedHeadSha: 'a'.repeat(40)
      } }
    });
    expect(event.runStep.checkpointResult).toEqual({ confirmedHeadSha: 'a'.repeat(40) });
  });

  it('uses injected idGenerator and clock', () => {
    const event = createRunStateTransitionEvent({
      runId: 'run_1', directive: 'start', toStep: 'intake',
      run: validRun, runStep: validRunStep, tenant: 'tenant_1',
      idGenerator: () => 'evt_fixed', clock: () => '2026-01-01T00:00:00.000Z'
    });
    expect(event.id).toBe('evt_fixed');
    expect(event.createdAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('creates fail transition events with reason and embedded run failureReason', () => {
    const event = createRunStateTransitionEvent({
      runId: 'run_1',
      directive: 'fail',
      fromStep: 'spec.author',
      toStep: 'failed',
      reason: 'provider_auth_failed',
      run: { ...validRun, currentStep: 'failed', terminal: true, failureReason: 'provider_auth_failed' },
      runStep: { ...validRunStep, step: 'failed' },
      tenant: 'tenant_1',
      idGenerator: () => 'evt_fail',
      clock: () => timestamp
    });

    expect(event.transition.reason).toBe('provider_auth_failed');
    expect(event.run.failureReason).toBe('provider_auth_failed');
    expect(() => runStateTransitionEventSchema.parse(event)).not.toThrow();
  });

  it('omits reason for non-fail transition events even if a caller supplies one', () => {
    const event = createRunStateTransitionEvent({
      runId: 'run_1',
      directive: 'advance',
      fromStep: 'intake',
      toStep: 'spec.author',
      reason: 'provider_auth_failed',
      run: validRun,
      runStep: validRunStep,
      tenant: 'tenant_1',
      idGenerator: () => 'evt_advance',
      clock: () => timestamp
    });

    expect(event.transition.reason).toBeUndefined();
    expect(() => runStateTransitionEventSchema.parse(event)).not.toThrow();
  });
});

describe('InMemoryRetainedRunEventStore', () => {
  it('appends and fans-out events to live subscribers in order', async () => {
    const store = new InMemoryRetainedRunEventStore();
    const sub = store.subscribe({ runId: 'run_1', tenant: 'tenant_1' });
    const iter = sub.events[Symbol.asyncIterator]();
    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_1') });
    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_2') });
    const r1 = await iter.next();
    const r2 = await iter.next();
    expect(r1.value.id).toBe('evt_1');
    expect(r2.value.id).toBe('evt_2');
    sub.close();
  });

  it('isolates scopes with adversarial id pairs that share the same naive concatenation', async () => {
    // Without a separator, (tenant="tenant_1", runId="bc") concatenates to "tenant_1bc",
    // identical to (tenant="tenant_1b", runId="c"). The null-byte separator prevents the collision.
    const store = new InMemoryRetainedRunEventStore();
    const scopeA = { runId: 'bc', tenant: 'tenant_1' };
    const scopeB = { runId: 'c', tenant: 'tenant_1b' };
    const sub1 = store.subscribe(scopeA);
    const sub2 = store.subscribe(scopeB);
    const iter2 = sub2.events[Symbol.asyncIterator]();
    await store.append({
      scope: scopeA,
      event: makeEvent('evt_x', 'advance', 'tenant_1', 'bc')
    });
    // sub2 must not receive the event appended for scopeA
    sub2.close();
    expect((await iter2.next()).done).toBe(true);
    sub1.close();
  });

  it('isolates scopes by tenant and runId', async () => {
    const store = new InMemoryRetainedRunEventStore();
    const subA = store.subscribe({ runId: 'run_1', tenant: 'tenant_1' });
    const subB = store.subscribe({ runId: 'run_1', tenant: 'tenant_2' });
    const iterA = subA.events[Symbol.asyncIterator]();
    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_1', 'advance', 'tenant_1') });
    const r = await iterA.next();
    expect(r.value.id).toBe('evt_1');
    subB.close();
    const iterB = subB.events[Symbol.asyncIterator]();
    expect((await iterB.next()).done).toBe(true);
    subA.close();
  });

  it('replayAfter with no lastEventId returns empty ok', async () => {
    const store = new InMemoryRetainedRunEventStore();
    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_1') });
    const result = await store.replayAfter({ runId: 'run_1', tenant: 'tenant_1' });
    expect(result).toEqual({ status: 'ok', events: [] });
  });

  it('replayAfter returns events strictly after the cursor', async () => {
    const store = new InMemoryRetainedRunEventStore();
    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_1') });
    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_2') });
    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_3') });
    const result = await store.replayAfter({ runId: 'run_1', tenant: 'tenant_1', lastEventId: 'evt_1' });
    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
    expect(result.events.map((e) => e.id)).toEqual(['evt_2', 'evt_3']);
  });

  it('replayAfter returns unknown_event_id for an unknown cursor', async () => {
    const store = new InMemoryRetainedRunEventStore();
    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_1') });
    const result = await store.replayAfter({ runId: 'run_1', tenant: 'tenant_1', lastEventId: 'evt_unknown' });
    expect(result).toEqual({ status: 'unknown_event_id', lastEventId: 'evt_unknown' });
  });

  it('evicts oldest events when retention overflows and reports expired_event_id', async () => {
    const store = new InMemoryRetainedRunEventStore({ maxEventsPerScope: 2, maxExpiredIdsPerScope: 4 });
    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_1') });
    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_2') });
    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_3') });
    // evt_1 was evicted
    const expired = await store.replayAfter({ runId: 'run_1', tenant: 'tenant_1', lastEventId: 'evt_1' });
    expect(expired).toEqual({ status: 'expired_event_id', lastEventId: 'evt_1' });
    const ok = await store.replayAfter({ runId: 'run_1', tenant: 'tenant_1', lastEventId: 'evt_2' });
    expect(ok.status).toBe('ok');
  });

  it('rejects events whose runId does not match the scope', async () => {
    const store = new InMemoryRetainedRunEventStore();
    await expect(store.append({
      scope: { runId: 'run_1', tenant: 'tenant_1' },
      event: makeEvent('evt_1', 'advance', 'tenant_1', 'run_other')
    })).rejects.toThrow(/runId/);
  });

  it('replayAfter with replay retained and no cursor returns all retained events', async () => {
    const store = new InMemoryRetainedRunEventStore();
    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_1') });
    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_2') });
    const result = await store.replayAfter({
      runId: 'run_1',
      tenant: 'tenant_1',
      replay: 'retained'
    });
    expect(result.status).toBe('ok');
    expect((result as { events: unknown[] }).events).toHaveLength(2);
  });

  it('lastEventId takes precedence over replay retained', async () => {
    const store = new InMemoryRetainedRunEventStore();
    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_1') });
    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_2') });
    const result = await store.replayAfter({
      runId: 'run_1',
      tenant: 'tenant_1',
      lastEventId: 'evt_1',
      replay: 'retained'
    });
    expect(result.status).toBe('ok');
    expect((result as { events: unknown[] }).events).toHaveLength(1);
  });

  it('no-cursor replay without replay=retained still returns empty events (existing behavior)', async () => {
    const store = new InMemoryRetainedRunEventStore();
    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_1') });
    const result = await store.replayAfter({ runId: 'run_1', tenant: 'tenant_1' });
    expect(result.status).toBe('ok');
    expect((result as { events: unknown[] }).events).toHaveLength(0);
  });

  it('closes only the overflowing subscriber and leaves others healthy', async () => {
    const store = new InMemoryRetainedRunEventStore({ subscriberBufferSize: 2 });
    const sub1 = store.subscribe({ runId: 'run_1', tenant: 'tenant_1' });
    const sub2 = store.subscribe({ runId: 'run_1', tenant: 'tenant_1' });
    const iter2 = sub2.events[Symbol.asyncIterator]();

    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_1') });
    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_2') });
    // drain sub2 so its buffer is empty (sub1 still has 2 buffered)
    await iter2.next();
    await iter2.next();

    await store.append({ scope: { runId: 'run_1', tenant: 'tenant_1' }, event: makeEvent('evt_3') });
    // sub1 overflows on evt_3 — it should be closed; sub2 should receive evt_3
    const iter1 = sub1.events[Symbol.asyncIterator]();
    // drain its 2 buffered then expect done
    await iter1.next();
    await iter1.next();
    const r = await iter1.next();
    expect(r.done).toBe(true);

    const r3 = await iter2.next();
    expect(r3.value.id).toBe('evt_3');
    sub2.close();
  });
});
