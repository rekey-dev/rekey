/** What the "Issue a licence" form had in it, carried back to the reopened dialog after a refusal. */
export interface LicenceIssueDraft {
  endUserId: string;
  kind: string;
  expiresAt: string;
  seatsAllowed: string;
}

const PARAMS: Record<keyof LicenceIssueDraft, string> = {
  endUserId: 'issueFor',
  kind: 'issueKind',
  expiresAt: 'issueEnds',
  seatsAllowed: 'issueSeats',
};

/** Every query key a refused issue adds besides the list's own `customer` filter; a successful issue drops them. */
export const LICENCE_ISSUE_QUERY_KEYS: string[] = ['newLicense', ...Object.values(PARAMS)];

const KINDS = new Set(['PERPETUAL', 'TIMED', 'SEATS']);

/**
 * The query a refused issue goes back to: the list filter it was opened from,
 * the dialog's reopen flag, and what was typed, so neither is lost.
 *
 * @example
 * licenceIssueRefusalParams({ endUserId: 'eu_1', kind: 'TIMED', expiresAt: '', seatsAllowed: '' }, 'eu_1');
 * // { newLicense: '1', customer: 'eu_1', issueFor: 'eu_1', issueKind: 'TIMED' }
 */
export function licenceIssueRefusalParams(draft: LicenceIssueDraft, customer: string | null): Record<string, string> {
  const params: Record<string, string> = { newLicense: '1' };
  if (customer) params.customer = customer;
  for (const key of Object.keys(PARAMS) as (keyof LicenceIssueDraft)[]) {
    if (draft[key] !== '') params[PARAMS[key]] = draft[key];
  }
  return params;
}

/** The draft from the page's query, with anything malformed dropped. */
export function readLicenceIssueDraft(sp: Record<string, string | string[] | undefined>, customer: string | null): LicenceIssueDraft {
  const read = (key: keyof LicenceIssueDraft): string => {
    const value = sp[PARAMS[key]];
    return typeof value === 'string' ? value.slice(0, 200) : '';
  };
  const kind = read('kind');
  const expiresAt = read('expiresAt');
  const seats = read('seatsAllowed');
  return {
    endUserId: read('endUserId') || (customer ?? ''),
    kind: KINDS.has(kind) ? kind : 'PERPETUAL',
    expiresAt: /^\d{4}-\d{2}-\d{2}$/.test(expiresAt) ? expiresAt : '',
    seatsAllowed: /^\d{1,7}$/.test(seats) ? seats : '',
  };
}
