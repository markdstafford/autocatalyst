---
created: 2026-11-28
last_updated: 2026-11-28
status: complete
issue: 165
specced_by: autocatalyst
---
# Acceptance tab

## What

Give the operator one place to test a run's implementation and decide whether it is ready to move on. The operator follows a testing guide, records a result and an optional note for each item, and gives feedback that does not belong to an item. A failed item prevents approval. An item the operator did not try does not.

## Why

The Acceptance tab currently gives every run the same empty state, and the implementation gate offers only approval in the web client. Operators need to know what to try, keep their place across browser sessions, and send actionable feedback without moving their notes between tools. The gate should explain what needs to change before the run can advance.

## Personas

- **Enzo (Engineer)** tests completed builds, records what happened, and decides the implementation gate.
- **Dani (Designer)** checks interaction and usability and gives feedback on issues that do not fit an individual check.

## Narratives

### Test, revise, and approve

Enzo opens Acceptance on a run waiting for implementation review. He copies a command from the instructions, runs it in the build environment, passes one item, and fails another with a note about what he saw. He reloads and finds his saved marks and notes.

Enzo adds general feedback. The decision now counts both the failed item and the open feedback, and the confirmation explains why he cannot approve. He requests changes. When the run returns with a revised guide, he sees the carried pass and note and can retry the revised checks before approving. He can still read the final results at the pull request gate.

### Read the guide in a larger view

Dani opens the guide full-screen to read the setup instructions and expected results together. She moves between items, records a result, and closes the view. The pane shows the same result, and focus returns to Expand. After the gate, she can still move between items and hear their saved results without editing them.

Before another run finishes building, Dani sees that its guide is not ready yet. When the run reaches review, the guide appears without a reload. If a finished run never produced a guide, the tab says so and points to the pull request when there is one.

## User stories

**Test, revise, and approve**

- Enzo can copy setup commands and read checks in guide order.
- Enzo can pass, fail, or clear a mark and add or clear a note independently.
- Enzo can resume testing in another browser after his changes save.
- Enzo can submit general feedback and see its status.
- Enzo can see why Approve is unavailable and request changes at the same gate.
- Enzo can see carried results at the next review and read final marks and notes after the gate.

**Read the guide in a larger view**

- Dani can tell whether the guide is pending or unavailable for this run.
- Dani can expand a loaded guide, check the tally, and move between items.
- Dani can use shortcuts without changing marks while typing a note.
- Dani can switch views without losing selection or edits.
- Dani can navigate to and read a saved result after the gate without being able to edit it.

## Goals

- Render the latest guide in order with a copy button for every fenced block. Distinguish the two no-guide cases from a failed read.
- Save marks immediately and changed notes on blur or after 800 ms of inactivity. Show acknowledged values on the next read, including after reload.
- Count one per failed item plus one per open implementation feedback record. Never offer Approve with a known failed item, and show the server's rejection if another browser makes a conflicting change.
- Exercise the review, revise, and approve loop in the production web client against fake mode without a model call.

## Non-goals

- Authoring the guide, changing carry rules, or building results or decision routes (#163 and #164).
- Anchoring, withdrawing, resolving, or reopening implementation feedback from this tab.
- Browsing earlier passes, capturing evidence, running commands from the browser, or running checks automatically.
- Adding bottom or full-page preview modes (#166), assigning decision or expand shortcuts for Acceptance, or changing Spec bindings.

## Design spec

### User flow

```mermaid
flowchart TD
    A[Select a run and open Acceptance] --> B{Guide read}
    B -->|404 before implementation review on a live run| C[No testing guide yet]
    B -->|404 after reaching review or finishing| D[No testing guide for this run]
    B -->|Other failure| E[Show message and retry]
    B -->|Guide loaded| F{Waiting at implementation review?}
    F -->|No| G[Read guide and latest final marks]
    F -->|Yes| H[Mark items, add notes, or add feedback]
    H --> I{Failed items or open implementation feedback?}
    I -->|Yes| J[Confirm Request changes]
    I -->|No| K[Confirm Approve]
    J --> L[Run revises; tab is read-only]
    L -->|Run returns to review| B
    K -->|Accepted| G
    K -->|Server rejects| M[Show error in confirmation and refresh counts]
    M --> H
```

### Guide and item controls

Show instructions first, then items in guide order, then general feedback. Render instructions with the Spec markdown renderer. Each fenced block uses the Acceptance copy-block style. Copy writes the block text without fences or the language label and shows **Copied** only on success. If clipboard access fails, keep the text selectable and report the failure next to Copy.

Each item shows its text, expected result if supplied, a labelled group of **Pass**, **Fail**, and **Not tried** buttons, and a labelled optional note field. Set `aria-pressed` on all three buttons; only the current choice is pressed. Use the design system's pressed styles. Not tried is the label for an unanswered item, including one with a note. Mark changes appear immediately and the row says **Saving** while its change is queued or in flight. After a failed save, show the saved values again and offer the recovery described below. Announce saving and errors without moving focus.

Use the shared tab empty-state component and central copy module. On a guide `404`, show **No testing guide yet** if the run is `in_progress` and has not reached `implementation.human_review`. Explain that the guide appears after the build and testing happens here when the run waits. Otherwise show **No testing guide for this run**, using #135's pull-request review line when a pull request exists. While either guide or pass read is pending, show loading; on refresh, retain the last good content for this run. Unexpected read errors show the control plane's message and Retry inline, not an empty state.

Outside the gate, keep result buttons and note fields visible and natively disabled. The result group itself remains a programmatic focus target so navigation can land on the item without making its controls interactive. Hide the feedback form and keep the feedback list read-only. A guide with no final pass shows all items Not tried and blank notes.

### General feedback and gate decision

Below the items, show one text area and **Add feedback** while waiting at the implementation gate. Support `Ctrl+Enter` and `Cmd+Enter` from the form. Disable submission when empty or already submitting. Clear the submitted text on success; keep it and show the returned message on failure. List unanchored implementation feedback with title, body, author, age, and the shared status chip. Include feedback generated by the server from failed items.

The pane bar shows one decision at `implementation.human_review`, regardless of tab, once the data needed for the decision is ready. The full-screen guide shows the same decision in its top row. Reuse the existing primary button and confirmation `Popover`. With zero failures and zero open implementation feedback, show **Approve**. Otherwise show **Request changes (N)**, where `N = failed items + open implementation feedback`. Addressed, resolved, and other non-open feedback do not contribute. The label updates in place when the count changes. Other gates are unchanged.

- **Approve:** If any items are Not tried, say how many and that approval does not require them. Keep the addressed-feedback line for the current operator's addressed implementation feedback; omit it if none apply or identity is unknown.
- **Request changes:** State the failed-item and open-feedback counts separately. If `F > 0`, say “Approve is not available while F items are failed. Change their marks or request changes.” Use “1 item is failed” for one failure. In Keyboard shortcuts, keep the implementation **Approve** entry visible but disabled, with the same reason visibly shown and associated with that entry for assistive technology. Use muted text for the label, normal readable text for the reason, and no key cap or interactive control.
- **Reply errors:** Show the returned message in the popover. Normally a change of action resets the popover. There is one implementation-gate exception: if a rejected reply's refresh changes the action while the rejection is visible, update the pane button but keep the existing popover open in an error-only state until dismissal, with its stale Confirm disabled. A subsequent opening uses the new action. If the same action remains available, keep its existing error handling. If the run leaves the gate or selection changes, close the obsolete popover. A successful reply closes the confirmation and hides the decision as the run leaves the gate.

### Navigation and full-screen view

On Acceptance with a loaded guide, show **P passed, F failed, U not tried** and previous/next controls in the footer's detail pane zone, using the comment count style. Show no Acceptance controls there on other tabs. Initially select the first item; clicking or focusing another item selects it. Keep the selection by ID on refresh if the item survives; otherwise select the first. Previous and next move without wrapping, scroll the destination into view, and focus its result group in the active view. Disable navigation at each end; an empty list has no selection and both controls are disabled.

In both the pane and full-screen view, use the result group's container as the navigation focus target, not one of its buttons. Give the container `role="group"`, `tabindex="-1"`, a visible focus indicator, and an accessible name that includes the item text and current result (for example, “Open the settings page — result: Pass”). The name follows the displayed mark, including Not tried. This lets previous/next focus a read-only row without adding a Tab stop or enabling any button or note field. The group itself has no mark action.

Register **Pass** (`1`), **Fail** (`2`), **Not tried** (`3`), **Previous item** (`Shift+K`), and **Next item** (`Shift+J`). Use registry-derived `Label (key)` tooltips. The five actions require visible Acceptance and a loaded guide; marks also require a selected editable item at the gate, and navigation requires an available destination. Suppress these keys in text entry, menus, and dialogs and when unintended modifiers are held. The full-screen dialog still offers item and navigation buttons directly.

On Acceptance, show the pane bar's **Expand** button once a guide loads. Acceptance opens full-screen **only by activating that button**, which has no shortcut hint. `x` remains bound to `expand-spec` and does nothing on Acceptance; no new expand binding or descriptor is added. Reuse the existing viewport-covering dialog with run title, position, tally, previous/next, decision where available, and Close in the top row and the guide in the centered reading column. Render one active guide view at a time and share its state. `Escape` closes a confirmation first, then the dialog; restore focus to Expand on close if it is still present. Use the [design system](../../context-agent/wiki/design-system.md#acceptance-tab) for the Acceptance tab, Gate decision, Detail pane, Empty states, and Focus and keyboard patterns. No new tokens or layout modes are needed.

## Tech spec

### Introduction and overview

This is a web client change under [ADR-031](../adrs/adr-031-web-client-architecture.md) and [ADR-032](../adrs/adr-032-web-client-stack.md). The control plane owns runs, guide revisions, test results, and feedback; see [run detail](../concepts/run-detail.md), [acceptance testing](../concepts/acceptance-testing.md), [feedback](../concepts/feedback.md), [human gates](../concepts/hitl.md), and [UX](../concepts/ux.md). A **revision** identifies guide content. A **pass** is the working, seeded, or final result for a review occurrence. Re-entering a gate can start a new pass even with the same revision.

#135 supplies the pane, tabs, step history, and stream; #137 supplies the safe renderer and feedback chip; #138 and #140 supply the decision control, wrappers, footer, and implementation-gate wiring. [#163](feature-testing-guide-after-build.md) supplies guide reads and scripted items; [#164](feature-record-per-item-test-results-and-general-feedback.md) supplies results, feedback creation, and gate decisions. Reuse #134's registry, #156's duplicate-key checks, and #128–#130's fake-mode wiring. The checkout has a keyless `spec-gate-decision` descriptor, not an implementation Approve action. Leave that Spec descriptor and all existing Spec keys unchanged.

### System design and architecture

```mermaid
flowchart LR
    Pane[Pane and full-screen guide] --> State[Acceptance controller in selected-run detail scope]
    Shell[Action registry, footer, and shortcuts overlay] --> State
    State --> SDK[Authenticated SDK]
    SDK --> CP[Control plane]
    CP --> DB[(Existing SQLite stores)]
    CP -->|Existing run stream| Detail[Selected-run detail refresh]
    Detail --> State
```

- Extend `use-run-detail.ts` or compose with its selected-run lifecycle. Share step history, stream invalidation, `getRun`/`replaceRun`, and authorization handling. Do not add a stream or polling. Keep one Acceptance controller above the pane, footer, overlay, and decision consumers. Load it on run selection even when another tab is open.
- Compose an Acceptance tab, item row, copy block, and general feedback form/list within the web feature boundary. Add a fenced-block rendering option to `features/spec/spec-render.tsx`. Wrap the existing highlighted text, preserve Spec's default renderer and source mapping, and copy from parsed block text rather than the DOM.
- Extend the implementation branch in `run-detail-pane.tsx` and `spec-gate-decision.tsx` using the existing `Popover` and `replyToGate` patterns. Reuse `run-detail-spec-overlay.tsx`'s full-screen `Dialog` layout and nested popover container pattern. Wire the tally and navigation through `run-detail-footer.tsx` and the existing detail pane zone. Resolve navigation's focus target by item ID within the active guide view, using the same result-group container in editable and read-only rows.

```mermaid
sequenceDiagram
    participant O as Operator
    participant W as Acceptance controller
    participant S as SDK and control plane
    O->>W: Mark Fail and add a note
    W->>S: Save one item with guide revision
    S-->>W: Return current pass snapshot
    W-->>O: Show saved result and Request changes count
    O->>W: Confirm Request changes
    W->>S: Reply request_changes
    S-->>W: Run advances to revise
    Note over S: Server creates failure feedback and finalizes pass
    S-->>W: Run transition stream
    W->>S: Read run, guide, pass, and feedback
    S-->>W: Final pass during revise; seeded pass at next gate
```

### Detailed design

#### Read and reconcile

1. On selection and each coalesced transition or recovery refresh, call `getRunTestingGuide` and `getTestingGuideResults` once per refresh batch and refresh feedback with `listRunFeedback`. Reuse actual `listRunSteps` history, not the projected workflow path or a work-kind table, to classify a guide `404`. The current gate counts as having reached it. Wait for history when needed; a history error is not evidence that review has not happened. Use existing run-gone handling for a missing run.
2. Treat a results `404` outside the gate as no final pass, not a missing guide. At a live gate with a guide, require a compatible working or seeded pass and a successful implementation feedback read before offering a decision. Do not treat unknown counts as zero. A confirmed guide `404` at the gate still allows the legacy decision based on implementation feedback, with zero guide failures and no untried-items copy. Retain last good content during refresh and suspend writes while the current gate, guide, or pass is uncertain. If live guide and pass revisions disagree, reread the pair once; on persistent mismatch, show Retry and keep editing disabled.
3. At the gate, use server-returned marks and notes, including carried ones. Outside it, the latest final can predate the latest guide. Render the latest guide in guide order and join the final results only by stable item ID, not position. New or changed IDs show Not tried. Never reuse a final pass as the working pass on re-entry.
4. Fence asynchronous work by authenticated client, run ID, and read generation. Fence local writes by revision and review occurrence as well, using the active `RunStep.id` where available; the SDK does not send it on save. Ignore obsolete completions, including same-revision gate re-entry, and prevent an older read from rolling back an acknowledged write. Layer newer local edits over a fresh whole-pass response.

#### Save marks and notes

`saveTestingGuideResults(id, { guideRevision, items: [{ id, outcome, note }] })` requires both nullable item fields. Send only the edited item; preserve its companion value from the latest confirmed or locally edited state. Use `outcome: null` for Not tried and `note: null` on clear. Honor `TEST_RESULT_NOTE_MAX_LENGTH` without silently truncating an existing note. The confirmed whole-pass snapshot plus pending item edits drives the pressed states and counts.

Queue marks immediately. Use `ACCEPTANCE_NOTE_SAVE_DELAY_MS = 800` for the trailing note save. Blur cancels the timer and flushes the changed value. If a mark save includes the current note, retire the matching note save. Deduplicate blur, timer, and in-flight saves of the same value. Serialize saves within a pass so older full snapshots cannot undo later intent. Do not issue delayed writes after selection or gate exit. Only acknowledged values are guaranteed after reload. The API replaces the named item, so concurrent edits to the same item in different browsers are last accepted write wins; there is no promise of live cross-browser synchronization.

| Save failure | Client behavior |
| --- | --- |
| Network or other service error | Restore the last saved row unless superseded by a newer edit. Show the message and Retry on the item. Retain the rejected edit separately for retry in the same pass only. |
| `409` with `details.code: stale_guide_revision` | Retire stale work, reload guide and pass together, and show that the guide was updated. Do not resend the stale patch. |
| Other `409 conflict` | Refresh the run and review data. Suspend edits while checking; show final results read-only if the run left the gate. Do not replay into a new occurrence. |
| `422` | Restore the last saved state and show the control plane's message at tab level. Do not automatically resend the invalid patch. |

#### Feedback and decisions

- Submit `createRunFeedback(id, { target: 'implementation', title, body })` without an anchor. The title is the first line (LF or CRLF), cut at `GENERAL_FEEDBACK_TITLE_MAX_LENGTH = 120` Unicode code points. Send the whole text as the body. If the title would be blank, show an inline prompt to start the feedback on the first line. On `201`, insert the returned record by ID for an immediate list and count update; reconcile with later list reads. Do not clear a newer draft on a late success. The displayed list is the unanchored subset; the decision counts all open implementation feedback, regardless of anchor.
- Derive gate availability from the selected run and existing human-gate predicate. Count failures and Not tried from the current guide-backed pass and addressed implementation feedback using the existing current-principal rule. Before confirming, flush pending notes and wait for local result saves and any in-flight feedback submission to settle successfully. If the available action changes, require a new confirmation. Prevent duplicate replies and never confirm against an obsolete selection or pass.
- Confirm with `replyToRun(id, { kind: 'approve' | 'request_changes' })` only. The server creates failure feedback, finalizes the pass, and moves the run. On success, use the returned run or existing immediate authoritative refresh to remove the decision and stop editing. Follow stream refreshes back to the gate. Never move the run or synthesize a new pass on rejection.
- On approve `409` with `details.code: failed_test_items`, show the returned message and reread results. The run stays at the gate. After refresh, failures switch the button to Request changes while the rejected confirmation remains visible with Confirm disabled. On `feedback_gate_blocked`, show the returned message and reread feedback, applying the same retention rule if the action changes. Inspect typed error details, not English text, and keep support for the existing gate-blocked error shape. On `request_changes_conflict`, refresh results and feedback before another confirmation; preserve the generic retry behavior when the same action remains valid.

#### Action registry and shortcuts overlay

Add `implementation-gate-approve` (**Approve**) and `implementation-gate-request-changes` (**Request changes**) to `action-registry.ts`, both with `keys: []`. These descriptors represent the two states of the one implementation decision, not two buttons. Publish the selected detail's live gate readiness, failed-item count, and open implementation feedback count through shared `ActionState`; an unknown snapshot is not a ready decision. Use the same business eligibility for the pane, registry, and overlay: Approve applies only to a ready implementation gate with both counts zero, Request changes only to a ready gate with a positive sum. Neither descriptor is keyboard-dispatchable. The existing keyless `spec-gate-decision` stays Spec-only.

Pass the same reactive selected-detail state to the shell's `shortcuts-overlay.tsx`; the keyboard handler's per-event snapshot alone cannot drive a rendered overlay. Scope the new decision rows to the ready implementation gate. List Approve even when it does not apply: show the failed-item reason when failures exist, or explain that open implementation feedback blocks approval when only feedback is open. Render a noninteractive, semantically disabled list entry when unavailable, with its name and visible reason in the same entry's accessible text. Show Request changes when it applies. Evaluate business eligibility independently of the shortcuts dialog's own keyboard suppression, so opening the dialog does not disable its own display of eligible actions. Leave other rows' presentation unchanged. Clear the implementation decision context on selection or gate exit.

Register the five Acceptance shortcuts and use registry-derived hints. Use exact modifier matching, including Shift for navigation but not numeric keys, and the existing text-entry, menu, and dialog guards; add no second window key listener. The feedback submit chord is local to the form. Keep `expand-spec` (`x`) and its Spec-ready predicate unchanged. Acceptance's button opens the shared full-screen pattern directly and has no `x` hint. Include the five shortcuts and both keyless decision descriptors in #156's test registry. Include Acceptance contexts at a ready gate with and without failures, away from the gate, and with no guide; verify `x` remains Spec-only.

No endpoints, data models, migrations, permissions, or events change. Use the SDK's existing guide `GET /v1/runs/:id/testing-guide`, results `GET` and `PUT /v1/runs/:id/testing-guide/results`, run and step reads, feedback list/create, and run replies. The client does not read pass history.

### Security, privacy, and compliance

Use the authenticated SDK and existing control-plane authorization; UI gating is not access control. Preserve the Spec renderer's raw-HTML-as-text and link-scheme rules in both views. Treat item text, notes, and feedback as untrusted text. Write to the clipboard only on explicit activation. Keep drafts in memory scoped to the authenticated run; do not persist them in browser storage or log their contents.

### Observability

Use existing SDK and control-plane diagnostics. Show loading, Saving, stale guide, and rejection states where they occur. Add no telemetry pipeline or content-bearing logs. Browser tests may observe request counts and statuses without logging credentials, notes, feedback, or command text.

### Testing plan

Run `pnpm nx test web` for unit and component coverage and `pnpm nx e2e web` for production-path tests. Component tests fake the SDK at its public interface and use fake timers for note saves. Browser specs use the #130 fake-server fixture through the existing connected fixture and the built web client. Observe requests without replacing them. Do not use injected data, test-only hooks, mocked SDKs in Playwright, or model calls.

To try it locally, run `pnpm nx build web`, then `AUTOCATALYST_CLIENT_DIR=apps/web/dist pnpm nx run control-plane:serve-fake` in one terminal and `pnpm nx run control-plane:seed-fake -- --scenario all` in another. Open `http://127.0.0.1:4010`, connect with `fake-mode-token`, and follow the review loop in the task list. For a fresh gate to try full-screen and keys, run `pnpm nx run control-plane:seed-fake -- --scenario implementation-review --issue 8`. The [fake-mode guide](../../docs/operators/fake-mode.md) lists the scripted item text.

### Alternatives considered

- **Fetch only when Acceptance opens:** the decision must be correct on every tab and after a stream refresh.
- **Keep marks in the browser until a decision:** reloads and another browser must see saved work, and the server must enforce the failure rule.
- **Create failure feedback in the client:** the control plane already converts failures in the decision transaction; client creation would risk duplication or partial decisions.

### Risks

- **Reads straddle a gate transition or guide rewrite.** Fence snapshots and mutations to the right scope, and test stale responses and same-revision re-entry.
- **Blur or another browser races approval.** Drain local writes before replying and keep the server's rejection visible while refreshing the count.
- **Shared render, keyboard, or dialog changes regress Spec review.** Preserve Spec defaults and bindings and run the existing suites alongside Acceptance coverage.

## Task list

- [ ] **Story: Read the guide and current pass**
  - [ ] **Task: Load Acceptance data in the selected-run detail lifecycle**
    - **Description**: Read guide, pass, and feedback via the SDK on selection and stream refresh. Reuse step history and fence snapshots to the selected run and pass.
    - **Acceptance criteria**:
      - [ ] Component tests observe a stream transition replacing guide and pass with a new revision. An older response cannot replace a different selection or newer snapshot.
      - [ ] Loading is visible while either read is pending. Unexpected read errors show the returned message and Retry without blanking last good content for the run.
      - [ ] Component tests cover both guide `404` cases, including in-progress and done `question` runs without branching on kind. A results `404` with a guide outside the gate leaves the guide visible.
    - **Dependencies**: #135, #163, #164.
  - [ ] **Task: Render guide instructions and results**
    - **Description**: Replace the placeholder with shared safe markdown, copy blocks, and item rows. Place feedback below the items.
    - **Acceptance criteria**:
      - [ ] Component tests assert instructions, items in guide order, then general feedback. Raw script-tag text is visible as text, not markup. Copy writes the fenced block text and shows Copied.
      - [ ] Rows show text, optional expected result, the styled `aria-pressed` buttons, and a note field. Outside the gate the saved marks and notes are visible with native disabled controls; with no final pass, all rows are disabled and Not tried.
      - [ ] The result group's accessible name includes the item text and displayed result. The group is programmatically focusable with `tabindex="-1"`, not a sequential Tab stop or an action.
    - **Dependencies**: Load Acceptance data in the selected-run detail lifecycle; #137.
- [ ] **Story: Record results and feedback**
  - [ ] **Task: Save marks and notes with scoped retry**
    - **Description**: Add optimistic item edits, single-item SDK saves, deduplicated note timers and blur handling, and error recovery.
    - **Acceptance criteria**:
      - [ ] Each mark updates immediately, says Saving, and sends only its item and revision with both nullable fields. Not tried sends `outcome: null`. Success renders the returned state; disabled rows never save.
      - [ ] Fake-timer tests verify one request per pause, immediate blur, no duplicate when blur follows the timer, and `note: null` on clear. Rapid edits preserve latest intent; obsolete completions do not update a later pass.
      - [ ] Component tests cover rollback and Retry, stale revision reread and update notice, gate conflict reread and read-only transition, and a `422` message at tab level.
    - **Dependencies**: Render guide instructions and results.
  - [ ] **Task: Add and list general feedback**
    - **Description**: Add the gate-only form and list using the shared implementation feedback snapshot.
    - **Acceptance criteria**:
      - [ ] Add feedback is disabled when empty. Click and either submit chord call `createRunFeedback` with target `implementation`. Success clears the submitted draft; failure preserves it and shows the error.
      - [ ] Unit tests cover one line, multiple lines, and truncating a long first line with supplementary Unicode characters. The body is unchanged; blank title validation is visible.
      - [ ] Unanchored implementation records, including server-generated failures, show title, body, author, age, and status chip. Away from the gate the list remains and the form does not.
    - **Dependencies**: Render guide instructions and results; #137, #164.
- [ ] **Story: Decide implementation review**
  - [ ] **Task: Drive the decision and confirmation from Acceptance state**
    - **Description**: Extend the implementation gate surface with live counts, confirmation copy, and scoped reply handling.
    - **Acceptance criteria**:
      - [ ] Component tests verify Approve at zero and Request changes (N) for failures, open implementation feedback, and both. Addressed and resolved records do not count. One failure and no open feedback yields Request changes (1) and the singular approval-blocking copy.
      - [ ] Approve shows applicable Not tried and current-operator addressed-feedback copy. Request changes explains both counts and sends one `request_changes` reply without creating feedback client-side. A pending-save test prevents confirmation on a superseded count.
      - [ ] Tests cover both `failed_test_items` and `feedback_gate_blocked`: show the server message in the popover, reread pass or feedback respectively, and do not advance. When the reread changes the action, the button updates but the message remains visible with Confirm disabled until dismissal; reopening shows the new confirmation. A label change without a visible reply error still resets the popover.
      - [ ] A successful request hides the button and makes results read-only during the build. Re-entry uses the seeded pass and recalculates the decision. Spec and pull request gate behavior is unchanged.
    - **Dependencies**: Save marks and notes with scoped retry; Add and list general feedback; #138, #140.
  - [ ] **Task: Expose keyless implementation decisions in Keyboard shortcuts**
    - **Description**: Add the two implementation descriptors and connect the overlay to reactive decision context from the selected detail.
    - **Acceptance criteria**:
      - [ ] The registry contains `implementation-gate-approve` and `implementation-gate-request-changes` with empty key arrays and mutually exclusive ready-gate eligibility. No key invokes either action. The existing Spec descriptor is unchanged.
      - [ ] A component test at a ready gate with one failed item and no open feedback finds the muted, semantically disabled Approve entry, no key cap, and the same visible and accessible reason as the Request changes confirmation. Clearing the failure updates eligibility and removes the disabled reason. Leaving the gate removes the implementation decision entries.
    - **Dependencies**: Drive the decision and confirmation from Acceptance state; #134.
- [ ] **Story: Navigate and expand the guide**
  - [ ] **Task: Add item selection, footer, and shortcuts**
    - **Description**: Share selection and tally across surfaces and register the five Acceptance bindings with exact chords and context rules.
    - **Acceptance criteria**:
      - [ ] Only Acceptance shows the footer tally and navigation. Previous and Next stop at the ends, scroll the selected row into view, and focus its named result group. Empty guides have no selection; refresh retains a surviving item ID.
      - [ ] A component test away from the gate uses footer Next and Previous and verifies actual focus on each destination group by its accessible name, including the saved result. The buttons and notes remain natively disabled, the group is not a Tab stop, and navigation sends no save.
      - [ ] Registry names, keys, eligibility and tooltips match the design. The keys do not dispatch in note or feedback fields, menus or dialogs, or with extra modifiers.
      - [ ] #156's duplicate-key tests cover the five bindings and the two keyless descriptors, including Acceptance with a guide at a ready gate both with and without failures, away from the gate, and with no guide. Existing Spec bindings do not change.
    - **Dependencies**: Save marks and notes with scoped retry; Expose keyless implementation decisions in Keyboard shortcuts; #134, #138, #156.
  - [ ] **Task: Reuse the full-screen reading overlay for Acceptance**
    - **Description**: Open the shared full-screen dialog pattern from the Acceptance Expand button with the same controller, tally, navigation, and decision as the pane.
    - **Acceptance criteria**:
      - [ ] Expand appears for a loaded guide with no shortcut hint. A component test verifies `x` does not open Acceptance in a loaded-guide context and still invokes the existing Spec action on Spec.
      - [ ] The viewport-covering overlay shows the guide in the reading column and tally and navigation in its header. Marks, drafts, and selection survive opening and closing. Escape closes confirmation first, then the overlay, and returns focus to Expand.
      - [ ] A component test in the read-only overlay uses the header navigation buttons and verifies focus on the destination group inside the dialog, with the item and result in its accessible name. No disabled control receives focus or becomes interactive, and no save is sent.
    - **Dependencies**: Add item selection, footer, and shortcuts; Drive the decision and confirmation from Acceptance state; #138.
- [ ] **Story: Verify the production wiring and document it**
  - [ ] **Task: Verify the review and revision loop in fake mode**
    - **Description**: Exercise review through revision and approval with the connected fake-server fixture and built client.
    - **Acceptance criteria**:
      - [ ] `implementation-review` shows a copy block, A–D with documented texts and all Not tried, and Approve. Mark A Pass with a note and C Fail with a note. Assert Request changes (1), `1 passed, 1 failed, 2 not tried`, and the unavailable-approval copy. Dismiss, reload, and verify both saved marks and notes.
      - [ ] Add general feedback and verify the record and Request changes (2). Confirm and see the button leave. At revision 2, A retains Pass and its note, C is Not tried, D has new text, E is new, and all except A are Not tried. The decision reads Approve; confirm it and see the pull request gate and read-only tab.
      - [ ] The test uses no mocked SDK, injected state, test-only hook, or model call.
    - **Dependencies**: Drive the decision and confirmation from Acceptance state; Add item selection, footer, and shortcuts; #128–#130, #163, #164.
  - [ ] **Task: Verify empty states, shortcuts, and overlay wiring**
    - **Description**: Add remaining production-path Playwright coverage and update superseded #135 and #140 expectations.
    - **Acceptance criteria**:
      - [ ] `spec-review` shows no guide yet after one guide read returning `404`; `pr-open` shows a guide with every item control disabled. On `pr-open`, Next in the footer and Previous in the full-screen header focus the named destination result group in the active view without a save.
      - [ ] `Shift+J` moves selection and `2` marks Fail with one save request. With note focus `2` types a character and sends no mark request; any later note save follows debounce or blur.
      - [ ] The Acceptance overlay box equals the viewport. A mark set inside it remains in the pane after Escape. Each browser spec uses the #130 fixture with no mocked SDK, injected state, test-only hooks, or model calls.
      - [ ] #135 and #140 tests replace only superseded implementation-review placeholder and Approve-only expectations.
    - **Dependencies**: Reuse the full-screen reading overlay for Acceptance; #130.
  - [ ] **Task: Record the Acceptance modules and design rules**
    - **Description**: Update the agent code map and the two affected design-system rules in the implementation change.
    - **Acceptance criteria**:
      - [ ] `context-agent/wiki/code-map.md` records the tab, data module, copy block, general feedback form, footer tally, and actions with keys, including the keyless decisions and button-only Acceptance Expand.
      - [ ] Replace the obsolete Approve-only rule in the design system's Gate decision section with one implementation-gate line: “At the implementation gate, N counts failed items plus open implementation feedback and any failed item makes Approve unavailable; as an exception to the action-change reset rule, if a rejected reply's refresh changes the action, the popover keeps the rejection visible with Confirm disabled until dismissed.” Add one line in Acceptance tab defining Not tried as unanswered. Make no other design-system changes.
    - **Dependencies**: Reuse the full-screen reading overlay for Acceptance.
