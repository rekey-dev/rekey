import type { ReactElement } from 'react';
import { CenteredCard } from '@/components/BrandCard';

/**
 * One answer for an address with no portal, a portal that is switched off and
 * a customer that is not in this Application, so the page tells a visitor
 * nothing about which of them it was.
 */
export default function NotFound(): ReactElement {
  return (
    <CenteredCard title="Nothing here">
      <p className="text-sm text-[var(--color-muted-fg)]">
        No support portal or customer at this address. Check the link, or ask whoever gave it to you.
      </p>
    </CenteredCard>
  );
}
