import type { FeedbackResponse } from '@autocatalyst/api-contract';
import type { ReactNode } from 'react';

export function FeedbackStatusChip({ status }: { status: FeedbackResponse['status'] }): ReactNode {
  const tone = status === 'open' ? 'text-primary' : 'text-green';
  return (
    <span data-testid="status-chip" className={`rounded-xs border border-border px-1 text-xs ${tone}`}>
      {status}
    </span>
  );
}
