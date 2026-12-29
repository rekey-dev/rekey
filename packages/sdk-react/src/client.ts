/**
 * Browser-side Rekey client.
 *
 * Two credentials, never the secret key:
 *   1. **Publishable key** (`rp_pub_…`). A browser-safe Application credential
 *      passed once at construction. It authorizes the **public-bootstrap**
 *      calls a signed-out user makes, sign-up, sign-in, magic-link, passkey
 *      authenticate, license verify, plan + provider listing, so a frontend/mobile/
 *      desktop app needs NO backend to log users in. It only identifies the
 *      app; it grants nothing on its own (sign-in still needs the password,
 *      license verify still needs the license key).
 *   2. **User JWT** (per call). Once signed in, per-user reads use the short
 *      lived access token via the `X-Rekey-User-Token` header.
 *
 * The secret key (`rp_live_*` / `rp_test_*`) NEVER belongs in the browser. Note
 * what that does and does not rule out: the self-service tier, checkout,
 * cancel own subscription, own entitlements, own payments, own orgs, runs on
 * the publishable key PLUS the user's own token and acts only on that user's
 * resources, which is what makes a backendless portal possible. What stays
 * secret-key-only is the operator/tenant surface and any read across users; use
 * `@rekey.dev/node` from your server for those.
 *
 * `apiUrl` is required. Bring-your-own fetch is supported for SSR/SSE shims
 * and tests.
 */

import type {
  CancelReason,
  CurrentUserDto,
  EndUserLicenseDto,
  EndUserLicenseActivationDto,
  LicenseDeactivateResultDto,
  EndUserLicenseKeyDto,
  FeatureCheckDto,
  PublicPlanPage,
  RekeyErrorShape,
  SignUpRequest,
  SignInRequest,
  MfaVerifyRequest,
  AuthResultDto,
  SignInOutcomeDto,
  LicenseVerifyResultDto,
  PlanChangePreviewDto,
  SelfSubscriptionDto,
  CreateCheckoutRequest,
  CheckoutResultDto,
  CreateGuestCheckoutRequest,
  GuestCheckoutResultDto,
  ValidateCouponRequest,
  ValidateCouponResultDto,
  OrganizationWithRoleDto,
  OrganizationInvitationDto,
  OrganizationPendingInvitationDto,
  OrganizationInvitationPreviewDto,
  ProvidersListDto,
  OAuthProvidersListDto,
  TrialEligibilityDto,
  EndUserDeviceDto,
  DeviceStatusType,
  ListPage,
  MeInclude,
  MeIncludedFor,
  Paged,
  UsageRemainingDto,
  SelfCreditLedgerEntryDto,
  ContactListPublicDto,
  ListSubscribeRequest,
  ReferralAttributionResultDto,
  ReferralClickDto,
  ProfileStateDto,
  EmailCodeRequest,
  SetPasswordRequest,
  EmailChangeRequest,
  EmailChangeConfirmRequest,
  EndUserDto,
  ForgotPasswordRequest,
  ForgotPasswordResultDto,
  ResetPasswordRequest,
  ChangePasswordRequest,
  SendVerificationRequest,
  SendVerificationResultDto,
  VerifyEmailRequest,
  OrganizationDto,
  OrganizationMemberDto,
  OrganizationRole,
  OrganizationRoleDefDto,
} from '@rekey.dev/shared-types';
// NOTE the subpath. `RekeyError` is the ONLY value this package imports from
// shared-types, everything above is a type and erases. Importing it from the
// barrel made every bundle that touches this module keep zod plus ~60
// module-scope `z.object(...)` calls alive: `useUser` alone measured 74,556
// bytes minified. `@rekey.dev/shared-types/error` has zero imports, and the
// same import measured 902 bytes. Same class, same `instanceof`. Keep it.
import { RekeyError } from '@rekey.dev/shared-types/error';

/**
 * `?include=` for `GET /auth/me`, deduplicated. The API ignores order and
 * duplicates too; this keeps the URL short and stable for caching.
 */
function meIncludeQuery(include: readonly MeInclude[] | undefined): string {
  const values = [...new Set(include ?? [])];
  return values.length > 0 ? `?include=${values.join(',')}` : '';
}

/** Resolved entitlements for the signed-in user (mirrors @rekey.dev/node). */
export interface EntitlementsDto {
  features: Record<string, boolean | number | string>;
  entitlements: Array<{
    kind: 'FEATURE' | 'CREDIT' | 'LICENSE' | 'USAGE';
    key: string;
    valueType: 'BOOL' | 'INT' | 'STRING' | null;
    value: string | null;
    quantity: number | null;
    licenseKind: 'PERPETUAL' | 'TIMED' | 'SEATS' | null;
    rollover: boolean;
  }>;
  creditBalance: number;
}

/** A row from `GET /billing/payments`, the signed-in user's own payment. */
export interface PortalPaymentDto {
  id: string;
  amount: number;
  currency: string;
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'REFUNDED' | 'PARTIALLY_REFUNDED';
  /** How much of `amount` has been refunded, smallest currency unit. 0 when nothing has. */
  refundedAmount: number;
  description: string | null;
  createdAt: string;
  subscriptionId: string | null;
  planSlug: string | null;
  receiptUrl: string | null;
}

/** A row from `listSessions()`: one place the user is signed in. */
export interface EndUserSessionDto {
  id: string;
  createdAt: string;
  expiresAt: string;
  userAgent: string | null;
  ip: string | null;
  deviceId: string | null;
  /** True for the session the access token you sent belongs to. */
  current: boolean;
}

/** A row from `listPasskeys()`. Pass `id` to `deletePasskey`, not `credentialId`. */
export interface PasskeyDto {
  id: string;
  credentialId: string;
  deviceName: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

/** What `mfaStatus()` resolves to. */
export interface MfaStatusDto {
  enabled: boolean;
  remainingBackupCodes: number | null;
  /** The Application's policy, `off` when two-factor cannot be set up at all. */
  policy: 'off' | 'optional' | 'required';
}

/** What `mfaSetup()` resolves to. The backup codes are shown this once. */
export interface MfaSetupDto {
  /** An `otpauth://` URI, render it as a QR code. */
  otpauthUrl: string;
  backupCodes: string[];
  warning: string;
}

/** The signed-in user's place in an organization. `baseRole` is the tier to gate on. */
export type OrganizationMembershipDto = Omit<OrganizationMemberDto, 'email'>;

export interface RekeyBrowserConfig {
  apiUrl: string;
  /**
   * Publishable key (`rp_pub_…`) for this Application. Required to use the
   * bootstrap auth/license/plan methods; omit it only if you exclusively read
   * the current user via an already-minted access token.
   */
  publishableKey?: string;
  fetch?: typeof fetch;
  /**
   * Called when the API refuses an access token as expired or ended. Resolve a
   * fresh token to have the request sent once more with it, or `null` to let
   * the error through. `<RekeyProvider refreshUrl>` sets this for you.
   */
  onAccessTokenRejected?: (rejectedToken: string) => Promise<string | null>;
}

// RekeyError is the shared class (imported above), re-exported so the public
// name is preserved and `instanceof` matches @rekey.dev/node.
export { RekeyError };

/**
 * Codes after which this token will never resolve a user again. A banned or
 * erased account is signed out, not an outage: rethrowing them made every
 * page throw until the access token expired.
 */
function isSignedOutCode(code: string): boolean {
  return code === 'USER_TOKEN_INVALID' || code === 'END_USER_BANNED' || code === 'END_USER_ERASED';
}

/**
 * The token was refused, as opposed to a wrong password or a missing step-up,
 * which are 401 too and must never be sent twice. `UNKNOWN_ERROR` is a 401
 * from a proxy in front of the API that answers without Rekey's envelope.
 */
function isAccessTokenRejected(err: unknown): boolean {
  return (
    err instanceof RekeyError &&
    err.statusCode === 401 &&
    (err.code === 'USER_TOKEN_INVALID' || err.code === 'UNKNOWN_ERROR')
  );
}

function organizationPath(organizationId: string): string {
  return `/api/v1/users/me/organizations/${encodeURIComponent(organizationId)}`;
}

/**
 * Build the `?limit=&offset=` query for a list method.
 *
 * Every list endpoint in the API takes the same two params and answers with
 * `{items, page}`; this keeps the SDK from spelling that out five times.
 */
function listQuery(page?: ListPage): string {
  if (!page) return '';
  const p = new URLSearchParams();
  if (page.limit !== undefined) p.set('limit', String(page.limit));
  if (page.offset !== undefined) p.set('offset', String(page.offset));
  const s = p.toString();
  return s ? `?${s}` : '';
}

interface RawResp<T> {
  data: T;
  status: number;
}

interface CallCredentials {
  accessToken?: string | null;
  publishable?: boolean;
  headers?: Record<string, string>;
}

export class RekeyBrowserClient {
  private readonly apiUrl: string;
  private readonly publishableKey: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly onAccessTokenRejected: RekeyBrowserConfig['onAccessTokenRejected'];

  constructor(config: RekeyBrowserConfig) {
    if (!config.apiUrl) {
      throw new RekeyError({
        code: 'CONFIG_MISSING_API_URL',
        message: '@rekey.dev/react: apiUrl is required.',
        fix: 'Pass apiUrl when constructing RekeyBrowserClient or via <RekeyProvider apiUrl=...>',
      });
    }
    if (config.publishableKey && !config.publishableKey.startsWith('rp_pub_')) {
      throw new RekeyError({
        code: 'CONFIG_INVALID_PUBLISHABLE_KEY',
        message: '@rekey.dev/react: publishableKey must start with `rp_pub_`.',
        fix: 'Copy the publishable key from the panel: open the product, then API keys. Never put a secret key (rp_live_/rp_test_) in the browser.',
      });
    }
    this.apiUrl = config.apiUrl.replace(/\/$/, '');
    this.publishableKey = config.publishableKey;
    this.fetchImpl = config.fetch ?? fetch.bind(globalThis);
    this.onAccessTokenRejected = config.onAccessTokenRejected;
  }

  /**
   * Fetch the current end-user given an access token. Returns null on
   * USER_TOKEN_INVALID, END_USER_BANNED or END_USER_ERASED so callers can
   * render signed-out state without try/catch noise.
   *
   * Hits `GET /api/v1/auth/me`, a user-token-only endpoint: it resolves the
   * end-user from the `X-Rekey-User-Token` JWT alone, with NO Application
   * secret key (the browser must never hold one). The JWT is API-signed and
   * carries the user + application ids, so it is a sufficient credential.
   *
   * Override `meEndpoint` only for deployments that expose the resolution
   * under a different path.
   */
  async getCurrentUser(accessToken: string, meEndpoint = '/api/v1/auth/me'): Promise<CurrentUserDto | null> {
    try {
      const res = await this.raw<CurrentUserDto>('GET', meEndpoint, undefined, { accessToken });
      return res.data;
    } catch (err) {
      if (err instanceof RekeyError && isSignedOutCode(err.code)) {
        return null;
      }
      throw err;
    }
  }

  /**
   * `getCurrentUser` plus the extras `include` names, from the same
   * user-token-only `GET /api/v1/auth/me`: `entitlements`, `device` (the
   * device this session is bound to, or null), `subscription`,
   * `organization` (the active organization with the caller's role) and
   * `licenses` (`{ items, truncated }`, the first 100 of `listMyLicenses`). With a
   * literal list (inline or `as const`) the return type gains exactly those
   * properties; with a list typed `MeInclude[]` they are optional. Null on
   * the same codes as `getCurrentUser`.
   *
   * @example
   * ```ts
   * const me = await client.getMe(accessToken, { include: ['entitlements'] });
   * if (me?.entitlements.features.reports) showReports();
   * ```
   */
  async getMe<const L extends readonly MeInclude[] = []>(
    accessToken: string,
    options: { include?: L; meEndpoint?: string } = {},
  ): Promise<(CurrentUserDto & MeIncludedFor<L>) | null> {
    const path = `${options.meEndpoint ?? '/api/v1/auth/me'}${meIncludeQuery(options.include)}`;
    try {
      const res = await this.raw<CurrentUserDto & MeIncludedFor<L>>('GET', path, undefined, { accessToken });
      return res.data;
    } catch (err) {
      if (err instanceof RekeyError && isSignedOutCode(err.code)) {
        return null;
      }
      throw err;
    }
  }

  // ---------- Public-bootstrap methods (publishable-key authorized) ----------

  /** Create a new end-user (email + password). Returns the user + session tokens. */
  signUp(input: SignUpRequest): Promise<AuthResultDto> {
    return this.bootstrap<AuthResultDto>('POST', '/api/v1/auth/sign-up', input);
  }

  /**
   * Authenticate (email + password). Returns a `SignInOutcome`, branch on
   * `mfaRequired` before reading `accessToken`; MFA-enrolled users get an
   * `mfaChallengeToken`, complete via `mfaVerify(...)`.
   */
  signIn(input: SignInRequest): Promise<SignInOutcomeDto> {
    return this.bootstrap<SignInOutcomeDto>('POST', '/api/v1/auth/sign-in', input);
  }

  /** Exchange an MFA challenge token + code for a real session. */
  mfaVerify(input: MfaVerifyRequest): Promise<AuthResultDto> {
    return this.bootstrap<AuthResultDto>('POST', '/api/v1/auth/mfa-verify', input);
  }

  /** Request a magic-link sign-in email. Enumeration-safe. */
  requestMagicLink(input: { email: string; signInUrl?: string }): Promise<{
    delivered: boolean;
    emailSent: boolean;
    magicLinkToken: string | null;
  }> {
    return this.bootstrap('POST', '/api/v1/auth/magic-link/request', input);
  }

  /** Consume a magic-link token. Returns a `SignInOutcome` (branch on `mfaRequired`). */
  verifyMagicLink(input: { token: string }): Promise<SignInOutcomeDto> {
    return this.bootstrap<SignInOutcomeDto>('POST', '/api/v1/auth/magic-link/verify', input);
  }

  /**
   * Email a six-digit sign-in code, for someone who reads their mail on another
   * device. On whenever the `magic_link` method is. The answer is the same
   * whether or not the address has an account, so show one neutral message.
   *
   * @example
   * ```ts
   * await client.startEmailCode({ email });
   * show('If that address can sign in, we emailed it a code.');
   * ```
   */
  startEmailCode(input: { email: string }): Promise<{ emailSent: boolean; expiresInSeconds: number }> {
    return this.bootstrap('POST', '/api/v1/auth/email-code/start', input);
  }

  /**
   * Exchange an emailed code for a session. Returns a `SignInOutcome` (branch
   * on `mfaRequired`). A wrong, used, replaced or expired code rejects with
   * `SIGN_IN_CODE_INVALID`; five wrong tries end a code.
   *
   * @example
   * ```ts
   * const outcome = await client.verifyEmailCode({ email, code: '048213' });
   * if (outcome.mfaRequired) show('Enter the code from your authenticator app.');
   * ```
   */
  verifyEmailCode(input: { email: string; code: string }): Promise<SignInOutcomeDto> {
    return this.bootstrap<SignInOutcomeDto>('POST', '/api/v1/auth/email-code/verify', input);
  }

  /** Exchange a refresh token for a fresh access/refresh pair. */
  refresh(refreshToken: string): Promise<AuthResultDto> {
    return this.bootstrap<AuthResultDto>('POST', '/api/v1/auth/refresh', { refreshToken });
  }

  /** Revoke a refresh token (sign out). Idempotent. */
  signOut(refreshToken: string): Promise<{ signedOut: true }> {
    return this.bootstrap<{ signedOut: true }>('POST', '/api/v1/auth/sign-out', { refreshToken });
  }

  /**
   * Email a password-reset link. The answer is the same whether or not the
   * address has an account, and `resetToken` is always null in a browser, so
   * show one neutral message. `resetUrl` (with `{token}`) is the page the link
   * opens; that page calls `resetPassword`.
   *
   * @example
   * ```ts
   * await client.requestPasswordReset({ email, resetUrl: 'https://app.example.com/reset?token={token}' });
   * show('If that address has an account, we sent a link.');
   * ```
   */
  requestPasswordReset(input: ForgotPasswordRequest): Promise<ForgotPasswordResultDto> {
    return this.bootstrap<ForgotPasswordResultDto>('POST', '/api/v1/auth/forgot-password', input);
  }

  /**
   * Set a new password with the token from the reset link. The token works
   * once, and every session of the user ends, so send them to sign in.
   *
   * @example
   * ```ts
   * await client.resetPassword({ token: tokenFromLink, newPassword });
   * ```
   */
  resetPassword(input: ResetPasswordRequest): Promise<{ ok: true }> {
    return this.bootstrap<{ ok: true }>('POST', '/api/v1/auth/reset-password', input);
  }

  /**
   * Confirm an email address with the token from the verification link. The
   * token works once, for 24 hours. No session is needed.
   *
   * @example
   * ```ts
   * const { endUser } = await client.verifyEmail({ token: tokenFromLink });
   * ```
   */
  verifyEmail(input: VerifyEmailRequest): Promise<{ ok: true; endUser: EndUserDto }> {
    return this.bootstrap<{ ok: true; endUser: EndUserDto }>('POST', '/api/v1/auth/verify-email', input);
  }

  /**
   * Send the verification link again to an address with no session, for a user
   * who cannot sign in until they confirm it. The answer is the same whatever
   * happened to the address. With a session, use `sendVerificationEmail`.
   *
   * @example
   * ```ts
   * await client.resendVerificationEmail({ email, verifyUrl: 'https://app.example.com/verify?token={token}' });
   * ```
   */
  resendVerificationEmail(input: { email: string; verifyUrl?: string }): Promise<SendVerificationResultDto> {
    return this.bootstrap<SendVerificationResultDto>('POST', '/api/v1/auth/resend-verification', input);
  }

  /** Begin a passkey authentication ceremony, forward `options` to `navigator.credentials.get`. */
  startPasskeyAuthentication(input?: { email?: string }): Promise<{
    options: unknown;
    expectedChallenge: string;
  }> {
    return this.bootstrap('POST', '/api/v1/auth/passkey/authenticate/start', input ?? {});
  }

  /** Complete a passkey authentication. Returns a `SignInOutcome`. */
  verifyPasskeyAuthentication(input: {
    response: unknown;
    expectedChallenge: string;
  }): Promise<SignInOutcomeDto> {
    return this.bootstrap<SignInOutcomeDto>('POST', '/api/v1/auth/passkey/authenticate/complete', input);
  }

  /**
   * List the Application's active plans (public catalogue, for pricing pages).
   *
   * Returns the `{items, page}` envelope, not a bare array: a pricing page that
   * quietly renders the first 50 of 80 plans is a pricing page that is wrong,
   * and only `page.total` can tell you that happened. Pass `page.offset` for
   * the next window.
   *
   * Each plan carries `price`: the price this buyer would be charged, resolved
   * by the function checkout uses, from where the CDN in front of the API
   * places them. Render `price.formatted`; `<PricingTable>` does. Pass
   * `accessToken` for a signed-in buyer and a buyer who already pays in a
   * currency is shown that currency. `price.reason` is `fallback` when the
   * price for their country cannot be charged and the default one is shown.
   *
   * Each plan carries `checkout.ready`: false when a buyer sent to checkout
   * for it would be refused, so the page can show it as unavailable. Keep the
   * free tier in: with no provider connected it reads `ready: false` and still
   * applies.
   *
   * @example
   * ```ts
   * const { items } = await client.getPlans(undefined, { accessToken });
   * const label = items[0]?.price?.formatted ?? 'Free';
   * ```
   */
  getPlans(page?: ListPage, opts?: { accessToken?: string }): Promise<PublicPlanPage> {
    const path = `/api/v1/billing/plans${listQuery(page)}`;
    if (opts?.accessToken) return this.selfService<PublicPlanPage>('GET', path, undefined, opts.accessToken);
    return this.bootstrap<PublicPlanPage>('GET', path, undefined);
  }

  /**
   * Preview a coupon on a plan for the signed-in buyer, without applying it.
   * The quote is made at the price their checkout would charge, and
   * `formatted.discount` and `formatted.total` are written in that currency:
   * render them, or hand the result to `<CouponQuote>`.
   *
   * A code that does not work in the currency charged is refused with
   * `COUPON_CURRENCY_NOT_COVERED`. Show the error's `message`; the buyer may
   * continue without the code. Send the same `provider` and `organizationId`
   * the checkout will send. `currency` is for a server holding the secret key
   * and is refused here.
   *
   * @example
   * ```ts
   * try {
   *   const quote = await client.validateCoupon(accessToken, { code: 'LAUNCH50', planSlug: 'pro' });
   *   show(`${quote.formatted.discount} off, you pay ${quote.formatted.total}`);
   * } catch (err) {
   *   if (err instanceof RekeyError) show(err.message);
   * }
   * ```
   */
  validateCoupon(accessToken: string, input: ValidateCouponRequest): Promise<ValidateCouponResultDto> {
    return this.selfService<ValidateCouponResultDto>('POST', '/api/v1/billing/coupons/validate', input, accessToken);
  }

  /**
   * A list's form: its fields and the consent text and version to show. The
   * list needs Public capture on, and the Application a browser origin.
   *
   * @example
   * ```ts
   * const list = await client.getList('waitlist');
   * ```
   */
  getList(key: string): Promise<ContactListPublicDto> {
    return this.bootstrap('GET', `/api/v1/lists/${encodeURIComponent(key)}`, undefined);
  }

  /**
   * Add the visitor to a list. Always resolves `{ status: 'received' }` when the
   * API accepted the request, whatever happened to the address, so a page can
   * never learn who is on a list.
   *
   * @example
   * ```ts
   * await client.subscribeToList('waitlist', { email, consent: { granted: true, version: list.consent.version } });
   * ```
   */
  subscribeToList(key: string, input: ListSubscribeRequest): Promise<{ status: 'received' }> {
    return this.bootstrap('POST', `/api/v1/lists/${encodeURIComponent(key)}/subscribe`, input);
  }

  /**
   * Record a visit from a partner's `?ref=<code>` link and get the signed
   * token to keep until the visitor has an account. Throws
   * `REFERRAL_CODE_UNKNOWN` (404) for a code that does not work.
   * {@link captureReferral} does this and keeps the token for you.
   *
   * @example
   * ```ts
   * const { token, expiresAt } = await client.recordReferralClick('ada-20');
   * ```
   */
  recordReferralClick(code: string): Promise<ReferralClickDto> {
    return this.bootstrap('POST', '/api/v1/referrals/clicks', { code });
  }

  /**
   * Credit the signed-in buyer to the partner whose link they followed, with
   * the token from `recordReferralClick`. A code the buyer typed is accepted
   * from your server only, with `rekey.referrals.attribute` from
   * `@rekey.dev/node`. A buyer who has paid already, or is credited already,
   * is not moved, and the answer never says why.
   *
   * @example
   * ```ts
   * const { attributed } = await client.attributeReferral(accessToken, { token });
   * ```
   */
  attributeReferral(accessToken: string, reference: { token: string }): Promise<ReferralAttributionResultDto> {
    return this.selfService('POST', '/api/v1/referrals/attribution', reference, accessToken);
  }

  /**
   * The billing providers enabled for this Application, in the order the geo
   * router prefers them (the first is the default pick). Powers a "Pay with…"
   * picker at checkout, feed the result straight into `<ProviderPicker>`.
   *
   * Public, like {@link getPlans}: needs only the publishable key, no user
   * token. Pass `country` (ISO 3166-1 alpha-2) as a hint when no trusted proxy
   * in front of the API vouches for the visitor's country. `routedProvider` in
   * the result is the provider a checkout that names none is sent to.
   *
   * Pass `planSlug` when the picker is for one plan: the list then holds only
   * the providers a checkout of that plan accepts for this buyer, each judged
   * at the price that checkout would charge, and `routedProvider` is the one a
   * checkout of the plan that names no provider is sent to.
   *
   * @example
   * ```ts
   * const { providers, routedProvider } = await client.listBillingProviders({ planSlug: 'pro' });
   * ```
   */
  listBillingProviders(opts?: { country?: string; planSlug?: string }): Promise<ProvidersListDto> {
    const query = new URLSearchParams();
    const code = opts?.country?.toUpperCase();
    if (code) query.set('country', code);
    if (opts?.planSlug) query.set('planSlug', opts.planSlug);
    const search = query.toString();
    return this.bootstrap<ProvidersListDto>(
      'GET',
      `/api/v1/billing/providers${search ? `?${search}` : ''}`,
      undefined,
    );
  }

  /**
   * The OAuth providers this Application offers for sign-in, one entry per
   * button to render, e.g. `{ providers: [{ id: 'google', name: 'Google' }] }`.
   * Lists only providers the operator configured with both a client id and a
   * secret, and returns names only. Needs only the publishable key.
   */
  listOAuthProviders(): Promise<OAuthProvidersListDto> {
    return this.bootstrap<OAuthProvidersListDto>('GET', '/api/v1/auth/oauth/providers', undefined);
  }

  /**
   * What an organization invitation offers, read by its token before the
   * invited person signs in: organization and application names, the role,
   * and masked addresses. A token that cannot be accepted any more rejects
   * with `ORGANIZATION_INVITATION_UNAVAILABLE`. Needs only the publishable key.
   *
   * @example
   * const invite = await client.previewOrganizationInvitation(tokenFromLink);
   * // `${invite.invitedBy} invited you to ${invite.organizationName}`
   */
  previewOrganizationInvitation(token: string): Promise<OrganizationInvitationPreviewDto> {
    return this.bootstrap<OrganizationInvitationPreviewDto>('POST', '/api/v1/auth/organizations/invitation-preview', {
      token,
    });
  }

  /**
   * Verify a license key for this machine. The license `key` is the entitlement
   * bearer; the publishable key only identifies the Application. `ok=false` is a
   * normal result for an invalid/expired license, not an exception.
   */
  verifyLicense(input: {
    key: string;
    machineFingerprint: string;
    label?: string;
  }): Promise<LicenseVerifyResultDto> {
    return this.bootstrap<LicenseVerifyResultDto>('POST', '/api/v1/licenses/verify', input);
  }

  // ---------- Self-service billing (publishable key + the user's own token) ----------
  // These authorize on the user's token (X-Rekey-User-Token) and act ONLY on
  // that user's own resources; the publishable key identifies the app. Powers a
  // backendless customer portal.

  /**
   * The current subscription, the user's own by default, or an organization's
   * when `opts.organizationId` is passed (org-billed apps; caller must be a
   * member). Returns null when there's no active/pending/past-due subscription.
   *
   * `opts.includeEnded` falls back to the most recent CANCELED/EXPIRED
   * subscription **only when the answer would otherwise be null**, so a
   * billing page can say what a former subscriber was on and when it ended
   * instead of rendering the never-subscribed empty state at them. It never
   * replaces a live subscription; leave it off for entitlement checks.
   *
   * A buyer can hold several live subscriptions; this returns one of them (a
   * paid plan before the free tier, then the newest). Use
   * {@link listSubscriptions} to show them all. No `metadata`: that is the
   * operator's.
   */
  getSubscription(
    accessToken: string,
    opts?: { organizationId?: string; includeEnded?: boolean },
  ): Promise<SelfSubscriptionDto | null> {
    const params = new URLSearchParams();
    if (opts?.organizationId) params.set('organizationId', opts.organizationId);
    if (opts?.includeEnded) params.set('includeEnded', 'true');
    const query = params.toString();
    const qs = query ? `?${query}` : '';
    return this.selfService<SelfSubscriptionDto | null>('GET', `/api/v1/billing/subscription${qs}`, undefined, accessToken);
  }

  /**
   * Every live (ACTIVE, TRIALING, PAST_DUE) subscription of the user, or of
   * `opts.organizationId` (member-only), the one {@link getSubscription}
   * returns first. Check it before offering a checkout, so a buyer is never
   * offered a plan they already hold.
   *
   * Subscriptions paused at their provider follow the live ones, with
   * `status: 'PENDING'` and a `providerSubId`. They grant nothing but resume
   * billing at the provider, so offer to cancel them, never to buy that plan
   * again (checkout refuses it with `BILLING_SUBSCRIPTION_PAUSED`).
   *
   * @example
   * const { items } = await rekey.listSubscriptions(accessToken);
   * const held = new Set(items.map((s) => s.planId));
   */
  listSubscriptions(
    accessToken: string,
    opts?: { organizationId?: string },
  ): Promise<{ items: SelfSubscriptionDto[] }> {
    const qs = opts?.organizationId ? `?organizationId=${encodeURIComponent(opts.organizationId)}` : '';
    return this.selfService<{ items: SelfSubscriptionDto[] }>(
      'GET',
      `/api/v1/billing/subscriptions${qs}`,
      undefined,
      accessToken,
    );
  }

  /** Organizations the signed-in user belongs to, each with their role. */
  listOrganizations(accessToken: string, page?: ListPage): Promise<Paged<OrganizationWithRoleDto>> {
    return this.selfService<Paged<OrganizationWithRoleDto>>(
      'GET',
      `/api/v1/users/me/organizations/${listQuery(page)}`,
      undefined,
      accessToken,
    );
  }

  /**
   * Pending invitations of an organization the signed-in user is an OWNER or
   * ADMIN of, newest first. Never carries a token.
   *
   * @example
   * const { items } = await client.listOrganizationInvitations(accessToken, orgId);
   */
  listOrganizationInvitations(
    accessToken: string,
    organizationId: string,
    page?: ListPage,
  ): Promise<Paged<OrganizationPendingInvitationDto>> {
    return this.selfService<Paged<OrganizationPendingInvitationDto>>(
      'GET',
      `/api/v1/users/me/organizations/${encodeURIComponent(organizationId)}/invitations${listQuery(page)}`,
      undefined,
      accessToken,
    );
  }

  /**
   * Issue and email a fresh link for a pending invitation; the old link stops
   * working. `inviteUrl` (with `{token}`) must be on an origin the Application
   * registered.
   *
   * @example
   * const { invitation, emailSent } = await client.resendOrganizationInvitation(accessToken, orgId, invitationId);
   */
  resendOrganizationInvitation(
    accessToken: string,
    organizationId: string,
    invitationId: string,
    input?: { inviteUrl?: string },
  ): Promise<{ invitation: OrganizationInvitationDto; token: string; emailSent: boolean }> {
    return this.selfService<{ invitation: OrganizationInvitationDto; token: string; emailSent: boolean }>(
      'POST',
      `/api/v1/users/me/organizations/${encodeURIComponent(organizationId)}/invitations/${encodeURIComponent(invitationId)}/resend`,
      input,
      accessToken,
    );
  }

  /**
   * Create an organization; the signed-in user becomes its OWNER. `slug` is
   * 1 to 40 of `a-z`, `0-9` and `-`, unique in the Application. Rejects with
   * `ORGANIZATIONS_NOT_ENABLED` or `ORGANIZATION_SLUG_TAKEN`.
   *
   * @example
   * ```ts
   * const { organization } = await client.createOrganization(accessToken, { name: 'Acme', slug: 'acme' });
   * ```
   */
  createOrganization(
    accessToken: string,
    input: { name: string; slug: string; metadata?: Record<string, unknown> },
  ): Promise<{ organization: OrganizationDto; membership: OrganizationMembershipDto }> {
    return this.selfService<{ organization: OrganizationDto; membership: OrganizationMembershipDto }>(
      'POST',
      '/api/v1/users/me/organizations/',
      input,
      accessToken,
    );
  }

  /**
   * One organization the signed-in user belongs to, with their role in it.
   *
   * @example
   * ```ts
   * const { name, baseRole } = await client.getOrganization(accessToken, 'org_123');
   * ```
   */
  getOrganization(accessToken: string, organizationId: string): Promise<OrganizationWithRoleDto> {
    return this.selfService<OrganizationWithRoleDto>('GET', organizationPath(organizationId), undefined, accessToken);
  }

  /**
   * Change an organization's name or metadata. OWNER and ADMIN only.
   *
   * @example
   * ```ts
   * await client.updateOrganization(accessToken, 'org_123', { name: 'Acme Ltd' });
   * ```
   */
  updateOrganization(
    accessToken: string,
    organizationId: string,
    input: { name?: string; metadata?: Record<string, unknown> },
  ): Promise<OrganizationDto> {
    return this.selfService<OrganizationDto>('PATCH', organizationPath(organizationId), input, accessToken);
  }

  /**
   * The roles a member can hold in this Application, for a role picker. Gate
   * your own UI on `baseRole`, the tier, never on `name`.
   *
   * @example
   * ```ts
   * const roles = await client.listOrganizationRoles(accessToken);
   * ```
   */
  listOrganizationRoles(accessToken: string): Promise<OrganizationRoleDefDto[]> {
    return this.selfService<OrganizationRoleDefDto[]>(
      'GET',
      '/api/v1/users/me/organizations/roles',
      undefined,
      accessToken,
    );
  }

  /**
   * The members of an organization the signed-in user belongs to.
   *
   * @example
   * ```ts
   * const { items, page } = await client.listOrganizationMembers(accessToken, 'org_123');
   * ```
   */
  listOrganizationMembers(
    accessToken: string,
    organizationId: string,
    page?: ListPage,
  ): Promise<Paged<OrganizationMemberDto>> {
    return this.selfService<Paged<OrganizationMemberDto>>(
      'GET',
      `${organizationPath(organizationId)}/members${listQuery(page)}`,
      undefined,
      accessToken,
    );
  }

  /**
   * Invite someone by email. OWNER and ADMIN only. Rekey emails the link;
   * when `emailSent` is false, share `token` yourself, it is returned this
   * once. Omit `role` for the Application's default. `inviteUrl` (with
   * `{token}`) must be on an origin the Application registered.
   *
   * @example
   * ```ts
   * const { emailSent } = await client.inviteOrganizationMember(accessToken, 'org_123', {
   *   email: 'sam@example.com',
   *   inviteUrl: 'https://app.example.com/join?token={token}',
   * });
   * ```
   */
  inviteOrganizationMember(
    accessToken: string,
    organizationId: string,
    input: { email: string; role?: OrganizationRole; inviteUrl?: string },
  ): Promise<{ invitation: OrganizationInvitationDto; token: string; emailSent: boolean }> {
    return this.selfService<{ invitation: OrganizationInvitationDto; token: string; emailSent: boolean }>(
      'POST',
      `${organizationPath(organizationId)}/invitations`,
      input,
      accessToken,
    );
  }

  /**
   * Withdraw a pending invitation, so its link stops working. OWNER and ADMIN only.
   *
   * @example
   * ```ts
   * await client.revokeOrganizationInvitation(accessToken, 'org_123', 'inv_123');
   * ```
   */
  revokeOrganizationInvitation(
    accessToken: string,
    organizationId: string,
    invitationId: string,
  ): Promise<{ revoked: boolean }> {
    return this.selfService<{ revoked: boolean }>(
      'POST',
      `${organizationPath(organizationId)}/invitations/${encodeURIComponent(invitationId)}/revoke`,
      undefined,
      accessToken,
    );
  }

  /**
   * Join an organization with the token from an invitation link. The user must
   * be signed in with the address that was invited, or this rejects with
   * `ORGANIZATION_INVITATION_EMAIL_MISMATCH`. Show what the invitation offers
   * first with `previewOrganizationInvitation`.
   *
   * @example
   * ```ts
   * const { membership } = await client.acceptOrganizationInvitation(accessToken, { token: tokenFromLink });
   * ```
   */
  acceptOrganizationInvitation(
    accessToken: string,
    input: { token: string },
  ): Promise<{ membership: OrganizationMembershipDto }> {
    return this.selfService<{ membership: OrganizationMembershipDto }>(
      'POST',
      '/api/v1/auth/organizations/accept-invitation',
      input,
      accessToken,
    );
  }

  /**
   * Change a member's role, by a name from `listOrganizationRoles`. An OWNER
   * manages anyone; an ADMIN manages ADMIN and MEMBER. The only OWNER cannot
   * be demoted (`ORGANIZATION_LAST_OWNER`).
   *
   * @example
   * ```ts
   * await client.setOrganizationMemberRole(accessToken, 'org_123', member.endUserId, { role: 'ADMIN' });
   * ```
   */
  setOrganizationMemberRole(
    accessToken: string,
    organizationId: string,
    endUserId: string,
    input: { role: OrganizationRole },
  ): Promise<Omit<OrganizationMembershipDto, 'createdAt'>> {
    return this.selfService<Omit<OrganizationMembershipDto, 'createdAt'>>(
      'PATCH',
      `${organizationPath(organizationId)}/members/${encodeURIComponent(endUserId)}`,
      input,
      accessToken,
    );
  }

  /**
   * Remove a member. `removed` is false when they were not a member. The only
   * OWNER cannot be removed (`ORGANIZATION_LAST_OWNER`).
   *
   * @example
   * ```ts
   * await client.removeOrganizationMember(accessToken, 'org_123', member.endUserId);
   * ```
   */
  removeOrganizationMember(
    accessToken: string,
    organizationId: string,
    endUserId: string,
  ): Promise<{ removed: boolean }> {
    return this.selfService<{ removed: boolean }>(
      'DELETE',
      `${organizationPath(organizationId)}/members/${encodeURIComponent(endUserId)}`,
      undefined,
      accessToken,
    );
  }

  /**
   * Delete an organization the caller owns. Refused with
   * `ORGANIZATION_HAS_PAID_ITEMS` while it still holds a live plan, a working
   * licence or unspent credits.
   *
   * @example
   * ```ts
   * await client.deleteOrganization(accessToken, 'org_123');
   * ```
   */
  deleteOrganization(accessToken: string, organizationId: string): Promise<{ deleted: boolean }> {
    return this.selfService<{ deleted: boolean }>('DELETE', organizationPath(organizationId), undefined, accessToken);
  }

  /**
   * Leave an organization. An OWNER cannot (`ORGANIZATION_OWNER_CANNOT_LEAVE`):
   * they hand ownership over first.
   *
   * @example
   * ```ts
   * await client.leaveOrganization(accessToken, 'org_123');
   * ```
   */
  leaveOrganization(accessToken: string, organizationId: string): Promise<{ removed: boolean }> {
    return this.selfService<{ removed: boolean }>(
      'POST',
      `${organizationPath(organizationId)}/leave`,
      undefined,
      accessToken,
    );
  }

  /** The signed-in user's entitlements (features, limits, credit balance). */
  getEntitlements(accessToken: string, opts?: { organizationId?: string }): Promise<EntitlementsDto> {
    const qs = opts?.organizationId ? `?organizationId=${encodeURIComponent(opts.organizationId)}` : '';
    return this.selfService<EntitlementsDto>('GET', `/api/v1/billing/entitlements${qs}`, undefined, accessToken);
  }

  /**
   * The signed-in user's included quota, usage and remaining units this
   * period, per meter (or one meter with `{ meter }`). `remaining` is what the
   * next record is measured against, so "3 of 100 left" is what the server
   * will enforce. The active organization's quota in an Application that bills
   * organizations; `{ organizationId }` (member-only) picks one.
   */
  getUsageRemaining(
    accessToken: string,
    opts?: { meter?: string; organizationId?: string },
  ): Promise<UsageRemainingDto> {
    const p = new URLSearchParams();
    if (opts?.meter) p.set('meter', opts.meter);
    if (opts?.organizationId) p.set('organizationId', opts.organizationId);
    const qs = p.toString() ? `?${p.toString()}` : '';
    return this.selfService<UsageRemainingDto>('GET', `/api/v1/usage/remaining${qs}`, undefined, accessToken);
  }

  /**
   * The signed-in user's own credit ledger, newest first (their active
   * organization's pool in an Application that bills organizations). Entries
   * carry no `metadata`; that stays with your backend.
   */
  listMyCreditLedger(
    accessToken: string,
    opts?: ListPage & { organizationId?: string },
  ): Promise<Paged<SelfCreditLedgerEntryDto>> {
    const p = new URLSearchParams();
    if (opts?.organizationId) p.set('organizationId', opts.organizationId);
    if (opts?.limit !== undefined) p.set('limit', String(opts.limit));
    if (opts?.offset !== undefined) p.set('offset', String(opts.offset));
    const qs = p.toString() ? `?${p.toString()}` : '';
    return this.selfService<Paged<SelfCreditLedgerEntryDto>>(
      'GET',
      `/api/v1/credits/me/ledger${qs}`,
      undefined,
      accessToken,
    );
  }

  /**
   * One feature for the signed-in user: `{ key, granted, value }`. `value` is
   * what `features[key]` holds in `getEntitlements` (null when nothing grants
   * it); `granted` is `Boolean(value)`. Same subject as
   * `getMe(token, { include: ['entitlements'] })`, or the organization you pass.
   */
  getFeature(accessToken: string, key: string, opts?: { organizationId?: string }): Promise<FeatureCheckDto> {
    const qs = opts?.organizationId ? `?organizationId=${encodeURIComponent(opts.organizationId)}` : '';
    return this.selfService<FeatureCheckDto>(
      'GET',
      `/api/v1/billing/entitlements/features/${encodeURIComponent(key)}${qs}`,
      undefined,
      accessToken,
    );
  }

  /**
   * Whether the signed-in user holds a feature: a false flag, a 0 limit and an
   * unknown key are all `false`. Use `getFeature` to read a numeric limit.
   */
  async hasFeature(accessToken: string, key: string, opts?: { organizationId?: string }): Promise<boolean> {
    return (await this.getFeature(accessToken, key, opts)).granted;
  }

  /**
   * The signed-in user's own licences, newest first, plus the active
   * organization's in an org-billed Application. No raw keys, only each
   * licence's display `keyPrefix`. Pass `{ organizationId }` to include that
   * organization's pool instead; the caller must be a member, or the API
   * answers 403 `ORGANIZATION_NOT_MEMBER`.
   */
  listMyLicenses(
    accessToken: string,
    page?: ListPage,
    opts?: { organizationId?: string },
  ): Promise<Paged<EndUserLicenseDto>> {
    const q = new URLSearchParams(listQuery(page));
    if (opts?.organizationId) q.set('organizationId', opts.organizationId);
    const query = q.toString();
    return this.selfService<Paged<EndUserLicenseDto>>(
      'GET',
      `/api/v1/users/me/licenses/${query ? `?${query}` : ''}`,
      undefined,
      accessToken,
    );
  }

  /**
   * The machines on one of the signed-in user's licences, those holding a
   * seat first, each with a label and the start of its fingerprint.
   *
   * @example
   * const { items } = await client.listLicenseActivations(accessToken, licenseId);
   */
  listLicenseActivations(
    accessToken: string,
    licenseId: string,
    page?: ListPage,
  ): Promise<Paged<EndUserLicenseActivationDto>> {
    return this.selfService<Paged<EndUserLicenseActivationDto>>(
      'GET',
      `/api/v1/users/me/licenses/${encodeURIComponent(licenseId)}/activations${listQuery(page)}`,
      undefined,
      accessToken,
    );
  }

  /**
   * Free the seat a machine holds on one of the signed-in user's licences,
   * without the key. A licence pooled to an organization needs its OWNER or
   * ADMIN tier.
   *
   * @example
   * const result = await client.releaseLicenseActivation(accessToken, licenseId, activationId);
   */
  releaseLicenseActivation(
    accessToken: string,
    licenseId: string,
    activationId: string,
  ): Promise<LicenseDeactivateResultDto> {
    return this.selfService<LicenseDeactivateResultDto>(
      'DELETE',
      `/api/v1/users/me/licenses/${encodeURIComponent(licenseId)}/activations/${encodeURIComponent(activationId)}`,
      undefined,
      accessToken,
    );
  }

  /**
   * Get a new key for one of the signed-in user's licences. `key` is the full
   * key and is returned this once, so show it straight away. A licence bought
   * through checkout has no key anyone has seen until this is called. The
   * previous key stops working and its machines must activate again. A licence
   * pooled to an organization needs its OWNER or ADMIN tier.
   *
   * @example
   * const { key } = await client.replaceLicenseKey(accessToken, licenseId);
   */
  replaceLicenseKey(accessToken: string, licenseId: string): Promise<EndUserLicenseKeyDto> {
    return this.selfService<EndUserLicenseKeyDto>(
      'POST',
      `/api/v1/users/me/licenses/${encodeURIComponent(licenseId)}/key`,
      undefined,
      accessToken,
    );
  }

  /**
   * The signed-in user's own payment history, newest first.
   *
   * `page.total` is the user's lifetime payment count, so a portal can render
   * "12 of 137" without a second request.
   */
  listPayments(accessToken: string, limit?: number, offset?: number): Promise<Paged<PortalPaymentDto>> {
    const qs = listQuery({
      ...(limit !== undefined && { limit }),
      ...(offset !== undefined && { offset }),
    });
    return this.selfService<Paged<PortalPaymentDto>>(
      'GET',
      `/api/v1/billing/payments${qs}`,
      undefined,
      accessToken,
    );
  }

  /**
   * Cancel the current subscription (default: at period end). Pass
   * `opts.organizationId` to cancel an org's subscription (caller must be
   * OWNER/ADMIN of that org), and `opts.subscriptionId` to cancel one of
   * several live subscriptions ({@link listSubscriptions}). `reason` and
   * `feedback` are kept with the cancellation and carried on its webhooks.
   */
  cancelSubscription(
    accessToken: string,
    opts?: {
      atPeriodEnd?: boolean;
      organizationId?: string;
      subscriptionId?: string;
      reason?: CancelReason;
      feedback?: string;
    },
  ): Promise<SelfSubscriptionDto> {
    return this.selfService<SelfSubscriptionDto>(
      'POST',
      '/api/v1/billing/subscription/cancel',
      {
        ...(opts?.atPeriodEnd !== undefined && { atPeriodEnd: opts.atPeriodEnd }),
        ...(opts?.organizationId && { organizationId: opts.organizationId }),
        ...(opts?.subscriptionId && { subscriptionId: opts.subscriptionId }),
        ...(opts?.reason && { reason: opts.reason }),
        ...(opts?.feedback && { feedback: opts.feedback }),
      },
      accessToken,
    );
  }

  /**
   * The payment provider's page where the payer replaces the card a
   * subscription charges. Send them to `url`; Stripe sends them back to
   * `returnUrl` (default: the hosted portal), PayPal does not. Rejects with `PAYMENT_UPDATE_NOT_AVAILABLE`
   * for a provider that has no such page.
   *
   * @example
   * ```ts
   * const { url } = await client.paymentUpdateLink(accessToken);
   * window.location.assign(url);
   * ```
   */
  paymentUpdateLink(
    accessToken: string,
    opts?: { subscriptionId?: string; organizationId?: string; returnUrl?: string },
  ): Promise<{ url: string; subscriptionId: string }> {
    return this.selfService<{ url: string; subscriptionId: string }>(
      'POST',
      '/api/v1/billing/subscription/payment-update-link',
      {
        ...(opts?.subscriptionId && { subscriptionId: opts.subscriptionId }),
        ...(opts?.organizationId && { organizationId: opts.organizationId }),
        ...(opts?.returnUrl && { returnUrl: opts.returnUrl }),
      },
      accessToken,
    );
  }

  /**
   * Withdraw a cancellation scheduled for the end of the period, so the
   * subscription renews as before. Use this when a customer changes their
   * mind; a new checkout for a plan they still hold is refused. Rejects with
   * `SUBSCRIPTION_RESUME_NOT_AVAILABLE` where the provider ended the agreement
   * at cancellation (PayPal, Razorpay).
   *
   * @example
   * ```ts
   * const sub = await client.resumeSubscription(accessToken);
   * // sub.cancelAt === null
   * ```
   */
  resumeSubscription(
    accessToken: string,
    opts?: { subscriptionId?: string; organizationId?: string },
  ): Promise<SelfSubscriptionDto> {
    return this.selfService<SelfSubscriptionDto>(
      'POST',
      '/api/v1/billing/subscription/resume',
      {
        ...(opts?.subscriptionId && { subscriptionId: opts.subscriptionId }),
        ...(opts?.organizationId && { organizationId: opts.organizationId }),
      },
      accessToken,
    );
  }

  /**
   * What moving a subscription to another plan would charge now and at each
   * renewal, as the payment provider works it out. Changes nothing.
   *
   * @example
   * ```ts
   * const preview = await client.previewSubscriptionPlanChange(accessToken, { planSlug: 'team' });
   * // preview.amountDueNow, preview.renewalAmount, preview.renewsAt
   * ```
   */
  previewSubscriptionPlanChange(
    accessToken: string,
    input: { planSlug: string; subscriptionId?: string; organizationId?: string },
  ): Promise<PlanChangePreviewDto> {
    return this.selfService<PlanChangePreviewDto>(
      'POST',
      '/api/v1/billing/subscription/change/preview',
      {
        planSlug: input.planSlug,
        ...(input.subscriptionId && { subscriptionId: input.subscriptionId }),
        ...(input.organizationId && { organizationId: input.organizationId }),
      },
      accessToken,
    );
  }

  /**
   * Move a subscription to another plan now: up, down, or between monthly and
   * yearly. The difference is charged to the saved card, or taken off the
   * payments that follow. Rejects with `SUBSCRIPTION_CHANGE_PAYMENT_FAILED`,
   * having changed nothing, when the card is declined, and with
   * `SUBSCRIPTION_CHANGE_NOT_AVAILABLE` for a provider other than Stripe.
   *
   * @example
   * ```ts
   * const sub = await client.changeSubscriptionPlan(accessToken, { planSlug: 'team' });
   * ```
   */
  changeSubscriptionPlan(
    accessToken: string,
    input: { planSlug: string; subscriptionId?: string; organizationId?: string },
  ): Promise<SelfSubscriptionDto> {
    return this.selfService<SelfSubscriptionDto>(
      'POST',
      '/api/v1/billing/subscription/change',
      {
        planSlug: input.planSlug,
        ...(input.subscriptionId && { subscriptionId: input.subscriptionId }),
        ...(input.organizationId && { organizationId: input.organizationId }),
      },
      accessToken,
    );
  }

  /**
   * Start a hosted-checkout session for the signed-in user. Returns the
   * redirect URL.
   *
   * A buyer who has already used their free trial is refused with
   * `BILLING_TRIAL_ALREADY_USED` (409). The escape hatch is
   * `allowWithoutTrial: true` plus a fresh `Idempotency-Key`, but send it only
   * after the buyer has been told they are paying today: read
   * {@link getTrialEligibility} and render the paid price rather than retrying
   * blindly, or someone who merely abandoned a trial checkout gets charged
   * today for the trial the next one was about to grant.
   */
  createCheckout(
    accessToken: string,
    input: CreateCheckoutRequest & { couponCode?: string },
  ): Promise<CheckoutResultDto> {
    return this.selfService<CheckoutResultDto>('POST', '/api/v1/billing/checkout', input, accessToken);
  }

  /**
   * Start a checkout for a visitor who is not signed in: the call behind a
   * "Buy" button on a public page. Sells one-time licence plans, through
   * Stripe, when the Application has guest checkout on. Stripe asks the buyer
   * for their email address, and the licence key is emailed there once the
   * payment is confirmed.
   *
   * @example
   * ```ts
   * const { url } = await client.createGuestCheckout({
   *   planSlug: 'pro',
   *   successUrl: 'https://example.com/thanks',
   *   cancelUrl: 'https://example.com/pricing',
   * });
   * window.location.assign(url);
   * ```
   */
  createGuestCheckout(input: CreateGuestCheckoutRequest): Promise<GuestCheckoutResultDto> {
    return this.bootstrap<GuestCheckoutResultDto>('POST', '/api/v1/billing/checkout/guest', input);
  }

  /**
   * Put the signed-in user on the Application's free tier
   * (`billingConfig.defaultPlanSlug`). No payment provider is involved, so this
   * works on an Application with no billing credentials configured at all.
   *
   * This is what a freemium signup calls to hand a new user their included
   * credits, licence or quota: `defaultPlanSlug` alone only covers feature
   * flags and included usage, while CREDIT and LICENSE entitlements need a real
   * subscription, which is what this creates.
   *
   * **Idempotent**, and the result says which happened: `activated: true` is a
   * first activation, `activated: false` means they were already entitled and
   * nothing was written or re-announced.
   *
   * @throws {RekeyError} `BILLING_NO_FREE_PLAN` (404) when no default plan is
   * nominated; `BILLING_FREE_PLAN_NOT_FREE` (409) when that plan charges money,
   * use {@link createCheckout}; `BILLING_FREE_TIER_ALREADY_CLAIMED` (409) when
   * the plan grants credits or a licence and this user already claimed it for
   * another beneficiary.
   *
   * `subscription` is null when the plan carries only FEATURE or USAGE
   * entitlements and this user already holds it for another beneficiary: the
   * requested one is on the free tier at read time, with no row of its own.
   */
  async subscribe(
    accessToken: string,
    opts?: { organizationId?: string; planSlug?: string },
  ): Promise<{ subscription: SelfSubscriptionDto | null; activated: boolean }> {
    const res = await this.selfServiceWithStatus<SelfSubscriptionDto | null>(
      'POST',
      '/api/v1/billing/subscribe',
      {
        ...(opts?.organizationId ? { organizationId: opts.organizationId } : {}),
        ...(opts?.planSlug ? { planSlug: opts.planSlug } : {}),
      },
      accessToken,
    );
    // 201 = just activated, 200 = already on it. Same body either way, so the
    // status is the only place that distinction exists.
    return { subscription: res.data, activated: res.status === 201 };
  }

  /**
   * Whether the signed-in user may start each plan's free trial.
   *
   * Read this before offering one and feed `items` straight into
   * `<PricingTable trialEligibility={…}>`: a buyer who is not eligible should
   * see the paid price rather than a trial checkout will refuse with
   * `BILLING_TRIAL_ALREADY_USED`.
   *
   * **Advisory.** The real decision is taken under a lock at checkout, so two
   * tabs can both read `eligible: true` and only one gets the trial.
   *
   * **Provider-dependent.** The response echoes the `provider` these answers
   * were resolved against; re-read it when the buyer picks a different
   * processor, because a plan can be unbuyable on one and fine on another.
   */
  getTrialEligibility(
    accessToken: string,
    opts?: { organizationId?: string; planSlug?: string; limit?: number; offset?: number },
  ): Promise<TrialEligibilityDto> {
    const params = new URLSearchParams();
    if (opts?.organizationId) params.set('organizationId', opts.organizationId);
    if (opts?.planSlug) params.set('planSlug', opts.planSlug);
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
    if (opts?.offset !== undefined) params.set('offset', String(opts.offset));
    const query = params.toString();
    return this.selfService<TrialEligibilityDto>(
      'GET',
      `/api/v1/billing/trial-eligibility${query ? `?${query}` : ''}`,
      undefined,
      accessToken,
    );
  }

  // ---------- Device self-service (publishable key + the user's own token) ----------

  /**
   * The signed-in user's own devices, newest activity first.
   *
   * The device the current session is bound to is the one whose `id` matches
   * the access token's `dev` claim, so a "your signed-in machines" screen can
   * mark "this device" without another call. Operator notes and IPs are not on
   * this surface.
   */
  listMyDevices(
    accessToken: string,
    opts?: { status?: DeviceStatusType; limit?: number; offset?: number },
  ): Promise<Paged<EndUserDeviceDto>> {
    const params = new URLSearchParams();
    if (opts?.status) params.set('status', opts.status);
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
    if (opts?.offset !== undefined) params.set('offset', String(opts.offset));
    const query = params.toString();
    return this.selfService<Paged<EndUserDeviceDto>>(
      'GET',
      `/api/v1/users/me/devices/${query ? `?${query}` : ''}`,
      undefined,
      accessToken,
    );
  }

  /**
   * Release one of the signed-in user's own devices.
   *
   * This is the flow `DEVICE_LIMIT_REACHED` names: that refusal carries
   * `details.limit` and `details.devices`, so a sign-in blocked at the device
   * cap can show the user their machines and release one here instead of
   * leaving them stuck.
   *
   * Revokes every session minted on that device, INCLUDING the current one when
   * it is the same device, so treat releasing the token's own `dev` as a sign
   * out. Idempotent for an already-released device; a BLOCKED device refuses
   * with `DEVICE_BLOCKED`, which only an operator can lift. An Application that
   * sets `deviceRelease: 'server_only'` refuses this call with
   * `DEVICE_SELF_RELEASE_DISABLED` (and its `DEVICE_LIMIT_REACHED` carries
   * `details.selfRelease: false`): point the user at support instead. There is
   * no read of the policy ahead of time; your own app set it, so render the
   * release button from that, or catch the code and swap in support copy.
   */
  releaseMyDevice(
    accessToken: string,
    deviceId: string,
  ): Promise<{ device: EndUserDeviceDto; sessionsRevoked: number }> {
    return this.selfService<{ device: EndUserDeviceDto; sessionsRevoked: number }>(
      'DELETE',
      `/api/v1/users/me/devices/${encodeURIComponent(deviceId)}`,
      undefined,
      accessToken,
    );
  }

  // ---------- Onboarding self-service (publishable key + the user's own token) ----------

  /**
   * Mark the signed-in user's onboarding complete. Every
   * `requiredForOnboarding` field must be answered, or this rejects with
   * PROFILE_INCOMPLETE and `details.missing`. Allowed after a skip. Idempotent.
   *
   * @example
   *   const { onboardingStatus } = await client.completeOnboarding(accessToken); // 'completed'
   */
  completeOnboarding(accessToken: string): Promise<ProfileStateDto> {
    return this.selfService<ProfileStateDto>('POST', '/api/v1/users/me/onboarding/complete', undefined, accessToken);
  }

  /**
   * Record that the signed-in user skipped onboarding. Rekey only records it
   * and gates nothing on it: where a skipped user goes is your app's call.
   * Idempotent, and a no-op once onboarding was completed.
   *
   * @example
   *   await client.skipOnboarding(accessToken);
   *   router.push('/dashboard');
   */
  skipOnboarding(accessToken: string): Promise<ProfileStateDto> {
    return this.selfService<ProfileStateDto>('POST', '/api/v1/users/me/onboarding/skip', undefined, accessToken);
  }

  /**
   * Erase the signed-in user's own account. It cannot be undone. From the
   * browser the user confirms with their `password`, or `code` when MFA is on.
   * An account with neither confirms with `emailCode`, from
   * `requestEmailCode(accessToken, { purpose: 'delete_account' })`.
   * Throws STEP_UP_REQUIRED (401) without a valid one, EMAIL_CODE_REQUIRED or
   * EMAIL_CODE_INVALID (401) for the emailed code,
   * ACCOUNT_HAS_ACTIVE_SUBSCRIPTION (409) while a subscription still bills, and
   * ACCOUNT_SELF_DELETION_DISABLED (403) when the Application keeps deletion on
   * its server (`authConfig.accountDeletion` `server_only` or `off`).
   *
   * @example
   *   await client.deleteAccount(accessToken, { password });
   */
  deleteAccount(
    accessToken: string,
    proof: { password?: string; code?: string; emailCode?: string },
  ): Promise<{ erased: true; erasedAt: string }> {
    return this.selfService<{ erased: true; erasedAt: string }>('DELETE', '/api/v1/users/me/', proof, accessToken);
  }

  /**
   * Replace the signed-in user's two-factor backup codes with 10 new ones;
   * every earlier backup code stops working. Needs the authenticator's current
   * 6-digit `code`: a backup code is refused (MFA_CODE_INVALID). Show the
   * codes once, they cannot be read again.
   *
   * @example
   *   const { backupCodes } = await client.replaceBackupCodes(accessToken, '123456');
   */
  replaceBackupCodes(accessToken: string, code: string): Promise<{ backupCodes: string[] }> {
    return this.selfService<{ backupCodes: string[] }>('POST', '/api/v1/auth/mfa/backup-codes', { code }, accessToken);
  }

  /**
   * Email the signed-in user a six-digit code to their verified address. It
   * proves they can read the mailbox before `setPassword` (`'set_password'`)
   * or, for an account with no password and no two-factor, `deleteAccount`
   * (`'delete_account'`) and `requestEmailChange` (`'change_email'`) with
   * `emailCode`.
   *
   * @example
   *   await client.requestEmailCode(accessToken, { purpose: 'set_password' });
   */
  requestEmailCode(accessToken: string, input: EmailCodeRequest): Promise<{ sent: true; expiresAt: string }> {
    return this.selfService<{ sent: true; expiresAt: string }>('POST', '/api/v1/auth/email-code', input, accessToken);
  }

  /**
   * Set a first password on an account that has none, with the code from
   * `requestEmailCode`. Every session ends afterwards, this one included.
   *
   * @example
   *   await client.setPassword(accessToken, { newPassword, emailCode: '048213' });
   */
  setPassword(accessToken: string, input: SetPasswordRequest): Promise<{ ok: true }> {
    return this.selfService<{ ok: true }>('POST', '/api/v1/auth/set-password', input, accessToken);
  }

  /**
   * Ask to change the signed-in user's email address. Mails a link to
   * `newEmail` and a notice to the current address; the answer is the same
   * whether or not `newEmail` already has an account. The address changes
   * when the link is confirmed with `confirmEmailChange`.
   *
   * The user proves the account with their `password`, or `code` when MFA is
   * on. An account with neither sends `emailCode`, from
   * `requestEmailCode(accessToken, { purpose: 'change_email' })`. Throws
   * STEP_UP_REQUIRED (401) without a valid one, EMAIL_CODE_REQUIRED or
   * EMAIL_CODE_INVALID (401) for the emailed code.
   *
   * @example
   *   await client.requestEmailChange(accessToken, { newEmail: 'new@example.com', password });
   */
  requestEmailChange(accessToken: string, input: EmailChangeRequest): Promise<{ sent: true }> {
    return this.selfService<{ sent: true }>('POST', '/api/v1/users/me/email', input, accessToken);
  }

  /**
   * Finish an email change with the token from the link. Send the account's
   * `accessToken`, or `null` and the account's current `password` where nobody
   * is signed in. Every session ends afterwards, this one included.
   *
   * @example
   * ```ts
   * const { email } = await client.confirmEmailChange({ token: tokenFromLink, password }, null);
   * ```
   */
  confirmEmailChange(
    input: EmailChangeConfirmRequest,
    accessToken: string | null,
  ): Promise<{ ok: true; email: string }> {
    const path = '/api/v1/auth/email-change/confirm';
    return accessToken
      ? this.selfService<{ ok: true; email: string }>('POST', path, input, accessToken)
      : this.bootstrap<{ ok: true; email: string }>('POST', path, input);
  }

  /**
   * Change the signed-in user's password. Every session ends, this one
   * included, so ask them to sign in again. A wrong `currentPassword` rejects
   * with `INVALID_CREDENTIALS`.
   *
   * @example
   * ```ts
   * await client.changePassword(accessToken, { currentPassword, newPassword });
   * ```
   */
  changePassword(accessToken: string, input: ChangePasswordRequest): Promise<{ ok: true }> {
    return this.selfService<{ ok: true }>('POST', '/api/v1/auth/change-password', input, accessToken);
  }

  /**
   * Email the signed-in user a link to confirm their address. Rejects with
   * `EMAIL_ALREADY_VERIFIED` when it is confirmed. `verificationToken` is
   * always null in a browser.
   *
   * @example
   * ```ts
   * await client.sendVerificationEmail(accessToken, { verifyUrl: 'https://app.example.com/verify?token={token}' });
   * ```
   */
  sendVerificationEmail(accessToken: string, input: SendVerificationRequest = {}): Promise<SendVerificationResultDto> {
    return this.selfService<SendVerificationResultDto>('POST', '/api/v1/auth/send-verification', input, accessToken);
  }

  // ---------- Sessions ----------

  /**
   * Where the signed-in user is signed in, newest first.
   *
   * @example
   * ```ts
   * const { items } = await client.listSessions(accessToken);
   * const others = items.filter((s) => !s.current);
   * ```
   */
  listSessions(accessToken: string, page?: ListPage): Promise<Paged<EndUserSessionDto>> {
    return this.selfService<Paged<EndUserSessionDto>>(
      'GET',
      `/api/v1/auth/sessions${listQuery(page)}`,
      undefined,
      accessToken,
    );
  }

  /**
   * End one session by its `id`. `revoked` is false when it is not this user's
   * or has already ended.
   *
   * @example
   * ```ts
   * await client.revokeSession(accessToken, session.id);
   * ```
   */
  revokeSession(accessToken: string, sessionId: string): Promise<{ revoked: boolean }> {
    return this.selfService<{ revoked: boolean }>(
      'DELETE',
      `/api/v1/auth/sessions/${encodeURIComponent(sessionId)}`,
      undefined,
      accessToken,
    );
  }

  /**
   * End every session of the signed-in user, this one included.
   *
   * @example
   * ```ts
   * const { revokedCount } = await client.signOutEverywhere(accessToken);
   * ```
   */
  signOutEverywhere(accessToken: string): Promise<{ revokedCount: number }> {
    return this.selfService<{ revokedCount: number }>(
      'POST',
      '/api/v1/auth/sign-out-everywhere',
      undefined,
      accessToken,
    );
  }

  // ---------- Two-factor ----------

  /**
   * Whether the signed-in user has two-factor on, and the Application's policy.
   *
   * @example
   * ```ts
   * const { enabled, policy } = await client.mfaStatus(accessToken);
   * ```
   */
  mfaStatus(accessToken: string): Promise<MfaStatusDto> {
    return this.selfService<MfaStatusDto>('GET', '/api/v1/auth/mfa/status', undefined, accessToken);
  }

  /**
   * Start setting up an authenticator app. Render `otpauthUrl` as a QR code and
   * show the backup codes once; two-factor is on after `confirmMfaSetup`.
   *
   * A user who already has it on sends a current `code` to set it up again
   * (`MFA_CODE_INVALID` without one). Rejects with `EMAIL_NOT_VERIFIED` until
   * the user has confirmed their address.
   *
   * @example
   * ```ts
   * const { otpauthUrl, backupCodes } = await client.mfaSetup(accessToken);
   * ```
   */
  mfaSetup(accessToken: string, proof: { code?: string } = {}): Promise<MfaSetupDto> {
    return this.selfService<MfaSetupDto>('POST', '/api/v1/auth/mfa/setup', proof, accessToken);
  }

  /**
   * Turn two-factor on with the first 6-digit code the authenticator shows.
   *
   * @example
   * ```ts
   * await client.confirmMfaSetup(accessToken, '123456');
   * ```
   */
  confirmMfaSetup(accessToken: string, code: string): Promise<{ ok: true }> {
    return this.selfService<{ ok: true }>('POST', '/api/v1/auth/mfa/setup-confirm', { code }, accessToken);
  }

  /**
   * Check an authenticator or backup code before a sensitive step in your UI.
   * Each code works once. It issues no session and proves nothing to your
   * server: repeat the check there for anything that must hold.
   *
   * @example
   * ```ts
   * const { ok } = await client.mfaChallenge(accessToken, '123456');
   * ```
   */
  mfaChallenge(accessToken: string, code: string): Promise<{ ok: boolean }> {
    return this.selfService<{ ok: boolean }>('POST', '/api/v1/auth/mfa/challenge', { code }, accessToken);
  }

  /**
   * Turn two-factor off. From a browser it needs a current authenticator code
   * or an unused backup code.
   *
   * @example
   * ```ts
   * await client.disableMfa(accessToken, '123456');
   * ```
   */
  disableMfa(accessToken: string, code: string): Promise<{ disabled: true }> {
    return this.selfService<{ disabled: true }>('POST', '/api/v1/auth/mfa/disable', { code }, accessToken);
  }

  // ---------- Passkeys ----------

  /**
   * Begin adding a passkey for the signed-in user. Give `options` to
   * `navigator.credentials.create`, then send the result to
   * `verifyPasskeyRegistration` with the same `expectedChallenge`.
   *
   * The user proves the account first with their `password`, or `code` when
   * two-factor is on. Rejects with `STEP_UP_REQUIRED` without a valid one,
   * `STEP_UP_UNAVAILABLE` for an account with neither, and
   * `EMAIL_NOT_VERIFIED` until the address is confirmed.
   *
   * @example
   * ```ts
   * const { options, expectedChallenge } = await client.startPasskeyRegistration(accessToken, { password });
   * const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options as never);
   * const credential = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential;
   * await client.verifyPasskeyRegistration(accessToken, {
   *   response: credential.toJSON(),
   *   expectedChallenge,
   *   deviceName: 'Work laptop',
   * });
   * ```
   */
  startPasskeyRegistration(
    accessToken: string,
    proof: { password?: string; code?: string },
  ): Promise<{ options: unknown; expectedChallenge: string }> {
    return this.selfService<{ options: unknown; expectedChallenge: string }>(
      'POST',
      '/api/v1/auth/passkey/register/start',
      proof,
      accessToken,
    );
  }

  /**
   * Finish adding a passkey with what `navigator.credentials.create` returned.
   *
   * @example
   * ```ts
   * await client.verifyPasskeyRegistration(accessToken, { response: credential.toJSON(), expectedChallenge });
   * ```
   */
  verifyPasskeyRegistration(
    accessToken: string,
    input: { response: unknown; expectedChallenge: string; deviceName?: string },
  ): Promise<{ credentialId: string; deviceName: string | null }> {
    return this.selfService<{ credentialId: string; deviceName: string | null }>(
      'POST',
      '/api/v1/auth/passkey/register/complete',
      input,
      accessToken,
    );
  }

  /**
   * The signed-in user's passkeys.
   *
   * @example
   * ```ts
   * const { items } = await client.listPasskeys(accessToken);
   * ```
   */
  listPasskeys(accessToken: string, page?: ListPage): Promise<Paged<PasskeyDto>> {
    return this.selfService<Paged<PasskeyDto>>(
      'GET',
      `/api/v1/auth/passkeys${listQuery(page)}`,
      undefined,
      accessToken,
    );
  }

  /**
   * Remove a passkey by its row `id`. `deleted` is false when it is not this user's.
   *
   * @example
   * ```ts
   * await client.deletePasskey(accessToken, passkey.id);
   * ```
   */
  deletePasskey(accessToken: string, passkeyId: string): Promise<{ deleted: boolean }> {
    return this.selfService<{ deleted: boolean }>(
      'DELETE',
      `/api/v1/auth/passkeys/${encodeURIComponent(passkeyId)}`,
      undefined,
      accessToken,
    );
  }

  // ---------- internals ----------

  /** Self-service call, sends BOTH the publishable key (app) and the user token. */
  private selfService<T>(method: string, path: string, body: unknown, accessToken: string): Promise<T> {
    return this.selfServiceWithStatus<T>(method, path, body, accessToken).then((r) => r.data);
  }

  /**
   * The same call, keeping the HTTP status.
   *
   * Only `POST /billing/subscribe` needs it: it answers 201 when it activated
   * the free tier and 200 when the caller already had it, with the same
   * Subscription body either way, so the status is the only thing that tells
   * "you are now on it" from "you already were".
   */
  private selfServiceWithStatus<T>(
    method: string,
    path: string,
    body: unknown,
    accessToken: string,
  ): Promise<RawResp<T>> {
    if (!this.publishableKey) {
      throw new RekeyError({
        code: 'CONFIG_MISSING_PUBLISHABLE_KEY',
        message: `@rekey.dev/react: ${path} needs a publishable key.`,
        fix: 'Pass publishableKey to RekeyBrowserClient / <RekeyProvider publishableKey="rp_pub_…">.',
      });
    }
    return this.raw<T>(method, path, body, { publishable: true, accessToken });
  }

  /** Bootstrap call, sends the publishable key as the Application credential. */
  private bootstrap<T>(
    method: string,
    path: string,
    body: unknown,
    headers?: Record<string, string>,
  ): Promise<T> {
    if (!this.publishableKey) {
      throw new RekeyError({
        code: 'CONFIG_MISSING_PUBLISHABLE_KEY',
        message: `@rekey.dev/react: ${path} needs a publishable key.`,
        fix: 'Pass publishableKey to RekeyBrowserClient / <RekeyProvider publishableKey="rp_pub_…">.',
      });
    }
    return this.raw<T>(method, path, body, { publishable: true, ...(headers && { headers }) }).then(
      (r) => r.data,
    );
  }

  /** One request, sent once more when its access token was refused and a fresh one is on hand. */
  private async raw<T>(
    method: string,
    path: string,
    body: unknown,
    opts: CallCredentials = {},
  ): Promise<RawResp<T>> {
    try {
      return await this.send<T>(method, path, body, opts);
    } catch (err) {
      const rejected = opts.accessToken;
      if (!rejected || !this.onAccessTokenRejected || !isAccessTokenRejected(err)) throw err;
      const fresh = await this.onAccessTokenRejected(rejected);
      if (!fresh || fresh === rejected) throw err;
      return this.send<T>(method, path, body, { ...opts, accessToken: fresh });
    }
  }

  private async send<T>(
    method: string,
    path: string,
    body: unknown,
    opts: CallCredentials,
  ): Promise<RawResp<T>> {
    const res = await this.fetchImpl(`${this.apiUrl}${path}`, {
      method,
      headers: {
        ...(opts.publishable && this.publishableKey
          ? { Authorization: `Bearer ${this.publishableKey}` }
          : {}),
        ...(opts.accessToken ? { 'X-Rekey-User-Token': opts.accessToken } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers ?? {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      credentials: 'include',
    });
    const json = (await res.json().catch(() => ({}))) as
      | { success: true; data: T }
      | { success: false; error: RekeyErrorShape };
    if (!res.ok || ('success' in json && json.success === false)) {
      const err =
        'error' in json
          ? json.error
          : { code: 'UNKNOWN_ERROR', message: `HTTP ${res.status}` };
      throw new RekeyError({ ...err, statusCode: res.status });
    }
    return { data: (json as { success: true; data: T }).data, status: res.status };
  }
}

export type {
  EndUserDto,
  // What `getMe()` resolves to before any include.
  CurrentUserDto,
  // `listMyLicenses()`, `getFeature()` and `getPlans()` rows.
  EndUserLicenseDto,
  FeatureCheckDto,
  PublicPlanDto,
  PlanChangePreviewDto,
  SelfSubscriptionDto,
  PublicPlanCheckoutDto,
  // A plan's prices, the one resolved for the buyer, and what `createCheckout()`
  // and `validateCoupon()` resolve to.
  PublicPlanPriceDto,
  ResolvedPriceDto,
  PriceFallbackDto,
  PriceReason,
  CheckoutResultDto,
  CreateCheckoutRequest,
  CreateGuestCheckoutRequest,
  GuestCheckoutResultDto,
  ValidateCouponRequest,
  ValidateCouponResultDto,
  PublicCouponDto,
  // `getMe({ include })`: the accepted values and what each one adds.
  MeInclude,
  MeIncluded,
  MeIncludedFor,
  MeIncludedFields,
  ProvidersListDto,
  OAuthProvidersListDto,
  OAuthProviderSummaryDto,
  BillingProviderInfoDto,
  BillingProviderCapabilities,
  BillingProvider,
  // The list envelope every `list*` / `getPlans` method resolves to, and the
  // `{limit, offset}` request shape they accept. Re-exported so a consumer can
  // name the page without also depending on @rekey.dev/shared-types.
  ListPage,
  PageMeta,
  Paged,
  // What `getTrialEligibility()` resolves to, and the per-plan answer inside
  // it, so a pricing page can name the shape it renders from.
  TrialEligibilityDto,
  TrialEligibilityItemDto,
  TrialPolicyType,
  // What `listMyDevices()` / `releaseMyDevice()` resolve to, plus the `details`
  // payload on the DEVICE_LIMIT_REACHED refusal they exist to answer.
  EndUserDeviceDto,
  DeviceLimitDetails,
  DeviceStatusType,
  // What `getUsageRemaining()` and `listMyCreditLedger()` resolve to.
  UsageRemainingDto,
  UsageMeterRemainingDto,
  SelfCreditLedgerEntryDto,
  // What `getList()` resolves to and what `subscribeToList()` takes.
  ContactListPublicDto,
  ListSubscribeRequest,
  // What `recordReferralClick()` and `attributeReferral()` resolve to and take.
  ReferralClickDto,
  ReferralAttributionResultDto,
  ReferralReference,
  // What `completeOnboarding()` and `skipOnboarding()` resolve to.
  ProfileStateDto,
  OnboardingStatus,
  // What the organization methods resolve to.
  OrganizationDto,
  OrganizationMemberDto,
  OrganizationRoleDefDto,
  OrganizationWithRoleDto,
  OrganizationInvitationDto,
} from '@rekey.dev/shared-types';
