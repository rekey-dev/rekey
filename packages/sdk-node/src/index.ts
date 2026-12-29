/**
 * @rekey.dev/node, server SDK for Rekey.
 *
 * One client instance per Application. Construct with the Application's
 * secret key (`rp_live_…` or `rp_test_…`) and the URL of your Rekey
 * deployment. Never ship the secret key to the browser, for browser code
 * use `@rekey.dev/react` with the Application's public key instead.
 *
 * @example Smoke-test your credentials
 * ```ts
 * import { Rekey } from "@rekey.dev/node";
 *
 * const rekey = new Rekey({
 *   apiUrl: process.env.REKEY_URL!,
 *   secretKey: process.env.REKEY_SECRET!,
 * });
 *
 * const me = await rekey.applications.me();
 * console.log(`Connected to "${me.name}" (${me.slug})`);
 * ```
 */

import type {
  CancelReason,
  EmailDryRunResult,
  EmailPreferences,
  EmailSendRecord,
  EmailSendRequest,
  EmailSendResult,
  EmailTopicState,
  ApplicationDto,
  AuthResultDto,
  MeInclude,
  MeIncludedFor,
  ListPage,
  Paged,
  JwkRsaPublic,
  JwksDto,
  ChangePasswordRequest,
  EmailCodeRequest,
  SetPasswordRequest,
  EmailChangeRequest,
  EmailChangeConfirmRequest,
  CheckoutResultDto,
  ConsumeCreditsRequest,
  ConsumeCreditsResultDto,
  CreateCheckoutRequest,
  CreateGuestCheckoutRequest,
  GuestCheckoutResultDto,
  CreditBalanceDto,
  CreditLedgerEntryDto,
  CurrentUserDto,
  EndUserDto,
  EndUserLicenseDto,
  FeatureCheckDto,
  ProfileValue,
  ProfileStateDto,
  ForgotPasswordRequest,
  ForgotPasswordResultDto,
  LicenseVerifyResultDto,
  LicenseRefreshResultDto,
  LicenseDeactivateRequest,
  LicenseDeactivateResultDto,
  EndUserLicenseKeyDto,
  EndUserLicenseActivationDto,
  DeviceDto,
  EndUserDeviceDto,
  SupportModeDto,
  TrialEligibilityDto,
  DeviceStatusType,
  MfaVerifyRequest,
  OAuthAuthServerMetadata,
  OAuthIntrospectionResponse,
  OAuthProvidersListDto,
  OrganizationDto,
  OrganizationInvitationDto,
  OrganizationPendingInvitationDto,
  OrganizationInvitationPreviewDto,
  OrganizationMemberDto,
  OrganizationWithRoleDto,
  OrganizationRoleDefDto,
  OrganizationRole,
  OrganizationBaseRole,
  PublicPlanPage,
  ProvidersListDto,
  RekeyErrorShape,
  ResetPasswordRequest,
  SignInOutcomeDto,
  SignInRequest,
  DeviceBindingRequest,
  SignUpRequest,
  PlanChangePreviewDto,
  SelfSubscriptionDto,
  UsageAggregateDto,
  UsageMeterCatalogueEntryDto,
  UsageRecordDto,
  UsageRemainingDto,
  KeyGrantCreditsRequest,
  SelfCreditLedgerEntryDto,
  ValidateCouponRequest,
  ValidateCouponResultDto,
} from '@rekey.dev/shared-types';

// The canonical error class lives in shared-types; import it for internal use
// and re-export below so @rekey.dev/node's public surface is unchanged. The
// `/error` subpath is the zod-free module the class actually lives in, same
// class object the barrel re-exports, so `instanceof` is identical.
import { RekeyError } from '@rekey.dev/shared-types/error';
import { ListsClient } from './lists.js';
import { ReleasesClient } from './releases.js';
import { ReferralsClient } from './referrals.js';

export type {
  CancelReason,
  EmailDryRunResult,
  EmailPreferences,
  EmailSendRecord,
  EmailSendRequest,
  EmailSendResult,
  EmailTopicState,
  ContactListPublicDto,
  ContactListSummaryDto,
  ListMemberDto,
  ListMembersPage,
  ListSubscribeOutcome,
  ListSubscribeReceived,
  ListSubscribeRequest,
  ReferralAttributionResultDto,
  ReferralBalanceDto,
  ReferralClickDto,
  ReferralCodeDto,
  ReferralPartnerAccountDto,
  ReferralPartnerDto,
  ReferralPayoutDto,
  ReferralReference,
  ApplicationDto,
  EndUserDto,
  ProfileField,
  ProfileValue,
  ProfileStateDto,
  OnboardingStatus,
  CurrentUserDto,
  EndUserLicenseDto,
  FeatureCheckDto,
  PublicPlanDto,
  PublicPlanPage,
  PublicPlanCheckoutDto,
  MeInclude,
  MeIncluded,
  MeIncludedFor,
  MeIncludedFields,
  SupportModeDto,
  SupportCaseDto,
  SupportCapabilityDto,
  SupportCaseClosedCause,
  SupportWebhookState,
  ResolvedEntitlementsDto,
  ApiKeyDto,
  AuthResultDto,
  MfaChallengeResultDto,
  MfaVerifyRequest,
  SignInOutcomeDto,
  SignInRequest,
  DeviceBindingRequest,
  SignUpRequest,
  RefreshRequest,
  ForgotPasswordRequest,
  ForgotPasswordResultDto,
  ResetPasswordRequest,
  ChangePasswordRequest,
  PlanDto,
  SubscriptionDto,
  PlanChangePreviewDto,
  SelfSubscriptionDto,
  CreateCheckoutRequest,
  CreateGuestCheckoutRequest,
  GuestCheckoutResultDto,
  CheckoutResultDto,
  CheckoutWarning,
  CouponDto,
  // `billing.getProviders()` returns ProvidersListDto and this file already
  // imported it, but it was missing from the public block. Typing a
  // server-side providers fetch therefore meant importing the type from the
  // BROWSER package or reaching into the transitive shared-types dependency,
  // for a value this package hands you itself.
  ProvidersListDto,
  BillingProviderInfoDto,
  ValidateCouponRequest,
  ValidateCouponResultDto,
  // `billing.getProviders()` already returned these nested on
  // BillingProviderInfoDto; naming the capabilities type is what lets a caller
  // write a function that takes one (`canRunTrials(caps)`) without reaching
  // into the transitive shared-types dependency.
  BillingProviderCapabilities,
  // `billing.getTrialEligibility()` resolves to these. Without them, the only
  // way to type a pricing page's trial answers was to import from the BROWSER
  // package or from shared-types directly.
  TrialEligibilityDto,
  TrialEligibilityItemDto,
  TrialPolicyType,
  CouponDiscountTypeValue,
  PlanIntervalType,
  PlanKindType,
  LicenseKindType,
  CreditReasonType,
  CreditBalanceDto,
  CreditLedgerEntryDto,
  ConsumeCreditsRequest,
  ConsumeCreditsResultDto,
  OrganizationDto,
  OrganizationWithRoleDto,
  OrganizationRoleDefDto,
  OrganizationMemberDto,
  OrganizationInvitationDto,
  OrganizationPendingInvitationDto,
  OrganizationInvitationPreviewDto,
  OrganizationRole,
  OrganizationBaseRole,
  LicenseDto,
  LicenseStatusType,
  LicenseVerifyResultDto,
  LicenseRefreshResultDto,
  LicenseActivationDto,
  EndUserLicenseActivationDto,
  LicenseDeactivateRequest,
  LicenseDeactivateResultDto,
  EndUserLicenseKeyDto,
  DeviceDto,
  // What `devices.listMine()` / `devices.releaseMine()` resolve to (an
  // end-user sees no operator notes and no IP), and the `details` payload on
  // the DEVICE_LIMIT_REACHED refusal those two methods exist to answer.
  EndUserDeviceDto,
  DeviceLimitDetails,
  DeviceStatusType,
  UsageRecordDto,
  UsageAggregateDto,
  UsageRemainingDto,
  UsageMeterRemainingDto,
  UsageMeterCatalogueEntryDto,
  KeyGrantCreditsRequest,
  SelfCreditLedgerEntryDto,
  CreditWebhookData,
  SubscriptionStatusType,
  RekeyErrorShape,
  AuthConfig,
  BillingConfig,
  BillingProvider,
  TokenAlg,
  JwkRsaPublic,
  JwksDto,
  OAuthIntrospectionResponse,
  OAuthAuthServerMetadata,
  OAuthProvidersListDto,
  OAuthProviderSummaryDto,
} from '@rekey.dev/shared-types';

/**
 * Default per-request deadline, in milliseconds. Matches the timeout the Rekey
 * API itself uses when it POSTs your outbound webhooks.
 *
 * Without a deadline the effective timeout is undici's `headersTimeout`, five
 * minutes, so a single unreachable Rekey deployment can pin one of your
 * request handlers for that long. Ten seconds is long enough for any endpoint
 * this SDK calls and short enough to fail a page instead of hanging it.
 */
export const DEFAULT_TIMEOUT_MS = 10_000;

/** Configuration for a Rekey client instance. */
export interface RekeyConfig {
  /** Base URL of the Rekey API. e.g. `https://rekey.example.com` */
  apiUrl: string;
  /** Secret key for one Application, `rp_live_…` or `rp_test_…`. Never ship to the browser. */
  secretKey: string;
  /** Optional fetch override (test stubs, custom keep-alive agents, etc.). */
  fetch?: typeof fetch;
  /**
   * Deadline for every request this client makes, in milliseconds.
   * Default {@link DEFAULT_TIMEOUT_MS} (10 000). Pass `0` to disable, only do
   * that if something upstream of you already bounds the call.
   *
   * On expiry the promise rejects with a `RekeyError` whose code is
   * `REQUEST_TIMEOUT`. Override per call with `timeoutMs` in the call options.
   */
  timeoutMs?: number | undefined;
  /**
   * Client-wide abort signal, aborting it cancels every in-flight request
   * (server shutdown, request-scoped cancellation). Composed with, not
   * replaced by, any per-call `signal`.
   */
  signal?: AbortSignal | undefined;
  /**
   * The address of the visitor this server is acting for, sent to the API as
   * `X-Rekey-Client-Ip` so its per-IP sign-in limits count the visitor rather
   * than your server. Without it every sign-in your server makes shares one
   * address, and the per-IP bucket either never fills or fills for everyone.
   *
   * Set it per visitor, usually with {@link Rekey.with}:
   * `rekey.with({ clientIp }).auth.signIn(...)`. Take it from the header your
   * own proxy sets, never from anything the browser can choose. One address,
   * IPv4 or IPv6; anything else is not sent.
   */
  clientIp?: string | undefined;
  /**
   * The User-Agent of the visitor this server is acting for, sent as
   * `X-Rekey-Client-User-Agent` so the session a sign-in mints records the
   * visitor's browser and platform rather than your server's runtime. The API
   * believes it only from a secret key. Set it per visitor with
   * {@link Rekey.with}: `rekey.with({ clientIp, clientUserAgent }).auth.signIn(...)`.
   */
  clientUserAgent?: string | undefined;
  /**
   * Where your hosting platform says the visitor is, sent as
   * `X-Rekey-Visitor-Country-Hint`. Take it from `cf-ipcountry` or
   * `x-vercel-ip-country` on the incoming request.
   *
   * It is a hint: it picks which payment provider the buyer is routed to. It
   * does not select a local price unless the Application's
   * `billingConfig.localPrices` is `any`, because a visitor who reaches your
   * origin directly can write that header. To charge a local price under the
   * default (`trusted`), pass `country` to the billing call yourself; that one
   * is trusted, and it wins over this.
   * Anything that is not a two-letter country (Cloudflare's `XX` and `T1`
   * included) is not sent.
   */
  visitorCountryHint?: string | undefined;
  /**
   * The address of the website this server runs, such as `https://example.com`,
   * sent as `X-Rekey-Website`. On an Application whose `deviceBinding` is
   * `required`, a website listed in `authConfig.websiteOrigins` signs users in
   * without a device, and its sessions work only on calls that carry this.
   *
   * Set it once for a website's server. If the same server also relays calls
   * for a desktop or mobile app, leave it off those: they must name a device.
   */
  website?: string | undefined;
}

/** The header {@link RekeyConfig.website} travels in. Believed only from a secret-key caller. */
export const WEBSITE_HEADER = 'X-Rekey-Website';

/**
 * The header {@link RekeyConfig.clientIp} travels in. The API reads it from a
 * secret-key caller as the visitor's address; it is never the caller's own.
 */
export const CLIENT_IP_HEADER = 'X-Rekey-Client-Ip';

/** The header {@link RekeyConfig.clientUserAgent} travels in. Believed only from a secret-key caller. */
export const CLIENT_USER_AGENT_HEADER = 'X-Rekey-Client-User-Agent';

/**
 * The header {@link RekeyConfig.visitorCountryHint} travels in. The API reads
 * it from a secret-key caller that declared no country, and only as a hint: it
 * routes the provider, and selects a local price only under
 * `billingConfig.localPrices: 'any'`.
 */
export const VISITOR_COUNTRY_HINT_HEADER = 'X-Rekey-Visitor-Country-Hint';

/**
 * `value` as an upper-case ISO 3166-1 alpha-2 country, or null. Cloudflare's
 * `XX` (unknown) and `T1` (Tor) are not countries.
 *
 * @example
 * normalizeCountryHint(request.headers.get('cf-ipcountry')); // 'IN', or null
 */
export function normalizeCountryHint(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) && code !== 'XX' ? code : null;
}

/**
 * The visitor's country as the hosting platform reports it on an incoming
 * request: Cloudflare's `cf-ipcountry`, else Vercel's `x-vercel-ip-country`.
 * Undefined when neither names a country. Pass the result as
 * {@link RekeyConfig.visitorCountryHint}.
 *
 * @example
 * const scoped = rekey.with({ visitorCountryHint: visitorCountryHintFrom(request.headers) });
 * await scoped.billing.createCheckout(userAccessToken, { planSlug: 'pro', successUrl, cancelUrl });
 */
export function visitorCountryHintFrom(headers: {
  get(name: string): string | null | undefined;
}): string | undefined {
  return (
    normalizeCountryHint(headers.get('cf-ipcountry')) ??
    normalizeCountryHint(headers.get('x-vercel-ip-country')) ??
    undefined
  );
}

/**
 * `value` as a single IP address, or null. Deliberately strict: a list
 * (`a, b`), a port, or anything with whitespace inside is refused rather than
 * guessed at, so what reaches the API is always exactly one address.
 */
export function normalizeClientIp(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  let ip = value.trim();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  if (ip.length === 0 || ip.length > 45) return null;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    return ip.split('.').every((o) => Number(o) <= 255) ? ip : null;
  }
  // IPv6, optionally with an embedded IPv4 tail (::ffff:203.0.113.9).
  // Two colons at least, so `203.0.113.9:443` (an address with a port) is not one.
  const colons = ip.split(':').length - 1;
  if (/^[0-9a-fA-F:.]+$/.test(ip) && colons >= 2 && colons <= 7) return ip;
  return null;
}

/**
 * Per-call overrides. Deliberately an options object rather than positional
 * parameters: this is the shape frozen at 2.0.0, and a new knob has to be
 * addable without a new overload.
 */
export interface RekeyRequestOptions {
  /** JSON request body. Omit for GET/DELETE, a present body sets `Content-Type`. */
  body?: unknown;
  /** Extra headers, merged over the SDK's own (`Authorization`, `Content-Type`). */
  headers?: Record<string, string> | undefined;
  /** Deadline for this one call, in ms. Overrides the client's. `0` disables. */
  timeoutMs?: number | undefined;
  /** Abort signal for this one call. Composed with the client's signal and the deadline. */
  signal?: AbortSignal | undefined;
}

/** The subset of {@link RekeyRequestOptions} every wrapped method accepts. */
export interface RekeyCallOptions {
  /** Deadline for this one call, in ms. Overrides the client's. `0` disables. */
  timeoutMs?: number | undefined;
  /** Abort signal for this one call. Composed with the client's signal and the deadline. */
  signal?: AbortSignal | undefined;
  /** The visitor's address for this call. See {@link RekeyConfig.clientIp}. */
  clientIp?: string | undefined;
  /** The visitor's User-Agent for this call. See {@link RekeyConfig.clientUserAgent}. */
  clientUserAgent?: string | undefined;
  /** The platform's country for the visitor, as a hint. See {@link RekeyConfig.visitorCountryHint}. */
  visitorCountryHint?: string | undefined;
  /** The website this call is made for. See {@link RekeyConfig.website}. */
  website?: string | undefined;
}

/** Where a provider sign-in returns, when it is not the redirect URI configured for the provider. */
export interface OAuthStartOptions {
  /** One of the provider's `additionalRedirectUris`, exactly as listed. */
  redirectUri?: string;
  /**
   * PKCE: the base64url SHA-256 hash of a random `codeVerifier` your app keeps.
   * Required when `redirectUri` is an `http` address on the user's computer.
   */
  codeChallenge?: string;
}

/** What {@link OAuthStartOptions} started with, repeated when the code is exchanged. */
export interface OAuthCompleteOptions {
  /** The same `redirectUri` the flow was started with. */
  redirectUri?: string;
  /** PKCE: the verifier whose hash was sent as `codeChallenge`. */
  codeVerifier?: string;
}

// RekeyError is the shared class (imported above), re-exported so the public
// API name is preserved and `instanceof` is consistent with @rekey.dev/react.
export { RekeyError };
export { ListsClient, type ListMembersOptions, type ListSubscribeOptions } from './lists.js';
export { ReferralsClient, type ReferralAttributeInput } from './referrals.js';
export { guessInstaller, isBuildToolFile, readSignatureText, safeFileName, signedFileName, type InstallerGuess } from '@rekey.dev/shared-types';
export { verifyLicenseFile, type LicenseFile, type LicenseFileCheck, type LicenseFileErrorCode } from './license-file.js';
export {
  ReleasesClient,
  compareVersions,
  offeredRelease,
  rolloutBucket,
  verifyReleaseDocument,
  type ReleaseArch,
  type ReleaseChangelog,
  type ReleaseDownload,
  type ReleaseDownloadAccount,
  type ReleaseDownloadLicense,
  type ReleaseDownloadRequest,
  type ReleaseFormat,
  type ReleaseManifest,
  type ReleaseManifestTarget,
  type ReleaseManifestNoFullRollout,
  type ReleaseManifestRollout,
  type ReleaseManifestVersion,
  type ReleasePlatform,
  type ReleaseSigningKeySet,
} from './releases.js';
export {
  RekeyOperator,
  type RekeyOperatorConfig,
  type BillingLogListOptions,
  type BillingLogTrailOptions,
  type BillingLogPeriod,
  type OperatorPaymentsListOptions,
  type RoutingPreviewInput,
} from './operator/index.js';

/**
 * Outbound webhook event registry, the events Rekey can POST to your app
 * (verify them with `verifyWebhookSignature` below). `WEBHOOK_EVENTS` carries
 * `{ name, description }` pairs for introspection/autocomplete;
 * `KNOWN_WEBHOOK_EVENTS` is just the names. Mirrors the API's registry exactly.
 *
 * @example
 * ```ts
 * import { WEBHOOK_EVENTS, isKnownWebhookEvent, type WebhookEventEnvelope } from '@rekey.dev/node';
 *
 * for (const e of WEBHOOK_EVENTS) console.log(`${e.name}, ${e.description}`);
 *
 * const event = req.body as WebhookEventEnvelope; // after verifyWebhookSignature(...)
 * if (event.type === 'subscription.activated') unlockPlan(event.data);
 * ```
 *
 * The money events have typed payloads. `PaymentWebhookData` is `data` of
 * `payment.succeeded`, `payment.failed` and `payment.refunded`;
 * `SubscriptionWebhookData` is `data` of every `subscription.*` event.
 *
 * @example
 * ```ts
 * import { formatMoney, type PaymentWebhookData, type WebhookEventEnvelope } from '@rekey.dev/node';
 *
 * const event = req.body as WebhookEventEnvelope<PaymentWebhookData>;
 * if (event.type === 'payment.refunded' && event.data.refund) {
 *   const { payment, refund } = event.data;
 *   console.log(`Refunded ${formatMoney(refund.amount, refund.currency)}`);
 *   console.log(`${formatMoney(payment.refundedAmount, payment.currency)} refunded in all`);
 * }
 * if (event.type === 'payment.succeeded' && event.data.payment.verification === 'unverified') {
 *   // Recorded, not applied: nothing was granted for it. See the unapplied payments in the panel.
 * }
 * ```
 */
export { WEBHOOK_EVENTS, KNOWN_WEBHOOK_EVENTS, isKnownWebhookEvent } from '@rekey.dev/shared-types';
export type { WebhookEventType, WebhookEventEnvelope } from '@rekey.dev/shared-types';

/**
 * Would `cancelSubscription`'s default (`atPeriodEnd: true`) actually leave
 * this subscriber the rest of the period they paid for?
 *
 * Exported because a cancel confirmation has to say which outcome the customer
 * is about to get, and it has to say so BEFORE the call, there is no response
 * to read it off. It is the same function the API decides from, not a
 * description of it, so a UI built on it cannot promise a behaviour the server
 * does not have. See its docblock for the cases that still end immediately.
 *
 * @example
 * ```ts
 * const sub = await rekey.billing.getSubscription(token);
 * const message = sub && cancelEffect(sub) === 'period-end'
 *   ? `You keep access until ${sub.currentPeriodEnd}.`
 *   : 'Cancelling takes effect straight away.';
 * ```
 */
export { cancelEffect, isCancelScheduled } from '@rekey.dev/shared-types';
export type { CancellationTimingInput } from '@rekey.dev/shared-types';

/**
 * Money helpers from the currency registry, so nothing in your code divides
 * by 100 or keeps its own list of zero-decimal currencies.
 *
 * - `formatMoney(amount, currency)` writes an integer amount in minor units
 *   for a person.
 * - `minorUnitExponent(currency)` is how many decimals the currency has.
 * - `validatePriceAmount(currency, amount)` says whether a price may be
 *   stored, and why not.
 * - `sellableCurrencies()` lists every currency a price may be in.
 * - `priceFallbackMessage(fallback)` is the sentence to show a buyer whose
 *   checkout charges the default price.
 * - `refundBlockedMessage(reason)` is the sentence for a payment's
 *   `refundBlockedReason`: why it cannot be refunded through Rekey.
 *
 * @example
 * ```ts
 * import { formatMoney, minorUnitExponent, validatePriceAmount } from '@rekey.dev/node';
 *
 * formatMoney(149900, 'INR'); // '₹1,499.00'
 * formatMoney(5000, 'JPY'); // '¥5,000'
 * minorUnitExponent('JPY'); // 0
 * validatePriceAmount('HUF', 500050).ok; // false: HUF is sold in whole units
 * ```
 */
export {
  formatMoney,
  isSellableCurrency,
  minorUnitExponent,
  priceFallbackMessage,
  refundBlockedMessage,
  sellableCurrencies,
  validatePriceAmount,
  BILLING_MONEY_ERROR_CODES,
  REFUND_BLOCKED_REASONS,
  isBillingMoneyError,
} from '@rekey.dev/shared-types';
export type {
  BillingMoneyErrorCode,
  PriceAmountRule,
  PriceAmountValidation,
  PriceFallbackSides,
  // Prices
  PublicPlanPriceDto,
  PlanPriceDto,
  PlanPriceRegistrationDto,
  PlanCheckoutReadinessDto,
  PlanCheckoutBlockerDto,
  ResolvedPriceDto,
  PriceFallbackDto,
  PriceReason,
  SetPlanPriceRequest,
  CreatePlanRequest,
  UpdatePlanRequest,
  PlanPriceInput,
  // Coupons
  CouponAmountDto,
  CouponWithStatsDto,
  CreateCouponRequest,
  UpdateCouponRequest,
  PublicCouponDto,
  // Payments and refunds
  TenantPaymentDto,
  TenantPaymentDetailDto,
  FullRefundEnds,
  TenantPaymentsListQuery,
  PaymentStatusType,
  RefundBlockedReason,
  RefundDto,
  RefundResultDto,
  RefundedPaymentDto,
  CreateRefundRequest,
  PaymentWebhookData,
  SubscriptionWebhookData,
  // The billing log
  BillingLogEntry,
  BillingLogPage,
  BillingLogActors,
  BillingLogEndUser,
  BillingLogInclude,
  BillingLogOperator,
  BillingEventType,
  BillingEventTier,
  ReconciliationFinding,
  ReconciliationFindingKind,
  ReconciliationReport,
  PriceFallbackSummary,
  // Reporting
  ReportingCurrencyDto,
  BillingStatsDto,
  CurrencyMrrDto,
  CurrencyRevenueDto,
  CurrencyUnverifiedDto,
  MonthlyRevenuePoint,
  // Routing preview and provider currencies
  RoutingPreviewDto,
  RoutingPreviewRequest,
  RoutingPreviewItem,
  BillingOutboxStatus,
  RoutingPreviewCoupon,
  BillingProviderModuleDto,
  BillingProviderModulesDto,
  BillingCredentialDto,
  BillingCredentialStatusDto,
} from '@rekey.dev/shared-types';

/**
 * Top-level Rekey client. Auth and billing live as namespaces
 * (`rekey.applications`, `rekey.auth`, `rekey.billing`) so an agent
 * reading `rekey.` in an editor sees a discoverable surface.
 */
export class Rekey {
  private readonly apiUrl: string;
  private readonly secretKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly signal: AbortSignal | undefined;
  private readonly config: RekeyConfig;

  /** Operations on the calling Application itself. */
  public readonly applications: ApplicationsClient;
  /** Auth operations, sign-in, sign-up, sessions, passkeys, magic-link. */
  public readonly auth: AuthClient;
  /** Billing operations, plans, checkout, subscriptions, coupons. */
  public readonly billing: BillingClient;
  /** End-user organizations, create, invite, members, role changes. */
  public readonly organizations: OrganizationsClient;
  /** License key verification + activation. */
  public readonly licenses: LicensesClient;
  /** Devices, list and release the machines an end-user signs in from. */
  public readonly devices: DevicesClient;
  /** End-users, lookup by id or email, bulk import. */
  public readonly users: UsersClient;
  /** Usage metering, record events, aggregate windows. */
  public readonly usage: UsageClient;
  /** Prepaid credits, balance reads, idempotent drawdown, ledger. */
  public readonly credits: CreditsClient;
  /** MCP, validate Rekey-issued MCP tokens from your own MCP server. */
  public readonly mcp: McpClient;
  /** Custom email, send a template registered and published in the panel. */
  public readonly email: EmailClient;
  /** Lists, subscribe people to a waitlist or newsletter and read them out. */
  public readonly lists: ListsClient;
  /** Releases as an app reads them: the public manifest and changelog, and download links. */
  public readonly releases: ReleasesClient;
  /** Referrals, record a link visit, credit a buyer to a partner, and the partner dashboard. */
  public readonly referrals: ReferralsClient;

  constructor(config: RekeyConfig) {
    if (!config.apiUrl) {
      // Name the Cloud value outright. There is no default and there should
      // not be one, a wrong default would silently point a self-hosted
      // deployment's traffic at somebody else's API, but "requires apiUrl"
      // alone leaves a Rekey Cloud customer with no way to find out what to
      // put, because every example in the docs reads as a placeholder.
      throw new RekeyError({
        code: 'CONFIG_MISSING_API_URL',
        message: 'Rekey client requires `apiUrl`.',
        fix: 'Set REKEY_URL and pass `apiUrl: process.env.REKEY_URL`. On Rekey Cloud that value is `https://api.rekey.dev`. Self-hosted, it is your own deployment\'s public origin (locally, `http://localhost:3030`).',
      });
    }
    if (!config.secretKey || !config.secretKey.startsWith('rp_')) {
      throw new RekeyError({
        code: 'CONFIG_INVALID_SECRET_KEY',
        message: 'Rekey client requires a valid `secretKey` (starts with `rp_`).',
        fix: 'Get a key from the Rekey panel under Application → API Keys, then pass it as `secretKey`.',
      });
    }

    this.config = config;
    this.apiUrl = config.apiUrl.replace(/\/$/, '');
    this.secretKey = config.secretKey;
    this.fetchImpl = config.fetch ?? fetch;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.signal = config.signal;

    this.applications = new ApplicationsClient(this);
    this.auth = new AuthClient(this);
    this.billing = new BillingClient(this);
    this.organizations = new OrganizationsClient(this);
    this.licenses = new LicensesClient(this);
    this.devices = new DevicesClient(this);
    this.users = new UsersClient(this);
    this.usage = new UsageClient(this);
    this.credits = new CreditsClient(this);
    this.mcp = new McpClient(this);
    this.email = new EmailClient(this);
    this.lists = new ListsClient(this);
    this.releases = new ReleasesClient(this);
    this.referrals = new ReferralsClient(this);
  }

  /**
   * A clone of this client with different call options, the per-call knob for
   * every wrapped method.
   *
   * Each namespace method (`billing.getPlans()`, `auth.signIn()`, …) has a
   * fixed signature, so scoping one call is done by scoping the client rather
   * than by threading an options argument through sixty-odd methods:
   *
   * @example Give one call a tighter deadline
   * ```ts
   * const plans = await rekey.with({ timeoutMs: 2_000 }).billing.getPlans();
   * ```
   *
   * @example Tie every Rekey call to an inbound request's lifetime
   * ```ts
   * app.get('/me', async (req, res) => {
   *   const scoped = rekey.with({ signal: AbortSignal.any([req.signal]) });
   *   res.json(await scoped.auth.getCurrentUser(token));
   * });
   * ```
   *
   * Cheap, it rebuilds the namespace objects, holds no connections, and
   * shares the same `fetch`.
   */
  with(options: RekeyCallOptions): Rekey {
    const signal =
      options.signal && this.signal
        ? AbortSignal.any([this.signal, options.signal])
        : (options.signal ?? this.signal);
    const clientIp = options.clientIp ?? this.config.clientIp;
    const clientUserAgent = options.clientUserAgent ?? this.config.clientUserAgent;
    const visitorCountryHint = options.visitorCountryHint ?? this.config.visitorCountryHint;
    const website = options.website ?? this.config.website;
    return new Rekey({
      ...this.config,
      timeoutMs: options.timeoutMs ?? this.config.timeoutMs,
      ...(signal !== undefined && { signal }),
      ...(clientIp !== undefined && { clientIp }),
      ...(clientUserAgent !== undefined && { clientUserAgent }),
      ...(visitorCountryHint !== undefined && { visitorCountryHint }),
      ...(website !== undefined && { website }),
    });
  }

  /**
   * Call a Rekey endpoint this SDK does not wrap yet.
   *
   * This is a **supported** escape hatch, not an internal: when the API grows a
   * route before the SDK does, use this instead of hand-rolling `fetch`, you
   * keep the auth header, the `{ success, data }` unwrapping, the `RekeyError`
   * mapping (including transport failures) and the deadline. It takes an
   * options object precisely so a future knob does not need a new overload.
   *
   * Prefer a namespace method when one exists; those carry the endpoint's real
   * types, this returns whatever `T` you claim.
   *
   * @example
   * ```ts
   * const seats = await rekey.request<{ used: number }>('GET', '/api/v1/seats');
   *
   * await rekey.request('POST', '/api/v1/seats', {
   *   body: { count: 5 },
   *   timeoutMs: 30_000,
   * });
   * ```
   *
   * @throws {RekeyError} the server's error envelope, or `REQUEST_TIMEOUT` /
   * `REQUEST_ABORTED` / `NETWORK_ERROR` when the request never got an answer.
   */
  request<T>(method: string, path: string, options?: RekeyRequestOptions): Promise<T> {
    return this.send<T>(method, path, options?.body, options?.headers, options);
  }

  /**
   * @internal Positional workhorse behind {@link request}. Every wrapped method
   * calls this; it stays positional because it is not part of the published
   * surface (see `stripInternal` in tsconfig).
   */
  async send<T>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string> | undefined,
    options?: RekeyCallOptions,
  ): Promise<T> {
    return (await this.sendWithStatus<T>(method, path, body, extraHeaders, options)).data;
  }

  /**
   * @internal Same request as {@link send}, but keeps the HTTP status.
   *
   * Almost every endpoint encodes its whole answer in the body, which is why
   * `send` throws the status away. `POST /billing/subscribe` does not: it
   * returns the same Subscription under 201 (it just activated the free tier)
   * and under 200 (the caller already had it, nothing was written). Dropping
   * the status there would make "you are now on the free tier" and "you already
   * were" indistinguishable to the caller.
   */
  async sendWithStatus<T>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string> | undefined,
    options?: RekeyCallOptions,
  ): Promise<{ data: T; status: number }> {
    const res = await this.fetchWithDeadline(
      `${this.apiUrl}${path}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${this.secretKey}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...this.clientIpHeader(options),
          ...extraHeaders,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      method,
      path,
      options,
    );

    const json = (await this.readJson(res, method, path, options)) as
      | { success: true; data: T }
      | { success: false; error: RekeyErrorShape & { requestId?: string } };

    if (!res.ok || ('success' in json && json.success === false)) {
      const requestId = res.headers.get('x-request-id') ?? undefined;
      const err =
        'error' in json
          ? json.error
          : {
              code: 'UNKNOWN_ERROR',
              message: `Request failed with status ${res.status}.`,
              fix: 'Check the Rekey API logs for the matching request id.',
            };
      const resolvedRequestId =
        ('requestId' in err && err.requestId) || requestId;
      throw new RekeyError({
        ...err,
        statusCode: res.status,
        ...(resolvedRequestId !== undefined && { requestId: resolvedRequestId }),
      });
    }

    return { data: (json as { success: true; data: T }).data, status: res.status };
  }

  /**
   * @internal Raw request for the non-enveloped OAuth/MCP endpoints, returns
   * the parsed JSON as-is (those endpoints emit standard OAuth shapes, not the
   * `{ success, data }` envelope). Throws `RekeyError` on non-2xx, mapping
   * the OAuth `{ error, error_description }` body when present.
   */
  async requestRaw<T>(
    method: string,
    path: string,
    body?: unknown,
    auth = true,
    options?: RekeyCallOptions,
  ): Promise<T> {
    const res = await this.fetchWithDeadline(
      `${this.apiUrl}${path}`,
      {
        method,
        headers: {
          ...(auth ? { Authorization: `Bearer ${this.secretKey}` } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...this.clientIpHeader(options),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      method,
      path,
      options,
    );
    const json = (await this.readJson(res, method, path, options)) as Record<string, unknown>;
    if (!res.ok) {
      const code = typeof json.error === 'string' ? json.error : `HTTP_${res.status}`;
      const message =
        typeof json.error_description === 'string'
          ? json.error_description
          : `Request failed with status ${res.status}.`;
      throw new RekeyError({ code, message, statusCode: res.status });
    }
    return json as T;
  }

  /** @internal The caller headers for one call: visitor address, User-Agent, country hint and website, each when known. */
  private clientIpHeader(options?: RekeyCallOptions): Record<string, string> {
    const ip = normalizeClientIp(options?.clientIp ?? this.config.clientIp);
    const ua = (options?.clientUserAgent ?? this.config.clientUserAgent)?.trim().slice(0, 512);
    const country = normalizeCountryHint(
      options?.visitorCountryHint ?? this.config.visitorCountryHint,
    );
    const website = (options?.website ?? this.config.website)?.trim();
    return {
      ...(ip ? { [CLIENT_IP_HEADER]: ip } : {}),
      ...(ua ? { [CLIENT_USER_AGENT_HEADER]: ua } : {}),
      ...(country ? { [VISITOR_COUNTRY_HINT_HEADER]: country } : {}),
      ...(website ? { [WEBSITE_HEADER]: website } : {}),
    };
  }

  /**
   * @internal The one place `fetch` is called. Applies the deadline, composes
   * the caller's signals, and turns anything the transport throws into a
   * `RekeyError`, without this, `ECONNREFUSED` escaped as a bare `TypeError`
   * and slipped straight through the documented
   * `catch (e) { if (e instanceof RekeyError) … }` pattern.
   */
  private async fetchWithDeadline(
    url: string,
    init: RequestInit,
    method: string,
    path: string,
    options?: RekeyCallOptions,
  ): Promise<Response> {
    const deadline = createDeadline(
      options?.timeoutMs ?? this.timeoutMs,
      this.signal,
      options?.signal,
    );
    try {
      return await this.fetchImpl(url, {
        ...init,
        ...(deadline.signal ? { signal: deadline.signal } : {}),
      });
    } catch (cause) {
      throw transportError(cause, deadline, method, path);
    }
  }

  /**
   * @internal Read the JSON body under the same deadline. A body that never
   * finishes streaming is just as hanging as headers that never arrive, and a
   * non-JSON body still degrades to `{}` the way it always did.
   */
  private async readJson(
    res: Response,
    method: string,
    path: string,
    options?: RekeyCallOptions,
  ): Promise<unknown> {
    try {
      return await res.json();
    } catch (cause) {
      if (isAbortError(cause)) {
        throw transportError(
          cause,
          createDeadline(options?.timeoutMs ?? this.timeoutMs, this.signal, options?.signal),
          method,
          path,
        );
      }
      return {};
    }
  }
}

/**
 * The composed abort signal for one request, plus the pieces needed to say
 * *why* it aborted. `AbortSignal.any` collapses them into one signal but
 * forgets which one fired, and "the request timed out" versus "you cancelled
 * it" versus "the host is unreachable" are three different bugs.
 */
interface Deadline {
  signal: AbortSignal | undefined;
  timeoutMs: number;
  /** The deadline's own signal, set only when a finite timeout applies. */
  timer: AbortSignal | undefined;
  /** Caller-supplied signals (client-wide and per-call). */
  callerSignals: AbortSignal[];
}

function createDeadline(
  timeoutMs: number,
  clientSignal: AbortSignal | undefined,
  callSignal: AbortSignal | undefined,
): Deadline {
  const callerSignals = [clientSignal, callSignal].filter((s): s is AbortSignal => s !== undefined);
  const timer = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  const all = timer ? [timer, ...callerSignals] : callerSignals;
  const signal = all.length === 0 ? undefined : all.length === 1 ? all[0] : AbortSignal.any(all);
  return { signal, timeoutMs, timer, callerSignals };
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')
  );
}

/**
 * Map whatever `fetch` rejected with onto a `RekeyError`. Three codes, because
 * three different things go wrong and they want different responses:
 * `REQUEST_ABORTED` (you asked), `REQUEST_TIMEOUT` (retry / raise the limit),
 * `NETWORK_ERROR` (check the URL, DNS, TLS).
 */
function transportError(
  cause: unknown,
  deadline: Deadline,
  method: string,
  path: string,
): RekeyError {
  const where = `${method} ${path}`;

  if (deadline.callerSignals.some((s) => s.aborted)) {
    return new RekeyError({
      code: 'REQUEST_ABORTED',
      message: `${where} was aborted by the caller's AbortSignal.`,
      fix: 'This is your own cancellation, swallow it, or check the signal you passed to `signal` / `Rekey.with({ signal })`.',
      cause,
    });
  }

  if (deadline.timer?.aborted || (isAbortError(cause) && deadline.timer !== undefined)) {
    return new RekeyError({
      code: 'REQUEST_TIMEOUT',
      message: `${where} exceeded the ${deadline.timeoutMs}ms request deadline.`,
      fix: 'Retry, or raise `timeoutMs` on the client / this call if the endpoint is legitimately slow. If it never responds, check `apiUrl` points at a reachable Rekey deployment.',
      cause,
    });
  }

  return new RekeyError({
    code: 'NETWORK_ERROR',
    message: `${where} failed before the server answered: ${
      cause instanceof Error ? cause.message : String(cause)
    }`,
    fix: 'Check `apiUrl`, DNS, and that the Rekey deployment is reachable from this host. The underlying error is on `error.cause`.',
    cause,
  });
}

/**
 * MCP helpers for customers running their OWN MCP server behind Rekey auth.
 * The hosted MCP server (account tools) is consumed by MCP clients directly,
 * this client is for the "bring your own MCP server" path: validate incoming
 * Rekey-issued tokens, and read the OAuth metadata.
 */
class McpClient {
  private slugCache: string | null = null;
  constructor(private readonly client: Rekey) {}

  private async slug(): Promise<string> {
    if (this.slugCache) return this.slugCache;
    const app = await this.client.send<ApplicationDto>('GET', '/api/v1/me/');
    this.slugCache = app.slug;
    return app.slug;
  }

  /**
   * Validate an MCP access token (RFC 7662 introspection). Call this from your
   * own MCP server to authorize an incoming request. Authenticated with this
   * client's secret key.
   *
   * @example
   * ```ts
   * const result = await rekey.mcp.introspect(bearerToken);
   * if (!result.active) throw new Error('unauthorized');
   * const endUserId = result.sub;
   * ```
   */
  introspect(token: string): Promise<OAuthIntrospectionResponse> {
    return this.slug().then((slug) =>
      this.client.requestRaw<OAuthIntrospectionResponse>(
        'POST',
        `/api/v1/mcp/${slug}/oauth/introspect`,
        { token },
      ),
    );
  }

  /** Fetch this application's OAuth authorization-server metadata (RFC 8414). */
  metadata(): Promise<OAuthAuthServerMetadata> {
    return this.slug().then((slug) =>
      this.client.requestRaw<OAuthAuthServerMetadata>(
        'GET',
        `/api/v1/mcp/${slug}/.well-known/oauth-authorization-server`,
        undefined,
        false,
      ),
    );
  }
}

class ApplicationsClient {
  constructor(private readonly client: Rekey) {}

  /**
   * Verify credentials and fetch the calling Application. Use this as your
   * SDK smoke test, if it returns, your secret key is good and you're
   * pointed at the right Rekey deployment.
   *
   * @example
   * ```ts
   * const me = await rekey.applications.me();
   * console.log(`Connected to "${me.name}" (${me.slug})`);
   * ```
   *
   * @throws {RekeyError} with `code: "API_KEY_INVALID"` if the key is wrong/revoked/expired.
   */
  me(): Promise<ApplicationDto> {
    return this.client.send('GET', '/api/v1/me/');
  }
}

function oauthStartFields(options?: OAuthStartOptions): OAuthStartOptions {
  return {
    ...(options?.redirectUri !== undefined && { redirectUri: options.redirectUri }),
    ...(options?.codeChallenge !== undefined && { codeChallenge: options.codeChallenge }),
  };
}

function oauthCompleteFields(options?: OAuthCompleteOptions): OAuthCompleteOptions {
  return {
    ...(options?.redirectUri !== undefined && { redirectUri: options.redirectUri }),
    ...(options?.codeVerifier !== undefined && { codeVerifier: options.codeVerifier }),
  };
}

class AuthClient {
  constructor(private readonly client: Rekey) {}

  /**
   * Create a new end-user in the calling Application via email + password.
   * Returns the user plus an `accessToken` for subsequent per-user calls
   * (e.g. `getCurrentUser(accessToken)`) and a `refreshToken` to renew it.
   *
   * Unless the Application turns `authConfig.sendVerificationEmailOnSignUp`
   * off, Rekey also emails the verification link, best-effort, so it never
   * fails the sign-up, and `sendVerificationEmail` re-sends on demand.
   *
   * @example
   * ```ts
   * const { endUser, accessToken, refreshToken } = await rekey.auth.signUp({
   *   email: 'alice@example.com',
   *   password: 'correct-horse-battery-staple',
   * });
   * // store both in your session, the access token expires in 15 minutes
   * ```
   *
   * The result's `isNewUser` is always true here; `signIn`, `completeOAuth` and
   * `verifyMagicLink` set it only when that call created the account, so one
   * check routes new users to onboarding whichever way they arrived.
   *
   * An account stays unverified until its owner confirms the address. Until
   * then it cannot register a passkey, enrol MFA or link a provider, and the
   * first magic-link sign-in, social sign-in or password reset for that
   * address removes the password set here: whoever proves the mailbox owns
   * the account. If your server has already verified the address, pass
   * `emailVerified: true` (secret key only) and none of that applies.
   *
   * @throws {RekeyError} `EMAIL_ALREADY_EXISTS` (409) if the email is taken in this Application.
   *   A secret key always gets this. A publishable key gets it only while the
   *   Application signs new accounts straight in; with
   *   `authConfig.requireEmailVerification` on, a taken address answers
   *   `EMAIL_NOT_VERIFIED` exactly like a new one, so show "check your inbox".
   * @throws {RekeyError} `EMAIL_NOT_VERIFIED` (403) when the Application sets
   *   `authConfig.requireEmailVerification`. The account exists (or already
   *   did) and an email is on its way; no session is issued.
   * @throws {RekeyError} `EMAIL_VERIFIED_REQUIRES_SECRET_KEY` (403) if a
   *   publishable key sends `emailVerified: true`.
   * @throws {RekeyError} `PASSWORD_TOO_SHORT` (400) if shorter than the Application's `passwordMinLength`.
   * @throws {RekeyError} `AUTH_METHOD_DISABLED` (400) if the Application doesn't have `"password"` enabled.
   */
  signUp(input: SignUpRequest): Promise<AuthResultDto> {
    return this.client.send('POST', '/api/v1/auth/sign-up', input);
  }

  /**
   * Authenticate an existing end-user with email + password.
   *
   * Returns a discriminated union over `mfaRequired`:
   *   - `mfaRequired === false` → full `AuthResultDto` with access+refresh.
   *   - `mfaRequired === true`  → `mfaChallengeToken` (5-minute lifetime).
   *     Prompt the user for their TOTP / backup code and call
   *     `mfaVerify({ mfaChallengeToken, code })` to receive a real session.
   *
   * **Branch on `result.mfaRequired` before reading `accessToken`**, the
   * MFA-required branch has no session tokens.
   *
   * @throws {RekeyError} `INVALID_CREDENTIALS` (401), single code on purpose.
   *   Don't try to distinguish wrong-email from wrong-password from the SDK side either.
   * @throws {RekeyError} `EMAIL_NOT_VERIFIED` (403) when the Application sets
   *   `authConfig.requireEmailVerification` and the user hasn't confirmed their
   *   address. The password was correct, prompt for the emailed link (or call
   *   `sendVerificationEmail`), not for the password again.
   */
  signIn(input: SignInRequest): Promise<SignInOutcomeDto> {
    return this.client.send('POST', '/api/v1/auth/sign-in', input);
  }

  /**
   * Exchange an MFA challenge token + TOTP/backup code for a real session.
   * Use after `signIn` (or OAuth callback) returns `mfaRequired: true`.
   *
   * @throws {RekeyError} `MFA_CHALLENGE_INVALID` (401) if the token is
   *   forged, expired, or signed with a different secret.
   * @throws {RekeyError} `MFA_CHALLENGE_WRONG_APPLICATION` (401) if the
   *   token was issued under a different Application.
   * @throws {RekeyError} `MFA_CODE_INVALID` (401) if the code doesn't
   *   verify against the user's TOTP secret or remaining backup codes.
   * @throws {RekeyError} `MFA_CODE_REUSED` (401) if the TOTP code was
   *   already accepted. Ask the user for the next code.
   * @throws {RekeyError} `MFA_CHALLENGE_USED` (401) if the token already
   *   completed a sign-in. Each token works once; call `signIn` again.
   */
  mfaVerify(input: MfaVerifyRequest): Promise<AuthResultDto> {
    return this.client.send('POST', '/api/v1/auth/mfa-verify', input);
  }

  /**
   * Request a magic-link sign-in email. Enumeration-safe: same response
   * shape whether the email exists or not. When the Application has
   * email transport configured, the link is sent and `magicLinkToken`
   * is null; otherwise the raw token is returned for you to forward.
   *
   * @throws {RekeyError} `AUTH_EMAIL_RECIPIENT_CAPPED` (429, secret key only)
   *   when this address has been sent its hourly or daily share of sign-in
   *   email. Wait `retryAfterSeconds`. A publishable key gets the usual body.
   */
  requestMagicLink(input: {
    email: string;
    signInUrl?: string;
  }): Promise<{
    delivered: boolean;
    emailSent: boolean;
    magicLinkToken: string | null;
  }> {
    return this.client.send('POST', '/api/v1/auth/magic-link/request', input);
  }

  /**
   * Consume a magic-link token. Returns `SignInOutcome`, branch on
   * `mfaRequired` before reading `accessToken`. For MFA-enrolled users
   * the response carries `mfaChallengeToken` and you must complete via
   * `mfaVerify(...)`. `isNewUser` is true when this link created the account.
   */
  verifyMagicLink(input: {
    token: string;
    /** Bind the session to a device, see docs/devices.md. */
    device?: { fingerprint: string; label?: string };
  }): Promise<SignInOutcomeDto> {
    return this.client.send('POST', '/api/v1/auth/magic-link/verify', input);
  }

  /**
   * Email a six-digit sign-in code, for someone who reads their mail on
   * another device than the one they sign in on. Follows the `magic_link`
   * method and the sign-up policy, like `requestMagicLink`. The code is never
   * returned. A secret key learns from `emailSent` whether an email went out:
   * do not show that to the person, it tells whether the address has an account.
   *
   * @example
   * await rekey.auth.startEmailCode({ email });
   * const outcome = await rekey.auth.verifyEmailCode({ email, code });
   *
   * @throws {RekeyError} `AUTH_EMAIL_RECIPIENT_CAPPED` (429, secret key only)
   *   when this address has been sent its hourly or daily share of sign-in email.
   */
  startEmailCode(input: { email: string }): Promise<{ emailSent: boolean; expiresInSeconds: number }> {
    return this.client.send('POST', '/api/v1/auth/email-code/start', input);
  }

  /**
   * Exchange an emailed code for a session. Returns `SignInOutcome`, branch on
   * `mfaRequired` before reading `accessToken`. `isNewUser` is true when this
   * created the account.
   *
   * @throws {RekeyError} `SIGN_IN_CODE_INVALID` (401) when the code is wrong,
   *   used, replaced by a newer one or older than 10 minutes. Five wrong tries
   *   end a code.
   */
  verifyEmailCode(input: {
    email: string;
    code: string;
    /** Bind the session to a device, see docs/devices.md. */
    device?: { fingerprint: string; label?: string };
  }): Promise<SignInOutcomeDto> {
    return this.client.send('POST', '/api/v1/auth/email-code/verify', input);
  }

  /**
   * Begin a passkey authentication ceremony. Returns the WebAuthn options
   * to forward to the browser (`navigator.credentials.get(...)`) along
   * with `expectedChallenge`, bind the challenge to your session and
   * pass both back via `verifyPasskeyAuthentication(...)`.
   */
  startPasskeyAuthentication(input?: { email?: string }): Promise<{
    options: unknown;
    expectedChallenge: string;
  }> {
    return this.client.send('POST', '/api/v1/auth/passkey/authenticate/start', input ?? {});
  }

  /**
   * Complete a passkey authentication. Returns the same `SignInOutcome`
   * shape as `signIn`, but passkeys are themselves a strong factor, so
   * `mfaRequired` will always be `false` in practice.
   */
  verifyPasskeyAuthentication(input: {
    response: unknown;
    expectedChallenge: string;
    /** Bind the session to a device, see docs/devices.md. */
    device?: { fingerprint: string; label?: string };
  }): Promise<SignInOutcomeDto> {
    return this.client.send('POST', '/api/v1/auth/passkey/authenticate/complete', input);
  }

  /**
   * Begin a passkey registration ceremony for an authenticated user.
   * Forward `options` to `navigator.credentials.create(...)`; store
   * `expectedChallenge` in session; POST both back via
   * `verifyPasskeyRegistration(...)`.
   *
   * @throws {RekeyError} `EMAIL_NOT_VERIFIED` (403) until the user has
   *   confirmed their email address. Do not offer passkey enrolment straight
   *   after sign-up: verify the address first.
   */
  startPasskeyRegistration(accessToken: string): Promise<{
    options: unknown;
    expectedChallenge: string;
  }> {
    return this.client.send('POST', '/api/v1/auth/passkey/register/start', undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  verifyPasskeyRegistration(
    accessToken: string,
    input: {
      response: unknown;
      expectedChallenge: string;
      deviceName?: string;
    },
  ): Promise<{ credentialId: string; deviceName: string | null }> {
    return this.client.send('POST', '/api/v1/auth/passkey/register/complete', input, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * List the user's registered passkeys, newest first.
   *
   * Returns `{items, page}`, `page.total` is the number of passkeys the user
   * has, independent of the window served.
   */
  listPasskeys(
    accessToken: string,
    page?: ListPage,
  ): Promise<
    Paged<{
      id: string;
      credentialId: string;
      deviceName: string | null;
      lastUsedAt: string | null;
      createdAt: string;
    }>
  > {
    return this.client.send('GET', `/api/v1/auth/passkeys${listQuery(page)}`, undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /** Remove a passkey. Returns `{deleted: false}` if the row doesn't belong to this user. */
  deletePasskey(accessToken: string, credentialRowId: string): Promise<{ deleted: boolean }> {
    return this.client.send(
      'DELETE',
      `/api/v1/auth/passkeys/${encodeURIComponent(credentialRowId)}`,
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  // End-user organization / team methods live on `rekey.organizations.*`
  // (OrganizationsClient), the canonical, fuller surface. The earlier
  // duplicates here (createOrganization / listMyOrganizations /
  // inviteToOrganization / acceptOrganizationInvitation) were removed to
  // avoid two divergent copies of the same endpoints.

  /**
   * Resolve the end-user behind a presented access token.
   *
   * Pass `include` to get more of what a backend needs to authorise the
   * request in the same round trip: `entitlements` (as `billing.getEntitlements`
   * returns them), `device` (the device the session is bound to, or null),
   * `subscription` (as `billing.getSubscription` returns it), `organization`
   * (the active organization with the caller's role) and `licenses` (as
   * `{ items, truncated }`, the first 100 of `licenses.listMine`). With a literal list
   * (inline or `as const`) the return type gains exactly those properties;
   * with a list typed `MeInclude[]` they are optional, since the compiler
   * cannot know which it holds.
   *
   * @example
   * ```ts
   * const me = await rekey.auth.getCurrentUser(accessToken, { include: ['entitlements', 'device'] });
   * if (!me.entitlements.features.reports) throw new Forbidden();
   * me.device?.status; // 'ACTIVE' when bound; a released or blocked device is a 401 instead
   * ```
   *
   * @throws {RekeyError} `USER_TOKEN_INVALID` (401) if expired/forged/wrong-secret, or
   *   if the session's device was released or blocked.
   * @throws {RekeyError} `USER_TOKEN_WRONG_APPLICATION` (401) if the token was issued
   *   by a different Application than the calling secret key represents.
   * @throws {RekeyError} `VALIDATION_ERROR` (400) for an unknown `include` value.
   * @throws {RekeyError} `BILLING_DISABLED` (403) or `API_KEY_SCOPE_INSUFFICIENT` (403)
   *   when `entitlements`, `subscription` or `licenses` is asked for and billing is off,
   *   or the key lacks `billing:read`.
   */
  getCurrentUser<const L extends readonly MeInclude[] = []>(
    accessToken: string,
    options: { include?: L } = {},
  ): Promise<CurrentUserDto & MeIncludedFor<L>> {
    return this.client.send('GET', `/api/v1/users/me/${meIncludeQuery(options.include)}`, undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * Update the end-user behind a presented access token, their OWN record,
   * and only ever their own: the token identifies the subject, so there is no
   * user id to pass and no way to aim this at anyone else.
   *
   * `metadata` is **shallow-merged** over what is stored, not replaced. A key
   * you leave out survives; a key you send replaces that top-level key
   * wholesale (nested objects are not deep-merged); a key sent as `null` is
   * deleted; `metadata: null` clears the whole object. So the read-edit-write
   * cycle below cannot clobber a key some other device wrote in between.
   *
   * Only `metadata` is writable here. Email, role and password are not
   * self-service and are refused rather than ignored.
   *
   * @example
   * ```ts
   * const user = await rekey.auth.updateCurrentUser(accessToken, {
   *   metadata: { displayName: 'Alice', theme: 'dark', oldFlag: null },
   * });
   * // oldFlag is gone; every other stored key is untouched
   * ```
   *
   * @throws {RekeyError} `END_USER_UPDATE_INVALID` (400) if the body names a field
   *   other than `metadata`.
   * @throws {RekeyError} `METADATA_TOO_LARGE` (400) if the merged metadata exceeds 16KB.
   * @throws {RekeyError} `USER_TOKEN_INVALID` (401) if expired/forged/wrong-secret.
   */
  updateCurrentUser(
    accessToken: string,
    input: { metadata?: Record<string, unknown> | null },
  ): Promise<CurrentUserDto> {
    return this.client.send('PATCH', '/api/v1/users/me/', input, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * Erase the signed-in user's own account, as an operator erasure does. It
   * cannot be undone. With a secret key no confirmation is needed; your server
   * is the gate. Throws ACCOUNT_HAS_ACTIVE_SUBSCRIPTION (409) while a
   * subscription still bills through a provider: cancel it first, and
   * ACCOUNT_SELF_DELETION_DISABLED (403) when the Application sets
   * `authConfig.accountDeletion` to `off`.
   *
   * @example
   * ```ts
   * await rekey.auth.deleteCurrentUser(accessToken);
   * ```
   */
  deleteCurrentUser(accessToken: string): Promise<{ erased: true; erasedAt: string }> {
    return this.client.send('DELETE', '/api/v1/users/me/', undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * Exchange a refresh token for a fresh {access, refresh} pair. The presented
   * refresh is revoked atomically, call this **once** and store the new
   * `refreshToken` from the response immediately.
   *
   * @throws {RekeyError} `REFRESH_TOKEN_REUSED` (401) if you replay an already-used token.
   *   This is a strong signal the original was leaked; treat as compromise.
   * @throws {RekeyError} `REFRESH_TOKEN_EXPIRED` (401) after the 30-day refresh window.
   */
  refresh(
    refreshToken: string,
    options: { device?: DeviceBindingRequest } = {},
  ): Promise<AuthResultDto> {
    // /auth/refresh returns the same shape as /auth/mfa-verify, always a
    // full session (refresh requires a prior MFA-verified session by
    // definition). `device` identifies the machine presenting the token: a
    // chain bound at sign-in refuses a different fingerprint, and an unbound
    // one becomes bound (docs/devices.md).
    return this.client.send('POST', '/api/v1/auth/refresh', {
      refreshToken,
      ...(options.device && { device: options.device }),
    });
  }

  /**
   * Revoke a refresh token. Idempotent, no-op for unknown tokens. The
   * access token paired with this refresh remains valid until its short
   * (15 min) expiry; for true "log out everywhere" semantics, also clear
   * the access token from your client.
   */
  signOut(refreshToken: string): Promise<{ signedOut: true }> {
    return this.client.send('POST', '/api/v1/auth/sign-out', { refreshToken });
  }

  /**
   * Request a password reset for an email. Always succeeds, never tells you
   * whether the email exists.
   *
   * **Branch on the result.** When the Application has an email transport
   * (BYO Resend/SMTP, or a deployment-wide `RESEND_DEFAULT_API_KEY`) Rekey sends
   * the mail itself and `resetToken` is null. With no transport it falls back to
   * the original contract and hands the raw token to you, a secret-key caller
   * only, so you can deliver it with your own provider.
   *
   * @example
   * ```ts
   * const { emailSent, resetToken } = await rekey.auth.requestPasswordReset({ email });
   * // Rekey sent it; nothing to do. Otherwise deliver the token yourself:
   * if (!emailSent && resetToken) {
   *   await sendgrid.send({ to: email, subject: 'Reset', text: `link: ${url(resetToken)}` });
   * }
   * ```
   *
   * @throws {RekeyError} `AUTH_EMAIL_RECIPIENT_CAPPED` (429, secret key only)
   *   when this address has been sent its hourly or daily share of sign-in
   *   email. Wait `retryAfterSeconds`. A publishable key gets the usual body.
   */
  requestPasswordReset(input: ForgotPasswordRequest): Promise<ForgotPasswordResultDto> {
    return this.client.send('POST', '/api/v1/auth/forgot-password', input);
  }

  /**
   * Consume a reset token + set a new password. Single-use. On success,
   * every refresh token for the user is revoked.
   *
   * @throws {RekeyError} `PASSWORD_RESET_TOKEN_INVALID` / `_USED` / `_EXPIRED` / `_WRONG_APPLICATION`
   * @throws {RekeyError} `PASSWORD_TOO_SHORT` if below the Application's `passwordMinLength`
   */
  resetPassword(input: ResetPasswordRequest): Promise<{ ok: true }> {
    return this.client.send('POST', '/api/v1/auth/reset-password', input);
  }

  /**
   * Authenticated password change. Pass the user's *current* access token.
   * On success, every refresh token for the user is revoked, other devices
   * are signed out.
   */
  changePassword(accessToken: string, input: ChangePasswordRequest): Promise<{ ok: true }> {
    return this.client.send('POST', '/api/v1/auth/change-password', input, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * Email the user a six-digit code to their verified address, proving they
   * can read it before `setPassword(...)` (`purpose: 'set_password'`) or
   * a browser's `DELETE /api/v1/users/me` (`'delete_account'`) or
   * `POST /api/v1/users/me/email` (`'change_email'`), both only for an account
   * with no password and no two-factor. The code is never in the response.
   *
   * @example
   *   await rekey.auth.requestEmailCode(accessToken, { purpose: 'set_password' });
   */
  requestEmailCode(accessToken: string, input: EmailCodeRequest): Promise<{ sent: true; expiresAt: string }> {
    return this.client.send('POST', '/api/v1/auth/email-code', input, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * Set a first password on an account that has none (it joined by emailed
   * link or a social provider), with the code from `requestEmailCode`. Every
   * session ends afterwards, this one included.
   *
   * @example
   *   await rekey.auth.setPassword(accessToken, { newPassword, emailCode: '048213' });
   */
  setPassword(accessToken: string, input: SetPasswordRequest): Promise<{ ok: true }> {
    return this.client.send('POST', '/api/v1/auth/set-password', input, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * Ask to change the user's email address. Mails a link to `newEmail` and a
   * notice to the current address; the answer is the same whether or not
   * `newEmail` already has an account. Nothing changes until
   * `confirmEmailChange(...)`. With a secret key no proof is needed; a
   * publishable-key caller must add `password`, `code` or `emailCode`.
   *
   * @example
   *   await rekey.auth.requestEmailChange(accessToken, {
   *     newEmail: 'new@example.com',
   *     confirmUrl: 'https://app.example.com/email-change?token={token}',
   *   });
   */
  requestEmailChange(accessToken: string, input: EmailChangeRequest): Promise<{ sent: true }> {
    return this.client.send('POST', '/api/v1/users/me/email', input, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * Spend an email change link. Pass the account's `accessToken`, or
   * `password` where the user is not signed in. Every session ends afterwards.
   *
   * @example
   *   await rekey.auth.confirmEmailChange({ token, password }, null);
   */
  confirmEmailChange(input: EmailChangeConfirmRequest, accessToken: string | null): Promise<{ ok: true; email: string }> {
    return this.client.send(
      'POST',
      '/api/v1/auth/email-change/confirm',
      input,
      accessToken ? { 'X-Rekey-User-Token': accessToken } : undefined,
    );
  }

  /**
   * Revoke every refresh token for the calling user. "Sign out of all
   * devices." The caller's access token remains valid until 15-min expiry,
   * clear it client-side for full logout.
   */
  signOutEverywhere(accessToken: string): Promise<{ revokedCount: number }> {
    return this.client.send(
      'POST',
      '/api/v1/auth/sign-out-everywhere',
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Send (or re-send) an email-verification link to the current user.
   * If email transport is configured on the Application, Rekey sends
   * the email and `verificationToken` is null. Otherwise the raw token
   * is returned for the caller to forward via their own provider.
   *
   * Pass `verifyUrl` containing `{token}` to template the link target
   * (e.g. `https://app.example.com/verify?t={token}`).
   *
   * @throws {RekeyError} `AUTH_EMAIL_RECIPIENT_CAPPED` (429) when this address
   *   has been sent its hourly or daily share of sign-in email.
   */
  sendVerificationEmail(
    accessToken: string,
    input?: { verifyUrl?: string },
  ): Promise<{ emailSent: boolean; verificationToken: string | null }> {
    return this.client.send('POST', '/api/v1/auth/send-verification', input ?? {}, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * Re-send a verification link to an address, with **no session**, the
   * sessionless sibling of `sendVerificationEmail`.
   *
   * This is the route for a user locked out by
   * `authConfig.requireEmailVerification`: that setting refuses the very
   * session `sendVerificationEmail` needs, so a user whose first mail never
   * arrived cannot ask for another. Takes the address instead of a token.
   *
   * **Branch on the result**, exactly as with `requestPasswordReset`, the
   * contract is the same one. It never throws for an unknown address and never
   * discloses whether the address exists, is already verified, or was mailed:
   * a publishable-key caller gets one constant body whatever happened. A
   * secret-key caller, this SDK, gets the real outcome, and the raw
   * `verificationToken` when the Application has no email transport configured,
   * so you can deliver it with your own provider.
   *
   * Pass `verifyUrl` containing `{token}` to template the link target. Unlike
   * `sendVerificationEmail`, nothing is sent and no token is minted when no
   * link can be built at all, pass `verifyUrl`, or set the Application URL
   * (Panel → your product → Settings → Sign-in methods). Mailing a locked-out user a verification
   * message with no button in it helps nobody.
   *
   * @example
   * ```ts
   * const { emailSent, verificationToken } = await rekey.auth.resendVerificationEmail({ email });
   * // Rekey sent it; nothing to do. Otherwise deliver the token yourself:
   * if (!emailSent && verificationToken) {
   *   await mailer.send({ to: email, text: `Verify: ${url(verificationToken)}` });
   * }
   * // Always render the same neutral "if that address needs verifying, we sent a link".
   * ```
   *
   * @throws {RekeyError} `AUTH_EMAIL_RECIPIENT_CAPPED` (429, secret key only)
   *   when this address has been sent its hourly or daily share of sign-in
   *   email. Wait `retryAfterSeconds`. A publishable key gets the usual body.
   */
  resendVerificationEmail(input: {
    email: string;
    verifyUrl?: string;
  }): Promise<{ emailSent: boolean; verificationToken: string | null }> {
    return this.client.send('POST', '/api/v1/auth/resend-verification', input);
  }

  /**
   * Consume an email-verification token. Single-use, 24-hour lifetime.
   * Marks `emailVerified: true` on the user record. Cross-Application
   * tokens are refused with `EMAIL_VERIFICATION_TOKEN_WRONG_APPLICATION`.
   */
  verifyEmail(input: { token: string }): Promise<{ ok: true; endUser: EndUserDto }> {
    return this.client.send('POST', '/api/v1/auth/verify-email', input);
  }

  // ---------- Active sessions ----------

  /**
   * List the current user's active sessions (live refresh tokens), newest
   * first. Each carries the User-Agent + IP captured at issue time and an
   * `id` you can pass to `revokeSession(...)`. `current` marks the session
   * `accessToken` belongs to.
   *
   * @example
   *   const { items } = await rekey.auth.listSessions(accessToken);
   *   const others = items.filter((s) => !s.current);
   */
  listSessions(
    accessToken: string,
    page?: ListPage,
  ): Promise<
    Paged<{
      id: string;
      createdAt: string;
      expiresAt: string;
      userAgent: string | null;
      ip: string | null;
      deviceId: string | null;
      current: boolean;
    }>
  > {
    return this.client.send('GET', `/api/v1/auth/sessions${listQuery(page)}`, undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /** Revoke one session by id. Idempotent, `{ revoked: false }` if it isn't this user's. */
  revokeSession(accessToken: string, sessionId: string): Promise<{ revoked: boolean }> {
    return this.client.send(
      'DELETE',
      `/api/v1/auth/sessions/${encodeURIComponent(sessionId)}`,
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  // ---------- MFA enrollment / management ----------
  //
  // The login-step verification is `mfaVerify(...)` above. These manage the
  // user's own TOTP enrollment + step-up challenges. Gated by the
  // Application's `authConfig.mfa` policy, calls return `MFA_NOT_ENABLED`
  // (403) when the policy is "off".

  /** MFA enrollment status for the current user, plus the Application's policy. */
  mfaStatus(accessToken: string): Promise<{
    enabled: boolean;
    remainingBackupCodes: number | null;
    policy: 'off' | 'optional' | 'required';
  }> {
    return this.client.send('GET', '/api/v1/auth/mfa/status', undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * Begin TOTP enrollment: mints a secret (as an `otpauthUrl` for the QR) and
   * 10 single-show backup codes. **Not enrolled until `confirmMfaSetup(...)`.**
   * Only SHA-256 hashes of the backup codes are stored, show them once.
   *
   * @throws {RekeyError} `EMAIL_NOT_VERIFIED` (403) until the user has
   *   confirmed their email address. Verify first, then offer enrolment.
   */
  mfaSetup(accessToken: string): Promise<{
    otpauthUrl: string;
    backupCodes: string[];
    warning: string;
  }> {
    return this.client.send('POST', '/api/v1/auth/mfa/setup', undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /** Confirm enrollment by submitting the current 6-digit TOTP code. */
  confirmMfaSetup(accessToken: string, code: string): Promise<{ ok: true }> {
    return this.client.send('POST', '/api/v1/auth/mfa/setup-confirm', { code }, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * Verify a TOTP or backup code as a step-up check (does NOT issue a session).
   * Backup codes are single-use, consumed on success. Returns `{ ok }`.
   */
  mfaChallenge(accessToken: string, code: string): Promise<{ ok: boolean }> {
    return this.client.send('POST', '/api/v1/auth/mfa/challenge', { code }, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * Replace the user's backup codes with 10 new ones; every earlier backup
   * code stops working. Needs the authenticator's current 6-digit `code`: a
   * backup code is refused (MFA_CODE_INVALID). Show the codes once.
   *
   * @example
   *   const { backupCodes } = await rekey.auth.replaceBackupCodes(accessToken, '123456');
   */
  replaceBackupCodes(accessToken: string, code: string): Promise<{ backupCodes: string[] }> {
    return this.client.send('POST', '/api/v1/auth/mfa/backup-codes', { code }, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /** Disable MFA for the current user. */
  disableMfa(accessToken: string): Promise<{ disabled: true }> {
    return this.client.send('POST', '/api/v1/auth/mfa/disable', undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  // ---------- OAuth (social sign-in + account linking) ----------
  //
  // Sign-in flow (no user token): `startOAuth` → redirect the browser → your
  // server receives `code` → `completeOAuth` returns a SignInOutcome.
  // Linking flow (authenticated): `startOAuthLink` → `completeOAuthLink`.

  /**
   * The OAuth providers this Application can sign users in with, one entry per
   * button a sign-in page should render. Only providers configured with both a
   * client id and a client secret are listed, so every entry can be started.
   * Returns ids and display names only, never client ids or secrets.
   *
   * @example
   * ```ts
   * const { providers } = await rekey.auth.listOAuthProviders();
   * // [{ id: 'google', name: 'Google' }]
   * ```
   */
  listOAuthProviders(): Promise<OAuthProvidersListDto> {
    return this.client.send('GET', '/api/v1/auth/oauth/providers');
  }

  /**
   * Get the provider authorization URL to redirect the browser to. Pass an
   * unguessable `state` and verify it on return before calling `completeOAuth`.
   *
   * @example
   * ```ts
   * const { authorizationUrl } = await rekey.auth.startOAuth('google', state);
   * ```
   *
   * @example A sign-in that returns to a desktop app
   * ```ts
   * await rekey.auth.startOAuth('google', state, {
   *   redirectUri: 'http://127.0.0.1:47613/oauth/callback',
   *   codeChallenge,
   * });
   * ```
   */
  startOAuth(
    provider: string,
    state: string,
    options?: OAuthStartOptions,
  ): Promise<{ authorizationUrl: string }> {
    return this.client.send('POST', `/api/v1/auth/oauth/${encodeURIComponent(provider)}/start`, {
      ...oauthStartFields(options),
      state,
    });
  }

  /**
   * Exchange the provider `code` for a Rekey session. Returns a
   * `SignInOutcome`, branch on `mfaRequired` before reading `accessToken`.
   * Verify the `state` CSRF value yourself before calling.
   *
   * @example
   * ```ts
   * const outcome = await rekey.auth.completeOAuth('google', code);
   * if (!outcome.mfaRequired) redirect(outcome.isNewUser ? '/onboarding' : '/dashboard');
   * ```
   */
  completeOAuth(
    provider: string,
    code: string,
    options?: OAuthCompleteOptions & {
      /** Bind the session to a device, see docs/devices.md. */
      device?: { fingerprint: string; label?: string };
    },
  ): Promise<SignInOutcomeDto> {
    return this.client.send(
      'POST',
      `/api/v1/auth/oauth/${encodeURIComponent(provider)}/callback`,
      { ...oauthCompleteFields(options), code, ...(options?.device && { device: options.device }) },
    );
  }

  /** List the OAuth providers linked to the current user. */
  listOAuthIdentities(accessToken: string): Promise<
    Array<{
      provider: string;
      providerAccountId: string;
      email: string | null;
      createdAt: string;
    }>
  > {
    return this.client.send('GET', '/api/v1/auth/oauth/identities', undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * Begin linking a provider to the *currently authenticated* user.
   *
   * @throws {RekeyError} `EMAIL_NOT_VERIFIED` (403) until the user has
   *   confirmed their email address. Verify first, then offer linking.
   */
  startOAuthLink(
    accessToken: string,
    provider: string,
    state: string,
    options?: OAuthStartOptions,
  ): Promise<{ authorizationUrl: string }> {
    return this.client.send(
      'POST',
      `/api/v1/auth/oauth/${encodeURIComponent(provider)}/link/start`,
      { ...oauthStartFields(options), state },
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Complete an OAuth link, attaches the provider identity to the current
   * user. Refuses on unverified provider emails (account-takeover guard) or
   * when the provider account already belongs to a different user.
   */
  completeOAuthLink(
    accessToken: string,
    provider: string,
    code: string,
    options?: OAuthCompleteOptions,
  ): Promise<{ provider: string; providerAccountId: string; alreadyLinked: boolean }> {
    return this.client.send(
      'POST',
      `/api/v1/auth/oauth/${encodeURIComponent(provider)}/link/complete`,
      { ...oauthCompleteFields(options), code },
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Remove a linked provider. Refuses with `OAUTH_UNLINK_WOULD_LOCK_OUT` (409)
   * if it would leave the account with no way to sign in.
   */
  unlinkOAuth(accessToken: string, provider: string): Promise<{ unlinked: boolean }> {
    return this.client.send(
      'DELETE',
      `/api/v1/auth/oauth/${encodeURIComponent(provider)}`,
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }
}

/**
 * Optional offset pagination for list endpoints. The API caps these lists
 * (default 50, max 100); pass `offset` to page beyond the first window.
 *
 * Re-exported from `@rekey.dev/shared-types` so the SDK, the API and the panel
 * all name one shape. Every list method returns {@link Paged}, whose `page`
 * tells you whether there is another window, you no longer have to infer it
 * by asking for one row more than you need.
 */
export type { ListPage, PageMeta, Paged } from '@rekey.dev/shared-types';

function listQuery(page?: ListPage): string {
  if (!page) return '';
  const p = new URLSearchParams();
  if (page.limit !== undefined) p.set('limit', String(page.limit));
  if (page.offset !== undefined) p.set('offset', String(page.offset));
  const s = p.toString();
  return s ? `?${s}` : '';
}

class OrganizationsClient {
  constructor(private readonly client: Rekey) {}

  /** Create an organization; the calling user becomes the OWNER. */
  create(
    accessToken: string,
    input: { name: string; slug: string; metadata?: Record<string, unknown> },
  ): Promise<{
    organization: OrganizationDto;
    membership: { id: string; role: 'OWNER'; baseRole: 'OWNER' };
  }> {
    return this.client.send('POST', '/api/v1/users/me/organizations/', input, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * List the organization roles assignable in this Application.
   *
   * Returns the built-in OWNER / ADMIN / MEMBER plus any custom roles the
   * operator defined (`editor`, `content-manager`, …). Call this to populate a
   * role picker. An org OWNER/ADMIN assigns roles with their own session via
   * `setMemberRole` / `invite`, so their UI needs to know which names exist.
   *
   * `baseRole` is the authority tier a name maps to. Gate your own features on
   * that, never on the name: Rekey enforces the tier and treats the name as
   * opaque, so a `content-manager` on tier MEMBER can do exactly what MEMBER
   * can and nothing more.
   *
   * Bounded by construction, being an operator-curated catalog, so it is not paged.
   */
  listRoles(accessToken: string): Promise<OrganizationRoleDefDto[]> {
    return this.client.send('GET', '/api/v1/users/me/organizations/roles', undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * List organizations the calling user belongs to, with their role.
   *
   * Paginated (default 50, max 100). Read `page.hasMore` / `page.total` from
   * the result rather than guessing from `items.length`.
   */
  listMine(accessToken: string, page?: ListPage): Promise<Paged<OrganizationWithRoleDto>> {
    return this.client.send('GET', `/api/v1/users/me/organizations/${listQuery(page)}`, undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /** Fetch one organization the caller belongs to. */
  get(accessToken: string, organizationId: string): Promise<OrganizationWithRoleDto> {
    return this.client.send(
      'GET',
      `/api/v1/users/me/organizations/${encodeURIComponent(organizationId)}`,
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /** Update org name / metadata. OWNER + ADMIN only. */
  update(
    accessToken: string,
    organizationId: string,
    input: { name?: string; metadata?: Record<string, unknown> },
  ): Promise<OrganizationDto> {
    return this.client.send(
      'PATCH',
      `/api/v1/users/me/organizations/${encodeURIComponent(organizationId)}`,
      input,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * List members of an organization the caller belongs to.
   *
   * Paginated (default 50, max 100). `page.total` is the org's member count,
   * so you do not need a second call to render "3 of 40".
   */
  listMembers(
    accessToken: string,
    organizationId: string,
    page?: ListPage,
  ): Promise<Paged<OrganizationMemberDto>> {
    return this.client.send(
      'GET',
      `/api/v1/users/me/organizations/${encodeURIComponent(organizationId)}/members${listQuery(page)}`,
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Invite a user. OWNER + ADMIN only. Rekey emails the invited address a
   * link in your Application's branding (`emailSent` says whether it went
   * out) and returns the raw token ONCE as well.
   *
   * @example
   * ```ts
   * const { emailSent, token } = await rekey.organizations.invite(accessToken, orgId, {
   *   email: 'sam@acme.com',
   *   inviteUrl: 'https://app.acme.com/join?token={token}',
   * });
   * if (!emailSent) shareYourself(token);
   * ```
   */
  invite(
    accessToken: string,
    organizationId: string,
    /**
     * `role` is a catalog NAME from `listRoles()`, not a fixed tier. Omit it to
     * use the Application's default organization role. `inviteUrl` is the
     * emailed link with `{token}` where the token goes, on an origin the
     * Application registered; omit it for the default page.
     */
    input: { email: string; role?: OrganizationRole; inviteUrl?: string },
  ): Promise<{ invitation: OrganizationInvitationDto; token: string; emailSent: boolean }> {
    return this.client.send(
      'POST',
      `/api/v1/users/me/organizations/${encodeURIComponent(organizationId)}/invitations`,
      input,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Invitations nobody has accepted or revoked yet, newest first. OWNER +
   * ADMIN only. Never carries a token; expired ones are included so you can
   * offer `resendInvitation`.
   *
   * @example
   * ```ts
   * const { items } = await rekey.organizations.listInvitations(accessToken, orgId);
   * const stale = items.filter((i) => new Date(i.expiresAt) < new Date());
   * ```
   */
  listInvitations(
    accessToken: string,
    organizationId: string,
    page?: ListPage,
  ): Promise<Paged<OrganizationPendingInvitationDto>> {
    return this.client.send(
      'GET',
      `/api/v1/users/me/organizations/${encodeURIComponent(organizationId)}/invitations${listQuery(page)}`,
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Issue and email a fresh link for a pending invitation; the old link
   * stops working. The new invitation has a new id. Needs the authority to
   * invite that address at that role.
   *
   * @example
   * ```ts
   * const { invitation, emailSent } = await rekey.organizations.resendInvitation(accessToken, orgId, invitationId);
   * ```
   */
  resendInvitation(
    accessToken: string,
    organizationId: string,
    invitationId: string,
    input?: { inviteUrl?: string },
  ): Promise<{ invitation: OrganizationInvitationDto; token: string; emailSent: boolean }> {
    return this.client.send(
      'POST',
      `/api/v1/users/me/organizations/${encodeURIComponent(organizationId)}/invitations/${encodeURIComponent(invitationId)}/resend`,
      input,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /** Revoke a pending invitation. OWNER + ADMIN only. Idempotent. */
  revokeInvitation(
    accessToken: string,
    organizationId: string,
    invitationId: string,
  ): Promise<{ revoked: boolean }> {
    return this.client.send(
      'POST',
      `/api/v1/users/me/organizations/${encodeURIComponent(organizationId)}/invitations/${encodeURIComponent(invitationId)}/revoke`,
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Change a member's role. OWNER manages anyone; ADMIN manages MEMBER
   * only. Last-OWNER guard refuses demoting the only OWNER.
   */
  setMemberRole(
    accessToken: string,
    organizationId: string,
    targetEndUserId: string,
    /** `role` is a catalog NAME from `listRoles()`, not a fixed tier. */
    input: { role: OrganizationRole },
  ): Promise<{
    id: string;
    organizationId: string;
    endUserId: string;
    role: OrganizationRole;
    /** The tier the name maps to. Gate your own features on this. */
    baseRole: OrganizationBaseRole;
  }> {
    return this.client.send(
      'PATCH',
      `/api/v1/users/me/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(targetEndUserId)}`,
      input,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Remove a member (or self). Refuses removing the last OWNER.
   *
   * Idempotent: `removed` is `false` when the target was not a member (e.g.
   * already removed), a no-op removal is not an error. Branch on `removed`
   * rather than assuming it is always `true`.
   */
  removeMember(
    accessToken: string,
    organizationId: string,
    targetEndUserId: string,
  ): Promise<{ removed: boolean }> {
    return this.client.send(
      'DELETE',
      `/api/v1/users/me/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(targetEndUserId)}`,
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Delete a team the caller owns. Refused with `ORGANIZATION_HAS_PAID_ITEMS`
   * while it still holds a live plan, a working licence or unspent credits.
   *
   * @example
   * ```ts
   * await rekey.organizations.delete(accessToken, 'org_123');
   * ```
   */
  delete(accessToken: string, organizationId: string): Promise<{ deleted: boolean }> {
    return this.client.send(
      'DELETE',
      `/api/v1/users/me/organizations/${encodeURIComponent(organizationId)}`,
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Self-leave. An OWNER cannot leave (payment + benefits are tied to the
   * owner, `ORGANIZATION_OWNER_CANNOT_LEAVE`); transfer ownership via support
   * first, or demote yourself to ADMIN if there is another OWNER.
   */
  leave(accessToken: string, organizationId: string): Promise<{ removed: boolean }> {
    return this.client.send(
      'POST',
      `/api/v1/users/me/organizations/${encodeURIComponent(organizationId)}/leave`,
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * What an invitation offers, read by its raw token with no user session:
   * organization and application names, the role, and masked addresses. A
   * token that cannot be accepted any more rejects with
   * `ORGANIZATION_INVITATION_UNAVAILABLE`.
   *
   * @example
   * ```ts
   * const invite = await rekey.organizations.previewInvitation({ token });
   * console.log(`${invite.organizationName}, as ${invite.role}`);
   * ```
   */
  previewInvitation(input: { token: string }): Promise<OrganizationInvitationPreviewDto> {
    return this.client.send('POST', '/api/v1/auth/organizations/invitation-preview', input);
  }

  /**
   * Accept an organization invitation by raw token. Refuses cross-
   * Application invitations. Idempotent if the caller is already a member.
   */
  acceptInvitation(
    accessToken: string,
    input: { token: string },
  ): Promise<{
    membership: {
      id: string;
      organizationId: string;
      role: 'OWNER' | 'ADMIN' | 'MEMBER';
    };
  }> {
    return this.client.send(
      'POST',
      '/api/v1/auth/organizations/accept-invitation',
      input,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Make `organizationId` the active org for this session (member-only).
   * Returns a fresh {accessToken, refreshToken} pair carrying the active org,
   * **store both**. Subsequent entitlement reads (`billing.getEntitlements`)
   * then default to this org's view + shared pool without passing
   * `organizationId` explicitly. The active org survives token refresh until
   * you switch again, clear it, or leave the org.
   */
  switch(accessToken: string, organizationId: string): Promise<AuthResultDto> {
    return this.client.send(
      'POST',
      `/api/v1/users/me/organizations/${encodeURIComponent(organizationId)}/switch`,
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Clear the active org, switch the session back to the personal pool.
   * Returns a fresh token pair (no active org); **store both**.
   */
  clearActive(accessToken: string): Promise<AuthResultDto> {
    return this.client.send(
      'POST',
      '/api/v1/users/me/organizations/clear-active-organization',
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }
}

class LicensesClient {
  constructor(private readonly client: Rekey) {}

  /**
   * Verify a license key + record an activation for this machine. Call
   * once at app startup; you'll get a deterministic body (`ok=false` for
   * invalid licenses, never an HTTP error, so your software can loop
   * on the result without try/catch noise).
   *
   * `machineFingerprint` should be a stable identifier you derive client-
   * side (hostname + OS + mac address, hashed). The same fingerprint
   * across re-verifications does NOT consume a new seat.
   *
   * @example
   * ```ts
   * const result = await rekey.licenses.verify({
   *   key,
   *   machineFingerprint,
   *   label: 'Adam\'s MacBook',
   * });
   * if (!result.ok) showLicenseError(result.reason);
   * ```
   */
  verify(input: {
    key: string;
    machineFingerprint: string;
    label?: string;
  }): Promise<LicenseVerifyResultDto> {
    return this.client.send('POST', '/api/v1/licenses/verify', input);
  }

  /**
   * Get a new licence file for a computer that already holds its place on the
   * licence, without taking another. Call it before the stored file's
   * `leaseUntil`. `ok: false` carries a `reason`: `expired`, `revoked` and
   * `suspended` mean stop; `not_activated` means call `verify` again.
   *
   * @example
   * ```ts
   * const result = await rekey.licenses.refresh({ key, machineFingerprint });
   * if (result.ok) saveLicenseFile(result.licenseFile);
   * ```
   */
  refresh(input: { key: string; machineFingerprint: string }): Promise<LicenseRefreshResultDto> {
    return this.client.send('POST', '/api/v1/licenses/refresh', input);
  }

  /**
   * Give back the seat this machine holds; call it before a re-image or on
   * uninstall so the next machine can verify. Same deterministic body as
   * `verify`; `released: false` means the machine held no seat.
   *
   * @example
   * ```ts
   * await rekey.licenses.deactivate({ key, machineFingerprint });
   * ```
   */
  deactivate(input: LicenseDeactivateRequest): Promise<LicenseDeactivateResultDto> {
    return this.client.send('POST', '/api/v1/licenses/deactivate', input);
  }

  /**
   * The signed-in end-user's own licences, newest first:
   * `GET /api/v1/users/me/licenses`, authorized by their access token. In an
   * org-billed Application whose session acts for an organization, that
   * organization's pooled licences are included too. Pass `{ organizationId }`
   * to include that organization's pool instead; the caller must be a member,
   * or the API answers 403 `ORGANIZATION_NOT_MEMBER`.
   *
   * No raw keys: only a hash is stored, so each row carries its display
   * `keyPrefix`. Needs `billing:read` on a secret key.
   *
   * @example
   * ```ts
   * const { items } = await rekey.licenses.listMine(accessToken);
   * const active = items.filter((l) => l.status === 'ACTIVE');
   * const team = await rekey.licenses.listMine(accessToken, { limit: 20 }, { organizationId });
   * ```
   */
  listMine(
    accessToken: string,
    page?: ListPage,
    opts?: { organizationId?: string },
  ): Promise<Paged<EndUserLicenseDto>> {
    const q = new URLSearchParams(listQuery(page));
    if (opts?.organizationId) q.set('organizationId', opts.organizationId);
    const query = q.toString();
    return this.client.send('GET', `/api/v1/users/me/licenses/${query ? `?${query}` : ''}`, undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * The machines on one of the signed-in end-user's licences, those holding a
   * seat first. The licence must be theirs or pooled to an organization they
   * belong to (else 404 `LICENSE_NOT_FOUND`). Needs `billing:read` on a secret key.
   *
   * @example
   * ```ts
   * const { items } = await rekey.licenses.listMyActivations(accessToken, licenseId);
   * const inUse = items.filter((a) => a.status === 'ACTIVE').length;
   * ```
   */
  listMyActivations(
    accessToken: string,
    licenseId: string,
    page?: ListPage,
  ): Promise<Paged<EndUserLicenseActivationDto>> {
    return this.client.send(
      'GET',
      `/api/v1/users/me/licenses/${encodeURIComponent(licenseId)}/activations${listQuery(page)}`,
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Free the seat a machine holds, from the end-user's account rather than
   * with the key. Same policy and body as `deactivate`. A licence pooled to an
   * organization needs its OWNER or ADMIN tier. Needs `billing:write` on a secret key.
   *
   * @example
   * ```ts
   * const result = await rekey.licenses.releaseMyActivation(accessToken, licenseId, activationId);
   * if (!result.ok) showLicenseError(result.reason);
   * ```
   */
  releaseMyActivation(
    accessToken: string,
    licenseId: string,
    activationId: string,
  ): Promise<LicenseDeactivateResultDto> {
    return this.client.send(
      'DELETE',
      `/api/v1/users/me/licenses/${encodeURIComponent(licenseId)}/activations/${encodeURIComponent(activationId)}`,
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Get a new key for one of the end-user's licences, from their account.
   * `key` is the full key, returned this once. A licence bought through
   * checkout has no key anyone has seen until this is called. The previous key
   * stops working and its machines must activate again. A licence pooled to an
   * organization needs its OWNER or ADMIN tier. Needs `billing:write` on a secret key.
   *
   * @example
   * ```ts
   * const { key } = await rekey.licenses.replaceMyKey(accessToken, licenseId);
   * ```
   */
  replaceMyKey(accessToken: string, licenseId: string): Promise<EndUserLicenseKeyDto> {
    return this.client.send('POST', `/api/v1/users/me/licenses/${encodeURIComponent(licenseId)}/key`, undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }
}

/**
 * End-users' devices (docs/devices.md), both surfaces.
 *
 * `list` / `release` are the SERVER surface: secret key only, addressed by
 * end-user id, because they read and mutate OTHER users' devices.
 *
 * `listMine` / `releaseMine` are the END-USER surface, the one
 * `DEVICE_LIMIT_REACHED` tells you to offer. They take that user's own access
 * token and act only on their own devices, so they are what a "your signed-in
 * machines" screen calls, and what lets a user release a machine themselves
 * instead of contacting support.
 */
class DevicesClient {
  constructor(private readonly client: Rekey) {}

  /** An end-user's devices, newest activity first. Optional `status` filter. */
  list(
    endUserId: string,
    options: { status?: DeviceStatusType; limit?: number; offset?: number } = {},
  ): Promise<Paged<DeviceDto>> {
    const q = new URLSearchParams({ endUserId });
    if (options.status) q.set('status', options.status);
    if (options.limit !== undefined) q.set('limit', String(options.limit));
    if (options.offset !== undefined) q.set('offset', String(options.offset));
    return this.client.send('GET', `/api/v1/devices?${q.toString()}`);
  }

  /** Release a device: gives its slot back and revokes every session on it. */
  release(deviceId: string, endUserId: string): Promise<{ device: DeviceDto; sessionsRevoked: number }> {
    return this.client.send('POST', `/api/v1/devices/${encodeURIComponent(deviceId)}/release`, { endUserId });
  }

  /**
   * The calling end-user's OWN devices, newest activity first.
   *
   * `GET /api/v1/users/me/devices`, authorized by the user's access token
   * rather than by an end-user id. Operator notes (`blockedReason`) and IPs are
   * not on this surface, which is why it resolves to `EndUserDeviceDto`.
   *
   * The device the current session is bound to is the one whose `id` matches
   * the access token's `dev` claim (see {@link VerifiedAccessTokenClaims}), so
   * a "your devices" screen can mark "this device" without a second call.
   *
   * @example
   * ```ts
   * const { items } = await rekey.devices.listMine(accessToken, { status: 'ACTIVE' });
   * ```
   */
  listMine(
    accessToken: string,
    options: { status?: DeviceStatusType; limit?: number; offset?: number } = {},
  ): Promise<Paged<EndUserDeviceDto>> {
    const q = new URLSearchParams();
    if (options.status) q.set('status', options.status);
    if (options.limit !== undefined) q.set('limit', String(options.limit));
    if (options.offset !== undefined) q.set('offset', String(options.offset));
    const query = q.toString();
    return this.client.send(
      'GET',
      `/api/v1/users/me/devices/${query ? `?${query}` : ''}`,
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Release one of the calling end-user's own devices.
   *
   * This is the flow `DEVICE_LIMIT_REACHED` names: that refusal carries
   * `details.limit` and `details.devices` (typed as `DeviceLimitDetails`), so
   * you can show the user their machines and release one here rather than
   * leaving them at a dead end.
   *
   * Gives the slot back and revokes every session minted on that device,
   * INCLUDING the current one when it is the same device, so treat a release of
   * `claims.dev` as a sign-out. Idempotent for an already-released device; a
   * BLOCKED device refuses with `DEVICE_BLOCKED` (only an operator can unblock).
   * This client holds a secret key, so an Application's
   * `deviceRelease: 'server_only'` does not refuse it: that setting is for
   * browsers, and your backend deciding to release is the route it leaves open.
   * Do not expose this call to end-users (a Server Action that releases
   * whatever the visitor asks): that quietly undoes the operator's choice.
   *
   * @example
   * ```ts
   * try {
   *   await rekey.auth.signIn({ email, password, device: { fingerprint } });
   * } catch (e) {
   *   if (e instanceof RekeyError && e.code === 'DEVICE_LIMIT_REACHED') {
   *     const { devices } = e.details as DeviceLimitDetails;
   *     // …let the user pick one, then, with a token from a session that has one:
   *     await rekey.devices.releaseMine(accessToken, devices[0]!.id);
   *   }
   * }
   * ```
   */
  releaseMine(
    accessToken: string,
    deviceId: string,
  ): Promise<{ device: EndUserDeviceDto; sessionsRevoked: number }> {
    return this.client.send(
      'DELETE',
      `/api/v1/users/me/devices/${encodeURIComponent(deviceId)}`,
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }
}

/**
 * Server-side end-user lookup and management (secret key only). `/users/me`
 * answers "who is this token"; these act on any user of the Application, for a
 * backend that holds no token. Reads need `auth:read`, edits `auth:write`, and
 * ban, unban, sign-out and delete the elevated `users:manage`.
 */
class UsersClient {
  constructor(private readonly client: Rekey) {}

  /** Exact, case-insensitive email match in the calling Application. Throws END_USER_NOT_FOUND. */
  getByEmail(email: string): Promise<EndUserDto> {
    return this.client.send('GET', `/api/v1/users?email=${encodeURIComponent(email)}`);
  }

  /** By id, scoped to the calling Application. Throws END_USER_NOT_FOUND. */
  get(endUserId: string): Promise<EndUserDto> {
    return this.client.send('GET', `/api/v1/users/${encodeURIComponent(endUserId)}`);
  }

  /**
   * A page of the Application's end-users, newest first (50 unless you pass
   * `limit`, at most 100). `emailContains` matches part of the address, case
   * ignored; `banned` keeps only banned users, or only the rest. Erased users
   * are left out.
   *
   * @example
   * ```ts
   * const { items, page } = await rekey.users.list({ emailContains: '@acme.com', limit: 100 });
   * if (page.hasMore) await rekey.users.list({ emailContains: '@acme.com', limit: 100, offset: 100 });
   * ```
   */
  list(options: ListUsersOptions = {}): Promise<Paged<EndUserDto>> {
    const q = new URLSearchParams();
    if (options.emailContains !== undefined) q.set('emailContains', options.emailContains);
    if (options.banned !== undefined) q.set('banned', String(options.banned));
    if (options.limit !== undefined) q.set('limit', String(options.limit));
    if (options.offset !== undefined) q.set('offset', String(options.offset));
    const query = q.toString();
    return this.client.send('GET', `/api/v1/users${query ? `?${query}` : ''}`);
  }

  /**
   * Change a user's role, metadata or verified flag. `metadata` replaces the
   * stored object and `null` clears it. The email and password cannot be
   * changed here; for profile answers use {@link updateProfile}. Emits
   * `user.updated` when something changed.
   *
   * @example
   * ```ts
   * await rekey.users.update(userId, { role: 'editor', metadata: { crmId: 'c_123' } });
   * ```
   *
   * @throws {RekeyError} `END_USER_ROLE_UNKNOWN` (400), `METADATA_TOO_LARGE` (400),
   *   `END_USER_NOT_FOUND` (404) or `END_USER_ERASED` (410).
   */
  update(endUserId: string, patch: UpdateUserInput): Promise<EndUserDto> {
    return this.client.send('PATCH', `/api/v1/users/${encodeURIComponent(endUserId)}`, patch);
  }

  /**
   * Ban a user: every session ends now and sign-in answers `END_USER_BANNED`
   * until {@link unban}. The licence keys they hold verify as `suspended`.
   * Subscriptions keep billing. `reason` (1 to 500 characters) is shown to
   * operators only. Banning a banned user keeps the first ban.
   *
   * @example
   * ```ts
   * const { sessionsRevoked } = await rekey.users.ban(userId, { reason: 'Chargeback, ticket 4412' });
   * ```
   *
   * @throws {RekeyError} `BAN_REASON_INVALID` (400), `END_USER_NOT_FOUND` (404) or `END_USER_ERASED` (410).
   */
  ban(endUserId: string, input: { reason: string }): Promise<BanUserResult> {
    return this.client.send('POST', `/api/v1/users/${encodeURIComponent(endUserId)}/ban`, input);
  }

  /**
   * Lift a ban, whoever placed it. The user signs in again; the sessions the
   * ban ended stay ended. Idempotent.
   *
   * @example
   * ```ts
   * const { wasBanned } = await rekey.users.unban(userId);
   * ```
   *
   * @throws {RekeyError} `END_USER_NOT_FOUND` (404) or `END_USER_ERASED` (410).
   */
  unban(endUserId: string): Promise<UnbanUserResult> {
    return this.client.send('POST', `/api/v1/users/${encodeURIComponent(endUserId)}/unban`);
  }

  /**
   * Sign a user out everywhere. They can sign in again at once; to stop that,
   * use {@link ban}. A backend that verifies access tokens offline accepts
   * them until they expire.
   *
   * @example
   * ```ts
   * const { revoked } = await rekey.users.revokeSessions(userId);
   * ```
   *
   * @throws {RekeyError} `END_USER_NOT_FOUND` (404).
   */
  revokeSessions(endUserId: string): Promise<{ revoked: number }> {
    return this.client.send('POST', `/api/v1/users/${encodeURIComponent(endUserId)}/sessions/revoke`);
  }

  /**
   * Delete a user. Without options this cannot be undone and removes their
   * payments, subscriptions and licences too. For a data-subject request pass
   * `{ erasure: true }`: it removes the personal data and keeps the financial
   * records, anonymised.
   *
   * @example
   * ```ts
   * const { erasedAt } = await rekey.users.delete(userId, { erasure: true });
   * ```
   *
   * @throws {RekeyError} `END_USER_NOT_FOUND` (404), or `PROVIDER_CANCEL_FAILED` (502) when the
   *   payment provider will not cancel a live subscription; the user is then kept. An erasure is
   *   never refused for that.
   */
  delete(endUserId: string, options: { erasure: true }): Promise<EraseUserResult>;
  delete(endUserId: string, options?: { erasure?: false }): Promise<{ removed: true }>;
  delete(endUserId: string, options: { erasure?: boolean } = {}): Promise<EraseUserResult | { removed: true }> {
    const query = options.erasure === true ? '?erasure=true' : '';
    return this.client.send('DELETE', `/api/v1/users/${encodeURIComponent(endUserId)}${query}`);
  }

  /**
   * Whether an operator has this end-user in support mode, and which
   * capabilities the open support case turns on. Pass `deviceId` to ask about
   * one device: a case limited to devices is active only for a device it
   * names, so without `deviceId` only a case covering every device is active.
   * Rekey reports the state; your backend decides what each capability means.
   *
   * @example
   * ```ts
   * const support = await rekey.users.getSupport(endUserId, { deviceId });
   * if (support.active && support.capabilities.includes('diagnostics.debug')) {
   *   enableVerboseLogs();
   * }
   * ```
   *
   * @throws {RekeyError} `END_USER_NOT_FOUND` (404) if the id is not in the calling Application.
   */
  getSupport(endUserId: string, options: { deviceId?: string } = {}): Promise<SupportModeDto> {
    const query = options.deviceId === undefined ? '' : `?deviceId=${encodeURIComponent(options.deviceId)}`;
    return this.client.send('GET', `/api/v1/users/${encodeURIComponent(endUserId)}/support${query}`);
  }

  /**
   * Import up to 500 users from another auth system in one call. Password
   * hashes (argon2id or bcrypt) are stored as given and verified as-is at
   * sign-in; bcrypt is upgraded to argon2id on first success. Existing
   * addresses are skipped, never updated.
   *
   * @example
   * ```ts
   * const { created, skipped } = await rekey.users.import([
   *   { email: 'a@example.com', passwordHash: '$2b$10$…', emailVerified: true },
   *   { email: 'b@example.com', oauthIdentities: [{ provider: 'google', providerAccountId: '1234' }] },
   * ]);
   * ```
   */
  import(users: ImportUserInput[]): Promise<ImportUsersResult> {
    return this.client.send('POST', '/api/v1/users/import', { users });
  }

  /**
   * Set profile answers for an end user. Any field may be set from the server,
   * including `writableBy: "server"` ones. `null` clears an answer; keys you
   * omit are kept. Throws PROFILE_FIELD_UNKNOWN, PROFILE_FIELD_INVALID or
   * PROFILE_TOO_LARGE. See docs/profile-fields.md.
   *
   * @example
   * ```ts
   * await rekey.users.updateProfile(userId, { plan_tier: 'enterprise', company: null });
   * ```
   */
  updateProfile(endUserId: string, patch: Record<string, ProfileValue | null>): Promise<ProfileStateDto> {
    return this.client.send('PATCH', `/api/v1/users/${encodeURIComponent(endUserId)}/profile`, patch);
  }

  /**
   * Which notification email topics an end user receives. The one-click
   * unsubscribe link writes the same records, so a settings page built on
   * this matches the email. Needs `auth:read`.
   *
   * @example
   * ```ts
   * const { topics } = await rekey.users.getEmailPreferences(userId); // { onboarding: 'subscribed', ... }
   * ```
   */
  getEmailPreferences(endUserId: string): Promise<EmailPreferences> {
    return this.client.send('GET', `/api/v1/users/${encodeURIComponent(endUserId)}/email-preferences`);
  }

  /**
   * Set notification topics to `subscribed` or `unsubscribed`. Lifting a topic
   * never lifts "unsubscribe from all" or an operator's suppression. Needs
   * the elevated `email:send` scope. Throws EMAIL_TOPIC_UNKNOWN for a topic
   * no notification template was published with.
   *
   * @example
   * ```ts
   * await rekey.users.updateEmailPreferences(userId, { onboarding: 'unsubscribed' });
   * ```
   */
  updateEmailPreferences(endUserId: string, topics: Record<string, EmailTopicState>): Promise<EmailPreferences> {
    return this.client.send('PATCH', `/api/v1/users/${encodeURIComponent(endUserId)}/email-preferences`, { topics });
  }

  /**
   * Mark an end user's onboarding complete. Every `requiredForOnboarding`
   * field must be answered, or this throws PROFILE_INCOMPLETE with
   * `details.missing`. Completing after a skip is allowed. Idempotent: the
   * first call emits `user.onboarding_completed`, later calls return the same
   * state. See docs/profile-fields.md.
   *
   * @example
   * ```ts
   * const { onboardingStatus } = await rekey.users.completeOnboarding(userId); // 'completed'
   * ```
   */
  completeOnboarding(endUserId: string): Promise<ProfileStateDto> {
    return this.client.send('POST', `/api/v1/users/${encodeURIComponent(endUserId)}/onboarding/complete`);
  }

  /**
   * Record that an end user skipped onboarding. Nothing is validated and
   * nothing is gated on it: Rekey only records the skip, and your app decides
   * where a skipped user goes. Idempotent: the first call emits
   * `user.onboarding_skipped`; a repeat, or a skip after completion, changes
   * nothing and returns the current state. See docs/profile-fields.md.
   *
   * @example
   * ```ts
   * const { onboardingStatus, onboardingSkippedAt } = await rekey.users.skipOnboarding(userId);
   * ```
   */
  skipOnboarding(endUserId: string): Promise<ProfileStateDto> {
    return this.client.send('POST', `/api/v1/users/${encodeURIComponent(endUserId)}/onboarding/skip`);
  }
}

export interface ListUsersOptions extends ListPage {
  /** Part of the address, case ignored. For one exact address use `getByEmail`. */
  emailContains?: string;
  /** `true`: only banned users. `false`: only the rest. */
  banned?: boolean;
}

export interface UpdateUserInput {
  /** A role defined for the Application. */
  role?: string;
  /** Replaces the stored object. `null` clears it. */
  metadata?: Record<string, unknown> | null;
  emailVerified?: boolean;
}

export interface BanUserResult {
  user: EndUserDto;
  /** True when the user was banned before this call; the first ban is kept. */
  alreadyBanned: boolean;
  sessionsRevoked: number;
}

export interface UnbanUserResult {
  user: EndUserDto;
  /** False when there was no ban to lift. */
  wasBanned: boolean;
}

export interface EraseUserResult {
  erased: true;
  erasedAt: string;
  /** True when the user had been erased before this call. */
  alreadyErased: boolean;
}

export interface ImportUserInput {
  email: string;
  /** `$argon2id$…` or `$2a$`/`$2b$`/`$2y$…`. Omit for OAuth-only users. */
  passwordHash?: string;
  emailVerified?: boolean;
  role?: string;
  metadata?: Record<string, unknown>;
  oauthIdentities?: Array<{ provider: string; providerAccountId: string; email?: string }>;
}

export interface ImportUsersResult {
  created: Array<{ id: string; email: string }>;
  skipped: Array<{ email: string; reason: string }>;
  /**
   * OAuth identities that were NOT linked because the provider account is
   * already attached to another end-user in this Application. The user was
   * still created; their sign-in through that provider lands on the OTHER
   * account until one of the two is fixed.
   */
  unlinked: Array<{ email: string; provider: string; providerAccountId: string }>;
}

class UsageClient {
  constructor(private readonly client: Rekey) {}

  /**
   * Record a usage event against a named meter. `quantity` is a positive
   * integer. `occurredAt` defaults to server time and must fall in the
   * current UTC month.
   *
   * Pass `idempotencyKey` so a retry never counts twice: a repeat with the
   * same quantity in the same month returns the original record, even with a
   * regenerated `occurredAt`. The same key with a different quantity, or in
   * another month, throws `IDEMPOTENCY_KEY_REUSED` (409). Keys are scoped per
   * meter and subject.
   *
   * @example
   * ```ts
   * await rekey.usage.record({ meterSlug: 'api_calls', quantity: 1, endUserId, idempotencyKey: requestId });
   * ```
   */
  record(input: {
    meterSlug: string;
    quantity: number;
    /** Attribute to an end-user, or an `organizationId` (shared org pool), or
     *  neither (app-level usage). Pass at most one subject. */
    endUserId?: string;
    organizationId?: string;
    occurredAt?: string;
    metadata?: Record<string, unknown>;
    idempotencyKey?: string;
  }): Promise<UsageRecordDto> {
    return this.client.send('POST', '/api/v1/usage/record', input);
  }

  /**
   * Sum recorded quantity for a meter, optionally bounded by a time window
   * and/or scoped to a subject (`endUserId` or `organizationId`). Drives
   * "you've used X of your Y quota" displays.
   */
  aggregate(input: {
    meterSlug: string;
    from?: string;
    to?: string;
    endUserId?: string;
    organizationId?: string;
  }): Promise<UsageAggregateDto> {
    const params = new URLSearchParams();
    params.set('meterSlug', input.meterSlug);
    if (input.from) params.set('from', input.from);
    if (input.to) params.set('to', input.to);
    if (input.endUserId) params.set('endUserId', input.endUserId);
    if (input.organizationId) params.set('organizationId', input.organizationId);
    return this.client.send('GET', `/api/v1/usage/aggregate?${params.toString()}`);
  }

  /**
   * The signed-in end-user's included quota, usage and remaining units this
   * period, per meter (or one meter with `{ meter }`). Computed by the code
   * `record` enforces with: a record of more than `remaining` is the one that
   * is refused (402 `USAGE_QUOTA_EXCEEDED`) or, on a priced meter, charged.
   *
   * Reads the personal quota, or the active organization's in an Application
   * that bills organizations; `{ organizationId }` (member-only) picks one.
   *
   * @example
   * ```ts
   * const { meters } = await rekey.usage.getRemaining(accessToken, { meter: 'api_calls' });
   * if (meters[0].remaining === 0) showUpgradePrompt();
   * ```
   */
  getRemaining(
    accessToken: string,
    opts?: { meter?: string; organizationId?: string },
  ): Promise<UsageRemainingDto> {
    const q = new URLSearchParams();
    if (opts?.meter) q.set('meter', opts.meter);
    if (opts?.organizationId) q.set('organizationId', opts.organizationId);
    const qs = q.toString() ? `?${q.toString()}` : '';
    return this.client.send('GET', `/api/v1/usage/remaining${qs}`, undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * The same answer as `getRemaining`, for a subject you name instead of one
   * whose token you hold: `{ endUserId }`, `{ organizationId }`, or both to
   * read the organization as that member. Secret key only.
   */
  getRemainingFor(
    subject: { endUserId: string; organizationId?: string } | { organizationId: string; endUserId?: string },
    opts?: { meter?: string },
  ): Promise<UsageRemainingDto> {
    const q = new URLSearchParams();
    if (subject.endUserId) q.set('endUserId', subject.endUserId);
    if (subject.organizationId) q.set('organizationId', subject.organizationId);
    if (opts?.meter) q.set('meter', opts.meter);
    return this.client.send('GET', `/api/v1/usage/remaining/for-user?${q.toString()}`);
  }

  /**
   * The Application's usage meters: the slugs `record` takes, their units,
   * whether each accepts records, and its fallback credit price. Secret key.
   */
  listMeters(opts?: { limit?: number; offset?: number }): Promise<Paged<UsageMeterCatalogueEntryDto>> {
    const q = new URLSearchParams();
    if (opts?.limit !== undefined) q.set('limit', String(opts.limit));
    if (opts?.offset !== undefined) q.set('offset', String(opts.offset));
    const qs = q.toString() ? `?${q.toString()}` : '';
    return this.client.send('GET', `/api/v1/usage/meters${qs}`);
  }
}

/**
 * A credit subject, pass `endUserId` for a personal balance, or
 * `organizationId` for a shared org pool (owner+beneficiary billing).
 */
export type CreditSubject = { endUserId: string } | { organizationId: string };

function creditSubjectQuery(subject: CreditSubject): URLSearchParams {
  const p = new URLSearchParams();
  if ('organizationId' in subject) p.set('organizationId', subject.organizationId);
  else p.set('endUserId', subject.endUserId);
  return p;
}

/**
 * Every `code` `rekey.email.send()` can throw besides the generic ones
 * (`API_KEY_*`, `RATE_LIMITED`, `DEPENDENCY_UNAVAILABLE`, `VALIDATION_ERROR`).
 * See docs/errors.md, "Email: custom templates".
 */
export const EMAIL_SEND_ERROR_CODES = [
  'EMAIL_TRANSPORT_NOT_CUSTOM',
  'EMAIL_TEMPLATE_NOT_FOUND',
  'EMAIL_TEMPLATE_NOT_PUBLISHED',
  'EMAIL_SENDER_DOMAIN_MISMATCH',
  'EMAIL_VARIABLES_INVALID',
  'EMAIL_RECIPIENT_NOT_END_USER',
  'EMAIL_RATE_LIMITED',
  'EMAIL_IDEMPOTENCY_KEY_REUSED',
  'EMAIL_SEND_IN_FLIGHT',
  'EMAIL_SEND_OUTCOME_UNKNOWN',
  'EMAIL_DELIVERY_FAILED',
] as const;
export type EmailSendErrorCode = (typeof EMAIL_SEND_ERROR_CODES)[number];

/** True when `err` is a `RekeyError` from `rekey.email.send()` with one of its own codes. */
export function isEmailSendError(err: unknown): err is RekeyError & { code: EmailSendErrorCode } {
  return err instanceof RekeyError && (EMAIL_SEND_ERROR_CODES as readonly string[]).includes(err.code);
}

/**
 * The per-variable problems of an `EMAIL_VARIABLES_INVALID` error, or an empty
 * array for any other error.
 *
 * @example
 * ```ts
 * try {
 *   await rekey.email.send({ template: 'order_shipped', to, variables });
 * } catch (err) {
 *   for (const issue of emailVariableIssues(err)) console.warn(issue.path, issue.message);
 * }
 * ```
 */
export function emailVariableIssues(err: unknown): Array<{ path: string; message: string }> {
  if (!(err instanceof RekeyError) || err.code !== 'EMAIL_VARIABLES_INVALID') return [];
  const issues = err.details?.issues;
  return Array.isArray(issues) ? (issues as Array<{ path: string; message: string }>) : [];
}

class EmailClient {
  constructor(private readonly client: Rekey) {}

  /**
   * Send a custom template that was registered and published in the panel
   * (your product → Emails → Custom templates). The call names the template
   * and passes variables; the subject, body and From address come from the
   * published version, and the mail goes out through the Application's own
   * Resend or SMTP provider, never a shared pool.
   *
   * Needs a secret key minted with the elevated `email:send` scope; `*` does
   * not include it. Resolves with `status: 'suppressed'` (nothing sent) when
   * the address is on the suppression list or the Application's email is off.
   *
   * Pass `idempotencyKey` so a retry never sends twice: a repeat returns the
   * first result, and a repeat of a failed send throws the same
   * `EMAIL_DELIVERY_FAILED` without sending. Use a new key to try again. A key
   * whose first send never recorded an outcome throws `EMAIL_SEND_OUTCOME_UNKNOWN`
   * after five minutes: check whether it arrived before sending with a new key.
   *
   * `to` may be `{ endUserId }`: Rekey looks up the address and throws
   * EMAIL_RECIPIENT_NOT_FOUND, EMAIL_RECIPIENT_BANNED or
   * EMAIL_RECIPIENT_UNVERIFIED instead of sending to a user who should not get it.
   *
   * A recipient who left the template's topic, or every notification email,
   * resolves `suppressed` for notification templates only; `critical`
   * templates and Rekey's own account emails still reach them.
   *
   * @example
   * ```ts
   * const { id, status } = await rekey.email.send({
   *   template: 'order_shipped',
   *   to: { endUserId: order.userId },
   *   variables: { orderNumber: 'A-1042', trackingUrl: 'https://track.example.com/A-1042' },
   *   idempotencyKey: `order-shipped:${order.id}`,
   * });
   * ```
   */
  send(input: Omit<EmailSendRequest, 'dryRun'>): Promise<EmailSendResult> {
    return this.client.send('POST', '/api/v1/email/send', input);
  }

  /**
   * Run every check a send runs and render the template, without sending: no
   * log row, no cap counted, no idempotency key used. `status: 'suppressed'`
   * means a real send would not go out. Use it in CI to catch a template
   * change that breaks your variables.
   *
   * @example
   * ```ts
   * const { status, subject } = await rekey.email.dryRun({ template: 'welcome', to: { endUserId }, variables });
   * ```
   */
  dryRun(input: Omit<EmailSendRequest, 'dryRun' | 'idempotencyKey'>): Promise<EmailDryRunResult> {
    return this.client.send('POST', '/api/v1/email/send', { ...input, dryRun: true });
  }

  /**
   * Read a send back by the `id` it returned, or by the idempotency key it was
   * sent with. Throws EMAIL_SEND_NOT_FOUND when nothing matches.
   *
   * @example
   * ```ts
   * const sent = await rekey.email.getSend({ idempotencyKey: `welcome:${userId}` });
   * if (sent.status === 'unknown') { ... }
   * ```
   */
  /**
   * Cancel a send made with `sendAt` before it fires. Throws
   * EMAIL_SEND_NOT_SCHEDULED once it has fired or was canceled.
   *
   * @example
   * ```ts
   * const { id } = await rekey.email.send({ template: 'finish_setup', to: { endUserId }, variables, sendAt: in24h });
   * await rekey.email.cancelSend(id); // they finished setup first
   * ```
   */
  cancelSend(id: string): Promise<EmailSendRecord> {
    return this.client.send('DELETE', `/api/v1/email/sends/${encodeURIComponent(id)}`);
  }

  getSend(by: { id: string } | { idempotencyKey: string }): Promise<EmailSendRecord> {
    return 'id' in by
      ? this.client.send('GET', `/api/v1/email/sends/${encodeURIComponent(by.id)}`)
      : this.client.send('GET', `/api/v1/email/sends?idempotencyKey=${encodeURIComponent(by.idempotencyKey)}`);
  }
}

/**
 * Prepaid credits, the "lead pack" / pay-as-you-go drawdown model. The
 * customer's backend grants credits (by selling a CREDIT-kind plan, which
 * grants automatically on payment) and draws them down per unit consumed.
 *
 * All calls are server-to-server (secret key) and scoped to a `CreditSubject`,
 * an end-user's personal balance, or an organization's shared pool.
 */
class CreditsClient {
  constructor(private readonly client: Rekey) {}

  /** Current spendable balance for a subject (end-user or org); 0 if none. */
  getBalance(subject: CreditSubject): Promise<CreditBalanceDto> {
    return this.client.send('GET', `/api/v1/credits/balance?${creditSubjectQuery(subject)}`);
  }

  /**
   * Deduct credits from a subject (end-user or org pool). Throws `RekeyError`
   * `code: "CREDITS_INSUFFICIENT"` (HTTP 402) when the balance is too low.
   *
   * Pass `idempotencyKey` (e.g. the lead id) so a retried call never
   * double-charges, a repeat returns the original result with `applied: false`.
   */
  consume(input: ConsumeCreditsRequest & CreditSubject): Promise<ConsumeCreditsResultDto> {
    return this.client.send('POST', '/api/v1/credits/consume', input);
  }

  /**
   * Ledger entries for a subject, newest first. Pass `offset` to page back
   * through the full append-only history (the ledger grows for the life of a
   * subject); `limit` is capped at 200 server-side.
   */
  listLedger(
    subject: CreditSubject,
    limit?: number,
    offset?: number,
  ): Promise<Paged<CreditLedgerEntryDto>> {
    const params = new URLSearchParams(creditSubjectQuery(subject));
    if (limit !== undefined) params.set('limit', String(limit));
    if (offset !== undefined) params.set('offset', String(offset));
    return this.client.send('GET', `/api/v1/credits/ledger?${params.toString()}`);
  }

  /**
   * Grant credits to an end-user or organization pool with the Application
   * key. Needs a key minted with the elevated `credits:grant` scope named:
   * `*` does not include it, so a default key gets 403
   * `API_KEY_SCOPE_INSUFFICIENT`.
   *
   * `idempotencyKey` is required; a repeat returns the original entry with
   * `applied: false` and grants nothing. `amount` is 1 to 1,000,000 per call.
   *
   * @example
   * ```ts
   * await rekey.credits.grant({ endUserId, amount: 500, idempotencyKey: `referral:${referralId}` });
   * ```
   */
  grant(input: KeyGrantCreditsRequest): Promise<ConsumeCreditsResultDto> {
    return this.client.send('POST', '/api/v1/credits/grant', input);
  }

  /**
   * The signed-in end-user's own credit ledger, newest first (the active
   * organization's pool in an Application that bills organizations, or the one
   * `{ organizationId }` names, member-only). Entries carry no `metadata`.
   */
  listMyLedger(
    accessToken: string,
    opts?: { organizationId?: string; limit?: number; offset?: number },
  ): Promise<Paged<SelfCreditLedgerEntryDto>> {
    const q = new URLSearchParams();
    if (opts?.organizationId) q.set('organizationId', opts.organizationId);
    if (opts?.limit !== undefined) q.set('limit', String(opts.limit));
    if (opts?.offset !== undefined) q.set('offset', String(opts.offset));
    const qs = q.toString() ? `?${q.toString()}` : '';
    return this.client.send('GET', `/api/v1/credits/me/ledger${qs}`, undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }
}

/**
 * `?include=` for the current-user routes, deduplicated. The API ignores order
 * and duplicates too; this keeps the URL short and stable for caching.
 */
function meIncludeQuery(include: readonly MeInclude[] | undefined): string {
  const values = [...new Set(include ?? [])];
  return values.length > 0 ? `?include=${values.join(',')}` : '';
}

/** What an end-user (or org) is entitled to right now, from active subs. */
export interface EntitlementsDto {
  /** Feature flags + numeric limits, keyed by code. Gate your app on these. */
  features: Record<string, boolean | number | string>;
  /** The raw resolved entitlement rows (all kinds). */
  entitlements: Array<{
    kind: 'FEATURE' | 'CREDIT' | 'LICENSE' | 'USAGE';
    key: string;
    valueType: 'BOOL' | 'INT' | 'STRING' | null;
    value: string | null;
    quantity: number | null;
    licenseKind: 'PERPETUAL' | 'TIMED' | 'SEATS' | null;
    rollover: boolean;
  }>;
  /** Live credit balance for the resolved subject. */
  creditBalance: number;
}

/**
 * Load Node's crypto lazily, from an ESM module.
 *
 * This is deliberately `createRequire` and not a bare `require`. The package is
 * `"type": "module"` with ESM-only `exports`, so in the built `dist` a bare
 * `require` is simply not defined, `verifyWebhookSignature` and the RS256 path
 * of `verifyAccessToken` threw `ReferenceError: require is not defined` for
 * every consumer who installed from npm, in every published version.
 *
 * It went unnoticed because `node -e` defines `globalThis.require`, so the
 * failure does not reproduce in a one-liner, only in a real `.mjs`, `.cjs`, or
 * `"type": "module"` package, which is to say only in real use. The tests
 * exercise the TypeScript source rather than the built ESM artifact, so they
 * never saw it either.
 *
 * The laziness is still worth keeping: signature verification is the one place
 * this SDK needs crypto, and importing it at module scope would break the edge
 * runtimes that can otherwise use the rest of the client.
 */
function nodeCrypto(): typeof import('node:crypto') {
  // `process.getBuiltinModule` (Node 22.3+, and this package's floor is 22)
  // resolves a builtin synchronously with NO static import, which is the
  // whole point. The previous fix used `createRequire`, correct for CJS
  // interop but imported from 'node:module' at module scope, so merely
  // IMPORTING the package failed on edge runtimes with
  // `Failed to load external module node:module`. That defeated the laziness
  // this function's own comment says it exists to preserve: before, edge
  // consumers could import the client and use every fetch-based method, and
  // only calling signature verification would fail.
  const get = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process
    ?.getBuiltinModule;
  const mod = typeof get === 'function' ? get('node:crypto') : undefined;
  if (!mod) {
    throw new Error(
      'Signature verification needs Node crypto, which is unavailable in this runtime. ' +
        'Run verifyWebhookSignature / verifyAccessToken (RS256) on a Node server, not an edge runtime.',
    );
  }
  return mod as typeof import('node:crypto');
}

/**
 * Verify the HMAC signature on an inbound webhook from Rekey. Returns
 * `true` only when (a) the timestamp is fresh (within `toleranceSeconds`,
 * default 300) AND (b) the signature matches a constant-time compare.
 *
 * Use against the `X-Rekey-Signature` header and the raw request body
 * BYTES (not the parsed JSON, any reserialization breaks the HMAC).
 *
 * @example
 * ```ts
 * import { verifyWebhookSignature } from '@rekey.dev/node';
 *
 * app.post('/webhooks/rekey', { config: { rawBody: true } }, (req) => {
 *   const ok = verifyWebhookSignature({
 *     header: req.headers['x-rekey-signature'] as string,
 *     payload: req.rawBody!,
 *     secret: process.env.REKEY_WEBHOOK_SECRET!,
 *   });
 *   if (!ok) return reply.status(401).send({ error: 'bad signature' });
 *   // safe to act on req.body
 * });
 * ```
 */
export function verifyWebhookSignature(args: {
  header: string | null | undefined;
  payload: string | Buffer;
  secret: string;
  toleranceSeconds?: number;
  now?: () => number;
}): boolean {
  if (!args.header) return false;
  const tolerance = (args.toleranceSeconds ?? 300) * 1000;
  const nowMs = args.now ? args.now() : Date.now();

  const parts = args.header.split(',').reduce<Record<string, string>>((acc, p) => {
    const [k, v] = p.split('=', 2);
    if (k && v) acc[k.trim()] = v.trim();
    return acc;
  }, {});
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!Number.isFinite(t) || !v1) return false;
  if (Math.abs(nowMs - t * 1000) > tolerance) return false;

  const { createHmac, timingSafeEqual } = nodeCrypto();
  const body =
    typeof args.payload === 'string' ? Buffer.from(args.payload, 'utf8') : args.payload;
  const signed = `${t}.${body.toString('utf8')}`;
  const expected = createHmac('sha256', args.secret).update(signed).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(v1, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// ============================================================================
// Offline access-token verification (JWKS / RS256)
// ============================================================================

/** Verified claims of an RS256 end-user access token. */
export interface VerifiedAccessTokenClaims {
  /** Always `"eu_access"`, other token types are refused. */
  typ: 'eu_access';
  /** EndUser id. */
  sub: string;
  /** Application the token is bound to, check it against YOUR application id. */
  applicationId: string;
  /** Active organization id, when the session is acting as an org. */
  oid?: string;
  /** Operator id when this is an impersonation session (treat with care). */
  imp?: string;
  /**
   * Refresh-token family this access token belongs to, the `sid` claim.
   *
   * Optional because the API only mints it when the session flow supplies one
   * (see `issueUserAccessToken`), so treat an absent `sid` as "this deployment
   * or flow did not bind one", never as a session that ended.
   *
   * Offline verification cannot see a revocation, the whole point of not
   * calling the API. Use this to correlate a token with your own record of the
   * session, so you can drop one you already know is gone.
   */
  sid?: string;
  /**
   * Device this session is bound to, the `dev` claim. Present only when the
   * sign-in bound a device.
   *
   * This is the id that matches a row from `devices.listMine()`, so a client
   * can mark "this device" in its own device list, and the id to pass to
   * `devices.releaseMine()` to sign the CURRENT machine out.
   */
  dev?: string;
  /** App `tokenGeneration` at mint time (the API checks this; offline can't). */
  gen?: number;
  iat: number;
  exp: number;
}

export interface VerifyAccessTokenOptions {
  /**
   * The Application this token must belong to. **Required.**
   *
   * This helper verifies RS256 tokens against the deployment's JWKS, and the
   * RS256 keypair is deployment-wide, `SigningKey` has no `applicationId`
   * column, and `eu_access` tokens carry no `iss`/`aud`. So a token minted for
   * ANY Application on the same deployment is cryptographically valid here.
   * Without this, a multi-app self-host accepts another Application's end-user
   * as its own.
   *
   * (The HS256 default path is not affected: that key is derived per
   * Application as `HMAC-SHA256(JWT_SECRET, applicationId:tokenGeneration)`, so
   * a foreign token fails the signature. This is the RS256 opt-in only, which
   * is exactly the path this function exists for.)
   *
   * Required rather than optional-with-a-warning: a security check nobody is
   * forced to make is one most callers will not make, and the docblock used to
   * tell them to compare `claims.applicationId` afterwards, which made the
   * shortest correct path the insecure one. 2.0.0 is not out yet, so this
   * breaks rc callers rather than a stable contract.
   */
  applicationId: string;
  /**
   * URL of the deployment's JWKS, `https://<your-rekey>/.well-known/jwks.json`.
   * Fetched lazily and cached in-process for `cacheTtlMs` (default 5 minutes);
   * an unknown `kid` triggers one immediate refetch so freshly rotated keys
   * are picked up without waiting out the TTL.
   */
  jwksUrl?: string;
  /** Pre-fetched key set, skips all network access. Takes precedence over `jwksUrl`. */
  jwks?: JwksDto;
  /** Optional fetch override (test stubs, custom agents). */
  fetch?: typeof fetch;
  /** JWKS cache lifetime in ms when using `jwksUrl`. Default 300 000 (5 min). */
  cacheTtlMs?: number;
  /**
   * Deadline for the JWKS fetch, in ms. Default {@link DEFAULT_TIMEOUT_MS}
   * (10 000); `0` disables. This one matters more than most: token
   * verification usually sits in a hot request path, and an unreachable JWKS
   * host would otherwise stall it for undici's five-minute header timeout.
   * Pass a pre-fetched `jwks` to skip the network entirely.
   */
  timeoutMs?: number | undefined;
  /** Abort signal for the JWKS fetch. Composed with the deadline. */
  signal?: AbortSignal | undefined;
  /** Clock override for tests. Returns ms since epoch. */
  now?: () => number;
}

const jwksCache = new Map<string, { jwks: JwksDto; fetchedAt: number }>();
const jwksRefetchedAt = new Map<string, number>();

/** @internal Test hook, drop cached JWKS responses. */
export function _clearJwksCacheForTests(): void {
  jwksCache.clear();
  jwksRefetchedAt.clear();
}

function b64urlJson<T>(segment: string): T {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as T;
}

type JwksSource = Pick<VerifyAccessTokenOptions, 'jwksUrl' | 'jwks' | 'fetch' | 'cacheTtlMs' | 'timeoutMs' | 'signal'>;

async function loadJwks(
  options: JwksSource,
  forceRefetch: boolean,
): Promise<JwksDto> {
  if (options.jwks) return options.jwks;
  const url = options.jwksUrl;
  if (!url) {
    throw new RekeyError({
      code: 'CONFIG_MISSING_JWKS',
      message: 'verifyAccessToken requires either `jwksUrl` or a pre-fetched `jwks`.',
      fix: 'Pass `jwksUrl: "https://<your-rekey>/.well-known/jwks.json"`.',
    });
  }
  const ttl = options.cacheTtlMs ?? 5 * 60 * 1000;
  const cached = jwksCache.get(url);
  if (cached && !forceRefetch && Date.now() - cached.fetchedAt <= ttl) return cached.jwks;

  const fetchImpl = options.fetch ?? fetch;
  const deadline = createDeadline(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, undefined, options.signal);
  let res: Response;
  try {
    res = await fetchImpl(url, deadline.signal ? { signal: deadline.signal } : {});
  } catch (cause) {
    throw transportError(cause, deadline, 'GET', url);
  }
  if (!res.ok) {
    throw new RekeyError({
      code: 'JWKS_FETCH_FAILED',
      message: `Fetching the JWKS from ${url} failed with status ${res.status}.`,
      fix: 'Check the URL points at your Rekey deployment’s /.well-known/jwks.json.',
      statusCode: res.status,
    });
  }
  let jwks: JwksDto;
  try {
    jwks = (await res.json()) as JwksDto;
  } catch (cause) {
    if (isAbortError(cause)) throw transportError(cause, deadline, 'GET', url);
    throw new RekeyError({
      code: 'JWKS_FETCH_FAILED',
      message: `The JWKS endpoint at ${url} did not return JSON.`,
      fix: 'Check the URL points at /.well-known/jwks.json, not an HTML error page.',
      cause,
    });
  }
  if (!jwks || !Array.isArray(jwks.keys)) {
    throw new RekeyError({
      code: 'JWKS_FETCH_FAILED',
      message: 'The JWKS endpoint did not return a `{ keys: [...] }` body.',
      fix: 'Check the URL points at /.well-known/jwks.json, not another route.',
    });
  }
  jwksCache.set(url, { jwks, fetchedAt: Date.now() });
  return jwks;
}

/**
 * @internal The key named `kid`, with one refetch when the cached set lacks it
 * (a key rotated in since). `minRefetchIntervalMs` keeps a caller who sends
 * made-up `kid`s from turning every request into a fetch.
 */
export async function _findJwksKey(
  kid: string,
  options: JwksSource & { minRefetchIntervalMs?: number },
): Promise<JwkRsaPublic | undefined> {
  const named = (jwks: JwksDto): JwkRsaPublic | undefined => jwks.keys.find((k) => k.kid === kid);
  const known = named(await loadJwks(options, false));
  const url = options.jwksUrl;
  if (known || options.jwks || !url) return known;
  const sinceRefetch = Date.now() - (jwksRefetchedAt.get(url) ?? 0);
  if (sinceRefetch < (options.minRefetchIntervalMs ?? 0)) return undefined;
  jwksRefetchedAt.set(url, Date.now());
  return named(await loadJwks(options, true));
}

/**
 * Verify an end-user ACCESS token **offline**, no round-trip to the Rekey
 * API. Works only for Applications that opted into RS256 tokens
 * (`authConfig.tokenAlg = "RS256"`, Panel → Application → Auth); the default
 * HS256 tokens are symmetric and can only be verified by the API itself
 * (use `rekey.auth.getCurrentUser(token)` for those).
 *
 * Checks performed (same posture as the API's verifier):
 *   - header `alg` must be `RS256` and `kid` must exist in the JWKS,
 *     a strict allowlist, immune to alg-confusion;
 *   - RSA-SHA256 signature against that public key;
 *   - `exp` in the future, `typ === "eu_access"` (refresh/MFA/MCP tokens
 *     are refused), `sub` + `applicationId` present.
 *
 * What it CANNOT check offline: the app's `tokenGeneration` kill-switch and
 * user deletion. The 15-minute access lifetime bounds both; for hard
 * revocation guarantees keep using `auth.getCurrentUser`.
 *
 * Nor can it see any server-side revocation: a locally verified token stays
 * valid until it expires, even after sign-out everywhere, a password change,
 * a session revoke or a device release. Call the API when immediate
 * revocation matters.
 *
 * Node-only (uses `node:crypto`). Returns the verified claims; throws
 * `RekeyError` on any failure.
 *
 * @example Express/Fastify middleware at the edge
 * ```ts
 * import { verifyAccessToken } from '@rekey.dev/node';
 *
 * const claims = await verifyAccessToken(req.headers['x-rekey-user-token'], {
 *   applicationId: MY_APP_ID,
 *   jwksUrl: 'https://rekey.example.com/.well-known/jwks.json',
 * });
 * req.userId = claims.sub;
 * ```
 *
 * `applicationId` is required and checked inside this function. The RS256
 * keypair is deployment-wide and `eu_access` tokens carry no `iss`/`aud`, so
 * without it a token minted for any other Application on the same deployment
 * verifies here with a perfectly valid signature. This example used to show
 * the comparison being done by the caller afterwards, which is precisely why
 * it moved inside: the shortest correct path should not be the one nobody
 * takes.
 *
 * @throws {RekeyError} `TOKEN_ALG_NOT_RS256`, token is HS256 (app hasn't opted in) or another alg.
 * @throws {RekeyError} `TOKEN_KID_UNKNOWN`, `kid` not in the JWKS (forged, or key deleted).
 * @throws {RekeyError} `USER_TOKEN_EXPIRED`, `exp` passed; refresh the session.
 * @throws {RekeyError} `USER_TOKEN_INVALID`, malformed, bad signature, or wrong `typ`.
 */
export async function verifyAccessToken(
  token: string,
  options: VerifyAccessTokenOptions,
): Promise<VerifiedAccessTokenClaims> {
  const invalid = (message: string): RekeyError =>
    new RekeyError({
      code: 'USER_TOKEN_INVALID',
      message,
      fix: 'Have the user sign in again to obtain a fresh token.',
      statusCode: 401,
    });

  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw invalid('The token is not a three-part JWT.');
  }

  let header: { alg?: unknown; kid?: unknown };
  let payload: Record<string, unknown>;
  try {
    header = b64urlJson(parts[0]);
    payload = b64urlJson(parts[1]);
  } catch {
    throw invalid('The token header/payload is not valid base64url JSON.');
  }

  // Strict alg allowlist, this helper verifies RS256 ONLY. HS256 tokens are
  // symmetric (the verifying key can also MINT tokens), so they are never
  // verified client-side.
  if (header.alg !== 'RS256') {
    throw new RekeyError({
      code: 'TOKEN_ALG_NOT_RS256',
      message: `Offline verification supports RS256 tokens only (got alg=${String(header.alg)}).`,
      fix: 'Enable RS256 for the Application (authConfig.tokenAlg) or verify via auth.getCurrentUser().',
      statusCode: 401,
    });
  }
  if (typeof header.kid !== 'string' || header.kid.length === 0) {
    throw invalid('RS256 token is missing the `kid` header.');
  }

  const jwk = await _findJwksKey(header.kid, options);
  if (!jwk) {
    throw new RekeyError({
      code: 'TOKEN_KID_UNKNOWN',
      message: `No JWKS key matches the token's kid (${header.kid}).`,
      fix: 'The token may be forged, or its signing key was deleted after rotation. Re-authenticate the user.',
      statusCode: 401,
    });
  }

  // Lazy-load node:crypto (same posture as verifyWebhookSignature), keeps
  // the import graph clean for bundlers that tree-shake this helper away.
  const { createPublicKey, verify } = nodeCrypto();
  let signatureOk: boolean;
  try {
    const publicKey = createPublicKey({ key: { kty: jwk.kty, n: jwk.n, e: jwk.e }, format: 'jwk' });
    signatureOk = verify(
      'sha256',
      Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
      publicKey,
      Buffer.from(parts[2], 'base64url'),
    );
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) throw invalid('The token signature does not verify against the JWKS key.');

  // Claims, mirror the API's verifier: typ is load-bearing, exp is enforced.
  if (payload.typ !== 'eu_access') {
    throw invalid(`Token typ is ${JSON.stringify(payload.typ)}, expected "eu_access".`);
  }
  if (typeof payload.sub !== 'string' || typeof payload.applicationId !== 'string') {
    throw invalid('Token is missing the sub/applicationId claims.');
  }

  // Bind the token to ONE Application. The signing key is deployment-wide and
  // `eu_access` carries no `iss`/`aud`, so a token minted for a different
  // Application on the same deployment is cryptographically valid here, on a
  // multi-app self-host that means accepting someone else's end-user as your
  // own. The API does compare this server-side; the SDK left it to the caller
  // and documented it as a follow-up step, which made the shortest correct
  // path the one nobody takes.
  if (payload.applicationId !== options.applicationId) {
    throw invalid('Token was issued for a different Application.');
  }

  const nowSec = Math.floor((options.now ? options.now() : Date.now()) / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    throw new RekeyError({
      code: 'USER_TOKEN_EXPIRED',
      message: 'The access token has expired.',
      fix: 'Refresh the session (auth.refresh) or have the user sign in again.',
      statusCode: 401,
    });
  }

  return payload as unknown as VerifiedAccessTokenClaims;
}

class BillingClient {
  constructor(private readonly client: Rekey) {}

  /**
   * List the calling Application's active plans. Public, pricing pages
   * typically render straight from this. Application API key only; no
   * user JWT needed.
   *
   * Each plan carries `price`: the price this buyer would be charged,
   * resolved by the function checkout uses. Render `price.formatted` and do
   * no arithmetic of your own. `price` is null for a plan with no flat price
   * (a free plan, a usage plan). `prices` lists every price the plan sells
   * at; it is there to show what exists, not for picking one yourself, because
   * a price you pick is not the price checkout charges.
   *
   * Say who the buyer is and `price` follows:
   *
   * - `country` (ISO 3166-1 alpha-2): the price for a buyer there. Without it
   *   the `visitorCountryHint` on the client is used, as at checkout.
   * - `accessToken`: a signed-in buyer who already pays in a currency is shown
   *   that currency, which is what their next checkout charges.
   *
   * `price.reason` says why: `bound`, `country`, `default`, or `fallback` when
   * the price selected for the buyer cannot be charged and the default one is
   * shown instead.
   *
   * `checkout.ready` is false when a buyer sent to checkout for the plan would
   * be refused, so a pricing page can show it as unavailable. Why is on the
   * operator plan list, not here. Keep the free tier in: with no provider
   * connected it reads `ready: false` and still applies to every signed-in user.
   *
   * @example
   * ```ts
   * const { items } = await rekey.billing.getPlans(undefined, { country: 'IN', accessToken });
   * for (const plan of items) {
   *   console.log(plan.name, plan.price ? plan.price.formatted : plan.isFree ? 'Free' : 'Usage based');
   * }
   * ```
   */
  getPlans(page?: ListPage, opts?: { country?: string; accessToken?: string }): Promise<PublicPlanPage> {
    const query = new URLSearchParams();
    if (page?.limit !== undefined) query.set('limit', String(page.limit));
    if (page?.offset !== undefined) query.set('offset', String(page.offset));
    if (opts?.country) query.set('country', opts.country.toUpperCase());
    const search = query.toString();
    return this.client.send(
      'GET',
      `/api/v1/billing/plans${search ? `?${search}` : ''}`,
      undefined,
      opts?.accessToken ? { 'X-Rekey-User-Token': opts.accessToken } : undefined,
    );
  }

  /**
   * Fetch the current end-user's active subscription, or `null` if they
   * have none. Returns the most recent ACTIVE / PENDING / PAST_DUE row.
   *
   * Pass the user's access token (the SDK puts it in `X-Rekey-User-Token`).
   *
   * `opts.includeEnded` falls back to the most recent CANCELED/EXPIRED
   * subscription **only when the answer would otherwise be null**, for a
   * billing page that has to tell a former subscriber what they were on and
   * when it ended, rather than showing them the same blank state as somebody
   * who never subscribed. It can never replace a live subscription, so it is
   * safe to add to an existing call; it is off by default all the same,
   * because an entitlement check wants the strict question.
   *
   * `opts.organizationId` reads an organization's subscription instead of the
   * user's own on an org-billed app. The caller must be a member.
   *
   * A buyer can hold several live subscriptions; this returns one (a
   * recurring paid plan, then a one-time purchase such as a credit pack, then
   * the free tier; the newest within each). {@link listSubscriptions}
   * returns them all. No `metadata` on this end-user view.
   *
   * `price` is what this subscriber pays each period: the price their
   * checkout, grant or import fixed, which can differ from the plan's default
   * price. Render `price.formatted`. It is null for a plan with no flat price
   * and for a checkout that has not been paid yet.
   */
  getSubscription(
    accessToken: string,
    opts?: { organizationId?: string; includeEnded?: boolean },
  ): Promise<SelfSubscriptionDto | null> {
    const qs = new URLSearchParams();
    if (opts?.organizationId) qs.set('organizationId', opts.organizationId);
    if (opts?.includeEnded) qs.set('includeEnded', 'true');
    const query = qs.toString();
    const suffix = query ? `?${query}` : '';
    return this.client.send('GET', `/api/v1/billing/subscription${suffix}`, undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * Every live (ACTIVE, TRIALING, PAST_DUE) subscription of the user, or of
   * `opts.organizationId` (member-only), with the one {@link getSubscription}
   * returns first. Check it before offering a checkout, so a buyer is never
   * offered a plan they already hold.
   *
   * Subscriptions paused at their provider follow the live ones, with
   * `status: 'PENDING'` and a `providerSubId`. They grant nothing but resume
   * billing at the provider, so offer to cancel them, never to buy that plan
   * again (checkout refuses it with `BILLING_SUBSCRIPTION_PAUSED`).
   *
   * @example
   * ```ts
   * const { items } = await rekey.billing.listSubscriptions(userAccessToken);
   * const held = new Set(items.map((s) => s.planId));
   * ```
   */
  listSubscriptions(
    accessToken: string,
    opts?: { organizationId?: string },
  ): Promise<{ items: SelfSubscriptionDto[] }> {
    const suffix = opts?.organizationId ? `?organizationId=${encodeURIComponent(opts.organizationId)}` : '';
    return this.client.send('GET', `/api/v1/billing/subscriptions${suffix}`, undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * Start a hosted-checkout session. Returns the URL to redirect the user
   * to and the local PENDING Subscription row. Subscription activation
   * happens via the provider's webhook, not synchronously here.
   *
   * Pass `couponCode` to apply a discount. The whole checkout fails if the
   * coupon doesn't validate (typed `RekeyError` with the precise reason).
   *
   * A buyer who has already used their free trial is refused with
   * `BILLING_TRIAL_ALREADY_USED` (409). The escape hatch is
   * `allowWithoutTrial: true` AND a fresh `Idempotency-Key`, but send it only
   * after the buyer has been told they are paying today. Read
   * {@link getTrialEligibility} and render the paid price instead of retrying
   * blindly: a buyer who merely abandoned a trial checkout still reads
   * `eligible: true`, and acknowledging on their behalf charges them today for
   * the trial the next checkout was about to grant.
   *
   * If the Application's billing subject is **org** (Panel → your product →
   * Settings → Billing setup → Defaults), an individual can't hold a subscription, you MUST
   * pass `organizationId` of a team the user owns/admins. Omitting it throws
   * `RekeyError` `code: "BILLING_ORGANIZATION_REQUIRED"`.
   *
   * `successUrl` and `cancelUrl` should be on an origin the Application has
   * registered (its App URL or a redirect URL). One that is not still works
   * today but comes back in `warnings` as `CHECKOUT_RETURN_URL_UNREGISTERED`,
   * and the next minor release refuses it. A non-http(s) URL is refused now.
   *
   * This call comes from your server, so Rekey cannot see where the buyer is.
   * Tell it one of two ways, or the router ignores per-country provider
   * settings and an Indian buyer is not sent to Razorpay:
   *
   * - `rekey.with({ visitorCountryHint })` with your platform's geo header.
   *   It routes the provider. It selects the plan's local price only when the
   *   Application's `billingConfig.localPrices` is `any`; under the default
   *   (`trusted`) the buyer is charged the default price. In Astro,
   *   `visitorClient(context)` from `@rekey.dev/astro` returns a client with
   *   the hint already set. In Next.js nothing sets it for a checkout: call
   *   `visitorCountryHint()` from `@rekey.dev/nextjs/server` and pass the
   *   result to `rekey.with` yourself, as in the second example.
   * - `country` (ISO 3166-1 alpha-2) here. It is trusted, so it also selects
   *   the plan's local price under either setting. Pass it only from
   *   something the buyer cannot write, such as a verified billing address: a
   *   geo header can be forged by a buyer who reaches your origin directly.
   *
   * A plan can carry prices in more than one currency. Leave `currency` off and
   * Rekey picks the price for the buyer's country, falling back to the plan's
   * default price. Pass `currency` (ISO 4217) to choose the price yourself, for
   * example to charge what your pricing page showed. It is honoured from a
   * server holding the secret key only: the same field sent with a publishable
   * key is refused with `BILLING_CURRENCY_NOT_ALLOWED`, so never forward a
   * currency a browser posted. A buyer who already subscribes in one currency
   * keeps it: asking for another is refused with `BILLING_CURRENCY_CONFLICT`.
   *
   * The result's `price` is always the price charged. When no enabled provider
   * can charge the price selected for the buyer, the checkout charges the
   * plan's default price instead and `priceFallback` says so, with both
   * prices. Tell the buyer before you redirect them; `priceFallbackMessage`
   * writes the sentence. When it is a `currency` you named that cannot be
   * charged, `onUnavailableCurrency` decides: `'fallback'` charges the default
   * price, `'refuse'` makes the call throw `BILLING_NO_PROVIDER_FOR_CURRENCY`.
   * Leave it out and the Application's own default applies
   * (`billingConfig.onUnavailableCurrency`, `'fallback'` unless the operator
   * changed it). What you pass here wins over that default.
   *
   * The country travels in `country` or in the client's `visitorCountryHint`
   * and nowhere else. A request carrying the removed `x-country` header is
   * refused with `BILLING_FIELD_REMOVED`.
   *
   * @example
   * ```ts
   * // Express behind Cloudflare. On Vercel read `x-vercel-ip-country`.
   * const scoped = rekey.with({ visitorCountryHint: req.get('cf-ipcountry') });
   * const { url, discountAmount } = await scoped.billing.createCheckout(userAccessToken, {
   *   planSlug: 'pro_monthly',
   *   successUrl: 'https://yourapp.com/billing?status=ok',
   *   cancelUrl:  'https://yourapp.com/billing?status=cancel',
   *   couponCode: 'LAUNCH50', // optional
   * });
   * res.redirect(url);
   * ```
   *
   * @example
   * ```ts
   * // Next.js server action. `rekey` is your own client:
   * // new Rekey({ apiUrl: process.env.REKEY_URL!, secretKey: process.env.REKEY_SECRET! })
   * import { visitorCountryHint } from '@rekey.dev/nextjs/server';
   *
   * const scoped = rekey.with({ visitorCountryHint: await visitorCountryHint() });
   * const { url } = await scoped.billing.createCheckout(userAccessToken, {
   *   planSlug: 'pro_monthly',
   *   successUrl: 'https://yourapp.com/billing?status=ok',
   *   cancelUrl:  'https://yourapp.com/billing?status=cancel',
   * });
   * ```
   *
   * @example
   * ```ts
   * // Charge the plan's INR price, decided on your server.
   * const checkout = await rekey.billing.createCheckout(userAccessToken, {
   *   planSlug: 'pro',
   *   currency: 'INR',
   *   successUrl: 'https://yourapp.com/billing?status=ok',
   *   cancelUrl:  'https://yourapp.com/billing?status=cancel',
   * });
   * if (checkout.priceFallback) {
   *   // 'Prices in INR are not available yet. You will pay $19.00.'
   *   await confirmWithBuyer(priceFallbackMessage(checkout.priceFallback));
   * }
   * res.redirect(checkout.url);
   * ```
   *
   * @throws {RekeyError} `BILLING_CURRENCY_CONFLICT` (409), `BILLING_NO_PROVIDER_FOR_CURRENCY`,
   * `BILLING_PLAN_CURRENCY_UNAVAILABLE`, `BILLING_CURRENCY_NOT_ALLOWED`, `BILLING_FIELD_REMOVED`,
   * `COUPON_CURRENCY_NOT_COVERED` and the other coupon codes {@link validateCoupon} lists.
   */
  createCheckout(
    accessToken: string,
    input: CreateCheckoutRequest & { couponCode?: string },
  ): Promise<CheckoutResultDto> {
    return this.client.send('POST', '/api/v1/billing/checkout', input, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * Start a checkout for a buyer who is not signed in. Sells one-time licence
   * plans, through Stripe, when the Application has `billingConfig.guestCheckout`
   * on. Stripe asks the buyer for their email address; once the payment is
   * confirmed the account with that address is found or created, and the
   * licence key is emailed there.
   *
   * Checkouts are limited per network address. Scope the client to the
   * visitor's with `clientIp`, or every buyer counts as your server.
   *
   * @example
   * ```ts
   * const { url } = await rekey.with({ clientIp: req.ip }).billing.createGuestCheckout({
   *   planSlug: 'pro',
   *   successUrl: 'https://example.com/thanks',
   *   cancelUrl: 'https://example.com/pricing',
   * });
   * res.redirect(url);
   * ```
   *
   * @throws {RekeyError} `BILLING_GUEST_CHECKOUT_DISABLED` (403),
   * `BILLING_GUEST_CHECKOUT_PLAN_UNSUPPORTED`, `BILLING_GUEST_CHECKOUT_UNSUPPORTED`,
   * `COUPON_NOT_FOR_GUESTS`, `CHECKOUT_RATE_LIMITED` (429).
   */
  createGuestCheckout(input: CreateGuestCheckoutRequest): Promise<GuestCheckoutResultDto> {
    return this.client.send('POST', '/api/v1/billing/checkout/guest', input);
  }

  /**
   * Put the calling end-user on the Application's free tier
   * (`billingConfig.defaultPlanSlug`). No payment provider is involved and none
   * needs to be configured: the plan costs nothing.
   *
   * This is how a freemium product hands a new signup their included credits,
   * licence or quota. `defaultPlanSlug` alone covers only the read-time half
   * (feature flags and included usage); CREDIT and LICENSE entitlements are
   * stateful and need a real subscription, which is what this creates.
   *
   * **Idempotent**, and the answer says which happened: `activated: true` is a
   * first activation (201, `subscription.activated` emitted), `activated:
   * false` means they were already entitled and nothing was written,
   * re-provisioned or re-announced.
   *
   * `subscription` is null when the plan carries only FEATURE or USAGE
   * entitlements and this user already holds it for another beneficiary: the
   * requested one is on the free tier at read time, with no row of its own.
   *
   * Pass `organizationId` on an org-billed Application; the caller must be an
   * OWNER or ADMIN of it. Omit it and the session's active organization is used.
   *
   * @throws {RekeyError} `BILLING_NO_FREE_PLAN` (404) when the Application
   * nominates no default plan; `BILLING_FREE_PLAN_NOT_FREE` (409) when that
   * plan charges money, use {@link createCheckout} instead;
   * `BILLING_FREE_TIER_ALREADY_CLAIMED` (409) when the plan grants credits or a
   * licence and this caller already claimed it for a different beneficiary.
   *
   * @example
   * ```ts
   * const { subscription, activated } = await rekey.billing.subscribe(accessToken);
   * if (activated && subscription) welcomeWithStarterCredits(subscription);
   * ```
   */
  async subscribe(
    accessToken: string,
    input: { organizationId?: string; planSlug?: string } = {},
  ): Promise<{ subscription: SelfSubscriptionDto | null; activated: boolean }> {
    const { data, status } = await this.client.sendWithStatus<SelfSubscriptionDto | null>(
      'POST',
      '/api/v1/billing/subscribe',
      {
        ...(input.organizationId !== undefined && { organizationId: input.organizationId }),
        ...(input.planSlug !== undefined && { planSlug: input.planSlug }),
      },
      { 'X-Rekey-User-Token': accessToken },
    );
    // 201 = activated now, 200 = already on it. The body is the same row in
    // both cases, so the status is the only place this distinction lives.
    return { subscription: data, activated: status === 201 };
  }

  /**
   * Whether THIS buyer may start each plan's free trial, under the
   * Application's `trialPolicy`.
   *
   * Read this before offering a trial: a buyer who is not eligible should be
   * shown the paid price, not a trial that checkout refuses with
   * `BILLING_TRIAL_ALREADY_USED`. Feed the result straight into
   * `<PricingTable trialEligibility={…}>` from `@rekey.dev/react`.
   *
   * **Advisory.** The authoritative decision is taken under a lock at checkout,
   * so two tabs can both read `eligible: true` and only one gets the trial.
   * Treat a 409 at checkout as normal, not as a contradiction.
   *
   * **Provider-dependent.** `PLAN_TRIAL_MISCONFIGURED` can be the resolved
   * provider's answer, so the response echoes `provider`; re-read this when the
   * buyer changes processor. Pass `country` (ISO 3166-1 alpha-2) to steer the
   * geo router the way {@link getProviders} does.
   *
   * @example
   * ```ts
   * const { items, policy } = await rekey.billing.getTrialEligibility(accessToken);
   * const pro = items.find((i) => i.planSlug === 'pro');
   * const label = pro?.eligible ? `Start ${pro.trialDays} days free` : 'Subscribe';
   * ```
   */
  getTrialEligibility(
    accessToken: string,
    opts?: {
      organizationId?: string;
      planSlug?: string;
      limit?: number;
      offset?: number;
      country?: string;
    },
  ): Promise<TrialEligibilityDto> {
    const q = new URLSearchParams();
    if (opts?.organizationId) q.set('organizationId', opts.organizationId);
    if (opts?.planSlug) q.set('planSlug', opts.planSlug);
    if (opts?.limit !== undefined) q.set('limit', String(opts.limit));
    if (opts?.offset !== undefined) q.set('offset', String(opts.offset));
    if (opts?.country) q.set('country', opts.country.toUpperCase());
    const query = q.toString();
    return this.client.send(
      'GET',
      `/api/v1/billing/trial-eligibility${query ? `?${query}` : ''}`,
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Validate a coupon for the current user against a plan, *without*
   * applying it. The quote is made at the price the checkout would charge:
   * render `formatted.discount` and `formatted.total`, which are written in
   * that price's currency.
   *
   * A coupon is judged in the currency charged. A fixed-amount coupon with no
   * amount in that currency, or a percentage limited to other currencies, is
   * refused with `COUPON_CURRENCY_NOT_COVERED`, here and at checkout. Nothing
   * is converted and the discount is never dropped silently: the buyer may
   * continue without the code. When `priceFallback` is set, the quote is for
   * the plan's default price because the price selected could not be charged.
   *
   * Send the same `country`, `currency`, `provider` and `organizationId` as
   * the checkout that follows. The preview is then priced and routed like that
   * checkout. Leave one out and the quote can be in another currency, or for a
   * provider the checkout will not use. The `visitorCountryHint` on the client
   * counts here as it does at checkout, so preview and check out through the
   * same scoped client.
   *
   * @example
   * ```ts
   * const buyer = { planSlug: 'pro', country: 'IN', organizationId: team.id };
   * const quote = await rekey.billing.validateCoupon(userAccessToken, { ...buyer, code: 'LAUNCH50' });
   * // quote.formatted.discount is '₹750.00' and quote.formatted.total is '₹749.00'
   * const { url } = await rekey.billing.createCheckout(userAccessToken, {
   *   ...buyer,
   *   couponCode: 'LAUNCH50',
   *   successUrl: 'https://yourapp.com/billing?status=ok',
   *   cancelUrl:  'https://yourapp.com/billing?status=cancel',
   * });
   * ```
   *
   * @throws {RekeyError} with one of `COUPON_NOT_FOUND` / `COUPON_INACTIVE`
   *   / `COUPON_NOT_YET_STARTED` / `COUPON_EXPIRED` / `COUPON_NOT_APPLICABLE`
   *   / `COUPON_CURRENCY_NOT_COVERED` / `COUPON_NO_DISCOUNT` /
   *   `COUPON_REDEMPTION_LIMIT_REACHED` /
   *   `COUPON_USER_LIMIT_REACHED`. Surface the message + fix to the user.
   */
  validateCoupon(
    accessToken: string,
    input: ValidateCouponRequest,
  ): Promise<ValidateCouponResultDto> {
    return this.client.send('POST', '/api/v1/billing/coupons/validate', input, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * List the billing providers enabled for this Application, in the order the
   * router prefers them for the buyer's country. `routedProvider` is the one a
   * checkout that names no provider is sent to.
   *
   * Pass the buyer's `country` (ISO 3166-1 alpha-2), or set
   * `visitorCountryHint` on the client with {@link Rekey.with}. This call
   * comes from your server, so Rekey cannot see where the buyer is: without
   * one of them, providers you restricted to a country (Razorpay for `IN`) are
   * never preferred.
   *
   * Pass `planSlug` when the list is for one plan. It then holds only the
   * providers a checkout of that plan accepts for this buyer, each judged at
   * the price that checkout would charge, and `routedProvider` is the one a
   * checkout of the plan that names no provider is sent to.
   *
   * Each provider lists `currencies`: the ones its account charges, chosen
   * from the provider's own list. An empty list means none.
   *
   * @example
   * ```ts
   * const { providers, routedProvider } = await rekey.billing.getProviders('IN');
   * // routedProvider === 'razorpay' when Razorpay's countries include IN
   * ```
   *
   * @example
   * ```ts
   * const forPro = await rekey.billing.getProviders(undefined, { planSlug: 'pro' });
   * ```
   */
  getProviders(country?: string, opts?: { planSlug?: string }): Promise<ProvidersListDto> {
    const query = new URLSearchParams();
    const code = country ? country.toUpperCase() : undefined;
    if (code) query.set('country', code);
    if (opts?.planSlug) query.set('planSlug', opts.planSlug);
    const search = query.toString();
    return this.client.send('GET', `/api/v1/billing/providers${search ? `?${search}` : ''}`);
  }

  /**
   * Resolve the calling end-user's current entitlements, feature flags +
   * limits, the live credit balance, and the raw entitlement list, unioned
   * across their active subscriptions (and subscriptions of orgs they belong
   * to). Pass `{ organizationId }` (member-only) for that org's view + shared
   * pool. Gate your app's features on `features`.
   *
   * @example
   * ```ts
   * const { features } = await rekey.billing.getEntitlements(userAccessToken);
   * if (features.advanced_reporting) renderReportingTab();
   * ```
   */
  getEntitlements(accessToken: string, opts?: { organizationId?: string }): Promise<EntitlementsDto> {
    const qs = opts?.organizationId
      ? `?organizationId=${encodeURIComponent(opts.organizationId)}`
      : '';
    return this.client.send('GET', `/api/v1/billing/entitlements${qs}`, undefined, {
      'X-Rekey-User-Token': accessToken,
    });
  }

  /**
   * The same union as `getEntitlements`, for an end-user you name rather than
   * one whose token you hold. Secret key only, for a licence server, a
   * support tool or a batch job.
   *
   * @example
   * ```ts
   * const { features } = await rekey.billing.getEntitlementsFor(endUserId);
   * if (features.max_devices !== undefined) capDevices(features.max_devices);
   * ```
   */
  getEntitlementsFor(endUserId: string, opts?: { organizationId?: string }): Promise<EntitlementsDto> {
    const q = new URLSearchParams({ endUserId });
    if (opts?.organizationId) q.set('organizationId', opts.organizationId);
    return this.client.send('GET', `/api/v1/billing/entitlements/for-user?${q.toString()}`);
  }

  /**
   * One feature for the calling end-user: `{ key, granted, value }`, where
   * `value` is what `features[key]` holds in `getEntitlements` (null when
   * nothing grants it) and `granted` is `Boolean(value)`. The subject is the
   * one `getCurrentUser(token, { include: ['entitlements'] })` resolves, or
   * the organization you pass (member-only).
   *
   * @example
   * ```ts
   * const { value } = await rekey.billing.getFeature(accessToken, 'projects');
   * if (typeof value === 'number' && count >= value) throw new LimitReached();
   * ```
   */
  getFeature(accessToken: string, key: string, opts?: { organizationId?: string }): Promise<FeatureCheckDto> {
    const qs = opts?.organizationId ? `?organizationId=${encodeURIComponent(opts.organizationId)}` : '';
    return this.client.send(
      'GET',
      `/api/v1/billing/entitlements/features/${encodeURIComponent(key)}${qs}`,
      undefined,
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Whether the calling end-user holds a feature: `Boolean(value)`, the test
   * `if (features[key])` makes, so a false flag, a 0 limit and an unknown key
   * are all `false`. Use `getFeature` to read a numeric limit.
   *
   * @example
   * ```ts
   * if (!(await rekey.billing.hasFeature(accessToken, 'reports'))) throw new Forbidden();
   * ```
   */
  async hasFeature(accessToken: string, key: string, opts?: { organizationId?: string }): Promise<boolean> {
    return (await this.getFeature(accessToken, key, opts)).granted;
  }

  /** `getFeature` for an end-user you name. Secret key only, like `getEntitlementsFor`. */
  getFeatureFor(endUserId: string, key: string, opts?: { organizationId?: string }): Promise<FeatureCheckDto> {
    const q = new URLSearchParams({ endUserId });
    if (opts?.organizationId) q.set('organizationId', opts.organizationId);
    return this.client.send(
      'GET',
      `/api/v1/billing/entitlements/for-user/features/${encodeURIComponent(key)}?${q.toString()}`,
    );
  }

  /** `hasFeature` for an end-user you name. Secret key only. */
  async hasFeatureFor(endUserId: string, key: string, opts?: { organizationId?: string }): Promise<boolean> {
    return (await this.getFeatureFor(endUserId, key, opts)).granted;
  }

  /**
   * Cancel the calling end-user's current subscription.
   *
   * Defaults to cancelling **at period end**, the user keeps what they paid
   * for until the period they already bought runs out. A provider-backed
   * subscription therefore stays ACTIVE with `cancelAt` set, and the provider
   * webhook is what eventually terminates it; read `cancelAt` on the returned
   * row rather than expecting `status` to have flipped. Pass
   * `{ atPeriodEnd: false }` to end it immediately, forfeiting the remainder.
   *
   * PENDING checkouts (and anything with no provider-side record) are
   * cancelled locally straight away regardless of the flag, there is nothing
   * at the provider to schedule against.
   *
   * Pass `organizationId` when the subscription belongs to a team; the caller
   * must be its OWNER or ADMIN. Pass `subscriptionId` to cancel one of several
   * live subscriptions ({@link listSubscriptions}).
   *
   * Pass `reason` (one of `CANCEL_REASONS`) and `feedback` from your cancel
   * survey: they are kept on the subscription, shown in the panel and carried
   * on its webhooks as `data.subscription.cancellation`.
   *
   * @example
   * ```ts
   * const sub = await rekey.billing.cancelSubscription(userAccessToken, { reason: 'too_expensive' });
   * // Tell them what they actually get: access until the date they paid through.
   * console.log(`Access until ${sub.cancelAt ?? sub.currentPeriodEnd}`);
   * ```
   */
  cancelSubscription(
    accessToken: string,
    input?: {
      atPeriodEnd?: boolean;
      organizationId?: string;
      subscriptionId?: string;
      reason?: CancelReason;
      feedback?: string;
    },
  ): Promise<SelfSubscriptionDto> {
    return this.client.send(
      'POST',
      '/api/v1/billing/subscription/cancel',
      {
        // Omitted rather than sent as undefined so the API applies its own
        // default (at period end) instead of parsing a null-ish field.
        ...(input?.atPeriodEnd !== undefined && { atPeriodEnd: input.atPeriodEnd }),
        ...(input?.organizationId && { organizationId: input.organizationId }),
        ...(input?.subscriptionId && { subscriptionId: input.subscriptionId }),
        ...(input?.reason && { reason: input.reason }),
        ...(input?.feedback && { feedback: input.feedback }),
      },
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * Withdraw a cancellation scheduled for the end of the period, so the
   * subscription renews as before. Use this when a customer changes their
   * mind; a new checkout for a plan they still hold is refused with
   * `BILLING_ALREADY_SUBSCRIBED`. Rejects with
   * `SUBSCRIPTION_RESUME_NOT_AVAILABLE` where the provider ended the agreement
   * at cancellation (PayPal, Razorpay).
   *
   * @example
   * ```ts
   * const sub = await rekey.billing.resumeSubscription(userAccessToken);
   * // sub.cancelAt === null
   * ```
   */
  resumeSubscription(
    accessToken: string,
    input?: { subscriptionId?: string; organizationId?: string },
  ): Promise<SelfSubscriptionDto> {
    return this.client.send(
      'POST',
      '/api/v1/billing/subscription/resume',
      {
        ...(input?.subscriptionId && { subscriptionId: input.subscriptionId }),
        ...(input?.organizationId && { organizationId: input.organizationId }),
      },
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * What moving a subscription to another plan would charge now and at each
   * renewal, as the payment provider works it out. Changes nothing for the customer.
   *
   * @example
   * ```ts
   * const preview = await rekey.billing.previewSubscriptionPlanChange(accessToken, { planSlug: 'team' });
   * // preview.amountDueNow, preview.renewalAmount, preview.renewsAt
   * ```
   */
  previewSubscriptionPlanChange(
    accessToken: string,
    input: { planSlug: string; subscriptionId?: string; organizationId?: string },
  ): Promise<PlanChangePreviewDto> {
    return this.client.send(
      'POST',
      '/api/v1/billing/subscription/change/preview',
      {
        planSlug: input.planSlug,
        ...(input.subscriptionId && { subscriptionId: input.subscriptionId }),
        ...(input.organizationId && { organizationId: input.organizationId }),
      },
      { 'X-Rekey-User-Token': accessToken },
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
   * const sub = await rekey.billing.changeSubscriptionPlan(accessToken, { planSlug: 'team' });
   * ```
   */
  changeSubscriptionPlan(
    accessToken: string,
    input: { planSlug: string; subscriptionId?: string; organizationId?: string },
  ): Promise<SelfSubscriptionDto> {
    return this.client.send(
      'POST',
      '/api/v1/billing/subscription/change',
      {
        planSlug: input.planSlug,
        ...(input.subscriptionId && { subscriptionId: input.subscriptionId }),
        ...(input.organizationId && { organizationId: input.organizationId }),
      },
      { 'X-Rekey-User-Token': accessToken },
    );
  }

  /**
   * The payment provider's page where the payer replaces the card a
   * subscription charges. Link your failed-payment notice here. Stripe
   * sends the payer back to `returnUrl`, which must be on an origin the
   * product has registered (default: the hosted portal); PayPal does not. Rejects with
   * `PAYMENT_UPDATE_NOT_AVAILABLE` for a provider that has no such page.
   *
   * @example
   * ```ts
   * const { url } = await rekey.billing.paymentUpdateLink(userAccessToken, { returnUrl: 'https://app.acme.com/billing' });
   * res.redirect(url);
   * ```
   */
  paymentUpdateLink(
    accessToken: string,
    input?: { subscriptionId?: string; organizationId?: string; returnUrl?: string },
  ): Promise<{ url: string; subscriptionId: string }> {
    return this.client.send(
      'POST',
      '/api/v1/billing/subscription/payment-update-link',
      {
        ...(input?.subscriptionId && { subscriptionId: input.subscriptionId }),
        ...(input?.organizationId && { organizationId: input.organizationId }),
        ...(input?.returnUrl && { returnUrl: input.returnUrl }),
      },
      { 'X-Rekey-User-Token': accessToken },
    );
  }
}
