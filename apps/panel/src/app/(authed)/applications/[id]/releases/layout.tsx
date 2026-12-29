import * as React from 'react';
import { PageHeader } from '@/components/PageHeader';
import { RELEASES_DESCRIPTION } from '@/lib/release-versions';
import Link from '@/components/Link';

export default async function ReleasesLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ id: string }>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  return (
    <div className="space-y-5">
      <PageHeader level={2} title="Releases" description={RELEASES_DESCRIPTION} action={
          <Link href={`/applications/${id}/release-setup`} className="text-sm text-[var(--color-primary)] underline underline-offset-2">
            Setup
          </Link>
        } />
      <div>{children}</div>
    </div>
  );
}
