import type {
  ReferralAttributionResultDto,
  ReferralClickDto,
  ReferralPartnerAccountDto,
  ReferralPartnerDto,
  ReferralReference,
} from '@rekey.dev/shared-types';
import type { Rekey } from './index.js';

/** Input of {@link ReferralsClient.attribute}: the buyer, and the link token or typed code that names the partner. */
export type ReferralAttributeInput = { endUserId: string } & ReferralReference;

const userToken = (accessToken: string) => ({ 'X-Rekey-User-Token': accessToken });

/**
 * Referrals: credit a buyer to the partner whose link or code brought them.
 * Rekey records what each partner earns and what you paid them; it never pays
 * anyone. Programs and partners are set up by an operator; these are the calls
 * your own server makes.
 */
export class ReferralsClient {
  constructor(private readonly client: Rekey) {}

  /**
   * Record a visit from `?ref=<code>` and get the signed token to keep until
   * the visitor has an account. A browser should call this itself with the
   * publishable key: the route allows 30 calls a minute per address, so a
   * server calling for every visitor runs out. Throws `REFERRAL_CODE_UNKNOWN`
   * (404) for a code that does not work.
   *
   * @example
   * ```ts
   * const { token, expiresAt } = await rekey.referrals.recordClick('ada-20');
   * ```
   */
  recordClick(code: string): Promise<ReferralClickDto> {
    return this.client.send('POST', '/api/v1/referrals/clicks', { code });
  }

  /**
   * Credit a buyer to a partner, by the token from {@link recordClick} or a
   * code the buyer typed. Needs `billing:write`, which `*` keys hold. A buyer
   * who has paid already, or is credited to a partner already, is not moved,
   * and the answer never says why.
   *
   * @example
   * ```ts
   * const { attributed } = await rekey.referrals.attribute({ endUserId: user.id, token });
   * ```
   */
  attribute(input: ReferralAttributeInput): Promise<ReferralAttributionResultDto> {
    return this.client.send('POST', '/api/v1/referrals/attribute', input);
  }

  /**
   * The programs the signed-in end user is a partner in, for an affiliate
   * dashboard: codes, buyers referred and paying, balances by currency and
   * recent payouts. Nothing about any buyer.
   *
   * @example
   * ```ts
   * const accounts = await rekey.referrals.partner(accessToken);
   * for (const { programName, balances } of accounts) console.log(programName, balances);
   * ```
   */
  async partner(accessToken: string): Promise<ReferralPartnerAccountDto[]> {
    const { partners } = await this.client.send<{ partners: ReferralPartnerAccountDto[] }>(
      'GET',
      '/api/v1/referrals/me',
      undefined,
      userToken(accessToken),
    );
    return partners;
  }

  /**
   * Make the signed-in end user a partner in an ACTIVE program, with one
   * random code. In a program that approves partners the code works once an
   * operator approves. Joining again returns the existing partner.
   *
   * @example
   * ```ts
   * const partner = await rekey.referrals.join(accessToken, 'partners');
   * const link = `https://example.com/?ref=${partner.codes[0]?.code}`;
   * ```
   */
  join(accessToken: string, programKey: string): Promise<ReferralPartnerDto> {
    return this.client.send(
      'POST',
      `/api/v1/referrals/programs/${encodeURIComponent(programKey)}/join`,
      undefined,
      userToken(accessToken),
    );
  }
}
