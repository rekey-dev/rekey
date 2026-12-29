import * as React from 'react';
import Link from '@/components/Link';
import { apiGet, getApplication, readErrorFlash } from '@/lib/api';
import {
  COLLECTION_FORM_ERRORS,
  DOCUMENT_MAX_KB,
  MORE_OPTIONS_ERRORS,
  accessLabel,
  exampleRequest,
  listRequest,
  ownerLabel,
  type AppDataCollection,
} from '@/lib/app-data';
import { Card, SectionHeader } from '@/components/Card';
import { Banner } from '@/components/Banner';
import { CopyButton } from '@/components/CopyButton';
import { SavedBanner } from '@/components/SavedBanner';
import { ActionForm } from '@/components/ActionForm';
import { TypedConfirmButton } from '@/components/TypedConfirmButton';
import { ApiErrorText } from '@/components/api-error';
import { publicApiBase } from '../../../billing/shared';
import { CollectionForm } from '../../CollectionForm';
import { deleteCollection, updateCollection } from '../../actions';

export default async function CollectionPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; key: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id, key } = await params;
  const sp = await searchParams;
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  const [collection, application, flash] = await Promise.all([
    apiGet<AppDataCollection>(
      `/api/v1/tenant/applications/${encodeURIComponent(id)}/app-data/collections/${encodeURIComponent(key)}`,
    ),
    getApplication(id),
    readErrorFlash(error),
  ]);
  const apiBase = publicApiBase() ?? '<your Rekey API URL>';

  return (
    <div className="max-w-3xl space-y-5">
      <Link href={`/applications/${id}/app-data`} className="text-xs text-[var(--color-muted-fg)] hover:underline">
        Back to app data
      </Link>
      <SectionHeader
        title={<span className="font-mono">{collection.key}</span>}
        description={`${ownerLabel(collection.ownerScope)} owns each document. ${accessLabel(collection.accessPreset, collection.ownerScope)}.`}
      />

      {sp.created === '1' && <SavedBanner message="Collection created." params={['created']} />}
      {sp.saved === '1' && <SavedBanner message="Changes saved. Documents already stored are checked against the new shape on their next write." />}

      <section className="space-y-2">
        <SectionHeader
          title="Write the first document"
          description={`Run this from your server with a secret key that has the data:write scope (API keys page). Each document can be up to ${DOCUMENT_MAX_KB} KB.${collection.ownerScope === 'application' ? '' : ` Replace the placeholder with the id of the ${collection.ownerScope === 'user' ? 'customer' : 'team account'} that owns the document. A customer signed in to your app can also write their own documents with their token, as the access setting allows.`}`}
        />
        <Snippet code={exampleRequest(apiBase, collection)} />
      </section>

      <section className="space-y-2">
        <SectionHeader
          title="Documents"
          description="The panel cannot list documents yet. To look at them for a support question, list them with a secret key that has the data:read scope. Add filter, updatedSince or cursor to narrow or page the list."
        />
        <Snippet code={listRequest(apiBase, collection.key)} />
      </section>

      <section className="space-y-2">
        <SectionHeader title="Settings" />
        <Card>
          <CollectionForm
            key={collection.updatedAt}
            action={updateCollection.bind(null, id, collection.key)}
            editing
            openMoreOptions={error !== undefined && MORE_OPTIONS_ERRORS.includes(error)}
            initial={{
              key: collection.key,
              ownerScope: collection.ownerScope,
              accessPreset: collection.accessPreset,
              description: collection.description ?? '',
              jsonSchema: JSON.stringify(collection.jsonSchema, null, 2),
              indexedFields: collection.indexedFields.join(', '),
            }}
          >
            {error && error !== 'APP_DATA_COLLECTION_NOT_EMPTY' && (
              <Banner tone="error">
                <ApiErrorText code={error} detail={flash.detail} fix={flash.fix} map={COLLECTION_FORM_ERRORS} />
              </Banner>
            )}
          </CollectionForm>
        </Card>
      </section>

      <section className="space-y-2">
        <SectionHeader title="Delete this collection" />
        <Card className="space-y-3">
          <p className="text-sm text-[var(--color-muted-fg)]">
            Only an empty collection can be deleted, so no document is lost by accident. Delete its documents with a
            secret key first.
          </p>
          {error === 'APP_DATA_COLLECTION_NOT_EMPTY' && (
            <Banner tone="error">
              <ApiErrorText code={error} detail={flash.detail} fix={flash.fix} />
            </Banner>
          )}
          <ActionForm action={deleteCollection.bind(null, id, collection.key)}>
            <TypedConfirmButton
              expected={collection.key}
              title={`Delete the collection ${collection.key}?`}
              description={`Requests from ${application.name} to this collection will be refused. This cannot be undone.`}
              triggerLabel="Delete collection"
              pendingLabel="Deleting…"
            />
          </ActionForm>
        </Card>
      </section>
    </div>
  );
}

function Snippet({ code }: { code: string }): React.JSX.Element {
  return (
    <div className="flex items-start gap-2">
      <pre tabIndex={0} className="min-w-0 flex-1 overflow-x-auto rounded-md border border-[var(--color-border)] bg-[var(--color-surface-muted)] px-3 py-2 font-mono text-xs">
        {code}
      </pre>
      <CopyButton value={code} />
    </div>
  );
}
