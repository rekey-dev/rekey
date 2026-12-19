import type { ReactElement, ReactNode } from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { openCases, searchCustomers } from '@/lib/customers';
import { formatDate, formatRelative } from '@/lib/date';
import { portalOrNull } from '@/lib/portal';
import { pageTitle } from '@/lib/refusal-copy';
import { SEARCH_MIN } from '@/lib/search';
import { Banner } from '@/components/Banner';
import { Badge, CARD, Icon, Kbd } from '@/components/ui';

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  return { title: await pageTitle((await params).slug, 'Support cases') };
}

/** A whole row that opens a customer; `j` and `k` move between them. */
const ROW_LINK =
  'grid items-center gap-x-4 gap-y-1 px-4 py-2.5 text-sm transition-colors hover:bg-[var(--color-surface-muted)]';
const CASE_COLS = 'grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[minmax(0,1.3fr)_minmax(0,1.6fr)_minmax(0,1fr)_7rem]';
const RESULT_COLS = 'grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_7rem]';
const HEAD = 'hidden gap-x-4 border-b border-[var(--color-border)] px-4 py-2 text-xs font-medium text-[var(--color-muted-fg)] md:grid';

function Empty({ title, children }: { title: string; children?: ReactNode }): ReactElement {
  return (
    <div className="flex flex-col items-center px-6 py-10 text-center">
      <span className="mb-3 text-[var(--color-faint-fg)]">
        <Icon name="inbox" size={24} />
      </span>
      <p className="text-sm font-medium">{title}</p>
      {children && <p className="mt-1 max-w-sm text-sm text-[var(--color-muted-fg)]">{children}</p>}
    </div>
  );
}

function ListHeading({ id, title, count, hint }: { id: string; title: string; count?: number; hint?: boolean }): ReactElement {
  return (
    <div className="flex items-end justify-between gap-4">
      <h2 id={id} className="text-base font-semibold tracking-tight">
        {title}
        {count !== undefined && <span className="ml-1.5 font-normal text-[var(--color-muted-fg)]">{count}</span>}
      </h2>
      {hint && (
        <p className="hidden items-center gap-1 text-xs text-[var(--color-faint-fg)] sm:flex">
          <Kbd>J</Kbd>
          <Kbd>K</Kbd> to move, <Kbd>Enter</Kbd> to open
        </p>
      )}
    </div>
  );
}

export default async function PortalHome({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement | null> {
  const { slug } = await params;
  const portal = await portalOrNull(slug);
  if (portal === null) return null;
  const applicationId = portal.application.id;

  const query = await searchParams;
  const q = (typeof query.q === 'string' ? query.q : '').trim().slice(0, 254);
  const searched = q.length >= SEARCH_MIN;
  const [results, cases] = await Promise.all([
    searched ? searchCustomers(applicationId, q) : Promise.resolve(undefined),
    openCases(applicationId),
  ]);
  const customerHref = (id: string): string => `/${slug}/customers/${encodeURIComponent(id)}`;

  return (
    <>
      <h1 className="sr-only">{q ? `Customers matching ${q}` : 'Support cases'}</h1>

      {q !== '' && (
        <section aria-labelledby="results" className="space-y-3">
          <ListHeading id="results" title={`Customers matching “${q}”`} count={results?.items.length} hint={!!results?.items.length} />
          {!searched && <Banner tone="warn">Type at least {SEARCH_MIN} characters.</Banner>}
          {results === null && <Banner tone="error">The search could not be run. Try again.</Banner>}
          {results && (
            <div className={CARD}>
              {results.items.length === 0 ? (
                <Empty title="No customer matches">Part of an email works. An id must be typed in full.</Empty>
              ) : (
                <>
                  <div className={`${HEAD} ${RESULT_COLS}`} aria-hidden>
                    <span>Customer</span>
                    <span>Status</span>
                    <span>Joined</span>
                  </div>
                  <ul className="divide-y divide-[var(--color-border)]">
                    {results.items.map((c) => (
                      <li key={c.id}>
                        <Link data-nav-row href={customerHref(c.id)} className={`${ROW_LINK} ${RESULT_COLS}`}>
                          <span className="truncate font-medium">{c.email}</span>
                          <span className="col-span-2 row-start-2 flex flex-wrap gap-1.5 md:col-span-1 md:row-start-auto">
                            {c.bannedAt && <Badge tone="danger">Banned</Badge>}
                            {!c.emailVerified && <Badge>Email not verified</Badge>}
                          </span>
                          <span className="col-start-2 row-start-1 text-xs text-[var(--color-muted-fg)] md:col-start-auto md:row-start-auto">
                            {formatDate(c.createdAt)}
                          </span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                  {results.page.hasMore && (
                    <p className="border-t border-[var(--color-border)] px-4 py-2 text-xs text-[var(--color-muted-fg)]">
                      First {results.items.length} of {results.page.total}. Type more of the address to narrow it.
                    </p>
                  )}
                </>
              )}
            </div>
          )}
        </section>
      )}

      <section aria-labelledby="open-cases" className="space-y-3">
        <ListHeading id="open-cases" title="Open cases" count={cases?.items.length} hint={!q && !!cases?.items.length} />
        {cases === null && <Banner tone="error">The open cases could not be read. Reload to try again.</Banner>}
        {cases && (
          <div className={CARD}>
            {cases.items.length === 0 ? (
              <Empty title="No open cases">Find a customer with the search above to start one.</Empty>
            ) : (
              <>
                <div className={`${HEAD} ${CASE_COLS}`} aria-hidden>
                  <span>Customer</span>
                  <span>Reason</span>
                  <span>Capabilities</span>
                  <span>Opened</span>
                </div>
                <ul className="divide-y divide-[var(--color-border)]">
                  {cases.items.map((c) => (
                    <li key={c.id}>
                      <Link data-nav-row href={customerHref(c.endUserId)} className={`${ROW_LINK} ${CASE_COLS}`}>
                        <span className="truncate font-medium">{c.endUserEmail ?? 'Deleted customer'}</span>
                        <span className="col-span-2 row-start-2 truncate text-[var(--color-muted-fg)] md:col-span-1 md:row-start-auto">
                          {c.reason}
                        </span>
                        <span className="hidden flex-wrap gap-1 md:flex">
                          {c.capabilities.map((cap) => (
                            <Badge key={cap} mono>
                              {cap}
                            </Badge>
                          ))}
                        </span>
                        <span className="col-start-2 row-start-1 text-xs text-[var(--color-muted-fg)] md:col-start-auto md:row-start-auto">
                          {formatRelative(c.openedAt)}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
                {cases.page.hasMore && (
                  <p className="border-t border-[var(--color-border)] px-4 py-2 text-xs text-[var(--color-muted-fg)]">
                    First {cases.items.length} of {cases.page.total}.
                  </p>
                )}
              </>
            )}
          </div>
        )}
      </section>
    </>
  );
}
