---
date: 2026-06-20
status: accepted
superseded_by: null
---
# layered-engine-human-revise-feedback
**Decision:** `createLayeredConvergenceEngine` (the engine the control plane actually composes for `implementation.build`) loads open, human-authored implementation `Feedback` for the run and threads it into the build altitude: it is delivered to the implementer as a required disposition, blocks convergence until disposed, and is marked `addressed` (keyed to the disposed feedback id) once the altitude converges.
**Rationale:**
- A human revise reply at `implementation.human_review` persists a `Feedback` (`target: implementation`, `status: open`) and transitions back to `implementation.build`, but the layered engine previously seeded findings only from its own reviewer rounds — so the revise build round converged in a zero-change round and left the feedback open. The non-layered `createConvergenceEngine` already loads/addresses such feedback; the layered engine (used in production) did not.
- Feedback is loaded once in `runEngine` and only handed to the `build` altitude (`altitude === 'build'`); human implementation feedback is build-level and the default depth is `build_only`.
- Only feedback whose originating thread author is `kind: 'human'` is seeded, so reviewer/system feedback created during convergence is not swept in. This keeps resolution keyed to genuine human requests rather than blanket-closing all open implementation feedback (the non-layered engine's coarser approach).
- End state is `addressed`, not `resolved`: the approval gate's `resolveApproverAddressedFeedback` (`orchestrator.#replyToHumanReviewGate`) resolves the human-originated `addressed` feedback when the human approves. Marking it `resolved` in the build round would bypass that co-resolution and skip the human's confirmation.
**Constraints:**
- The composition root (`apps/control-plane/src/server.ts`) does not pass `clock`/`idGenerator` to the layered engine, so the feedback handling must not gate on their presence — it uses `options.clock ?? Date.now`-style defaults.
- An undisposed human finding stays a blocker; a no-op round (no disposition) cannot converge, and from round 2 the existing disposition-required check fails with `disposition_missing`. This encodes the invariant: a run cannot advance out of `implementation.build` while a human implementation feedback is open and unaddressed.
**Rejected:** Blanket-addressing every open implementation feedback after convergence (the non-layered engine's approach) — closes reviewer/system feedback and is not keyed to what the implementer actually disposed. Marking feedback `resolved` directly in the build round — conflicts with the approval-gate co-resolution and skips human confirmation.

## Reviewer feedback lifecycle (same engine)
**Decision:** A regular build resolves reviewer findings from its own rounds and its contiguous guidance and recovery chain only after all altitudes converge. At implementation review, a human can explicitly close a model-authored implementation finding outside that chain.
**Rationale:** Both `open` and `addressed` block approval. Answered pauses and direct build recovery preserve the chain across redispatch. The operator action covers set-step abandonment, `request_changes` after human review, and runs already stuck at the gate; it also covers findings left behind by start-over recovery.
**Constraints:** Automatic settlement uses reviewer IDs from persisted rounds, not the latest blocker list or prompt history. Check run, tenant, target, and model originator. Compare-and-set status with a system thread entry under the dispatch guard. If settlement fails and a finding still blocks, fail rather than enter the gate. The operator action requires a nonblank reason and records it in a human-authored thread entry in the same status write. Human-originated feedback still follows its originator rules. Leave the CI repair and deterministic finding paths unchanged.
**Rejected:** Sweeping model-authored feedback across the run — that would silently close unrelated review findings. Closing on escalation — guidance has not settled the disagreement.

## Sibling: spec.human_review --revise--> spec.author
Superseded for file-canonical specs by [reviewed-spec-artifact-custody](reviewed-spec-artifact-custody.md): the loaded draft and open feedback now enter the layered spec strategy, and reviewed completion addresses only the human IDs with a fixed disposition on the selected draft.
