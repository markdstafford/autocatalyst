import type { SpecReviewSessionInput } from './spec-convergence.js';
import type { ImplementationBuildReviewContext } from './implementation-build-context.js';
import type { JsonValue } from '@autocatalyst/api-contract';
import type {
  AltitudeCheckpointRef,
  ImplementationAltitude,
  ReviewerFindingContext,
  ReviewerFindingSeverity,
  ReviewerResult,
  FindingDisposition,
  ConvergenceRoundRecord,
  Principal
} from '@autocatalyst/api-contract';
import type { RunWorkInput, RunWorkResult } from './orchestrator.js';
import type { BuildHandoffOccurrence } from './implementation-summary.js';

export const reviewedRoleDispatcherContractVersion = 'reviewed-role-dispatcher.v1' as const;

export type ToolPolicyMode = 'write' | 'read_only';

export interface AltitudeReviewContext {
  readonly altitude: ImplementationAltitude;
  readonly altitudeRound: number;
  readonly allowedWork?: string;
  readonly acceptedCheckpoints?: readonly AltitudeCheckpointRef[];
  readonly findingCategories?: readonly string[];
}

export interface ReviewContext extends Pick<ImplementationBuildReviewContext, 'revisionFindings' | 'revisionReview'> {
  readonly previousFindings?: readonly ReviewerFindingContext[];
  readonly requiredDispositions?: readonly {
    feedbackId: string;
    title: string;
    severity: ReviewerFindingSeverity;
    body: string;
  }[];
  readonly previousRounds?: readonly ConvergenceRoundRecord[];
  readonly routingDistinct?: boolean;
  readonly altitudeContext?: AltitudeReviewContext;
  readonly humanGuidance?: string;
  readonly recoveryDiagnostics?: string;
}

export interface RepairTurnEvidence {
  readonly failedHead: string;
  readonly failures: readonly import('./code-host.js').RequiredCheckEvidence[];
  readonly prBinding?: { readonly repository: string; readonly id: string; readonly number: number; readonly branch: string };
}

export interface RunRoleWorkInput extends RunWorkInput {
  readonly role: 'implementer' | 'reviewer';
  readonly round: number;
  /** Controller-owned values, never projected as writable task inputs. */
  readonly reviewedOccurrence?: {
    readonly id: string;
    readonly workflow: import('./run-workflows.js').RunWorkflowDefinition;
    readonly stillOwns?: () => Promise<boolean>;
  };
  readonly specReview?: SpecReviewSessionInput;
  /** Set only by the normal build owner, never inferred from the producing step name. */
  readonly normalBuildConversation?: {
    readonly forceFresh: boolean;
    readonly occurrences: readonly BuildHandoffOccurrence[];
    /** Existing optional round evidence, restricted to this normal build history. */
    readonly handoffRounds: readonly ConvergenceRoundRecord[];
  };
  /** Host-only: the spec engine settles live author custody after validating and storing the candidate. */
  readonly deferSpecAuthorConversation?: (settle: (acceptedPath?: string) => Promise<void>) => void;
  readonly ciRepair?: RepairTurnEvidence;
  readonly repair?: {
    readonly occurrenceId: string;
    readonly evidence: import('./repair-lane.js').RepairEvidence;
    readonly candidateSha: string;
    readonly diff?: string;
    readonly changedPaths?: readonly string[];
    readonly conflicts?: readonly string[];
    readonly failedPhaseCommand?: string;
    readonly lastFailure?: import('./repair-lane.js').RepairFailure;
    readonly lastFailedPhaseCommand?: string;
  };
  readonly reviewContext?: ReviewContext;
  readonly toolPolicyMode?: ToolPolicyMode;
  readonly routeProfileId?: string;
  readonly route?: unknown; // ModelRoutingResolution when available
}

export interface ReviewedRoleDispatchResult {
  readonly workResult: RunWorkResult;
  readonly sessionCheckpointResult?: JsonValue;
  readonly reviewerResult?: ReviewerResult;
  readonly dispositions?: FindingDisposition[];
  readonly sessionId?: string;
  readonly lastPosition?: string;
  readonly modelPrincipal?: Principal;
}

/**
 * Contract for dispatching implementer and reviewer role sessions.
 *
 * INVARIANTS:
 * - Reviewer sessions are forced to read_only tool access regardless of toolPolicyMode input.
 * - Absent reviewer workspace policy grants no file or git access.
 */
export interface ReviewedRoleDispatcher {
  runRole(input: RunRoleWorkInput): Promise<ReviewedRoleDispatchResult>;
}
