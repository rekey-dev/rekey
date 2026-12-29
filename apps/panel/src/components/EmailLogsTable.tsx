import * as React from 'react';
import { FilterChips } from '@/components/FilterChips';
import type { EmailLogWithApp } from '@/lib/api';
import { formatDateTime } from '@/lib/date';
import { Table, THead, TBody, TR, TH, TD } from './Table';
import { Badge, type BadgeTone } from './Badge';
import { EmptyState } from './EmptyState';
import { statusLabel } from './StatusPill';
import { DEFAULT_PAGE_SIZE } from './Pager';

const VIA_LABEL: Record<string, string> = {
  byo_resend: 'Resend',
  byo_smtp: 'SMTP',
  default_resend: 'Default Resend',
  default_smtp: 'Server SMTP',
  none: '—',
};

function StatusBadge({ status }: { status: string }): React.JSX.Element {
  // `suppressed` reads NEUTRAL, not amber. The Settings page calls it "an
  // outcome, not a failure", an operator who turned an event off and then
  // sees a warning-toned row would reasonably go looking for a fault that is
  // not there.
  const tone: BadgeTone =
    status === 'sent'
      ? 'success'
      : status === 'error'
        ? 'danger'
        : status === 'suppressed'
          ? 'neutral'
          : 'warning';
  return <Badge tone={tone}>{status === 'no_transport' ? NO_PROVIDER_LABEL : statusLabel(status)}</Badge>;
}

const NO_PROVIDER_LABEL = 'No email provider';

/** The built-in event, or the custom template and version, that produced a row. */
function emailSource(r: EmailLogWithApp): string {
  if (r.eventKey) return r.eventKey === 'mfa_enabled' ? 'Two-factor turned on' : statusLabel(r.eventKey);
  if (r.customTemplateKey) {
    return r.customTemplateVersion ? `${r.customTemplateKey} v${r.customTemplateVersion}` : r.customTemplateKey;
  }
  return '—';
}

/**
 * Read-only email send-log table. Used by both the per-application and the
 * workspace-wide (per-tenant) views; set `showApp` to render the owning-app
 * column (the workspace view), per-app pages omit it.
 */
export function EmailLogsTable({
  rows,
  showApp = false,
  filtered = false,
}: {
  rows: EmailLogWithApp[];
  showApp?: boolean;
  /** True when a status filter is active, distinguishes "no matches" from "no sends at all". */
  filtered?: boolean;
}): React.JSX.Element {
  if (rows.length === 0) {
    return (
      <EmptyState
        title={filtered ? 'No emails match this filter' : 'No email sends recorded yet'}
      />
    );
  }
  return (
    <Table minWidth="min-w-[56rem]">
      <THead>
        <TR>
          <TH>When</TH>
          {showApp && <TH>Product</TH>}
          <TH>To</TH>
          <TH>Subject</TH>
          <TH>Event</TH>
          <TH>Via</TH>
          <TH>Status</TH>
        </TR>
      </THead>
      <TBody>
        {rows.map((r) => (
          <TR key={r.id} hover>
            <TD muted className="whitespace-nowrap text-xs">
              {formatDateTime(r.createdAt)}
            </TD>
            {showApp && (
              <TD className="text-xs">
                {r.application ? (
                  r.application.name
                ) : (
                  <span className="italic text-[var(--color-muted-fg)]">system</span>
                )}
              </TD>
            )}
            <TD>{r.toAddress}</TD>
            <TD className="max-w-[18rem] truncate" >
              <span title={r.subject}>{r.subject}</span>
            </TD>
            <TD muted>{emailSource(r)}</TD>
            <TD muted className="whitespace-nowrap text-xs">
              {VIA_LABEL[r.via] ?? r.via}
            </TD>
            <TD>
              <div className="space-y-1">
                <StatusBadge status={r.status} />
                {/* A suppressed row carries its REASON in the same column an
                    error uses, and the reason is the entire point of showing
                    the row: "the welcome event is turned off" is what the
                    operator came here to learn. */}
                {r.error && (r.status === 'error' || r.status === 'suppressed') && (
                  <div
                    className={`max-w-[16rem] truncate text-[11px] ${
                      r.status === 'suppressed'
                        ? 'text-[var(--color-muted-fg)]'
                        : 'text-red-600 dark:text-red-400'
                    }`}
                    title={r.error}
                  >
                    {r.error}
                  </div>
                )}
              </div>
            </TD>
          </TR>
        ))}
      </TBody>
    </Table>
  );
}

/**
 * Status filter pills shared by both log views. `basePath` is the page URL.
 *
 * Changing the filter resets `offset` to page 1 (correct, a new filter is a
 * new result set) but PRESERVES the active page size (`ps`), so the user's
 * 10/25/100 choice survives a filter click, matching `Pager`'s own link
 * behaviour. Pass `pageSize` from the page's `readPageSize(sp)`.
 */
export function EmailLogStatusFilter({
  basePath,
  active,
  pageSize,
  extra,
}: {
  basePath: string;
  active: string | undefined;
  pageSize?: number;
  /** Other filters to carry on each link, such as the address searched for. */
  extra?: Record<string, string>;
}): React.JSX.Element {
  const opts: Array<{ value: string | undefined; label: string }> = [
    { value: undefined, label: 'All' },
    { value: 'sent', label: 'Sent' },
    { value: 'error', label: 'Errors' },
    { value: 'no_transport', label: NO_PROVIDER_LABEL },
    { value: 'suppressed', label: 'Suppressed' },
    { value: 'unknown', label: 'Unknown' },
  ];
  const buildHref = (value: string | undefined): string => {
    const p = new URLSearchParams(extra);
    if (value) p.set('status', value);
    // Preserve a non-default page size; offset intentionally omitted (reset to page 1).
    if (pageSize !== undefined && pageSize !== DEFAULT_PAGE_SIZE) p.set('ps', String(pageSize));
    const s = p.toString();
    return `${basePath}${s ? `?${s}` : ''}`;
  };
  return (
    <FilterChips
      chips={opts.map((o) => ({ value: o.value, label: o.label }))}
      active={active}
      hrefFor={buildHref}
      label="Filter delivery log by outcome"
    />
  );
}
