import { useState } from 'react';
import type { RunStep, VerificationActivity } from '@autocatalyst/api-contract';
import { ControlPlaneClientError } from '@autocatalyst/sdk';

export type ReadVerificationLog = (stepId: string, commandIndex: number, phase: 'setup' | 'check', attempt?: number) => Promise<Blob>;
export const verificationStepLabels: Readonly<Record<string, string>> = {
  'implementation.draft_open': 'Open draft pull request',
  'implementation.integrate_before_build': 'Integrate target · Before build',
  'implementation.integrate': 'Integrate target · After build',
  'implementation.verify': 'Verify project · After build',
  'pr.integrate': 'Integrate target · PR finalization',
  'pr.verify': 'Verify project · PR finalization'
};

export function verificationEvidence(step: RunStep | undefined) {
  return step?.systemActivity?.find((item): item is VerificationActivity =>
    item.kind === 'project_verification' || item.kind === 'target_integration');
}

export function gateVerification(steps: readonly RunStep[] | undefined) {
  const gate = steps?.find(step => step.step === 'implementation.human_review' && step.endedAt === null);
  return gate?.verificationStepId ? steps?.find(step => step.id === gate.verificationStepId) : undefined;
}

const outcomes = {
  running: 'Running', integrated: 'Integrated', conflict: 'Merge conflict', passed: 'Passed', failed: 'Failed',
  blocked: 'Blocked', canceled: 'Canceled', skipped: 'Not run — no project verification declared', reused: 'Reused passing verification'
} as const;

const hostProcedure = 'https://github.com/markdstafford/autocatalyst/blob/main/context-agent/wiki/project-verification.md';

const prerequisites: Record<string, string> = {
  verification_candidate_unbound: 'No host-owned starting commit or completed build receipt was available.',
  verification_declaration_pin_unavailable: 'The run’s pinned declaration is missing or invalid.',
  verification_interrupted: 'Verification was interrupted. No current result was recorded.',
  verification_timeout: 'A command reached its time limit. Inspect the partial output below.',
  verification_host_lock_unavailable: 'The host verification lock directory is unavailable. Ask a host operator to inspect it before resuming.',
  verification_platform_mismatch: 'Run verification on the declared platform.',
  verification_executor_unavailable: 'No eligible verification executor is available for this deployment and declaration.',
  verification_candidate_changed: 'Restore the expected clean run branch before resuming.',
  verification_workspace_unavailable: 'Restore the clean, idle run workspace before resuming.',
  verification_target_unavailable: 'Restore access to the target branch before resuming.',
  verification_binding_unavailable: 'Correct the project repository or code-host credential before resuming.',
  verification_process_state_unknown: 'A host operator must confirm earlier verification processes have stopped.',
  verification_declaration_corrupt: 'Correct the stored project verification declaration before resuming.',
  verification_no_workspace_backend: 'No repository workspace is configured for this run.',
  verification_workspace_held: 'The workspace is held. Follow the host inspection procedure before using Resume.',
  verification_publication_custody_unavailable: 'Restore the exact approved candidate or existing pull request binding before resuming.',
  verification_integration_stale: 'The prior integration no longer applies. Autocatalyst must integrate again before running checks.',
  verification_evidence_unavailable: 'Verification did not return usable phase evidence. Inspect the host executor before resuming.',
  verification_scratch_unavailable: 'Restore the run’s writable scratch directory before resuming.',
  verification_log_unavailable: 'Restore writable space for verification logs before resuming.',
  verification_checkout_or_log_unavailable: 'The disposable checkout or its logs could not be prepared. Check host disk and repository access.',
  verification_progress_failed: 'Verification progress could not be saved. Check control plane storage before resuming.',
  verification_cleanup_failed: 'Native verification cleanup failed. Ask a host operator to inspect the disposable verification files before resuming.',
  verification_checkout_submodule: 'The exact native checkout cannot materialize this candidate’s Git submodules.',
  verification_checkout_transformed: 'Checkout bytes differ from the committed blobs. Check Git attributes such as eol, ident, and working-tree-encoding.'
};

const unavailableDetails = {
  sandbox_disabled: 'Sandbox verification is suspended by deployment policy.',
  sandbox_config_invalid: 'The sandbox enrollment and qualification settings are inconsistent.',
  guest_unavailable: 'The enrolled Ubuntu executor has no matching launcher, image or qualification.',
  guest_unhealthy: 'The Ubuntu executor did not complete startup or its isolation checks.',
  guest_input_invalid: 'The Ubuntu executor rejected the sealed verification input.',
  guest_protocol_invalid: 'The Ubuntu executor did not return valid verification evidence.',
  staging_unavailable: 'The approved offline inputs are missing or do not match the pinned declaration and candidate.',
  stale_policy: 'Verification authorization or executor qualification changed.',
  host_execution_disabled: 'Deployment policy forbids unsandboxed host verification.',
  no_backend: 'No eligible verification executor is available for this deployment and declaration.'
};

function blockedExplanation(evidence: VerificationActivity) {
  const detail = evidence.noLaunch;
  if (!detail && evidence.placement === 'build_pause' && evidence.reason === 'verification_executor_unavailable') {
    return 'No eligible verification executor was available on this deployment.';
  }
  if (!detail) return evidence.reason && (prerequisites[evidence.reason] ??
    'Correct the reported prerequisite before resuming: ' + evidence.reason);
  if ('name' in detail) {
    if (detail.code === 'native_platform_incompatible') return `Platform mismatch: ‘${detail.name}’ does not target the native verification platform.`;
    const mismatch = detail.code === 'guest_platform_not_explicit' ? 'does not declare a platform' : 'requires macOS';
    return `Platform mismatch: ‘${detail.name}’ ${mismatch}. Ubuntu verification requires platform: linux for every entry. Review Linux compatibility before changing the declaration for a future run.`;
  }
  return unavailableDetails[detail.code];
}

export function VerificationEvidence({ step, readLog }: { step: RunStep; readLog?: ReadVerificationLog | undefined }) {
  const [downloadError, setDownloadError] = useState('');
  const evidence = verificationEvidence(step);
  if (!evidence) return null;
  const scheduled = step.systemActivity?.some(item => item.kind === 'repair_trigger' && item.code === 'repair_queued');
  const placement = evidence.placement === 'build_pause' ? 'Build pause verification' : evidence.repairPosition === 'before' ? 'Pre-repair integration' :
    evidence.repairPosition === 'after' ? 'Post-repair integration' : evidence.repairPosition === 'verify' ? 'Repair verification' : undefined;
  const reranSuccessfully = evidence.outcome === 'passed' && evidence.phases?.some(phase =>
    phase.phase === 'check' && phase.status === 'passed' && (phase.attempt ?? 1) > 1);
  const mayRecheck = evidence.placement !== 'build_pause' && evidence.executor?.kind !== 'local_ubuntu_vm' &&
    ['verification_timeout', 'verification_interrupted', 'verification_host_lock_unavailable'].includes(evidence.reason ?? '');
  const waiting = evidence.waiting;
  return <section className="space-y-1 border-l border-border pl-3 text-sm break-words" aria-label="Verification evidence">
    {placement ? <p className="text-subtext">{placement}</p> : null}
    <p className="font-medium">{waiting ? 'Waiting to verify' : reranSuccessfully ? 'Passed after rerun' :
      evidence.reason === 'verification_timeout' ? 'Timed out' : evidence.reason === 'verification_interrupted' ? 'Interrupted' : evidence.reason === 'verification_no_workspace_backend' ? 'Not run — no repository workspace configured' :
      (evidence.placement === 'build_pause' || step.candidateActivity) && evidence.outcome === 'blocked' ? 'Unavailable' :
        step.candidateActivity && evidence.outcome === 'skipped' ? 'Not run — no applicable checks' : outcomes[evidence.outcome]}</p>
    {waiting ? <div>
      <p>The project has no available verification place. Waiting since <time dateTime={waiting.since}>{waiting.since}</time>.</p>
      {waiting.runIds.length ? <ul>{waiting.runIds.map(id => <li key={id}>
        <a className="text-primary underline" href={'/runs/' + encodeURIComponent(id)}>Run {id}</a>
      </li>)}</ul> : null}
      {waiting.state === 'inspection_required' ? <p>A verification place needs host inspection.{' '}
        <a className="text-primary underline" href={hostProcedure + '#inspect-and-clear-a-native-verification-place'}>Host procedure</a>
      </p> : null}
    </div> : null}
    {evidence.outcome !== 'reused' ? <time dateTime={evidence.timestamp}>{evidence.timestamp}</time> : null}
    {evidence.executionMode === 'native_unsandboxed' ? <p>Native host execution (unsandboxed)</p> :
      evidence.executor?.kind === 'native' ? <p>Selected: Native host execution (unsandboxed)</p> : null}
    {evidence.executor?.kind === 'local_ubuntu_vm' ? <details>
      <summary>{evidence.executionMode !== 'local_ubuntu_vm' ? 'Selected: ' : ''}Ubuntu VM · Linux arm64 · local macOS host</summary>
      <p>Qualification <code>{evidence.executor.qualificationId}</code>{evidence.executor.qualificationOnly ? ' (fixture only)' : ''}</p>
      <p>Image <code>{evidence.executor.imageDigest}</code></p>
      <p>Policy revision <code>{evidence.executor.policyDigest}</code></p>
      {evidence.executorCleanup === 'vm_stopped' ? <p>VM teardown verified by the host.</p> : null}
      {evidence.bootDurationsMs?.length ? <p>Boot times: {evidence.bootDurationsMs.join(', ')} ms</p> : null}
    </details> : null}
    {evidence.branch ? <p>Run branch <code>{evidence.branch}</code></p> : null}
    {evidence.sourceSha ? <p>Source <code>{evidence.sourceSha}</code></p> : null}
    {evidence.targetSha ? <p>Target {evidence.base} <code>{evidence.targetSha}</code></p> : null}
    {evidence.candidateSha ? <p>Candidate <code>{evidence.candidateSha}</code></p> : null}
    {evidence.placement === 'build_pause' && evidence.outcome === 'blocked' && evidence.testedSha
      ? <p>Historical diagnostics from the verification attempt; not a current result.</p> : null}
    {evidence.testedSha ? <p>Tested <code>{evidence.testedSha}</code></p> : null}
    {evidence.reusedFromStepId ? <p><a className="text-primary underline" href={'#verification-' + evidence.reusedFromStepId}>Original verification in Activity</a></p> : null}
    {evidence.outcome === 'conflict' && !scheduled && !placement ? <p>
      An authorized host operator must commit the merge resolution for the recorded source and target on the retained run branch before Resume.
      {' '}<a className="text-primary underline" href={hostProcedure + '#resolve-a-pinned-merge-conflict'}>Host procedure</a>
    </p> : null}
    {evidence.cleanup ? <p>{evidence.cleanup === 'restored' ? 'The original clean source was restored.' : 'Cleanup could not be proved. The workspace is held for host inspection.'}</p> : null}
    {evidence.paths?.length ? <ul className="list-inside list-disc">{evidence.paths.map(path => <li key={path}>{path}</li>)}</ul> : null}
    {evidence.pathsTruncated ? <p>More conflicting paths were retained in the handoff.</p> : null}
    {evidence.outcome === 'failed' && !scheduled && !placement && evidence.cleanup !== 'inspection_required' ? <p>Resume sends the candidate back to build with the failure evidence.</p> : null}
    {evidence.outcome === 'blocked' && evidence.reason ? <p>
      {blockedExplanation(evidence)}
      {evidence.placement === 'build_pause' && evidence.reason === 'verification_executor_unavailable'
        ? ' You can still answer the build question.' : null}
      {evidence.cleanup === 'inspection_required' || evidence.reason === 'verification_workspace_held' ?
        <> <a className="text-primary underline" href={hostProcedure + '#release-a-held-workspace'}>Host inspection procedure</a></> : null}
      {evidence.executor?.kind === 'native' && evidence.cleanup === 'inspection_required' ?
        <> <a className="text-primary underline" href={hostProcedure + '#inspect-and-clear-a-native-verification-place'}>Inspect the project place</a></> : null}
    </p> : null}
    {mayRecheck ? <p>Use Resume to verify the retained run branch without an AI edit. Review the candidate shown by the new
      verification; PR integration can change it if the target moved.</p> : null}
    {evidence.phases?.map(phase => <details key={phase.commandIndex + ':' + phase.phase + ':' + (phase.attempt ?? 1)}>
      <summary>{phase.name} · {phase.phase} · Attempt {phase.attempt ?? 1} · {
        phase.termination === 'timeout' ? 'Timed out' : phase.status === 'interrupted' ? 'Interrupted' :
          phase.status === 'not_run' ? 'Not run' : phase.status}</summary>
      {phase.command ? <pre className="whitespace-pre-wrap">{phase.command}</pre> : null}
      {phase.platform ? <p>{[
        phase.platform,
        phase.durationMs === undefined ? undefined : phase.durationMs + ' ms',
        phase.termination ?? phase.signal ?? (phase.exitCode == null ? undefined : 'Exit ' + phase.exitCode)
      ].filter(Boolean).join(' · ')}</p> : null}
      {phase.tail ? <pre className="whitespace-pre-wrap">{phase.tail}</pre> : null}
      {phase.partial ? <p>Retained output is partial.</p> : null}
      {phase.logKey && readLog ? <button type="button" className="text-primary underline" onClick={async () => {
        setDownloadError('');
        try {
          const url = URL.createObjectURL(await readLog(step.id, phase.commandIndex, phase.phase, phase.attempt ?? 1));
          const link = document.createElement('a');
          link.href = url;
          link.download = 'verification.log';
          link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (error) {
          setDownloadError(error instanceof ControlPlaneClientError && error.status === 410
            ? 'Verification log is no longer retained.' : 'Verification log could not be downloaded.');
        }
      }}>Download phase log</button> : null}
    </details>)}
    {downloadError ? <p role="alert">{downloadError}</p> : null}
  </section>;
}
