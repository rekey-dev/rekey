import * as React from 'react';
import Link from '@/components/Link';
import { apiGet, getApplication, readErrorFlash } from '@/lib/api';
import type { Page } from '@/lib/paginate';
import { formatDateTime } from '@/lib/date';
import {
  OUTCOME_GROUPS,
  itemSummary,
  licenseApiBaseUrl,
  type LemonSqueezyImportItem,
  type LemonSqueezyImportRun,
  type OutcomeGroup,
} from '@/lib/lemon-squeezy-import';
import { Card, SectionHeader } from '@/components/Card';
import { Badge } from '@/components/Badge';
import { Banner } from '@/components/Banner';
import { CopyButton } from '@/components/CopyButton';
import { ActionForm } from '@/components/ActionForm';
import { Field, fieldInputCls } from '@/components/Field';
import { TypedConfirmButton } from '@/components/TypedConfirmButton';
import { ApiErrorText } from '@/components/api-error';
import { publicApiBase } from '../billing/shared';
import { PreviewForm } from './PreviewForm';
import { applyLemonSqueezyImport, previewLemonSqueezyImport } from './actions';

const ROWS_SHOWN = 50;

const ERRORS: Record<string, string> = {
  LEMON_SQUEEZY_API_KEY_REJECTED:
    'Lemon Squeezy refused that API key. Create one under Settings, API in live mode, and paste it whole. A test mode key sees only test data.',
  IMPORT_CONFIRM_MISMATCH: 'What you typed did not match the product’s short name. Nothing was imported.',
  IMPORT_RUN_NOT_READY: 'This preview has already been applied, or is being applied. Run a new preview to import again.',
  TENANT_ROLE_INSUFFICIENT: 'Only workspace owners and admins can import licence keys.',
};

interface RunWithItems {
  run: LemonSqueezyImportRun;
  items: Page<LemonSqueezyImportItem>;
}

export default async function LemonSqueezyImportPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const runId = typeof sp.run === 'string' ? sp.run : undefined;
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  const base = `/api/v1/tenant/applications/${encodeURIComponent(id)}/lemon-squeezy-imports`;

  const [application, flash, runs, current] = await Promise.all([
    getApplication(id),
    readErrorFlash(error),
    apiGet<Page<LemonSqueezyImportRun>>(`${base}?limit=10`, { interruptOnAccessError: false }).catch(() => null),
    runId ? apiGet<RunWithItems>(`${base}/${encodeURIComponent(runId)}?limit=1`) : Promise.resolve(null),
  ]);
  const run = current?.run ?? null;
  const groups = run ? OUTCOME_GROUPS.filter((g) => (run.counts[g.outcome] ?? 0) > 0) : [];
  const rows = run
    ? await Promise.all(
        groups.map((g) =>
          apiGet<RunWithItems>(`${base}/${encodeURIComponent(run.id)}?outcome=${g.outcome}&limit=${ROWS_SHOWN}`).then((r) => r.items),
        ),
      )
    : [];
  const errorBanner = error && (
    <Banner tone="error">
      <ApiErrorText code={error} detail={flash.detail} fix={flash.fix} map={ERRORS} />
    </Banner>
  );
  const willImport = run?.counts.create ?? 0;
  const apiBase = publicApiBase();

  return (
    <div className="max-w-3xl space-y-5">
      <SectionHeader
        title="Move licence keys from Lemon Squeezy"
        description="Bring every licence key you sold on Lemon Squeezy into this product, with the same key strings, so your customers keep their licences. Lemon Squeezy stops processing payments on 31 March 2027."
      />

      <Card className="space-y-2">
        <h3 className="text-sm font-medium">How it works</h3>
        <ol className="list-decimal space-y-1 pl-5 text-sm text-[var(--color-muted-fg)]">
          <li>Paste a Lemon Squeezy API key and run a preview. Nothing is written yet.</li>
          <li>Read what would happen to each key.</li>
          <li>Apply, entering the API key again.</li>
          <li>Point your software at Rekey. Until you ship that update, it keeps calling Lemon Squeezy.</li>
        </ol>
      </Card>

      {!application.billingConfig.enabled && (
        <Banner tone="warning">
          Billing is off for this product, so the imported keys cannot be checked yet: your software would be told billing is
          not enabled. You can preview and import now, and{' '}
          <Link href={`/applications/${id}/billing`} className="underline">
            turn billing on under Billing setup
          </Link>{' '}
          before your software starts calling Rekey.
        </Banner>
      )}

      {!run && (
        <section className="space-y-2">
          <SectionHeader title="1. Preview" />
          <Card>
            <PreviewForm action={previewLemonSqueezyImport.bind(null, id)}>{errorBanner}</PreviewForm>
          </Card>
        </section>
      )}

      {run && (
        <section className="space-y-3">
          <SectionHeader
            title="2. What the import would do"
            description={`Preview from ${formatDateTime(run.createdAt)}${run.storeId ? `, store ${run.storeId}` : ''}. ${run.counts.total ?? 0} keys read.`}
            action={
              <Link href={`/applications/${id}/lemon-squeezy-import`} className="text-sm text-[var(--color-primary)] underline underline-offset-2">
                New preview
              </Link>
            }
          />
          {groups.length === 0 && <Banner tone="info">Lemon Squeezy returned no licence keys for this API key.</Banner>}
          {groups.map((g, i) => (
            <OutcomeCard key={g.outcome} group={g} count={run.counts[g.outcome] ?? 0} page={rows[i]!} />
          ))}
        </section>
      )}

      {run?.status === 'ready' && (
        <section className="space-y-2">
          <SectionHeader title="3. Apply" />
          <Card className="space-y-3">
            {errorBanner}
            {willImport === 0 ? (
              <p className="text-sm text-[var(--color-muted-fg)]">
                Nothing in this preview would be imported. Deal with the held-back keys above, then run a new preview.
              </p>
            ) : (
              <ActionForm action={applyLemonSqueezyImport.bind(null, id, run.id)} className="space-y-3">
                <Field
                  label="Lemon Squeezy API key, again"
                  required
                  hint="Rekey did not keep the key from the preview. Applying reads Lemon Squeezy again and writes a key only if it and its buyer's email are unchanged since the preview."
                >
                  <input type="password" name="apiKey" required autoComplete="off" spellCheck={false} className={`${fieldInputCls} font-mono`} />
                </Field>
                <TypedConfirmButton
                  expected={application.slug}
                  name="confirm"
                  title={`Import ${willImport} licence key${willImport === 1 ? '' : 's'}?`}
                  description="This creates licences and customer accounts for real buyers. It cannot be undone from here. To confirm, type the product’s short name shown below."
                  triggerLabel={`Import ${willImport} key${willImport === 1 ? '' : 's'}`}
                  confirmLabel="Import them"
                  pendingLabel="Importing…"
                  triggerClassName="inline-flex items-center rounded-md bg-[var(--color-primary)] px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] disabled:opacity-60"
                />
              </ActionForm>
            )}
          </Card>
        </section>
      )}

      {run?.status === 'applying' && <Banner tone="info">This import is being applied. Reload in a moment.</Banner>}
      {run?.status === 'failed' && (
        <Banner tone="error">
          The import stopped part way{run.error ? `: ${run.error}` : '.'} Run a new preview: what did land shows as already
          imported, and the rest is offered again.
        </Banner>
      )}

      {run?.status === 'applied' && (
        <section className="space-y-2">
          <SectionHeader title="4. Point your software at Rekey" />
          <Card className="space-y-4">
            <p className="text-sm">
              Imported {run.counts.imported ?? 0} key{run.counts.imported === 1 ? '' : 's'}
              {run.counts.failed ? `, ${run.counts.failed} failed (listed above)` : ''}.{' '}
              {application.billingConfig.enabled
                ? "Your customers' keys now work against Rekey."
                : 'Turn billing on under Billing setup before your software calls the address below. Until then Rekey answers every licence call with "billing is not enabled".'}
            </p>
            <div className="space-y-1">
              <p className="text-xs font-medium">Licence API base URL</p>
              {apiBase ? (
                <div className="flex items-start gap-2">
                  <code className="min-w-0 flex-1 break-all rounded-md border border-[var(--color-border)] bg-[var(--color-surface-muted)] px-3 py-2 font-mono text-xs">
                    {licenseApiBaseUrl(apiBase, application.slug)}
                  </code>
                  <CopyButton value={licenseApiBaseUrl(apiBase, application.slug)} />
                </div>
              ) : (
                <Banner tone="warning">
                  The panel does not know the API&apos;s public address. Set NEXT_PUBLIC_API_URL for the panel. The base URL is
                  that address followed by /api/v1/lemon-squeezy/{application.slug}.
                </Banner>
              )}
              <p className="text-xs text-[var(--color-muted-fg)]">
                In your software, put this address where it has https://api.lemonsqueezy.com. The activate, validate and
                deactivate calls after it, and their answers, stay the same.
              </p>
            </div>
            <div className="space-y-1">
              <p className="text-xs font-medium">What is left to do</p>
              <ol className="list-decimal space-y-1 pl-5 text-sm text-[var(--color-muted-fg)]">
                <li>
                  Ship an update that sends licence calls to the address above. Copies of your software that are never
                  updated keep calling Lemon Squeezy until it shuts down, and stop working then.
                </li>
                <li>
                  Just before you stop selling on Lemon Squeezy, run another import here. It brings in keys sold since this
                  one; keys already imported are left alone.
                </li>
                <li>Stop selling on Lemon Squeezy and sell through a payment provider set up in Rekey, which issues new licences itself.</li>
              </ol>
            </div>
          </Card>
        </section>
      )}

      {runs && runs.items.length > 0 && (
        <section className="space-y-2">
          <SectionHeader title="Earlier imports" />
          <ul className="divide-y divide-[var(--color-border)] rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] text-sm">
            {runs.items.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
                <span className="text-xs text-[var(--color-muted-fg)]">
                  {formatDateTime(r.createdAt)} · {r.counts.total ?? 0} keys
                </span>
                <span className="flex items-center gap-3">
                  <Badge tone={r.status === 'applied' ? 'success' : r.status === 'failed' ? 'danger' : 'info'} dot>
                    {r.status === 'ready' ? 'preview' : r.status}
                  </Badge>
                  <Link
                    href={`/applications/${id}/lemon-squeezy-import?run=${r.id}`}
                    className="text-sm font-medium text-[var(--color-primary)] underline underline-offset-2"
                  >
                    Open
                  </Link>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function OutcomeCard({
  group,
  count,
  page,
}: {
  group: OutcomeGroup;
  count: number;
  page: Page<LemonSqueezyImportItem>;
}): React.JSX.Element {
  return (
    <Card className="space-y-2">
      <div className="flex items-start justify-between gap-3">
        <h3 className="text-sm font-medium">{group.title}</h3>
        <Badge tone={group.tone}>{count}</Badge>
      </div>
      <p className="text-sm text-[var(--color-muted-fg)]">{group.explanation}</p>
      {group.todo && (
        <p className="text-sm">
          <span className="font-medium">What to do: </span>
          {group.todo}
        </p>
      )}
      <details className="[&_summary]:cursor-pointer">
        <summary className="text-xs text-[var(--color-primary)]">
          Show {page.items.length < count ? `the first ${page.items.length} of ${count}` : count === 1 ? 'the key' : `all ${count}`}
        </summary>
        <ul className="mt-2 divide-y divide-[var(--color-border)] text-xs">
          {page.items.map((item) => (
            <li key={item.id} className="grid gap-0.5 py-2 sm:grid-cols-[10rem_1fr] sm:gap-3">
              <span className="font-mono">{item.keyPrefix ? `${item.keyPrefix}…` : `#${item.externalId}`}</span>
              <span className="min-w-0">
                <span className="block break-all">{item.email ?? 'No email'}</span>
                <span className="block text-[var(--color-muted-fg)]">{itemSummary(item)}</span>
              </span>
            </li>
          ))}
        </ul>
      </details>
    </Card>
  );
}
