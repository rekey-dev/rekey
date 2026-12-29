/**
 * Email templates, and whether each event is sent at all.
 *
 * The two questions belong together, "what does this email say" and "does it
 * go out" are the same row, but they are deliberately independent underneath:
 * `EmailEventSetting` is its own table, so switching an event off does not
 * require customising its body first, and deleting a customisation does not
 * quietly re-enable something somebody turned off.
 *
 * Three of the nine events cannot be switched off while the auth config still
 * depends on them. The API refuses that outright; this page renders the reason
 * in place of the control rather than offering a switch that answers 409.
 */

import * as React from 'react';
import Link from '@/components/Link';
import { redirect } from 'next/navigation';
import { errorMessage } from '@/lib/error-message';
import { api, apiGet, PanelApiError } from '@/lib/api';
import { SectionHeader } from '@/components/Card';
import { Table, TBody, TR, TD } from '@/components/Table';
import { Badge } from '@/components/Badge';
import { Banner } from '@/components/Banner';
import { ActionForm } from '@/components/ActionForm';
import { SubmitButton } from '@/components/SubmitButton';

interface EventRow {
  key: string;
  label: string;
  enabled: boolean;
  customised: boolean;
  essentialBlocker: { code: string; message: string; fix: string } | null;
  /** Sent by Rekey itself, not by this Application, no switch reaches it. */
  systemScoped?: boolean;
}

interface SendControl {
  emailsEnabled: boolean;
  events: EventRow[];
}

async function setEventEnabled(
  applicationId: string,
  eventKey: string,
  enabled: boolean,
): Promise<void> {
  'use server';
  const base = `/applications/${applicationId}/email/templates`;
  try {
    await api({
      method: 'PATCH',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/email-send-control/${encodeURIComponent(eventKey)}`,
      body: { enabled },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${base}?eventError=${encodeURIComponent(err.code)}&event=${encodeURIComponent(eventKey)}`);
    }
    throw err;
  }
  redirect(`${base}?event=${encodeURIComponent(eventKey)}&now=${enabled ? 'on' : 'off'}`);
}

const EVENT_ERR: Record<string, string> = {
  EMAIL_EVENT_REQUIRED_BY_AUTH_CONFIG:
    'A sign-in setting that is on needs this email (password sign-in, magic-link sign-in or required email verification). Turn that setting off first.',
  APP_ACCESS_DENIED: 'This change needs Full access to this product. Ask a workspace owner or admin.',
  TENANT_ROLE_INSUFFICIENT: 'Your role cannot change email settings on this product.',
};

export default async function EmailTemplatesPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const eventError = typeof sp.eventError === 'string' ? sp.eventError : undefined;
  const changed = typeof sp.event === 'string' ? sp.event : undefined;
  const now = typeof sp.now === 'string' ? sp.now : undefined;

  const control = await apiGet<SendControl>(
    `/api/v1/tenant/applications/${encodeURIComponent(id)}/email-send-control`,
    { interruptOnAccessError: false },
  ).catch(() => null);

  if (control === null) {
    return (
      <Banner tone="error">
        The email settings could not be read. Either the request failed, or your access to this
        product does not cover it.
      </Banner>
    );
  }

  const offCount = control.events.filter((e) => !e.enabled).length;

  return (
    <div className="space-y-4">
      <SectionHeader
        title="Templates"
        description="What each email says, and whether it is sent. Buttons in these emails link to the product URL on the Sign-in methods tab, or failing that your first redirect URL or the hosted portal. If none is set, the email goes out without the button."
      />

      {changed && now && (
        <Banner tone="success">
          <code className="font-mono">{changed}</code> is now {now === 'on' ? 'on' : 'off'}
          {now === 'off' ? '. Sends it skips are still listed on the Delivery tab.' : '.'}
        </Banner>
      )}
      {eventError && <Banner tone="error">{errorMessage(EVENT_ERR, eventError)}</Banner>}

      {!control.emailsEnabled && (
        <Banner tone="warning">
          All email is off for this product, so none of these are sent, whatever their own switch
          says.{' '}
          <Link href={`/applications/${id}/email`} className="underline underline-offset-2">
            Settings
          </Link>
        </Banner>
      )}
      {control.emailsEnabled && offCount > 0 && (
        <Banner tone="info">
          {offCount} of {control.events.length} events {offCount === 1 ? 'is' : 'are'} switched off.
          Sends they skip are still listed on the Delivery tab.
        </Banner>
      )}

      <Table>
        <TBody>
          {control.events.map((e) => (
            <TR key={e.key} hover>
              <TD>
                <div className="font-medium">{e.label}</div>
                <div className="font-mono text-xs text-[var(--color-muted-fg)]">{e.key}</div>
                {e.essentialBlocker && (
                  <div className="mt-1 max-w-lg text-[11px] text-[var(--color-muted-fg)]">
                    {e.essentialBlocker.message} {e.essentialBlocker.fix}
                  </div>
                )}
                {e.systemScoped && (
                  <div className="mt-1 max-w-lg text-[11px] text-[var(--color-muted-fg)]">
                    Sent by Rekey to your workspace, not by this product to its customers, so
                    this product&apos;s email switches do not apply to it.
                  </div>
                )}
              </TD>
              <TD>
                {e.systemScoped ? (
                  <Badge tone="neutral">workspace</Badge>
                ) : e.enabled ? (
                  <Badge tone="success" dot>
                    sending
                  </Badge>
                ) : (
                  <Badge tone="danger" dot>
                    off
                  </Badge>
                )}
              </TD>
              <TD>
                <Badge tone={e.customised ? 'info' : 'neutral'}>
                  {e.customised ? 'customised' : 'default'}
                </Badge>
              </TD>
              <TD align="right">
                <div className="flex items-center justify-end gap-3">
                  {e.systemScoped ? (
                    // No switch, because there is nothing for it to switch.
                    // These go out through `dispatchSystem`, which has no
                    // per-Application gate, rendering a control here would
                    // let an operator turn something "off" that keeps arriving.
                    <span
                      className="text-xs text-[var(--color-muted-fg)]"
                      title="Sent by Rekey to your workspace; this product's email switches do not reach it."
                    >
                      not switchable
                    </span>
                  ) : e.essentialBlocker && e.enabled ? (
                    // No switch at all rather than one that 409s. The reason is
                    // already spelled out beside the event.
                    <span
                      className="text-xs text-[var(--color-muted-fg)]"
                      title={e.essentialBlocker.message}
                    >
                      required
                    </span>
                  ) : (
                    <ActionForm action={setEventEnabled.bind(null, id, e.key, !e.enabled)}>
                      <SubmitButton
                        className="text-xs text-[var(--color-muted-fg)] hover:text-[var(--color-fg)] hover:underline"
                        pendingLabel="Saving…"
                      >
                        {e.enabled ? 'Turn off' : 'Turn on'}
                      </SubmitButton>
                    </ActionForm>
                  )}
                  <Link
                    href={`/applications/${id}/email/${encodeURIComponent(e.key)}`}
                    className="text-sm font-medium text-[var(--color-primary)] underline underline-offset-2"
                  >
                    Edit →
                  </Link>
                </div>
              </TD>
            </TR>
          ))}
        </TBody>
      </Table>
    </div>
  );
}
