import * as React from 'react';
import Link from '@/components/Link';
import { apiGet, readErrorFlash } from '@/lib/api';
import { DOCUMENT_MAX_KB, accessLabel, ownerLabel, type AppDataSettings } from '@/lib/app-data';
import { Card, SectionHeader } from '@/components/Card';
import { Table, THead, TBody, TR, TH, TD } from '@/components/Table';
import { Banner } from '@/components/Banner';
import { EmptyState } from '@/components/EmptyState';
import { Icon } from '@/components/Icon';
import { ActionForm } from '@/components/ActionForm';
import { SubmitButton } from '@/components/SubmitButton';
import { SavedBanner } from '@/components/SavedBanner';
import { ApiErrorText } from '@/components/api-error';
import { setAppDataEnabled } from './actions';

export default async function AppDataPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  const [settings, flash] = await Promise.all([
    apiGet<AppDataSettings>(`/api/v1/tenant/applications/${encodeURIComponent(id)}/app-data`),
    readErrorFlash(error),
  ]);
  const newHref = `/applications/${id}/app-data/create`;

  return (
    <div className="space-y-5">
      <SectionHeader
        title="App data"
        description="Keep your app's own records in Rekey, such as settings, saved work or a catalogue, so you do not need a second backend. Each collection holds JSON documents of one shape, and you choose who may read and change them."
        action={
          settings.enabled ? (
            <Link
              href={newHref}
              className="inline-flex items-center rounded-md bg-[var(--color-primary)] px-3 py-1.5 text-sm font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)]"
            >
              New collection
            </Link>
          ) : undefined
        }
      />

      {sp.deleted === '1' && <SavedBanner message="Collection deleted." params={['deleted']} />}
      {error && (
        <Banner tone="error">
          <ApiErrorText code={error} detail={flash.detail} fix={flash.fix} />
        </Banner>
      )}

      <Card className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <p className="text-sm font-medium">App data is {settings.enabled ? 'on' : 'off'}</p>
          <p className="text-xs text-[var(--color-muted-fg)]">
            {settings.enabled
              ? 'Your app can read and write documents with its keys. Turning it off keeps every document and refuses every request until you turn it on again.'
              : 'While it is off, every app data request is refused. Turning it on lets your app read and write documents in the collections you define here.'}
          </p>
        </div>
        <ActionForm action={setAppDataEnabled.bind(null, id, !settings.enabled)} className="shrink-0">
          <SubmitButton
            pendingLabel={settings.enabled ? 'Turning off…' : 'Turning on…'}
            className={
              settings.enabled
                ? 'rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm hover:bg-[var(--color-surface-muted)] disabled:opacity-60'
                : undefined
            }
          >
            {settings.enabled ? 'Turn off app data' : 'Turn on app data'}
          </SubmitButton>
        </ActionForm>
      </Card>

      <section className="space-y-3">
        <SectionHeader title="Collections" count={`(${settings.collections.length})`} />
        {settings.collections.length === 0 ? (
          <EmptyState
            icon={<Icon name="database" size={24} />}
            title="No collections yet"
            description={`A collection is a named set of documents your app reads and writes, for example "notes" or "preferences". Each document can be up to ${DOCUMENT_MAX_KB} KB.`}
            action={
              settings.enabled ? (
                <Link href={newHref} className="text-sm font-medium text-[var(--color-primary)] underline underline-offset-2">
                  Create the first collection
                </Link>
              ) : (
                <span className="text-xs text-[var(--color-muted-fg)]">Turn app data on to create one.</span>
              )
            }
          />
        ) : (
          <Table minWidth="min-w-[40rem]">
            <THead>
              <TR>
                <TH>Name</TH>
                <TH>Owned by</TH>
                <TH>Who can read and change</TH>
                <TH align="right"> </TH>
              </TR>
            </THead>
            <TBody>
              {settings.collections.map((c) => (
                <TR key={c.id} hover>
                  <TD className="font-mono text-xs">{c.key}</TD>
                  <TD muted className="text-xs">
                    {ownerLabel(c.ownerScope)}
                  </TD>
                  <TD muted className="text-xs">
                    {accessLabel(c.accessPreset, c.ownerScope)}
                  </TD>
                  <TD align="right">
                    <Link
                      href={`/applications/${id}/app-data/collections/${c.key}`}
                      className="text-sm font-medium text-[var(--color-primary)] underline underline-offset-2"
                    >
                      Open
                    </Link>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
        <p className="text-xs text-[var(--color-muted-fg)]">
          Your workspace plan may cap how many collections and documents each product holds. When a cap is reached, the
          request is refused with a message that says which one.
        </p>
      </section>
    </div>
  );
}
