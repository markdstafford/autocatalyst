import { useState } from 'react';
import type { RunStep, VerificationActivity } from '@autocatalyst/api-contract';
import { ControlPlaneClientError } from '@autocatalyst/sdk';

export type ReadVerificationLog = (stepId: string, commandIndex: number, phase: 'setup' | 'check') => Promise<Blob>;
export const verificationStepLabels: Readonly<Record<string, string>> = {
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

const prerequisites: Record<string, string> = {
  verification_platform_mismatch: 'Run verification on the declared platform.',
  verification_executor_unavailable: 'An authorized human must enable unsandboxed host verification on a supported host before commands can launch.',
  verification_candidate_changed: 'Restore the expected clean run branch before resuming.',
  verification_workspace_unavailable: 'Restore the clean, idle run workspace before resuming.',
  verification_target_unavailable: 'Restore access to the target branch before resuming.',
  verification_binding_unavailable: 'Correct the project repository or code-host credential before resuming.',
  verification_process_state_unknown: 'A host operator must confirm earlier verification processes have stopped.',
  verification_declaration_corrupt: 'Correct the stored project verification declaration before resuming.'
};

export function VerificationEvidence({ step, readLog }: { step: RunStep; readLog?: ReadVerificationLog | undefined }) {
  const [downloadError, setDownloadError] = useState('');
  const evidence = verificationEvidence(step);
  if (!evidence) return null;
  return <section className="space-y-1 border-l border-border pl-3 text-sm break-words" aria-label="Verification evidence">
    <p className="font-medium">{outcomes[evidence.outcome]}</p>
    {evidence.outcome !== 'reused' ? <time dateTime={evidence.timestamp}>{evidence.timestamp}</time> : null}
    {evidence.executionMode === 'native_unsandboxed' ? <p>Native host execution (unsandboxed)</p> : null}
    {evidence.branch ? <p>Run branch <code>{evidence.branch}</code></p> : null}
    {evidence.sourceSha ? <p>Source <code>{evidence.sourceSha}</code></p> : null}
    {evidence.targetSha ? <p>Target {evidence.base} <code>{evidence.targetSha}</code></p> : null}
    {evidence.candidateSha ? <p>Candidate <code>{evidence.candidateSha}</code></p> : null}
    {evidence.testedSha ? <p>Tested <code>{evidence.testedSha}</code></p> : null}
    {evidence.reusedFromStepId ? <p><a className="text-primary underline" href={'#verification-' + evidence.reusedFromStepId}>Original verification in Activity</a></p> : null}
    {evidence.outcome === 'conflict' ? <p>
      An authorized host operator must commit the merge resolution for the recorded source and target on the retained run branch before Resume.
      {' '}<a className="text-primary underline" href="https://github.com/markdstafford/autocatalyst/blob/main/context-agent/wiki/project-verification.md#resolve-a-pinned-merge-conflict">Host procedure</a>
    </p> : null}
    {evidence.cleanup ? <p>{evidence.cleanup === 'restored' ? 'The original clean source was restored.' : 'Cleanup could not be proved. The workspace is held for host inspection.'}</p> : null}
    {evidence.paths?.length ? <ul className="list-inside list-disc">{evidence.paths.map(path => <li key={path}>{path}</li>)}</ul> : null}
    {evidence.pathsTruncated ? <p>More conflicting paths were retained in the handoff.</p> : null}
    {evidence.outcome === 'failed' && evidence.cleanup !== 'inspection_required' ? <p>Resume sends the candidate back to build with the failure evidence.</p> : null}
    {evidence.outcome === 'blocked' && evidence.reason ?
      <p>{prerequisites[evidence.reason] ?? 'Correct the reported prerequisite before resuming: ' + evidence.reason}</p> : null}
    {evidence.phases?.map(phase => <details key={phase.commandIndex + ':' + phase.phase}>
      <summary>{phase.name} · {phase.phase} · {phase.status === 'not_run' ? 'Not run' : phase.status}</summary>
      {phase.command ? <pre className="whitespace-pre-wrap">{phase.command}</pre> : null}
      {phase.platform ? <p>{[
        phase.platform,
        phase.durationMs === undefined ? undefined : phase.durationMs + ' ms',
        phase.termination ?? phase.signal ?? (phase.exitCode == null ? undefined : 'Exit ' + phase.exitCode)
      ].filter(Boolean).join(' · ')}</p> : null}
      {phase.tail ? <pre className="whitespace-pre-wrap">{phase.tail}</pre> : null}
      {phase.partial ? <p>Output limit reached; retained log is partial.</p> : null}
      {phase.logKey && readLog ? <button type="button" className="text-primary underline" onClick={async () => {
        setDownloadError('');
        try {
          const url = URL.createObjectURL(await readLog(step.id, phase.commandIndex, phase.phase));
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
