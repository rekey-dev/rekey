/** Wire shapes of the referral routes an Application's own code calls, `/api/v1/referrals/...`. */

/** What `POST /referrals/clicks` returns for a visitor who followed a partner's link. */
export interface ReferralClickDto {
  /** Opaque and signed. Keep it as it is, in a first-party cookie, until the visitor has an account. */
  token: string;
  /** When the program's attribution window closes for this click. The token is worthless after it. */
  expiresAt: string;
  /** Whether a token already kept should stay (`FIRST_TOUCH`) or give way to this one (`LAST_TOUCH`). */
  attributionModel: 'FIRST_TOUCH' | 'LAST_TOUCH';
}

/** What names the partner: the `token` from a followed link, or a `code` the buyer typed. Exactly one. */
export type ReferralReference = { token: string; code?: never } | { code: string; token?: never };

/** Whether the buyer is now credited to a partner. Why not, when not, is shown to the operator only. */
export interface ReferralAttributionResultDto {
  attributed: boolean;
}

export interface ReferralCodeDto {
  id: string;
  /** What goes in a link as `?ref=` or is typed at checkout. Lowercase. */
  code: string;
  /** When the code stopped working. Null while it works. */
  disabledAt: string | null;
  createdAt: string;
}

export interface ReferralPartnerDto {
  id: string;
  programId: string;
  programKey: string;
  /** Null once that end user is erased; the ledger stays. */
  endUserId: string | null;
  /** Only an APPROVED partner's codes attribute buyers and earn. */
  status: 'PENDING' | 'APPROVED' | 'SUSPENDED';
  /** This partner's own rate in a PERCENT program, replacing the program's. 2000 is 20%. */
  basisPoints: number | null;
  codes: ReferralCodeDto[];
  createdAt: string;
}

/** A partner's money in one currency. Balances in different currencies are never added. */
export interface ReferralBalanceDto {
  currency: string;
  /** Signed minor units: earned, less taken back and paid. */
  balance: number;
  /** Minor units that may be paid now. Held commission and commission under review are left out. */
  payable: number;
}

/** A transfer the operator made on their own rails and recorded in Rekey. */
export interface ReferralPayoutDto {
  id: string;
  partnerId: string;
  /** Minor units of `currency`. */
  amount: number;
  currency: string;
  /** How it was paid, in the operator's words. */
  method: string;
  externalReference: string | null;
  status: 'RECORDED' | 'VOIDED';
  createdAt: string;
  voidedAt: string | null;
}

/** One program the signed-in end user is a partner in, as `GET /referrals/me` returns it. */
export interface ReferralPartnerAccountDto {
  partner: ReferralPartnerDto;
  programName: string;
  /** Buyers credited to the partner. */
  referred: number;
  /** Of those, buyers who have paid. */
  paying: number;
  balances: ReferralBalanceDto[];
  /** The 20 most recent. */
  payouts: ReferralPayoutDto[];
}
