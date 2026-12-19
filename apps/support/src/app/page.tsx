import type { ReactElement } from 'react';
import { CenteredCard } from '@/components/BrandCard';

/**
 * The bare origin names no Application, and this app lists none: which
 * portals exist is not public. A support agent is given their portal's
 * address by whoever added them.
 */
export default function RootPage(): ReactElement {
  return (
    <CenteredCard title="Support portal">
      <p className="text-sm text-[var(--color-muted-fg)]">
        Open the address your team gave you. It ends with the product&apos;s short name.
      </p>
    </CenteredCard>
  );
}
