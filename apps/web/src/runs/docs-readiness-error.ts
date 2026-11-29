import { docsNotReadyErrorCode, docsReadinessDetailsSchema } from '@autocatalyst/api-contract';
import { ControlPlaneClientError } from '@autocatalyst/sdk';

/** Keep deployment diagnostics safe even when talking to a newer control plane. */
export function docsReadinessMessage(error: unknown): string | undefined {
  if (!(error instanceof ControlPlaneClientError) || error.response.error.code !== docsNotReadyErrorCode) return undefined;
  const details = docsReadinessDetailsSchema.safeParse(error.response.error.details);
  const category = details.success ? details.data.category : undefined;
  const advice = category === 'skill' ? 'Skill: Install or sync the supported documentation compaction skill.'
    : category === 'route' ? 'Route: Configure the docs implementer route for this tenant.'
      : category === 'provider' ? "Provider: Fix the selected provider’s capabilities or credentials."
        : 'Check the documentation review configuration.';
  return `Documentation review is not ready. ${advice} If you do not manage configuration, contact your installation administrator. Try again after it is fixed.`;
}
