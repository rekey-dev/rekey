/**
 * What an OIDC-style claim set says about its address, and in particular what
 * it leaves for `trustIssuerEmails` to vouch for: only an `email` the issuer
 * returned and said nothing about.
 */
import { describe, expect, it } from 'vitest';
import { emailFromClaims } from '../src/modules/oauth/providers/_oauth2-base.js';

describe('emailFromClaims', () => {
  it('leaves a silent issuer open to trust and believes an explicit true', () => {
    expect(emailFromClaims({ email: 'a@example.com' })).toEqual({ email: 'a@example.com', emailVerified: false });
    expect(emailFromClaims({ email: 'a@example.com', email_verified: true })).toEqual({
      email: 'a@example.com',
      emailVerified: true,
    });
  });

  it('marks as denied anything the issuer did not vouch for as an address', () => {
    // A name the user chose, shaped like someone else's address.
    expect(emailFromClaims({ preferred_username: 'victim@example.com' }).emailVerifiedDenied).toBe(true);
    for (const said of [false, 'false', 'true', 0, null]) {
      const got = emailFromClaims({ email: 'a@example.com', email_verified: said });
      expect(got.emailVerified).toBe(false);
      expect(got.emailVerifiedDenied).toBe(true);
    }
  });
});
