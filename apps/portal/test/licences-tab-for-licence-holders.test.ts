/**
 * The Licences tab shows for a customer who holds a licence, and only then.
 */

import { describe, expect, it } from 'vitest';
import { portalNav } from '@/lib/portal-nav';

const config = { billingSubject: 'user', referrals: false, auth: { devices: false, organizations: false } } as never;
const labels = (holdsLicences: boolean | undefined): string[] =>
  portalNav('acme', config, { user: { email: 'a@example.com' }, ...(holdsLicences !== undefined && { holdsLicences }) }).map((i) => i.label);

describe('the Licences tab', () => {
  it('sits right after Overview for a customer who holds a licence', () => {
    expect(labels(true).slice(0, 2)).toEqual(['Overview', 'Licences']);
  });

  it('is left out for a customer with none', () => {
    expect(labels(false)).not.toContain('Licences');
    expect(labels(undefined)).not.toContain('Licences');
  });
});
