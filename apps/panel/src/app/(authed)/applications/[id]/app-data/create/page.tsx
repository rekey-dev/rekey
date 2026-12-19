import * as React from 'react';
import Link from '@/components/Link';
import { readErrorFlash } from '@/lib/api';
import { COLLECTION_FORM_ERRORS, MORE_OPTIONS_ERRORS, STARTER_SCHEMA } from '@/lib/app-data';
import { Card, SectionHeader } from '@/components/Card';
import { Banner } from '@/components/Banner';
import { ApiErrorText } from '@/components/api-error';
import { CollectionForm } from '../CollectionForm';
import { createCollection } from '../actions';

export default async function NewCollectionPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  const flash = await readErrorFlash(error);

  return (
    <div className="max-w-2xl space-y-5">
      <Link href={`/applications/${id}/app-data`} className="text-xs text-[var(--color-muted-fg)] hover:underline">
        Back to app data
      </Link>
      <SectionHeader
        title="New collection"
        description="A named set of JSON documents your app reads and writes. Choose who owns each document and who can see it; the rest has a working default."
      />
      <Card>
        <CollectionForm
          action={createCollection.bind(null, id)}
          editing={false}
          openMoreOptions={error !== undefined && MORE_OPTIONS_ERRORS.includes(error)}
          initial={{
            key: '',
            ownerScope: 'user',
            accessPreset: 'private',
            description: '',
            jsonSchema: STARTER_SCHEMA,
            indexedFields: '',
          }}
        >
          {error && (
            <Banner tone="error">
              <ApiErrorText code={error} detail={flash.detail} fix={flash.fix} map={COLLECTION_FORM_ERRORS} />
            </Banner>
          )}
        </CollectionForm>
      </Card>
    </div>
  );
}
