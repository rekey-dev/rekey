import * as React from 'react';
import { redirect } from 'next/navigation';
import Link from '@/components/Link';
import { errorQuery, readErrorFlash, api, PanelApiError, getApplication } from '@/lib/api';
import { ActionForm } from '@/components/ActionForm';
import { ApiErrorText } from '@/components/api-error';
import { SavedBanner } from '@/components/SavedBanner';
import { StickyFormFooter } from '@/components/StickyFormFooter';
import { Banner } from '@/components/Banner';
import { PageHeader } from '@/components/PageHeader';

/** Split a textarea into trimmed non-empty lines (also tolerates commas). */
function parseList(raw: FormDataEntryValue | null): string[] {
  return String(raw ?? '')
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function saveAccess(applicationId: string, formData: FormData): Promise<void> {
  'use server';
  const ipAllowlist = parseList(formData.get('ipAllowlist'));
  const corsOrigins = parseList(formData.get('corsOrigins'));
  try {
    await api({
      method: 'PUT',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/access`,
      body: { ipAllowlist, corsOrigins },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`/applications/${applicationId}/access?${await errorQuery(err)}`);
    }
    throw err;
  }
  redirect(`/applications/${applicationId}/access?saved=1`);
}

const ERR: Record<string, string> = {
  TENANT_ROLE_INSUFFICIENT: 'Only owners and admins can change allowed origins and IPs.',
  FST_ERR_VALIDATION: 'One or more entries are not valid. Each IP line takes an address or a range such as 203.0.113.0/24. Each website line looks like https://app.example.com.',
};

// `placeholder:` is the point of this class list. The example values in these
// two boxes render in the SAME mono face as a real entry, and measured at
// 7.4:1 they were no dimmer than configured text, on a security page, an
// empty IP allowlist looked exactly like one containing 10.0.0.0/8. Faint +
// italic makes the distinction visible without a second glance; the explicit
// state line below each box makes it unambiguous.
const textareaCls =
  'w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm font-mono text-[var(--color-fg)] placeholder:italic placeholder:text-[var(--color-faint-fg)] placeholder:opacity-70 focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]';

/**
 * Affirmative "what is in force right now" line, matching how the API-keys page
 * already states its origin rule ("No origin allowlist set, any website can
 * use this key"). An empty security control has to say what it means, not just
 * be empty.
 */
function StateLine({
  configured,
  emptyLabel,
  setLabel,
}: {
  configured: string[];
  emptyLabel: string;
  setLabel: (n: number) => string;
}): React.JSX.Element {
  const n = configured.length;
  return (
    <p
      className={`text-xs font-medium ${
        n === 0 ? 'text-amber-700 dark:text-amber-400' : 'text-[var(--color-fg)]'
      }`}
    >
      {n === 0 ? emptyLabel : setLabel(n)}
    </p>
  );
}

export default async function AccessPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  // The API's own message and fix for this failure, left by `errorQuery`
  // in a short-lived httpOnly cookie. Not in the URL: a query parameter is
  // written by whoever composes the link, and this text renders inside the
  // panel's own error banner.
  const { detail: errorDetail, fix: errorFix } = await readErrorFlash(error);
  const saved = sp.saved === '1';

  const app = await getApplication(id);
  const ipAllowlist = (app.ipAllowlist ?? []).join('\n');
  const corsOrigins = (app.corsOrigins ?? []).join('\n');

  return (
    <div className="space-y-5">
      <PageHeader
        level={2}
        title="Allowed origins & IPs"
        description={
          <>
            Which network addresses may use your secret API keys, and which websites may use your
            publishable key. To sign every customer out after an incident, use{' '}
            <Link href={`/applications/${id}/settings#force-logout`} className="underline underline-offset-2">
              Settings
            </Link>
            .
          </>
        }
      />

      {saved && <SavedBanner message="Allowed origins and IPs saved." />}
      {error && (
        <Banner tone="error">
          <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} />
        </Banner>
      )}

      <ActionForm
        action={saveAccess.bind(null, id)}
        className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] divide-y divide-[var(--color-border)]"
      >
        <div className="space-y-2 px-5 py-4">
          <label className="block text-sm font-medium text-[var(--color-fg)]" htmlFor="ipAllowlist">
            IP allowlist (secret keys)
          </label>
          <p className="text-xs text-[var(--color-muted-fg)]">
            One IP address or range per line, IPv4 or IPv6. A range is written in CIDR form, such as
            203.0.113.0/24. When set, calls made with a secret key (<code>rp_live_</code>/
            <code>rp_test_</code>) must come from an allowed address. Leave it empty to allow any
            address. Browser calls with the publishable key are never checked against this list.
          </p>
          <StateLine
            configured={app.ipAllowlist ?? []}
            emptyLabel="No IP allowlist set, so secret keys may be used from any address."
            setLabel={(n) => `${n} ${n === 1 ? 'entry' : 'entries'} in force, so secret keys are refused from anywhere else.`}
          />
          <textarea
            id="ipAllowlist"
            name="ipAllowlist"
            defaultValue={ipAllowlist}
            rows={4}
            placeholder={'e.g. 10.0.0.0/8\ne.g. 203.0.113.4'}
            className={textareaCls}
          />
        </div>
        <div className="space-y-2 px-5 py-4">
          <label className="block text-sm font-medium text-[var(--color-fg)]" htmlFor="corsOrigins">
            Websites allowed to call from a browser (CORS origins)
          </label>
          <p className="text-xs text-[var(--color-muted-fg)]">
            One origin per line: scheme, host and optional port, no path (for example{' '}
            <code>https://app.example.com</code>). Listing a website lets browsers on it read
            Rekey&apos;s responses (CORS). When the list is set, calls with the publishable key must also carry one
            of these origins. Secret-key calls are never checked against it.
          </p>
          <StateLine
            configured={app.corsOrigins ?? []}
            emptyLabel="No websites listed. Desktop and mobile apps can use the publishable key, but a browser on your website cannot: its calls fail with a network error until you add the website here."
            setLabel={(n) => `${n} ${n === 1 ? 'origin' : 'origins'} allowed, so publishable-key calls from any other website are refused. Desktop and mobile apps, which send no origin, still work.`}
          />
          <textarea
            id="corsOrigins"
            name="corsOrigins"
            defaultValue={corsOrigins}
            rows={4}
            placeholder={'e.g. https://app.example.com\ne.g. https://staging.example.com'}
            className={textareaCls}
          />
        </div>
        {/* Same footer as Auth methods, this page originated the in-card save
            pattern; it now also gets the dirty indicator and the route-change
            guard, so the two security pages behave identically. */}
        <div className="px-5 py-3">
          <StickyFormFooter hint="Applies to new requests immediately." />
        </div>
      </ActionForm>
    </div>
  );
}
