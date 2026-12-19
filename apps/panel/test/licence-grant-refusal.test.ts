/**
 * A refused "Issue a licence" goes back to the list it was opened from, with
 * the dialog reopened on what was typed.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LICENCE_ISSUE_QUERY_KEYS, licenceIssueRefusalParams, readLicenceIssueDraft } from '@/lib/licence-grant-form';

describe('a refused licence issue', () => {
  it('keeps the customer filter and every value typed', () => {
    const params = licenceIssueRefusalParams({ endUserId: 'eu_1', kind: 'TIMED', expiresAt: '', seatsAllowed: '3' }, 'eu_1');
    expect(params).toEqual({ newLicense: '1', customer: 'eu_1', issueFor: 'eu_1', issueKind: 'TIMED', issueSeats: '3' });
    const back = Object.fromEntries(new URLSearchParams(params));
    expect(readLicenceIssueDraft(back, 'eu_1')).toEqual({ endUserId: 'eu_1', kind: 'TIMED', expiresAt: '', seatsAllowed: '3' });
  });

  it('reopens on the filtered customer when nothing was typed yet', () => {
    expect(readLicenceIssueDraft({}, 'eu_9').endUserId).toBe('eu_9');
    expect(readLicenceIssueDraft({}, null)).toEqual({ endUserId: '', kind: 'PERPETUAL', expiresAt: '', seatsAllowed: '' });
  });

  it('drops values from the query that the form could not have sent', () => {
    expect(readLicenceIssueDraft({ issueKind: 'FOREVER', issueEnds: 'soon', issueSeats: '-1' }, null)).toEqual({
      endUserId: '',
      kind: 'PERPETUAL',
      expiresAt: '',
      seatsAllowed: '',
    });
  });

  it('leaves no draft in the address once an issue succeeds, so the next one starts empty', () => {
    const refused = licenceIssueRefusalParams({ endUserId: 'eu_1', kind: 'TIMED', expiresAt: '2027-01-01', seatsAllowed: '3' }, 'eu_1');
    const kept = Object.keys(refused).filter((key) => !LICENCE_ISSUE_QUERY_KEYS.includes(key));
    expect(kept).toEqual(['customer']);
    const page = readFileSync(new URL('../src/app/(authed)/applications/[id]/licenses/page.tsx', import.meta.url), 'utf8');
    expect(page).toContain('clearParams={LICENCE_ISSUE_QUERY_KEYS}');
  });
});
