import { describe, expect, it, vi } from 'vitest';
import { deriveUsageTotals, sessionUsageSchema, type UsageGroup } from '@autocatalyst/api-contract';
import { compactUsageGroups } from '@autocatalyst/execution';

import { normalBuildInputDecision, ReviewedLiveConversations } from './reviewed-live-conversations.js';

const yes = async () => true;
const scope = (key = 'build/implementer') => ({
  key, run: 'run', generation: 'workspace', compatibility: 'profile', verifyLaunch: yes, verifyWorkspace: yes
});
const normal = { ...scope(), normalBuild: { forceFresh: false } };
const exact = (size: number): UsageGroup => ({
  model: { provider: 'openai', model: 'fixture' }, requestInputTokens: size,
  tokens: { freshInput: 1, cacheRead: size - 1, cacheWrite: 'not_applicable', output: 2 }
});
const range = (min: number, max: number): UsageGroup => ({
  ...exact(min + max), requestInputTokens: null, requestInputRange: { min, max }
});
const usage = (...groups: UsageGroup[]) => sessionUsageSchema.parse({
  coverage: 'partial', groups, totals: deriveUsageTotals(groups, 'partial')
});

describe('reviewed live conversations', () => {
  it('uses the largest proven request size with a known billing identity, not total input', () => {
    expect(normalBuildInputDecision(usage(exact(149_999)))).toEqual({ rotate: false, evidence: 'exact' });
    expect(normalBuildInputDecision(usage(exact(150_000)))).toEqual({ rotate: true, evidence: 'exact' });
    expect(normalBuildInputDecision(usage(exact(200_000), exact(12)))).toEqual({ rotate: true, evidence: 'exact' });
    expect(normalBuildInputDecision(usage(range(150_000, 160_000)))).toEqual({ rotate: true, evidence: 'lower_bound' });
    expect(normalBuildInputDecision(usage(exact(150_000), range(165_000, 175_000)))).toEqual({ rotate: true, evidence: 'lower_bound' });
    expect(normalBuildInputDecision(usage(range(130_000, 149_999)))).toEqual({ rotate: false, evidence: 'lower_bound' });
    expect(normalBuildInputDecision(usage(range(149_999, 180_000)))).toEqual({ rotate: false, evidence: 'approximate_only' });
    expect(normalBuildInputDecision(usage({ ...exact(800_000), requestInputTokens: null,
      requestSizeHint: { inputTokens: 800_000, method: 'largest_sample' } }))).toEqual({ rotate: false, evidence: 'approximate_only' });
    expect(normalBuildInputDecision(usage({ ...exact(800_000), requestInputTokens: null, contextWindowTokens: 1_000_000 },
      { ...exact(800_000), model: null }))).toEqual({ rotate: false, evidence: 'unknown' });
    expect(normalBuildInputDecision()).toEqual({ rotate: false, evidence: 'unknown' });
  });

  it('retires an oversized turn only at compatible normal admission and reuses the replacement', () => {
    const pool = new ReviewedLiveConversations(2);
    const used = { close: vi.fn() };
    const first = pool.open(normal);
    first.turn!.ready(used);
    expect(pool.canCommitFresh(normal.key)).toBe(false);
    const groups = compactUsageGroups([exact(150_000), exact(180_000),
      ...Array.from({ length: 255 }, (_, index) => exact(1 + index))]);
    expect(groups[0]).toMatchObject({ requestInputTokens: null, requestInputRange: { min: 150_000, max: 180_000 } });
    first.finish!(true, undefined, usage(...groups));
    expect(pool.canCommitFresh(normal.key)).toBe(true);
    expect(pool.canCommitFresh('other tenant')).toBe(true);
    expect(used.close).not.toHaveBeenCalled();
    const next = pool.open(normal);
    expect(next).toMatchObject({ reason: 'input_budget', inputEvidence: 'lower_bound' });
    expect(next.id).not.toBe(first.id);
    expect(next.turn?.resource).toBeUndefined();
    expect(used.close).toHaveBeenCalledOnce();
    const late = { close: vi.fn() };
    first.turn!.ready(late);
    expect(late.close).toHaveBeenCalledOnce();
    expect(first.finish!(true, undefined, usage(exact(200_000)))).toBeUndefined();

    const replacement = { close: vi.fn() };
    next.turn!.ready(replacement);
    next.finish!(true, undefined, usage(exact(149_999)));
    expect(pool.canCommitFresh(normal.key)).toBe(false);
    const resumed = pool.open(normal);
    expect(resumed).toMatchObject({ reason: 'compatible', inputEvidence: 'exact' });
    expect(resumed.turn?.resource).toBe(replacement);
    resumed.turn!.ready(replacement);
    resumed.finish!(false, undefined, usage(exact(200_000)));
    expect(pool.open(normal)).toMatchObject({ reason: 'no_prior' });
    pool.close();
  });

  it('enforces a committed fresh choice if a resource appears later without overriding active fencing', () => {
    const pool = new ReviewedLiveConversations();
    const promised = { ...normal, normalBuild: { forceFresh: true } };
    expect(pool.canCommitFresh(normal.key)).toBe(true);
    const intervening = pool.open(normal);
    expect(pool.open(promised)).toEqual({ reason: 'active' });
    const resource = { close: vi.fn() };
    intervening.turn!.ready(resource);
    intervening.finish!(true);
    const fresh = pool.open(promised);
    expect(fresh.reason).toBe('guidance_fresh');
    expect(fresh.turn?.resource).toBeUndefined();
    expect(resource.close).toHaveBeenCalledOnce();
    pool.close();
  });

  it('leases one turn at a time and discards an unaccepted turn', () => {
    const pool = new ReviewedLiveConversations();
    const resource = { close: vi.fn() };
    const first = pool.open(scope());
    expect(pool.open(scope())).toEqual({ reason: 'active' });
    first.turn!.ready(resource);
    first.finish!(true);

    const second = pool.open(scope());
    expect(second.turn?.resource).toBe(resource);
    expect(second.id).toBe(first.id);
    second.finish!(false);
    expect(resource.close).toHaveBeenCalledOnce();
    expect(pool.open(scope()).turn?.resource).toBeUndefined();
    pool.close();
  });

  it('promotes an author lease only on acceptance and does not reuse across paths, roles or routes', () => {
    const pool = new ReviewedLiveConversations();
    const path = 'context-human/specs/feature-spec.md';
    const candidate = { close: vi.fn() };
    const rejected = pool.open(scope('spec/implementer'));
    rejected.turn!.ready(candidate);
    rejected.finish!(false);
    expect(candidate.close).toHaveBeenCalledOnce();

    const accepted = pool.open(scope('spec/implementer'));
    accepted.turn!.ready(candidate);
    accepted.finish!(true, path);
    const reviewer = pool.open({ ...scope('spec/reviewer'), specPath: path });
    expect(reviewer.turn?.resource).toBeUndefined();
    const resumed = pool.open({ ...scope('spec/implementer'), specPath: path });
    expect(resumed.turn?.resource).toBe(candidate);
    resumed.turn!.ready(candidate);
    resumed.finish!(true, path);
    const changed = pool.open({ ...scope('spec/implementer'), specPath: path + '-different' });
    expect(changed.reason).toBe('scope_changed');
    expect(changed.turn?.resource).toBeUndefined();
    pool.close();
  });

  it('adopts each build role after an overnight pause, then requires the exact PR', async () => {
    vi.useFakeTimers();
    const pool = new ReviewedLiveConversations();
    try {
      const roles = [scope(), scope('build/reviewer')];
      const resources = roles.map((role, index) => {
        const resource = { close: vi.fn() };
        const first = pool.open(index === 0 ? normal : role);
        first.turn!.ready(resource);
        first.finish!(true, undefined, usage(exact(150_000)));
        return resource;
      });
      await vi.advanceTimersByTimeAsync(14 * 60 * 60 * 1000);
      for (const [index, role] of roles.entries()) {
        for (const reason of ['repair_adopted', 'compatible']) {
          const repair = pool.open({ ...role, prIdentity: 'verified-pr' });
          expect(repair.reason).toBe(reason);
          expect(repair.inputEvidence).toBeUndefined();
          expect(repair.turn?.resource).toBe(resources[index]);
          repair.turn!.ready(resources[index]!);
          repair.finish!(true);
        }
        const changed = pool.open({ ...role, prIdentity: 'different-pr' });
        expect(changed.reason).toBe('pr_changed');
        expect(changed.turn?.resource).toBeUndefined();
        expect(resources[index]!.close).toHaveBeenCalledOnce();
      }
    } finally {
      pool.close();
      vi.useRealTimers();
    }
  });

  it('evicts idle entries under pressure, not active leases', () => {
    const pool = new ReviewedLiveConversations(1);
    const idle = { close: vi.fn() };
    const first = pool.open(scope());
    first.turn!.ready(idle);
    expect(pool.open(scope('another'))).toEqual({ reason: 'capacity' });
    first.finish!(true);
    const next = pool.open(scope('another'));
    expect(idle.close).toHaveBeenCalledOnce();
    next.finish!(false);
    expect(pool.open(scope()).reason).toBe('evicted');
    pool.close();
  });

  it.each(['run_terminal', 'workspace_changed'] as const)('fences a late completion after %s', async reason => {
    const pool = new ReviewedLiveConversations();
    const active = pool.open(scope());
    pool.retireRun('run', reason);
    expect(await active.turn?.verifyLaunch()).toBe(false);
    expect(() => active.turn?.submitting?.()).toThrow('before the prompt was accepted');
    const late = { close: vi.fn() };
    active.turn!.ready(late);
    active.finish!(true);
    expect(late.close).toHaveBeenCalledOnce();
    const next = pool.open({ ...scope(), generation: 'new' });
    expect(next.reason).toBe(reason);
    expect(next.turn?.resource).toBeUndefined();
    pool.close();
    expect(pool.open(scope())).toEqual({ reason: 'shutdown' });
    const restarted = new ReviewedLiveConversations();
    expect(restarted.open(scope()).reason).toBe('no_prior');
    restarted.close();
  });

  it('retires an idle workspace that disappears, and reports expiry separately', async () => {
    vi.useFakeTimers();
    const pool = new ReviewedLiveConversations();
    try {
      for (const lost of [true, false]) {
        const resource = { close: vi.fn() };
        const first = pool.open({ ...scope(), verifyWorkspace: async () => !lost });
        first.turn!.ready(resource);
        first.finish!(true);
        await vi.advanceTimersByTimeAsync((lost ? 1 : 48) * 60 * 60 * 1000);
        expect(resource.close).toHaveBeenCalledOnce();
        const fresh = pool.open(scope());
        expect(fresh.reason).toBe(lost ? 'workspace_changed' : 'expired');
        fresh.finish!(false);
      }
    } finally {
      pool.close();
      vi.useRealTimers();
    }
  });
});
