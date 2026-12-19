'use client';

import type { ReactElement, ReactNode } from 'react';
import { useFormStatus } from 'react-dom';
import { PRIMARY_BUTTON } from '@/components/button-styles';

/** A form's submit button, disabled and relabelled while the form's action runs. */
export function SubmitButton({
  children,
  pendingLabel,
  className = PRIMARY_BUTTON,
}: {
  children: ReactNode;
  pendingLabel: string;
  className?: string;
}): ReactElement {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} aria-busy={pending} className={className}>
      {pending ? pendingLabel : children}
    </button>
  );
}
