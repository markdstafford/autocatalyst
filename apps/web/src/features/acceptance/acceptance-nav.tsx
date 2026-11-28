import { ChevronDown, ChevronUp } from 'lucide-react';
import type { ReactNode } from 'react';

import { actionTooltipKey, getAction } from '../../shell/action-registry.js';
import { isMacPlatform } from '../../shell/key-utils.js';
import { Button } from '../../ui/button.js';
import { Tooltip } from '../../ui/tooltip.js';

export interface AcceptanceNavigationProps {
  readonly passed: number;
  readonly failed: number;
  readonly untried: number;
  readonly canPrevious: boolean;
  readonly canNext: boolean;
  onPrevious(): void;
  onNext(): void;
  readonly suppressKeyHints?: boolean;
}

export function AcceptanceNavigation({
  passed, failed, untried, canPrevious, canNext, onPrevious, onNext, suppressKeyHints
}: AcceptanceNavigationProps): ReactNode {
  return <>
    <span className="whitespace-nowrap text-xs tabular-nums text-subtext">
      {passed} passed, {failed} failed, {untried} not tried
    </span>
    <div className="flex items-center gap-1">
      {([
        ['previous-test-item', ChevronUp, canPrevious, onPrevious],
        ['next-test-item', ChevronDown, canNext, onNext]
      ] as const).map(([id, Icon, enabled, go]) => {
        const label = getAction(id).name;
        return (
          <Tooltip key={id} label={label} {...(suppressKeyHints ? {} : { keyHint: actionTooltipKey(id, isMacPlatform()) })}>
            <Button variant="secondary" size="control-sm" aria-label={label} aria-disabled={!enabled}
              onClick={go} className="aspect-square border-0 bg-transparent px-0 text-subtext hover:bg-hover hover:text-text">
              <Icon aria-hidden size={14} />
            </Button>
          </Tooltip>
        );
      })}
    </div>
  </>;
}
