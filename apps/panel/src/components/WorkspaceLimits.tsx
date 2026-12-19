import * as React from 'react';
import type { WorkspaceLimitsDto } from '@/lib/api';
import { formatFileSize } from '@/lib/release-form';

/**
 * Workspace resource ceilings and the usage counted against them.
 *
 * Built for a deployment that has set NO limits, which is the default and the
 * state of every self-host that never touches the feature. That case is not an
 * error and not an empty state, it is the normal, fully-working configuration,
 * so it renders as an affirmative "no limit" rather than a blank, a zero, or a
 * meter pinned at 0%. Reading an absent ceiling as 0 is the specific bug this
 * component exists to not have: it would tell an unlimited workspace it was
 * full.
 *
 * Three shapes have to look right:
 *
 *   - nothing configured    → every row reads "no limit"
 *   - partly configured     → a deployment may cap production apps and not
 *                             end-users; the rows are independent
 *   - a very large ceiling  → 1,000,000 must not overflow its row, and a meter
 *                             at 0.0003% must not render as a stray pixel that
 *                             reads like a rendering fault
 *
 * The numbers are read-only here on purpose. Only a deployment super-admin can
 * write `Tenant.limits`; a ceiling the workspace can raise itself is not a
 * ceiling. The footnote says so rather than leaving an operator hunting for an
 * edit control that does not exist.
 *
 * Rendered only for OWNER/ADMIN. The endpoint behind it refuses MEMBERs because
 * both usage figures are workspace-wide, and the application list is
 * grant-scoped precisely so a MEMBER is not handed a workspace-wide count. The
 * caller decides whether to fetch; this component does not handle a missing
 * payload, because "render nothing" is the page's decision, not this one's.
 */

/** One ceiling, or the absence of one. `max` null/undefined means unlimited. */
interface LimitRowProps {
  label: string;
  /** What the number counts, in the operator's terms, not the column name. */
  hint: string;
  used: number;
  max: number | null | undefined;
  /** How to write the two numbers. Counts by default; storage passes a byte formatter. */
  format?: (n: number) => string;
}

export const RELEASE_STORAGE_HINT =
  'Installers uploaded to the storage this Rekey deployment provides, across every product. A file being checked, an upload no release uses yet and a file waiting to be deleted all count. Each product also has a limit of its own.';

function fmt(n: number): string {
  return n.toLocaleString();
}

function Meter({ used, max, format = fmt }: { used: number; max: number; format?: (n: number) => string }): React.JSX.Element {
  // Guard the zero-ceiling case before dividing. `maxProductionApps: 0` is a
  // legitimate configuration (a workspace deliberately allowed no production
  // apps) and it is the one value that would make this NaN.
  const pct = max <= 0 ? 100 : Math.min(100, (used / max) * 100);
  const atCeiling = used >= max;
  // A workspace one slot from its ceiling is the case worth catching before it
  // bites, so it gets its own tone rather than reading as ordinary headroom.
  const nearCeiling = !atCeiling && max > 0 && max - used <= Math.max(1, Math.floor(max * 0.1));

  const tone = atCeiling
    ? 'bg-red-500'
    : nearCeiling
      ? 'bg-amber-500'
      : 'bg-[var(--color-primary)]';

  return (
    <div
      className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-bg)]"
      role="img"
      aria-label={`${format(used)} of ${format(max)} used`}
    >
      <div
        className={`h-full rounded-full ${tone}`}
        // A non-zero usage must never round away to an invisible bar, at a
        // ceiling of 1,000,000 a single used slot is 0.0001%, which paints
        // nothing at all and reads as "zero used" when it is not.
        style={{ width: `${pct === 0 ? 0 : Math.max(pct, 1.5)}%` }}
      />
    </div>
  );
}

export function LimitRow({ label, hint, used, max, format = fmt }: LimitRowProps): React.JSX.Element {
  const unlimited = max === null || max === undefined;

  return (
    <div className="space-y-1.5 py-3.5 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="text-sm font-medium text-[var(--color-fg)]">{label}</span>
        <span className="font-mono text-sm tabular-nums text-[var(--color-fg)]">
          {unlimited ? (
            <>
              {format(used)}{' '}
              <span className="text-[var(--color-muted-fg)]">· no limit</span>
            </>
          ) : (
            <>
              {format(used)}{' '}
              <span className="text-[var(--color-muted-fg)]">of {format(max)}</span>
            </>
          )}
        </span>
      </div>
      {!unlimited && <Meter used={used} max={max} format={format} />}
      <p className="text-xs text-[var(--color-muted-fg)]">{hint}</p>
    </div>
  );
}

export function WorkspaceLimits({
  data,
}: {
  data: WorkspaceLimitsDto;
}): React.JSX.Element {
  const { limits, usage } = data;
  const storageLimited = limits.maxReleaseStorageBytes !== null && limits.maxReleaseStorageBytes !== undefined;
  const anyLimitSet =
    (limits.maxProductionApps !== null && limits.maxProductionApps !== undefined) ||
    (limits.maxActiveEndUsers !== null && limits.maxActiveEndUsers !== undefined) ||
    (limits.maxContacts !== null && limits.maxContacts !== undefined) ||
    (limits.maxContactLists !== null && limits.maxContactLists !== undefined) ||
    storageLimited;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-sm font-semibold text-[var(--color-fg)]">Usage and limits</h2>
        <p className="mt-1 text-sm text-[var(--color-muted-fg)]">
          {anyLimitSet
            ? 'What this workspace is using, against the ceilings set for it.'
            : 'What this workspace is using. This deployment sets no ceilings, so nothing here can run out.'}
        </p>
      </div>

      <div className="divide-y divide-[var(--color-border)]">
        <LimitRow
          label="Live products"
          hint="Products set to production that are switched on. Switched-off products are not counted, and development and staging products never are."
          used={usage.productionApps}
          max={limits.maxProductionApps}
        />
        <LimitRow
          label="Customers"
          hint="Across every product in this workspace. Erased customers are not counted."
          used={usage.activeEndUsers}
          max={limits.maxActiveEndUsers}
        />
        {usage.contacts !== undefined && (
          <LimitRow
            label="Contacts"
            hint="People on any list, counted once per address per product. Only a new address is refused at the limit; people already on a list can still join and leave lists."
            used={usage.contacts}
            max={limits.maxContacts}
          />
        )}
        {usage.contactLists !== undefined && (
          <LimitRow
            label="Lists"
            hint="Lists across every product. Archived lists are not counted."
            used={usage.contactLists}
            max={limits.maxContactLists}
          />
        )}
        {usage.releaseStorageBytes !== undefined && (storageLimited || usage.releaseStorageBytes > 0) && (
          <LimitRow
            label="Installer storage"
            hint={RELEASE_STORAGE_HINT}
            used={usage.releaseStorageBytes}
            max={limits.maxReleaseStorageBytes}
            format={formatFileSize}
          />
        )}
      </div>

      {anyLimitSet && (
        <p className="text-xs text-[var(--color-muted-fg)]">
          Limits are set by whoever runs this deployment and cannot be changed from the panel. On a
          self-hosted Rekey a deployment administrator sets them; on Rekey Cloud, get in touch to
          raise one. Reaching a limit never takes anything offline: existing products keep
          working and existing customers keep signing in.
        </p>
      )}
    </div>
  );
}
