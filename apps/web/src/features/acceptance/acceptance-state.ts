import {
  TEST_RESULT_NOTE_MAX_LENGTH, type FeedbackResponse, type Run, type RunStep,
  type SaveTestingGuideResultsRequest, type TestingGuide, type TestingGuideResults
} from '@autocatalyst/api-contract';
import { ControlPlaneClientError, type ControlPlaneClient } from '@autocatalyst/sdk';

import { canDecideGate } from '../../runs/gate-decision.js';
import type { RunActionResult } from '../../runs/use-run-detail.js';

export const IMPLEMENTATION_REVIEW = 'implementation.human_review';
export const ACCEPTANCE_NOTE_SAVE_DELAY_MS = 800;
export const GENERAL_FEEDBACK_TITLE_MAX_LENGTH = 120;
export type ReviewAction = 'approve' | 'request_changes';
export type ItemEdit = SaveTestingGuideResultsRequest['items'][number];
export type Mark = ItemEdit['outcome'];

export interface ImplementationDecision {
  readonly failed: number;
  readonly open: number;
  readonly untried: number;
}

export function implementationAction(counts: ImplementationDecision): ReviewAction {
  return counts.failed + counts.open === 0 ? 'approve' : 'request_changes';
}

export function approvalBlockedReason({ failed, open }: ImplementationDecision): string | undefined {
  if (failed > 0) {
    return `Approve is not available while ${failed === 1 ? '1 item is' : `${failed} items are`} failed. Change their marks or request changes.`;
  }
  return open > 0 ? 'Approve is not available while implementation feedback is open. Request changes.' : undefined;
}

export function feedbackTitle(body: string): string {
  return Array.from((body.split(/\r?\n/u, 1)[0] ?? '').trim()).slice(0, GENERAL_FEEDBACK_TITLE_MAX_LENGTH).join('');
}

export function errorCode(error: unknown): string | undefined {
  if (!(error instanceof ControlPlaneClientError)) return undefined;
  const { code, details } = error.response.error;
  return details && typeof details === 'object' && 'code' in details && typeof details.code === 'string'
    ? details.code : code;
}

function hasStatus(error: unknown, status: number): boolean {
  return error instanceof ControlPlaneClientError && error.status === status;
}

function readMessage(error: unknown, fallback: string): string {
  return error instanceof ControlPlaneClientError ? error.response.error.message : fallback;
}

function missingAsNull<T>(promise: Promise<T>): Promise<T | null> {
  return promise.catch((error: unknown) => {
    if (hasStatus(error, 404)) return null;
    throw error;
  });
}

export interface AcceptanceRow {
  readonly value: ItemEdit;
  readonly saving: boolean;
  readonly error?: string | undefined;
}

export interface AcceptanceSnapshot {
  readonly guide?: TestingGuide | null | undefined;
  readonly missing?: 'pending' | 'unavailable' | undefined;
  readonly loading: boolean;
  readonly readError?: string | undefined;
  readonly writeMessage?: string | undefined;
  readonly rows: ReadonlyMap<string, AcceptanceRow>;
  readonly selectedId: string | undefined;
  readonly index: number;
  readonly passed: number;
  readonly untried: number;
  readonly failed: number;
  readonly atGate: boolean;
  readonly scope: number;
  readonly editable: boolean;
  readonly decision?: ImplementationDecision | undefined;
  readonly replying: boolean;
  readonly feedback: readonly FeedbackResponse[];
  readonly draft: string;
  readonly feedbackError?: string | undefined;
  readonly posting: boolean;
}

type ItemChanges = Partial<Pick<ItemEdit, 'outcome' | 'note'>>;

interface Pending {
  readonly id: string;
  readonly changes: ItemChanges;
  ready: boolean;
}

function settled<T>(promise: Promise<T>): Promise<{ value: T } | { error: unknown }> {
  return promise.then(value => ({ value }), (error: unknown) => ({ error }));
}

const same = (a: ItemEdit, b: ItemEdit): boolean => a.outcome === b.outcome && a.note === b.note;

/** One owner per authenticated selection. The detail refresh owns every read batch. */
export class AcceptanceController {
  private guide: TestingGuide | null | undefined;
  private missing: AcceptanceSnapshot['missing'];
  private pass: TestingGuideResults | null = null;
  private loading = true;
  private readError: string | undefined;
  private writeMessage: string | undefined;
  private atGate: boolean;
  private occurrence: string | undefined;
  private scope = 0;
  private generation = 0;
  private savedVersion = 0;
  private feedbackVersion = 0;
  private disposed = false;
  private replying = false;
  private advancing = false;
  private sendingReply = false;
  private selectedId: string | undefined;
  private readonly pending = new Map<string, Pending>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly rejected = new Map<string, { changes: ItemChanges; error: string }>();
  private saving: { edit: Pending; done: Promise<boolean> } | undefined;
  private feedback: readonly FeedbackResponse[] = [];
  private draft = '';
  private draftVersion = 0;
  private feedbackError: string | undefined;
  private posting: Promise<boolean> | undefined;

  constructor(
    private readonly client: Pick<ControlPlaneClient, 'getRunTestingGuide' | 'getTestingGuideResults' |
      'saveTestingGuideResults' | 'createRunFeedback'>,
    private readonly id: string,
    run: Run | undefined,
    private readonly changed: (snapshot: AcceptanceSnapshot) => void,
    readonly retry: () => void,
    private readonly unauthorized: () => void
  ) {
    this.atGate = run !== undefined && canDecideGate(run, IMPLEMENTATION_REVIEW);
  }

  snapshot(): AcceptanceSnapshot {
    const items = this.guide?.items ?? [];
    const rows = new Map<string, AcceptanceRow>();
    let passed = 0;
    let failed = 0;
    for (const { id } of items) {
      const value = this.displayed(id);
      if (value.outcome === 'passed') passed++;
      if (value.outcome === 'failed') failed++;
      rows.set(id, { value, saving: this.pending.has(id) || this.saving?.edit.id === id, error: this.rejected.get(id)?.error });
    }
    const untried = items.length - passed - failed;
    const editable = this.atGate && this.ready() && !this.replying && this.guide != null;
    return {
      guide: this.guide, missing: this.missing, loading: this.loading, readError: this.readError,
      writeMessage: this.writeMessage, rows, selectedId: this.selectedId,
      index: items.findIndex(item => item.id === this.selectedId),
      passed, failed, untried, atGate: this.atGate && !this.advancing, scope: this.scope, editable,
      decision: this.decision(failed, untried),
      replying: this.replying, feedback: this.feedback, draft: this.draft,
      posting: this.posting !== undefined, feedbackError: this.feedbackError
    };
  }

  private decision(failed: number, untried: number): ImplementationDecision | undefined {
    return this.atGate && this.ready() ? {
      failed, untried, open: this.feedback.filter(item => !item.prReviewStepId && item.status === 'open').length
    } : undefined;
  }

  private publish(): void {
    if (!this.disposed) this.changed(this.snapshot());
  }

  private ready(): boolean {
    return !this.disposed && !this.advancing && !this.loading && this.readError === undefined && this.guide !== undefined;
  }

  private resetEdits(preserveDraft = false): void {
    this.scope++;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pending.clear();
    this.rejected.clear();
    this.saving = undefined;
    this.posting = undefined;
    this.replying = false;
    this.sendingReply = false;
    if (!preserveDraft) this.draft = '';
    this.feedbackError = undefined;
    this.writeMessage = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.resetEdits();
  }

  observeRun(run: Run): boolean {
    const next = canDecideGate(run, IMPLEMENTATION_REVIEW);
    if (this.atGate !== next) {
      this.atGate = next;
      this.advancing = false;
      this.loading = true;
      this.resetEdits();
      this.occurrence = undefined;
      this.publish();
      return true;
    }
    return false;
  }

  invalidate(): number {
    this.loading = true;
    this.publish();
    return ++this.generation;
  }

  async read(
    generation: number,
    runRead: Promise<Run | undefined>,
    stepsRead: Promise<readonly RunStep[]>,
    feedbackRead: Promise<readonly FeedbackResponse[]>
  ): Promise<void> {
    const current = (): boolean => !this.disposed && generation === this.generation;
    const confirmedFeedbackVersion = this.feedbackVersion;
    const feedbackResult = settled(feedbackRead);
    const historyResult = settled(stepsRead);
    const pair = async (): Promise<[TestingGuide | null, TestingGuideResults | null, string?]> => {
      const [guide, pass] = await Promise.all([
        settled(missingAsNull(this.client.getRunTestingGuide(this.id))),
        settled(this.client.getTestingGuideResults(this.id))
      ]);
      if ('error' in guide) throw guide.error;
      if ('error' in pass) {
        if (!hasStatus(pass.error, 404)) throw pass.error;
        return [guide.value, null, readMessage(pass.error, 'The current pass could not be read.')];
      }
      return [guide.value, pass.value];
    };
    try {
      const run = await runRead;
      if (!current()) return;
      if (!run) {
        this.readError = 'The run could not be read.';
        return;
      }
      const atGate = canDecideGate(run, IMPLEMENTATION_REVIEW);
      const liveHistory = atGate ? await historyResult : undefined;
      if (!current()) return;
      const activeStep = liveHistory && 'value' in liveHistory ? liveHistory.value.reduce<RunStep | undefined>((latest, step) =>
        step.step === IMPLEMENTATION_REVIEW && step.endedAt === null &&
          (!latest || step.occurrence.index > latest.occurrence.index) ? step : latest, undefined) : undefined;
      const occurrence = atGate ? activeStep?.id ?? run.updatedAt : undefined;
      // Establish the live occurrence before reading its pass. A late PUT from a
      // former occurrence cannot update the new one, even with the same revision.
      if (this.occurrence !== undefined && this.occurrence !== occurrence) {
        this.resetEdits();
        this.advancing = false;
        this.occurrence = undefined;
      }
      const savedVersion = this.savedVersion;
      const mismatch = (guide: TestingGuide | null, pass: TestingGuideResults | null): boolean =>
        atGate && guide !== null && (pass?.state !== 'working' || pass.guideRevision !== guide.revision);
      let [guide, pass, missingPass] = await pair();
      if (!current()) return;
      if (mismatch(guide, pass)) {
        [guide, pass, missingPass] = await pair();
        if (!current()) return;
        if (mismatch(guide, pass)) {
          this.readError = missingPass ?? 'The testing guide and current results do not match. Retry to load the current pass.';
          return;
        }
      }
      const classifyUsingHistory = guide === null && !run.terminal && run.status === 'in_progress' &&
        run.currentStep !== IMPLEMENTATION_REVIEW;
      const absenceHistory = classifyUsingHistory ? await historyResult : undefined;
      if (absenceHistory && 'error' in absenceHistory) throw absenceHistory.error;
      const feedback = await feedbackResult;
      if (!current()) return;
      if ('error' in feedback) throw feedback.error;
      const samePass = atGate && this.atGate && occurrence === this.occurrence &&
        guide?.revision === this.guide?.revision && guide?.id === this.guide?.id;
      if (!samePass && (this.atGate || atGate)) {
        const notice = this.writeMessage;
        this.resetEdits(this.occurrence === occurrence);
        this.writeMessage = notice;
      }
      this.atGate = atGate;
      this.occurrence = occurrence;
      this.guide = guide;
      this.missing = guide === null ? absenceHistory &&
        !absenceHistory.value.some(step => step.step === IMPLEMENTATION_REVIEW) ? 'pending' : 'unavailable' : undefined;
      if (!samePass || savedVersion === this.savedVersion) {
        this.pass = atGate ? pass : pass?.state === 'final' ? pass : null;
      }
      if (!samePass || confirmedFeedbackVersion === this.feedbackVersion) {
        this.feedback = feedback.value.filter(item => item.target === 'implementation');
      }
      if (!guide?.items.some(item => item.id === this.selectedId)) this.selectedId = guide?.items[0]?.id;
      this.readError = undefined;
    } catch (error: unknown) {
      if (!current()) return;
      if (hasStatus(error, 401)) this.unauthorized();
      this.readError = readMessage(error, 'Acceptance data could not be read.');
    } finally {
      if (current()) {
        this.loading = false;
        this.publish();
        void this.pump();
      }
    }
  }

  select = (id: string): void => {
    if (this.selectedId !== id && this.guide?.items.some(item => item.id === id)) {
      this.selectedId = id;
      this.publish();
    }
  };

  private confirmed(id: string): ItemEdit {
    const row = this.pass?.items.find(item => item.id === id);
    return { id, outcome: row?.outcome ?? null, note: row?.note ?? null };
  }

  private displayed(id: string): ItemEdit {
    return { ...this.confirmed(id), ...this.pending.get(id)?.changes };
  }

  private canEdit(): boolean {
    return this.atGate && this.ready() && !this.replying && this.guide != null;
  }

  mark = (id: string, outcome: Mark): void => {
    if (this.canEdit()) this.edit(id, { outcome }, true);
  };

  note = (id: string, note: string): void => {
    if (this.canEdit() && note.length <= TEST_RESULT_NOTE_MAX_LENGTH) this.edit(id, { note: note || null }, false);
  };

  private edit(id: string, patch: ItemChanges, immediate: boolean): void {
    if (!this.guide?.items.some(item => item.id === id)) return;
    const previous = this.pending.get(id);
    const active = this.saving?.edit;
    const confirmed = this.confirmed(id);
    const changes = { ...previous?.changes, ...patch };
    this.cancelTimer(id);
    this.writeMessage = undefined;
    this.rejected.delete(id);
    if (active?.id !== id && same({ ...confirmed, ...changes }, confirmed)) {
      this.pending.delete(id);
    } else if (previous !== active || !same({ ...confirmed, ...changes }, this.displayed(id))) {
      const ready = immediate || (previous !== active && previous?.ready === true);
      this.pending.set(id, { id, changes, ready });
      if (!ready) this.timers.set(id, setTimeout(() => this.flush(id), ACCEPTANCE_NOTE_SAVE_DELAY_MS));
    }
    this.publish();
    void this.pump();
  }

  private cancelTimer(id: string): void {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }

  flush = (id: string): void => {
    this.cancelTimer(id);
    const edit = this.pending.get(id);
    if (edit) edit.ready = true;
    void this.pump();
  };

  retryItem = (id: string): void => {
    const rejected = this.rejected.get(id);
    if (rejected && this.canEdit()) this.edit(id, rejected.changes, true);
  };

  private pump(): Promise<boolean> | undefined {
    if (this.saving) return this.saving.done;
    if (!this.atGate || !this.ready() || this.sendingReply || !this.guide) return undefined;
    let edit: Pending | undefined;
    for (const queued of this.pending.values()) {
      if (!queued.ready) continue;
      const confirmed = this.confirmed(queued.id);
      if (!same({ ...confirmed, ...queued.changes }, confirmed)) {
        edit = queued;
        break;
      }
      this.pending.delete(queued.id);
      this.publish();
    }
    if (!edit) return undefined;
    const { id, changes } = edit;
    const scope = this.scope;
    const revision = this.guide.revision;
    const done = Promise.resolve().then(async () => {
      if (this.disposed || scope !== this.scope || !this.ready()) return false;
      try {
        const value = { ...this.confirmed(id), ...changes };
        const pass = await this.client.saveTestingGuideResults(this.id, { guideRevision: revision, items: [value] });
        if (this.disposed || scope !== this.scope) return false;
        this.pass = pass;
        this.savedVersion++;
        const latest = this.pending.get(id);
        if (latest === edit || (latest && same(this.displayed(id), this.confirmed(id)))) {
          this.cancelTimer(id);
          this.pending.delete(id);
        }
        return true;
      } catch (error: unknown) {
        if (this.disposed || scope !== this.scope) return false;
        if (hasStatus(error, 401)) this.unauthorized();
        if (hasStatus(error, 409)) {
          this.resetEdits(true);
          this.writeMessage = errorCode(error) === 'stale_guide_revision'
            ? 'The testing guide was updated. Review the latest checks.' : readMessage(error, 'The review changed.');
          this.retry();
        } else {
          const message = readMessage(error, 'The result could not be saved.');
          if (this.pending.get(id) === edit || !this.pending.has(id)) {
            this.pending.delete(id);
            if (!hasStatus(error, 422)) this.rejected.set(id, { changes, error: message });
          }
          if (hasStatus(error, 422)) this.writeMessage = message;
        }
        return false;
      }
    }).finally(() => {
      if (this.saving?.edit === edit) {
        this.saving = undefined;
        this.publish();
        void this.pump();
      }
    });
    this.saving = { edit, done };
    this.publish();
    return done;
  }

  changeDraft = (text: string): void => {
    this.draft = text;
    this.draftVersion++;
    this.feedbackError = undefined;
    this.publish();
  };

  addFeedback = (): void => {
    if (this.posting || this.replying || !this.atGate || !this.ready() || !this.draft.trim()) return;
    const body = this.draft;
    const title = feedbackTitle(body);
    if (!title) {
      this.feedbackError = 'Start the feedback on the first line.';
      this.publish();
      return;
    }
    const version = this.draftVersion;
    const scope = this.scope;
    this.feedbackError = undefined;
    this.posting = Promise.resolve().then(async () => {
      if (this.disposed || scope !== this.scope || !this.ready()) return false;
      try {
        const created = await this.client.createRunFeedback(this.id, { target: 'implementation', title, body });
        if (this.disposed || scope !== this.scope) return false;
        this.feedback = [...this.feedback.filter(item => item.id !== created.id), created];
        this.feedbackVersion++;
        if (version === this.draftVersion) this.draft = '';
        return true;
      } catch (error: unknown) {
        if (!this.disposed && scope === this.scope) {
          if (hasStatus(error, 401)) this.unauthorized();
          this.feedbackError = readMessage(error, 'Feedback could not be added.');
        }
        return false;
      }
    }).finally(() => {
      if (scope === this.scope) {
        this.posting = undefined;
        this.publish();
      }
    });
    this.publish();
  };

  async decide(action: ReviewAction, reply: (action: ReviewAction) => Promise<RunActionResult>): Promise<RunActionResult> {
    const counts = this.snapshot().decision;
    const changed: RunActionResult = { status: 'error', error: new Error('The review changed. Check the latest results before confirming.') };
    if (!counts || this.replying || implementationAction(counts) !== action) return changed;
    this.replying = true;
    this.publish();
    const scope = this.scope;
    const current = () => !this.disposed && scope === this.scope;
    try {
      for (const id of this.pending.keys()) this.flush(id);
      const feedback = this.posting;
      let save: Promise<boolean> | undefined;
      while ((save = this.pump()) !== undefined) {
        if (!await save || !current()) return { status: 'error', error: new Error('An item could not be saved. Review the result before confirming.') };
      }
      if (feedback && !await feedback) return { status: 'error', error: new Error('Feedback could not be added. Review it before confirming.') };
      const latest = this.snapshot().decision;
      if (!current() || !latest || implementationAction(latest) !== action) return changed;
      if (this.rejected.size > 0 || this.pending.size > 0) {
        return { status: 'error', error: new Error('An item could not be saved. Review the result before confirming.') };
      }
      this.sendingReply = true;
      const result = await reply(action);
      if (!current()) return result;
      if (result.status === 'ok') {
        this.resetEdits();
        this.advancing = true;
      } else {
        if (hasStatus(result.error, 401)) this.unauthorized();
        if (hasStatus(result.error, 409) || errorCode(result.error) === 'feedback_gate_blocked') this.retry();
      }
      return result;
    } finally {
      if (current() || this.advancing) {
        this.replying = false;
        this.sendingReply = false;
        this.publish();
      }
    }
  }
}
