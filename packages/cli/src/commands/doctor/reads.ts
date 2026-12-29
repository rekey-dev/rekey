/** Reads the `rekey doctor` checks share, and what a check says when its read is refused. */

import type { Paged } from '@rekey.dev/node';
import { MAX_LIST_LIMIT, callApi, type ApiError, type ApiResult } from '../../lib/api.js';
import type { Finding } from './check.js';

/** Pages read per list before a check works with what it has. 50 pages of 100 rows. */
const MAX_PAGES = 50;

const BILLING_SCOPE_FIX =
  'The operator token is not allowed this read. Use a token with the read scope whose workspace membership can read billing on this Application.';

export interface AllRows<T, Extra = unknown> {
  items: T[];
  total: number;
  /** The first page as answered, for a list that carries more than its rows. */
  firstPage: Paged<T> & Extra;
}

export async function allPages<T, Extra = unknown>(
  apiUrl: string,
  token: string,
  path: string,
): Promise<ApiResult<AllRows<T, Extra>>> {
  const items: T[] = [];
  const joiner = path.includes('?') ? '&' : '?';
  let firstPage: (Paged<T> & Extra) | undefined;
  for (let pageNumber = 0; ; pageNumber++) {
    const page = await callApi<Paged<T> & Extra>(apiUrl, token, {
      method: 'GET',
      path: `${path}${joiner}limit=${MAX_LIST_LIMIT}&offset=${pageNumber * MAX_LIST_LIMIT}`,
    });
    if (!page.ok) return page;
    firstPage ??= page.data;
    items.push(...page.data.items);
    if (!page.data.page.hasMore || pageNumber + 1 >= MAX_PAGES) {
      return { ok: true, data: { items, total: page.data.page.total, firstPage } };
    }
  }
}

/** A check whose rows could not be read: skipped when the token may not read them, failed otherwise. */
export function unread(what: string, failure: { status: number; error: ApiError }, scopeFix = BILLING_SCOPE_FIX): Finding {
  if (failure.status === 403) {
    return { status: 'skipped', message: `not checked: ${failure.error.code} reading ${what}`, fix: scopeFix };
  }
  return {
    status: 'fail',
    message: `Could not read ${what}: ${failure.error.code}: ${failure.error.message}`,
    fix: failure.error.fix ?? 'Check the Rekey API logs for this request.',
  };
}

/** The finding of a check over rows that were read, or why they could not be. */
export function ifRead<T>(what: string, result: ApiResult<T>, check: (data: T) => Finding): Finding {
  return result.ok ? check(result.data) : unread(what, result);
}
