const draftCopy: Readonly<Record<string, string>> = {
  draft_opened: 'Draft pull request opened.',
  draft_promoted: 'Draft marked ready for review.',
  draft_synced: 'Draft head confirmed for implementation review.',
  draft_operation_pending: 'Waiting to confirm the draft operation.',
  draft_create_not_supported: 'GitHub does not support draft pull requests for this repository. The branch was pushed. Enable draft support, then Resume, or cancel.',
  draft_create_rejected: 'GitHub refused to create the draft. The branch was pushed. Resolve the refusal, then Resume, or cancel.',
  draft_push_unconfirmed: 'Could not prove the push outcome. The host is holding the operation for inspection. Do not push to the run branch.',
  draft_create_unconfirmed: 'Could not confirm draft creation. The branch was pushed; Resume checks for the same draft without creating another.',
  draft_head_confirmation_pending: 'Waiting for GitHub to confirm the replacement head.',
  draft_promotion_unconfirmed: 'Could not confirm that GitHub marked the draft ready. Resume checks the original request without duplicating it.',
  draft_target_changed: 'The target moved. The previously recorded evidence cannot approve this candidate.',
  draft_target_unavailable: 'The target cannot be read. Restore access, then Resume, or cancel.',
  draft_target_refresh_exhausted: 'The target moved again after two refreshes. Resume to integrate against the current target, or cancel.',
  draft_binding_changed: 'The draft, branch, or pinned policy no longer matches. Restore the safe binding, then Resume, or cancel.',
  draft_candidate_unavailable: 'The committed build candidate could not be confirmed.',
  draft_provider_unavailable: 'Could not verify the draft with GitHub. Restore access, then Resume, or cancel.',
  draft_no_longer_open: 'The draft closed or merged before publication was confirmed. The run did not complete.'
};

export function formatRunFailureReason(reason: string | undefined): string | undefined {
  if (reason !== undefined && Object.hasOwn(draftCopy, reason)) return draftCopy[reason];
  return reason === 'pull_request_closed_without_merge'
    ? 'The pull request was closed without merging.'
    : reason;
}
