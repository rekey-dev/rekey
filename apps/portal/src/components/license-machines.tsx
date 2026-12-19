import * as React from 'react';
import type { EndUserLicenseActivationDto } from '@rekey.dev/shared-types';
import { machineName, seatsLine } from '@/lib/license-machines-copy';
import { removeLicenseMachineAction, type MachineRemovalReturn } from '@/lib/license-actions';
import { ConfirmSubmit } from '@/components/confirm-submit';

/** The machines holding seats on one licence, each with a button that gives its seat back. */
export function LicenseMachines({
  slug,
  licenseId,
  keyPrefix,
  appName,
  seatsAllowed,
  machines,
  canRemove,
  dateOf,
  returnTo,
}: {
  slug: string;
  licenseId: string;
  keyPrefix: string;
  appName: string;
  seatsAllowed: number | null;
  /** Undefined for a licence that is not active; null when they could not be read. */
  machines: EndUserLicenseActivationDto[] | null | undefined;
  canRemove: boolean;
  dateOf: (value: string) => string;
  returnTo: MachineRemovalReturn;
}): React.JSX.Element | null {
  if (machines === undefined) return null;
  if (machines === null) return <p className="text-xs text-[var(--color-muted-fg)]">Its computers could not be loaded right now.</p>;
  return (
    <div className="space-y-2 pt-2">
      <div className="flex items-center gap-3">
        {seatsAllowed !== null && seatsAllowed <= 12 && (
          <span aria-hidden className="flex gap-1">
            {Array.from({ length: seatsAllowed }, (_, i) => (
              <span
                key={i}
                className={`h-2.5 w-5 rounded-sm ${i < machines.length ? 'bg-[var(--color-primary)]' : 'border border-[var(--color-border)] bg-[var(--color-surface-muted)]'}`}
              />
            ))}
          </span>
        )}
        <p className="text-xs text-[var(--color-fg)]">{seatsLine(machines.length, seatsAllowed)}</p>
      </div>
      {machines.length > 0 && (
        <ul className="divide-y divide-[var(--color-border)] rounded-lg border border-[var(--color-border)] px-3">
          {machines.map((machine) => {
            const name = machineName(machine);
            return (
              <li key={machine.id} className="flex items-center justify-between gap-3 py-2">
                <span className="min-w-0 text-sm text-[var(--color-fg)]">
                  {name}
                  <span className="block text-xs text-[var(--color-muted-fg)]">
                    First used {dateOf(machine.firstSeenAt)} · Last used {dateOf(machine.lastSeenAt)}
                  </span>
                </span>
                {canRemove && (
                  <form action={removeLicenseMachineAction.bind(null, slug, licenseId, machine.id, returnTo)} className="shrink-0">
                    <ConfirmSubmit
                      variant="danger"
                      size="sm"
                      label="Remove"
                      triggerName={`Remove ${name} from ${keyPrefix}`}
                      title={`Remove ${name}?`}
                      message={`${name} gives back its seat. ${appName} on it stops working with this licence until it is activated again, which takes a free seat.`}
                      confirmLabel="Remove computer"
                      cancelLabel="Cancel"
                      pendingLabel="Removing…"
                    />
                  </form>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
