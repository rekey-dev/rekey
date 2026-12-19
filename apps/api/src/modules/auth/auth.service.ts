/**
 * EndUser auth service.
 *
 * Sign-up and sign-in for an Application's end-users. Honours the
 * Application's `authConfig`:
 *   - `methods` array, sign-up/sign-in are refused if `"password"` isn't enabled.
 *   - `passwordMinLength`, enforced on sign-up.
 *   - `sendVerificationEmailOnSignUp`, sign-up posts the verification link
 *     alongside the welcome mail (default on; forced on when the gate below is).
 *   - `requireEmailVerification`, an unconfirmed address gets NO session, from
 *     any door: sign-up, sign-in, MFA verification, org switch, refresh
 *     (default off).
 *
 * Email is unique **per Application**, not globally, `(applicationId, email)`
 * is the unique constraint in the schema. The same email may exist as
 * separate users across separate Applications.
 *
 * Sign-in failures use a *single* `INVALID_CREDENTIALS` code. We never tell
 * the caller whether the email or the password was wrong; that distinction
 * is the gift that keeps on giving for credential-stuffing attacks. The
 * distinct codes that exist alongside it (lockout, erasure, unverified email)
 * are all raised *after* the password verified, so none of them answers a
 * question an attacker could ask without knowing it.
 */

import { Prisma } from '@prisma/client';
import type { Application, EndUser, RefreshToken } from '@prisma/client';
import { createHash, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { prisma } from '../../lib/prisma.js';
import { boundStamp, lockEndUserCredentials, type SessionBasis } from '../../lib/session-basis.js';
import { RekeyError } from '../../lib/error.js';
import { sessionEnded, unanchoredTokenEnded } from '../../lib/session-stamp.js';
import { credentialSuperseded } from '../../lib/session-refusals.js';
import { impersonationForbidden } from '../../middleware/impersonation.js';
import type { ImpersonationContext } from '../../middleware/user-session.js';
import { devicesService, type PreflightDeviceOutcome } from '../devices/devices.service.js';
import { hashPassword, needsRehash, verifyPassword, verifyPasswordOrDecoy } from '../../lib/passwords.js';
import { assertMetadataWithinLimit } from '../../lib/metadata-limit.js';
import { checkPasswordBreached } from '../../lib/breached-password.js';
import { env } from '../../config/env.js';
import {
  issueUserAccessTokenForApp,
  issueMfaChallengeToken,
  verifyMfaChallengeToken,
} from '../../lib/jwt.js';
import {
  issueRefreshToken,
  lookupRefreshToken,
  rotateRefreshToken,
  fromEndedGeneration,
  revokeRefreshToken,
  revokeAllForEndUser,
  listActiveSessions,
  revokeSessionForEndUser,
  type SessionSummary,
} from '../../lib/refresh-tokens.js';
import {
  issueResetToken,
  lookupResetToken,
  consumeResetToken,
} from '../../lib/password-reset.js';
import {
  issueVerificationToken,
  lookupVerificationToken,
  consumeVerificationToken,
} from '../../lib/email-verification.js';
import {
  issueMagicLinkToken,
  lookupMagicLinkToken,
} from '../../lib/magic-link.js';
import {
  buildRegistrationOptions,
  verifyRegistration,
  buildAuthenticationOptions,
  verifyAuthentication,
} from '../../lib/webauthn.js';
import { storeChallenge, consumeChallenge } from '../../lib/webauthn-challenge.js';
import {
  assertNotLocked,
  registerFailure,
  clearFailures,
  euLoginLockScope,
  LOGIN_POLICY,
} from '../../lib/brute-force.js';
import type { WebAuthnCredential } from '@prisma/client';
import { AuthConfigSchema, onboardingStatus, type AuthConfig, type OnboardingStatus } from '@rekey.dev/shared-types';
import { assertNoReservedMetadataKey } from '../../lib/oidc-profile.js';
import { assertSignupAllowed, signupAllowed, type AuthKind } from '../../lib/signup-policy.js';
import { assertEndUserQuota } from '../../lib/tenant-limits.js';
import { applicationRolesService } from '../application-roles/application-roles.service.js';
import { mfaService, mfaEnrollmentOutstanding } from '../mfa/mfa.service.js';
import {
  claimMfaChallenge,
  isMfaChallengeSpent,
  mfaBackupCodeUsedError,
  mfaChallengeUsedError,
  mfaCodeReusedError,
} from '../../lib/mfa-replay.js';
import { emailService } from '../email/email.service.js';
import { resolveAppUrl, buildTokenUrl, assertAllowedTokenUrl, defaultAuthLinkPage } from '../../lib/app-url.js';
import { recordAuthEmailDeliveryFailure } from '../../lib/email-transport.js';
import { recordSecurityEvent } from '../../lib/security-events.js';
import {
  applicationEmailScope,
  authEmailCappedError,
  mayMailUnattended,
  reserveAuthEmail,
  type AuthEmailReservation,
} from '../email/auth-email-caps.js';
import { judgeReplay, REFRESH_REUSE_WINDOW_MS, type ReuseReason } from '../../lib/refresh-reuse-window.js';
import { withSavepoint } from '../../lib/savepoint.js';
import { enqueueEvent, kickDeliveries } from '../webhooks/webhook.service.js';
import {
  assertVerifiedForCredential,
  claimPendingWelcome,
  claimUnverifiedAccount,
  enqueueSessionCreated,
  enqueueUserUpdated,
  promoteAfterMfa,
  sendAccountClaimedEmail,
  sendWelcomeEmail,
  userSnapshot,
  welcomeTiming,
} from './user-lifecycle.js';
import { recordActivitySafely } from '../end-users/daily-activity.js';
import type { ClientContext } from '../../lib/client-platform.js';

export interface SignUpInput {
  application: Application;
  email: string;
  password: string;
  metadata?: Record<string, unknown>;
  /** Optional `appUrl` used in the welcome email's CTA button. */
  appUrl?: string;
  /** Link template for the confirmation email; `{token}` is substituted. */
  verifyUrl?: string;
  device?: DeviceContext;
  /**
   * How the request authenticated (`secret` | `publishable`). Threaded from
   * `request.authKind` so `secret_only` apps can refuse user creation from a
   * publishable key. Undefined is treated as non-publishable (server-side).
   */
  authKind?: AuthKind;
  /**
   * The caller vouches that this person owns the address. Secret keys only:
   * a browser cannot vouch for an address it typed.
   */
  emailVerified?: boolean;
}

export interface SignInInput {
  application: Application;
  email: string;
  password: string;
  device?: DeviceContext;
}

/**
 * The one body a PUBLISHABLE caller ever gets back from a
 * "send a credential by email" endpoint, whatever actually happened.
 *
 * Unknown address, delivered, transport broken, no transport configured, all
 * four return this. Anything that varies with account existence is an
 * enumeration oracle, and a publishable key ships in browser bundles, so
 * "reachable by an attacker" means "reachable by anyone who opens devtools".
 *
 * The booleans are deliberately not a report on what happened. A browser cannot
 * act on them (it never receives a token), and the operator still gets the real
 * outcome through the security event and the logs.
 */
const PUBLISHABLE_SEND_RESPONSE = {
  delivered: true,
  emailSent: true,
  resetToken: null,
} as const;

/**
 * The same idea for `/auth/resend-verification`, whose payload has two fields
 * rather than three.
 *
 * Unknown address, already-verified address, delivered, transport broken, no
 * transport, no resolvable link, every one of them returns this to a
 * publishable caller. "Already verified" matters as much as "unknown" here:
 * distinguishing them answers *does this address have a confirmed account*,
 * which is the enumeration oracle the constant exists to close.
 */
const PUBLISHABLE_VERIFICATION_SEND_RESPONSE = {
  emailSent: true,
  verificationToken: null,
} as const;

/** Same, for the magic-link shape (the token field is named differently). */
const PUBLISHABLE_MAGIC_LINK_RESPONSE = {
  delivered: true,
  emailSent: true,
  magicLinkToken: null,
} as const;

/** Public-safe shape of an EndUser, `passwordHash` and internal bookkeeping stripped. */
export type PublicEndUser = Omit<
  EndUser,
  | 'passwordHash'
  | 'sessionsInvalidBefore'
  | 'welcomeEmailPending'
  | 'firstSignedInAt'
  | 'activityBits'
  | 'bannedAt'
  | 'bannedBy'
  | 'banReason'
  | 'createdVia'
> & { onboardingStatus: OnboardingStatus; createdVia: string };

/** The secret-key view: the customer's own backend also sees whether the user is banned. */
export type ServerEndUser = PublicEndUser & Pick<EndUser, 'bannedAt'>;

function redact(user: EndUser): PublicEndUser {
  const {
    passwordHash,
    sessionsInvalidBefore,
    welcomeEmailPending,
    firstSignedInAt,
    activityBits,
    // Operator-only: who banned and why never leave through an end-user or
    // secret-key payload. `bannedAt` is added back for the secret-key lookup
    // only (`getByIdForServer`); the end-user's own payloads never carry it.
    bannedAt,
    bannedBy,
    banReason,
    createdVia,
    ...rest
  } = user;
  return { ...rest, onboardingStatus: onboardingStatus(user), createdVia: createdVia ?? 'unknown' };
}

/**
 * Ceiling on stored `metadata`, measured on the POST-merge object.
 *
 * `metadata` is free-form and end-user-writable, which makes it the one place
 * in the schema where a signed-in user chooses how many bytes we store per row
 * forever. 16 KB is far above any legitimate "display name, avatar URL, a few
 * custom fields" payload and far below the size at which a jsonb column starts
 * hurting the queries that select whole EndUser rows on the hot auth path.
 * Measured after the merge, not on the request body, because a stream of small
 * patches is the way you would grow it past the limit otherwise.
 *
 * Applies to EVERY writer, not just `updateSelf`. It first shipped on the
 * self-service PATCH alone, which meant a 200KB blob posted at sign-up was
 * stored (204,811 bytes) and then permanently bricked that user's own PATCH
 * route: the cap is measured post-merge, so every later self-service write
 * failed on bytes the user could no longer remove. A ceiling one writer
 * enforces is a bug in the other writers, not a ceiling.
 */
export { METADATA_MAX_BYTES, assertMetadataWithinLimit } from '../../lib/metadata-limit.js';

/**
 * GDPR erasure gate (roadmap §10). A tombstoned EndUser (`erasedAt` set) has
 * had its credentials hard-deleted and must NEVER be able to authenticate
 * again, the row only survives to anchor retained financial records. Every
 * SESSION-API path that mints a session or resolves an access token runs
 * through here, so an erased user is uniformly rejected with a single, clear
 * code regardless of which auth method is attempted (password, magic-link,
 * OAuth, refresh, or a still-valid access token presented at the session
 * chokepoint).
 *
 * It is not the only implementation of the rule, and this docblock used to
 * claim it was. The per-Application OAuth/OIDC surface has to answer in the
 * `{ error, error_description }` dialect its clients parse, not the Rekey
 * envelope, so it enforces the identical rule through `liveGrantSubject` in
 * modules/mcp/oauth.service.ts, code redemption, the refresh grant,
 * `/userinfo` and the MCP endpoint. Change one, change both.
 *
 * 410 Gone (not 401): the account existed and was deliberately erased, a
 * distinct, non-retryable terminal state. The customer's app should treat it
 * as "this user is gone" and stop re-prompting for credentials.
 */
function assertEndUserNotErased(user: Pick<EndUser, 'erasedAt'>): void {
  if (user.erasedAt !== null) {
    throw new RekeyError({
      statusCode: 410,
      code: 'END_USER_ERASED',
      message: 'This end-user has been erased (GDPR) and can no longer authenticate.',
      fix: 'The account was permanently erased on an operator data-subject request. It cannot be restored or signed into; create a fresh account if needed.',
    });
  }
}

/**
 * Operator ban gate. Runs beside the erasure gate at every session chokepoint,
 * and only AFTER the primary factor has succeeded, so the distinct code tells
 * nothing to someone who does not already hold the credential. The operator's
 * reason is never part of the error.
 *
 * The OAuth/OIDC surface enforces the same rule in `liveGrantSubject`
 * (modules/mcp/oauth.service.ts). Change one, change both.
 */
export function assertEndUserNotBanned(user: Pick<EndUser, 'bannedAt'>): void {
  if (user.bannedAt !== null) throw endUserBannedError();
}

export function endUserBannedError(): RekeyError {
  return new RekeyError({
    statusCode: 403,
    code: 'END_USER_BANNED',
    message: 'This account cannot sign in to this app. Contact the app\'s support team.',
    fix: 'Show the person a suspended-account message with your support contact. Do not retry; an operator has to lift the ban.',
  });
}

/** Both terminal refusals, erased first: an erased user's ban no longer matters. */
export function assertEndUserCanAuthenticate(user: Pick<EndUser, 'erasedAt' | 'bannedAt'>): void {
  assertEndUserNotErased(user);
  assertEndUserNotBanned(user);
}

export interface AuthResult {
  endUser: PublicEndUser;
  /** Short-lived access JWT. Pass via X-Rekey-User-Token. */
  accessToken: string;
  /** Absolute expiry timestamp of the access token. */
  accessTokenExpiresAt: Date;
  /** Long-lived refresh token. Use to mint new access tokens via /auth/refresh. */
  refreshToken: string;
  /** Absolute expiry timestamp of the refresh token. */
  refreshTokenExpiresAt: Date;
  /**
   * The device this session is bound to (the access token's `dev` claim), or
   * null when the client sent no fingerprint.
   */
  deviceId: string | null;
  /** True when the request that minted this session also created the account. */
  isNewUser: boolean;
}

/**
 * Result of a sign-in attempt against a user with MFA enrolled. The user
 * has proven their password but cannot operate until they also exchange a
 * TOTP/backup code via /auth/mfa-verify. The challenge token is short-lived
 * (5 min), bound to the (endUser, application) pair, and refuses to verify
 * as a real access token (see lib/jwt.ts `typ` claim).
 */
export interface MfaChallengeResult {
  /** Discriminator, clients branch on this. */
  mfaRequired: true;
  /** Tells the UI which user is being challenged, but holds no session. */
  endUser: PublicEndUser;
  /** Send this back to /auth/mfa-verify along with the user's TOTP/backup code. */
  mfaChallengeToken: string;
  mfaChallengeExpiresAt: Date;
}

/** Discriminated union returned by sign-in and OAuth callback. */
export type SignInOutcome =
  | ({ mfaRequired: false; mfaEnrollmentRequired?: boolean } & AuthResult)
  | MfaChallengeResult;

export interface DeviceContext {
  userAgent?: string | null;
  ip?: string | null;
  /**
   * Client-computed device fingerprint from the request body's `device`
   * object. Present → the session is bound to that device (registered or
   * refreshed through `devicesService.touch`, limit enforced).
   */
  fingerprint?: string | null;
  label?: string | null;
  /**
   * An ALREADY-bound device, for flows that re-mint a session from an existing
   * one (org switch, refresh) and therefore know the device by id rather than
   * by fingerprint. Ignored when `fingerprint` is present.
   */
  deviceId?: string | null;
  /**
   * Whether this is a primary sign-in (the flows `authConfig.deviceBinding =
   * 'required'` gates) or a re-mint of an existing session. Defaults to
   * primary; `refresh` and org switch pass `false`.
   */
  primary?: boolean;
  /** The client the session is started from, recorded on its refresh row (lib/client-platform.ts). */
  client?: ClientContext | null;
  /** `request.internalCaller`: the request proved INTERNAL_CALLER_SECRET (our hosted portal or panel). */
  internalCaller?: boolean;
}

/**
 * A primary sign-in that becomes a portal session: the Application requires a
 * device binding, the request names no device, and it proved the caller
 * secret. The portal is a browser on many machines, so it cannot hold a slot.
 */
function isPortalSignIn(application: Application, device: DeviceContext | undefined): boolean {
  if (device?.internalCaller !== true || device.primary === false) return false;
  if (device.fingerprint || device.deviceId) return false;
  return AuthConfigSchema.parse(application.authConfig).deviceBinding === 'required';
}

/**
 * Whether `/auth/refresh` takes a refresh row of this kind. A portal row only
 * from a request that proved the caller secret: anywhere else it would be a
 * session that sidesteps `max_devices`.
 */
function refreshableKind(kind: string, device: DeviceContext | undefined): boolean {
  return kind === 'session' || (kind === 'portal' && device?.internalCaller === true);
}

/**
 * Refuse a primary sign-in that carries no fingerprint when the Application
 * requires one. Split out of `bindDevice` so the paths that CREATE an account
 * (sign-up, first OAuth login, first magic-link login) can ask before the row
 * exists. Asked only afterwards, a client that forgot `device` would have the
 * account created, the welcome mail sent and `user.created` emitted, and its
 * corrected retry would meet EMAIL_ALREADY_EXISTS.
 */
export function assertDeviceBindingSatisfiable(
  application: Application,
  device: DeviceContext | undefined,
): void {
  if (device?.fingerprint || device?.deviceId || isPortalSignIn(application, device)) return;
  const { deviceBinding } = AuthConfigSchema.parse(application.authConfig);
  if (deviceBinding === 'required' && device?.primary !== false) {
    throw new RekeyError({
      statusCode: 400,
      code: 'DEVICE_FINGERPRINT_REQUIRED',
      message: 'This Application requires a device binding on sign-in.',
      fix:
        'Send `device: { fingerprint, label? }` in the request body from a client that computes a stable ' +
        'fingerprint, such as a desktop or mobile app; see docs/devices.md. The hosted portal is the one ' +
        "exception: it signs users in without a device when the deployment's operator has configured its " +
        'server credential (INTERNAL_CALLER_SECRET on a self-hosted deployment). That is deployment ' +
        'configuration, not something an application developer sets or copies into their own server.',
    });
  }
}

/**
 * A device binding that has been decided but not yet written: the machine a
 * session is about to be bound to, and the path that is binding it.
 */
interface DeviceBindingPlan {
  fingerprint: string;
  via: 'sign_in' | 'refresh';
  label: string | null | undefined;
  ip: string | null;
}

/** The route-documented error for a device the service will not admit. */
function deviceRefusal(
  application: Application,
  outcome: Exclude<PreflightDeviceOutcome, { kind: 'ok' }>,
): RekeyError {
  if (outcome.kind === 'blocked') {
    return new RekeyError({
      statusCode: 403,
      code: 'DEVICE_BLOCKED',
      message: 'Sign-in from this device has been blocked.',
      fix: 'Contact the application\'s support, only an operator can unblock a device.',
    });
  }
  const selfRelease = AuthConfigSchema.parse(application.authConfig).deviceRelease === 'self_service';
  return new RekeyError({
    statusCode: 403,
    code: 'DEVICE_LIMIT_REACHED',
    message: `This account is already signed in on ${outcome.limit} device${outcome.limit === 1 ? '' : 's'}, the most its plan allows.`,
    fix: selfRelease
      ? 'Release one of the devices listed in `details.devices`: sign in without `device` (when binding is optional) ' +
        'and call DELETE /api/v1/users/me/devices/:id, have your backend call POST /api/v1/devices/:id/release, ' +
        'or upgrade the plan. See docs/devices.md.'
      : "This Application keeps device release on the server (`details.selfRelease` is false): ask the application's " +
        'support to release one of the devices in `details.devices`, have your backend call ' +
        'POST /api/v1/devices/:id/release, or upgrade the plan. See docs/devices.md.',
    details: {
      selfRelease,
      limit: outcome.limit,
      devices: outcome.devices.map((d) => ({
        id: d.id,
        label: d.label,
        firstSeenAt: d.firstSeenAt.toISOString(),
        lastSeenAt: d.lastSeenAt.toISOString(),
      })),
    },
  });
}

/**
 * Resolve the device a new session should be bound to, or null.
 *
 * Three inputs, one outcome: a fingerprint registers/refreshes the device
 * (the limit is enforced here, so a new machine over the cap never gets a
 * token); a bare `deviceId` re-touches a device the session was already bound
 * to (a blocked one still refuses); neither leaves the session unbound,
 * unless the Application requires binding and this is a primary sign-in.
 *
 * Refusals are thrown as the errors the route documents. The device list on
 * DEVICE_LIMIT_REACHED rides in `details` so a client can offer "release one"
 * rather than a dead end.
 *
 * Two phases, because the refresh flow needs them apart. `planDeviceBinding`
 * decides WHICH machine (and refuses a blocked or released binding) without
 * writing anything; `commitDeviceBinding` registers or refreshes it, which is
 * the write that inserts a row and emits `device.registered`. Sign-in runs
 * both back to back; refresh runs the plan (plus a `preflight`) before it
 * spends the presented token and the commit after, so a refusal costs the
 * client nothing and a replayed token registers nothing.
 */
async function bindDevice(
  application: Application,
  endUser: EndUser,
  device: DeviceContext | undefined,
): Promise<string | null> {
  const plan = await planDeviceBinding(application, endUser, device);
  if (!plan) return null;
  return commitDeviceBinding(application, endUser, plan);
}

async function planDeviceBinding(
  application: Application,
  endUser: EndUser,
  device: DeviceContext | undefined,
): Promise<DeviceBindingPlan | null> {
  let fingerprint = device?.fingerprint ?? null;
  let via: 'sign_in' | 'refresh' = device?.primary === false ? 'refresh' : 'sign_in';
  if (!fingerprint && device?.deviceId) {
    // Re-mint from an existing binding: the row is the source of the
    // fingerprint. A device that no longer exists (deleted with its user)
    // simply leaves the new session unbound.
    const bound = await prisma.device.findUnique({ where: { id: device.deviceId } });
    if (bound && bound.endUserId === endUser.id && bound.applicationId === application.id) {
      // A re-mint rides on a device that is still ACTIVE. Release revokes
      // the device's refresh chain, but an access token minted before the
      // release stays valid for up to fifteen minutes, and an org switch on
      // that token would otherwise walk the released device straight back to
      // ACTIVE through `touch`, slot and all. Only a primary sign-in may
      // bring a released device back; a blocked one needs an operator.
      if (bound.status === 'BLOCKED') {
        throw new RekeyError({
          statusCode: 403,
          code: 'DEVICE_BLOCKED',
          message: 'The device this session is bound to has been blocked.',
          fix: "Contact the application's support, only an operator can unblock a device.",
        });
      }
      if (bound.status === 'RELEASED') {
        throw new RekeyError({
          statusCode: 401,
          code: 'SESSION_DEVICE_RELEASED',
          message: 'The device this session is bound to has been released.',
          fix: 'Sign the user in again from this device.',
        });
      }
      fingerprint = bound.fingerprint;
      via = 'refresh';
    }
  }
  if (!fingerprint) {
    // A bare deviceId whose row is gone is an unbound re-mint, never a
    // primary sign-in, so the gate is asked without the id.
    assertDeviceBindingSatisfiable(application, device ? { ...device, deviceId: null } : undefined);
    return null;
  }
  return { fingerprint, via, label: device?.label ?? undefined, ip: device?.ip ?? null };
}

/** Equal fingerprints, compared in constant time (digests first, so lengths match). */
function sameFingerprint(a: string, b: string): boolean {
  const da = createHash('sha256').update(a).digest();
  const db = createHash('sha256').update(b).digest();
  return timingSafeEqual(da, db);
}

/**
 * Why an in-window replay must still be treated as reuse, judged on what the
 * REQUEST carries rather than on timing: `null` when nothing disqualifies it.
 *
 * The window forgives a client racing itself. A replay presented under a
 * different Application's key, or from a machine the successor is not bound
 * to, is not that client: a fingerprint the session never had is the
 * stolen-token signature the device binding exists to catch, and a request
 * that sends one against a chain the winning request left unbound did not
 * come from the same code path as the winner.
 */
async function replayContextMismatch(
  application: Application,
  presented: RefreshToken,
  successor: RefreshToken,
  device: DeviceContext | undefined,
): Promise<ReuseReason | null> {
  if (presented.kind === 'portal' && device?.internalCaller !== true) return 'portal_without_caller_secret';
  if (presented.applicationId !== application.id || !refreshableKind(presented.kind, device)) {
    return 'wrong_application';
  }
  const fingerprint = device?.fingerprint;
  if (!fingerprint) return null;
  if (!successor.deviceId) return 'device_mismatch';
  const bound = await prisma.device.findUnique({
    where: { id: successor.deviceId },
    select: { fingerprint: true },
  });
  if (!bound || !sameFingerprint(bound.fingerprint, fingerprint)) return 'device_mismatch';
  return null;
}

/**
 * Answer a replay of a ROTATED refresh token. Always throws.
 *
 * Inside the reuse window (see lib/refresh-reuse-window.ts) the answer is
 * `REFRESH_TOKEN_RACED`: nothing is issued and nothing is revoked, so the
 * other tab, instance or retry that won keeps its session and so does every
 * other device. Outside it the whole family is revoked, as it always was.
 * Both outcomes are written to the security log with the replaying request's
 * IP and user agent, awaited rather than fire-and-forget: the in-window row is
 * the only trace a forgiven replay leaves, so it must exist by the time the
 * caller sees the 401.
 *
 * `via` records which door the replay came through: the lookup already saw
 * the token spent, or it passed the lookup and lost the rotation to a
 * concurrent request.
 */
async function refuseRotatedReplay(
  application: Application,
  presented: RefreshToken,
  device: DeviceContext | undefined,
  via: 'lookup' | 'rotation_race',
): Promise<never> {
  // A token from before the last time every session was ended (a claim, a
  // password change or reset, sign-out everywhere, an earlier reuse). What it
  // belonged to is already over, so replaying it cannot show that a session
  // the account has NOW was stolen. Answered as reuse, it would let whoever
  // kept one sign the account's owner out everywhere with a single request,
  // as often as they liked.
  const owner = await prisma.endUser.findUnique({
    where: { id: presented.endUserId },
    select: { sessionsInvalidBefore: true },
  });
  if (fromEndedGeneration(presented, owner?.sessionsInvalidBefore)) throw refreshTokenRevoked();
  const successor = presented.replacedById
    ? await prisma.refreshToken.findUnique({ where: { id: presented.replacedById } })
    : null;
  let verdict = judgeReplay(presented, successor, new Date());
  if (verdict.kind === 'raced' && successor) {
    const mismatch = await replayContextMismatch(application, presented, successor, device);
    if (mismatch) verdict = { kind: 'reused', reason: mismatch };
  }
  const trail = {
    actorType: 'end_user' as const,
    actorId: presented.endUserId,
    tenantId: application.tenantId,
    applicationId: presented.applicationId,
    ip: device?.ip ?? null,
    userAgent: device?.userAgent ? device.userAgent.slice(0, 512) : null,
  };
  if (verdict.kind === 'raced') {
    await recordSecurityEvent({
      ...trail,
      type: 'user.refresh_token_raced',
      metadata: {
        sessionId: presented.sessionId,
        presentedTokenId: presented.id,
        successorTokenId: presented.replacedById,
        msSinceRotation: verdict.msSinceRotation,
        windowSeconds: REFRESH_REUSE_WINDOW_MS / 1000,
        via,
      },
    });
    throw new RekeyError({
      statusCode: 401,
      code: 'REFRESH_TOKEN_RACED',
      message:
        'This refresh token was rotated moments ago by another request. No session was revoked.',
      fix: 'Do not retry with this token. Use the refresh token the other request received (re-read the cookie or token store); if this client never got it, sign in again. Replaying this token later revokes every session.',
    });
  }
  const revokedCount = await revokeAllForEndUser(presented.endUserId);
  await recordSecurityEvent({
    ...trail,
    type: 'user.refresh_token_reused',
    metadata: {
      sessionId: presented.sessionId,
      presentedTokenId: presented.id,
      reason: verdict.reason,
      revokedCount,
      via,
    },
  });
  throw new RekeyError({
    statusCode: 401,
    code: 'REFRESH_TOKEN_REUSED',
    message:
      via === 'lookup'
        ? 'Refresh token has already been used. All sessions for this user have been revoked as a precaution.'
        : 'Refresh token rotation lost a race with another request. All sessions revoked as a precaution.',
    fix:
      via === 'lookup'
        ? 'A used refresh token cannot be replayed. Sign the user in again to obtain a fresh session.'
        : 'Sign the user in again to obtain a fresh session.',
  });
}

/**
 * A device refusal that lands AFTER the presented refresh token was spent,
 * re-coded as the terminal `REFRESH_TOKEN_REVOKED` (the session was ended),
 * with the device reason in `details.reason` and the refusal's own details
 * (the devices to release) beside it. Anything else passes through.
 */
function refusalAfterRotation(e: unknown): unknown {
  if (!(e instanceof RekeyError) || (e.code !== 'DEVICE_LIMIT_REACHED' && e.code !== 'DEVICE_BLOCKED')) return e;
  return new RekeyError({
    statusCode: 401,
    code: 'REFRESH_TOKEN_REVOKED',
    message: `This session was ended: its refresh token had been spent when the device was refused (${e.code}).`,
    fix: 'Discard the stored tokens and sign in again. `details.reason` says why the device was refused.',
    details: { ...(e.details ?? {}), reason: e.code },
  });
}

function refreshTokenRevoked(): RekeyError {
  return new RekeyError({
    statusCode: 401,
    code: 'REFRESH_TOKEN_REVOKED',
    message: 'This session was revoked.',
    fix: 'Sign the user in again to obtain a fresh session.',
  });
}

/** Register or refresh the planned device. Throws the refusal `touch` returns. */
async function commitDeviceBinding(
  application: Application,
  endUser: EndUser,
  plan: DeviceBindingPlan,
): Promise<string> {
  const outcome = await devicesService.touch({
    applicationId: application.id,
    endUserId: endUser.id,
    fingerprint: plan.fingerprint,
    label: plan.label,
    ip: plan.ip,
    via: plan.via,
  });
  if (outcome.kind !== 'ok') throw deviceRefusal(application, outcome);
  return outcome.device.id;
}

/** The sign-in method a new session is announced with, `session.created`'s `data.via`. */
export type SignInVia = 'password' | 'magic_link' | 'oauth' | 'passkey' | 'mfa';

/**
 * A sign-in that just verified a factor. `isNewUser` when the same request
 * created the account.
 */
export interface SignInCredential {
  via: SignInVia;
  isNewUser?: boolean;
  /**
   * The factor proved the mailbox of an account whose address is still
   * unconfirmed, and an enrolled second factor held the claim back. The MFA
   * challenge carries it forward so a correct code can finish the job.
   */
  mailboxProven?: boolean;
  /**
   * With `mailboxProven`: the provider identity that did the proving. It is
   * not linked while the claim is held, since a link written before the code
   * is given would let that provider account in without ever proving the
   * mailbox again. The challenge carries it and links it when the code passes.
   */
  pendingIdentity?: { provider: string; providerAccountId: string; email: string };
  /**
   * A password is what verified: the hash it verified against. The session is
   * refused when the account no longer holds that hash by the time it is
   * written (a claim or a reset landed in between).
   */
  passwordHash?: string | null;
  /** The session comes from an MFA challenge: a stale basis answers `MFA_CHALLENGE_INVALID`. */
  challenge?: boolean;
}

function mfaChallengeInvalid(): RekeyError {
  return new RekeyError({
    statusCode: 401,
    code: 'MFA_CHALLENGE_INVALID',
    message: 'MFA challenge token is invalid or expired.',
    fix: 'Sign in again to obtain a fresh challenge token (they expire after 5 minutes).',
  });
}

/** The answer to a password that is wrong, or that stopped being the account's while it was checked. */
function invalidCredentials(): RekeyError {
  return new RekeyError({
    statusCode: 401,
    code: 'INVALID_CREDENTIALS',
    message: 'Email or password is incorrect.',
    fix: 'Double-check the credentials. If the user signed up via OAuth, password sign-in will not work for them.',
  });
}

function sessionEndedMeanwhile(): RekeyError {
  return new RekeyError({
    statusCode: 401,
    code: 'USER_TOKEN_INVALID',
    message: 'This access token predates a password change, sign-out everywhere, or a revocation of every session.',
    fix: 'Sign in again.',
  });
}

/**
 * Where a new session pair comes from. Required on every `issuePair` call so
 * a caller has to say it: a `credential` when a sign-in factor was just
 * verified, which is a real sign-in and announced with `session.created`, or
 * the session the request is acting from, carrying its impersonation context
 * if any, which re-mints a session and announces nothing.
 */
type PairOrigin =
  | { credential: SignInCredential }
  | {
      session: {
        impersonation: ImpersonationContext | undefined;
        /** `sessionsInvalidBefore` as the session middleware read it when it admitted the request. */
        stamp: Date | null;
        /** `request.portalSession`: the session being re-minted is a portal session, and so is the new one. */
        portal: boolean;
      };
    };

async function issuePair(
  application: Application,
  endUser: EndUser,
  origin: PairOrigin,
  device?: DeviceContext,
  activeOrganizationId?: string,
): Promise<AuthResult> {
  // Impersonation chokepoint. An impersonation token is 5 minutes long, carries
  // `imp`, and dies when its audit row ends; the pair minted here is a 30-day
  // rotating session with none of that. Minting one from an impersonated
  // session hands the operator a durable, unattributed, MFA-free session as the
  // end-user, which is what the org switch routes did before they refused.
  // The routes refuse first with the same error; this is the backstop, so a
  // future route that re-mints from a session cannot reopen it.
  if ('session' in origin && origin.session.impersonation) {
    throw impersonationForbidden('mint a new session');
  }
  // Backstop for the doors that reach here without `issueSessionOrMfaChallenge`:
  // passkey sign-in, MFA verification (a ban can land inside the challenge's
  // five minutes) and org switching.
  assertEndUserCanAuthenticate(endUser);
  // Email-verification chokepoint. THE place a session comes into existence in
  // this service, sign-up, sign-in, MFA verification and org switching all end
  // up here, which is why the gate lives here rather than beside each caller.
  // It used to guard `signIn` alone, so `POST /auth/sign-up` handed out a
  // working access token and a 30-day refresh chain with the flag on, to
  // exactly the population the flag exists for: an attacker who registers an
  // address they cannot read never had to open the mailbox.
  ensureEmailVerified(application, endUser);
  // Device binding sits at the same chokepoint for the same reason: every
  // session passes through here, so the device limit cannot be bypassed by
  // picking a different sign-in method. It runs AFTER the verification gate so
  // an unconfirmed address does not register devices it cannot use.
  const deviceId = await bindDevice(application, endUser, device);
  const portal = 'session' in origin ? origin.session.portal : isPortalSignIn(application, device);
  // The refresh row first: it mints the session id the access token carries
  // as `sid`, which is what lets a single-session revoke end this pair. A
  // sign-in writes it with its `session.created` in one transaction, so the
  // session and its announcement commit together.
  const refreshOptions = {
    userAgent: device?.userAgent ?? null,
    ip: device?.ip ?? null,
    activeOrganizationId: activeOrganizationId ?? null,
    deviceId,
    client: device?.client ?? null,
    kind: portal ? ('portal' as const) : ('session' as const),
  };
  const basis: SessionBasis =
    'credential' in origin
      ? {
          sessionsInvalidBefore: endUser.sessionsInvalidBefore,
          ...(origin.credential.passwordHash !== undefined && { passwordHash: origin.credential.passwordHash }),
          refusal:
            origin.credential.via === 'password'
              ? invalidCredentials
              : origin.credential.challenge
                ? mfaChallengeInvalid
                : credentialSuperseded,
        }
      : { sessionsInvalidBefore: origin.session.stamp, refusal: sessionEndedMeanwhile };
  const { refresh, deliveryIds } =
    'credential' in origin
      ? await prisma.$transaction(async (tx) => {
          const issued = await issueRefreshToken(application.id, endUser.id, refreshOptions, basis, tx);
          const ids = await enqueueSessionCreated(tx, {
            endUser,
            sessionId: issued.record.sessionId,
            deviceId,
            via: origin.credential.via,
            client: device?.client ?? null,
          });
          return { refresh: issued, deliveryIds: ids };
        })
      : { refresh: await issueRefreshToken(application.id, endUser.id, refreshOptions, basis), deliveryIds: [] };
  kickDeliveries(deliveryIds);
  // Honours the app's `authConfig.tokenAlg` (HS256 default, RS256 = JWKS).
  const access = await issueUserAccessTokenForApp(application, endUser.id, {
    ...(activeOrganizationId && { activeOrganizationId }),
    ...(deviceId && { deviceId }),
    sessionId: refresh.record.sessionId,
    portal,
  });
  return {
    endUser: redact(endUser),
    accessToken: access.token,
    accessTokenExpiresAt: access.expiresAt,
    refreshToken: refresh.raw,
    refreshTokenExpiresAt: refresh.record.expiresAt,
    deviceId,
    isNewUser: 'credential' in origin && origin.credential.isNewUser === true,
  };
}

/**
 * Bridge for sign-in flows: if the user has MFA enrolled, return a
 * challenge token instead of a real session. Otherwise mint the session.
 *
 * Used by password sign-in and OAuth callback, both flows authenticate
 * the user via *some* primary factor (password, OAuth) and then must
 * gate on MFA before issuing tokens.
 */
export async function issueSessionOrMfaChallenge(
  application: Application,
  endUser: EndUser,
  credential: SignInCredential,
  device?: DeviceContext,
): Promise<SignInOutcome> {
  // Erasure and ban chokepoint: every primary-factor success (password,
  // magic-link, OAuth sign-in, OAuth link) funnels through here before a
  // session/challenge is minted, so an erased or banned user is rejected
  // uniformly and no MFA challenge is handed out.
  assertEndUserCanAuthenticate(endUser);
  // Same gate `issuePair` runs, repeated here for the branch that returns
  // BEFORE it: an MFA-enrolled user with an unconfirmed address would otherwise
  // be asked for a TOTP code and only then told to go and read their email.
  // The challenge token holds no session, so this is UX rather than a hole,
  // but a login form that asks for a factor it will not accept is its own bug.
  const enrolled = await mfaService.isEnrolled(endUser.id);
  const heldForMfa = enrolled && credential.mailboxProven === true && !endUser.emailVerified;
  if (!heldForMfa) ensureEmailVerified(application, endUser);
  if (enrolled) {
    const challenge = issueMfaChallengeToken(endUser.id, application.id, application.tokenGeneration, {
      mailboxProven: heldForMfa,
      // The row the first factor was checked against. The session the
      // challenge turns into is issued on this, not on whatever the row
      // holds when the code arrives.
      basisStamp: endUser.sessionsInvalidBefore,
      ...(heldForMfa &&
        credential.pendingIdentity && {
          pendingIdentity: {
            p: credential.pendingIdentity.provider,
            a: credential.pendingIdentity.providerAccountId,
            e: credential.pendingIdentity.email,
          },
        }),
    });
    return {
      mfaRequired: true,
      endUser: redact(endUser),
      mfaChallengeToken: challenge.token,
      mfaChallengeExpiresAt: challenge.expiresAt,
    };
  }
  const result = await issuePair(application, endUser, { credential }, device);
  // The session is issued so the user can enrol; every other session route
  // refuses it with MFA_ENROLLMENT_REQUIRED until they do.
  return {
    mfaRequired: false,
    ...result,
    ...((await mfaEnrollmentOutstanding(application, endUser.id)) && { mfaEnrollmentRequired: true }),
  };
}

type HeldAuthEmail = Extract<AuthEmailReservation, { allowed: true }>;

/**
 * Answer a browser caller's request without waiting: send the mail, or, when
 * `send` is null because the request mails nobody, give the reservation back.
 * A dispatch that was attempted keeps its reservation whatever the transport
 * said, so a failing transport cannot be used to mint links without limit.
 */
function sendOrGiveBack(reserved: HeldAuthEmail, send: (() => Promise<unknown>) | null): void {
  if (send) void send().catch(() => undefined);
  else void reserved.unsent();
}

/**
 * A secret-key request that sends nothing gives its reservation back, and is
 * refused once the address has had as many of those as it may have mails. A
 * known address is refused at the cap by `reserveAuthEmail`; without this an
 * unknown one never would be, and the 429 would say which is which.
 */
async function refuseQuietRequestOverCap(reserved: HeldAuthEmail): Promise<void> {
  const quiet = await reserved.unsent();
  if (!quiet.allowed) throw authEmailCappedError(quiet.retryAfterSeconds);
}

/** Whether sign-in with this primary method is on, the predicate the sign-in routes enforce. */
export function authMethodEnabled(
  config: Pick<AuthConfig, 'methods'>,
  method: 'password' | 'magic_link',
): boolean {
  return config.methods.includes(method);
}

export function ensurePasswordMethodEnabled(application: Application): void {
  const config = AuthConfigSchema.parse(application.authConfig);
  if (!authMethodEnabled(config, 'password')) {
    throw new RekeyError({
      statusCode: 400,
      code: 'AUTH_METHOD_DISABLED',
      message: 'Password sign-up/sign-in is not enabled for this application.',
      fix: 'Enable the "password" method in the application\'s authConfig (Panel → your product → Settings → Sign-in methods).',
    });
  }
}


/**
 * Refuse `password` if it appears in the HIBP Pwned Passwords corpus.
 * Honours per-Application opt-out (`authConfig.passwordBreachCheckEnabled`)
 * and the env-level kill switch (`HIBP_BREACH_CHECK_DISABLED`). Errors /
 * timeouts let the password through, see `lib/breached-password.ts` for
 * the rationale.
 */
export async function ensurePasswordNotBreached(
  application: Application,
  password: string,
): Promise<void> {
  if (env.HIBP_BREACH_CHECK_DISABLED) return;
  const config = AuthConfigSchema.parse(application.authConfig);
  if (!config.passwordBreachCheckEnabled) return;
  const result = await checkPasswordBreached(password);
  if (result.breached) {
    throw new RekeyError({
      statusCode: 400,
      code: 'PASSWORD_BREACHED',
      message:
        `This password has been seen in ${result.count.toLocaleString()} known breach corpora and cannot be used.`,
      fix: 'Choose a password you haven\'t used anywhere else. A password manager generating a long random string is the easiest path.',
    });
  }
}

function ensureMagicLinkMethodEnabled(application: Application): void {
  const config = AuthConfigSchema.parse(application.authConfig);
  if (!authMethodEnabled(config, 'magic_link')) {
    throw new RekeyError({
      statusCode: 400,
      code: 'AUTH_METHOD_DISABLED',
      message: 'Magic-link sign-in is not enabled for this application.',
      fix: 'Enable the "magic_link" method in the application\'s authConfig (Panel → your product → Settings → Sign-in methods).',
    });
  }
}

/**
 * Refuse a session to a user who hasn't confirmed their address, when the
 * Application has `authConfig.requireEmailVerification` on.
 *
 * Its own code rather than `INVALID_CREDENTIALS`: the credential was right, and
 * the only way through is a link sitting in the user's inbox, an app that
 * cannot tell them that sends them round the reset-password loop forever. Same
 * shape as the other "credential fine, account not permitted" refusals
 * (lockout, erasure): distinct code, and a `fix` the customer's UI can act on.
 *
 * Only ever reached after a credential verified (it hangs off `issuePair` and
 * the MFA bridge, both of which run downstream of authentication). Checking
 * earlier would answer "does this address have an account here" for anyone who
 * asks, which is the enumeration oracle the single sign-in error code exists to
 * close.
 */
function ensureEmailVerified(application: Application, endUser: EndUser): void {
  const config = AuthConfigSchema.parse(application.authConfig);
  if (!config.requireEmailVerification || endUser.emailVerified) return;
  throw emailNotVerifiedError();
}

function emailNotVerifiedError(): RekeyError {
  return new RekeyError({
    statusCode: 403,
    code: 'EMAIL_NOT_VERIFIED',
    message: 'Confirm your email address before using this account, check your inbox for the verification link.',
    // The precondition in the middle sentence is load-bearing and used to be
    // missing. An external audit followed this `fix` on a bare deployment,
    // no mail transport, no `authConfig.appUrl`, and got
    // `{"emailSent":false,"verificationToken":null}`: no token, no mail, and
    // sign-in still refused, so the account was unreachable and the error that
    // sent them there gave no hint why. `deliverVerificationEmail` declines to
    // mint a token when no link would resolve, which is correct, but the
    // caller has to know that to get out of the loop.
    fix: 'The user has to open the email sent to their address. Signing up with a new address sends a verification link while this setting is on. Signing up with an address that already has an account sends that address what to do instead (sign in, or a link to choose a new password), and answers exactly like this so the response cannot be used to find out which addresses have accounts. Either mail is skipped once the address has reached its hourly email limit. If no verification link arrived, POST /api/v1/auth/resend-verification with the address, it needs no session, precisely because this refusal denies them one. That call only returns a token if a link can be built, so pass `verifyUrl` explicitly, set `authConfig.appUrl` or turn on the hosted portal first; without any of them it answers `verificationToken: null` and nothing is sent. Failing that, an operator can mark the address verified from Panel → your product → Customers.',
  });
}

/**
 * Tell the owner of an address that someone tried to sign up with it. Sent
 * only where sign-up itself must not say the address is taken, so the person
 * who owns it still learns what to do. Counted against the recipient's
 * allowance. A confirmed account is pointed at sign-in. An unconfirmed one
 * gets a reset link and never another verification link: that link would
 * ratify whatever password the first registrant set, and a reset replaces it.
 */
async function mailSignUpAttemptNotice(application: Application, email: string, appUrl?: string): Promise<void> {
  const owner = await prisma.endUser.findUnique({
    where: { applicationId_email: { applicationId: application.id, email } },
  });
  if (!owner || owner.erasedAt !== null || owner.bannedAt !== null) return;
  if (!(await mayMailUnattended(applicationEmailScope(application), owner.email))) return;
  if (!owner.emailVerified) {
    await authService.mailPasswordReset({ application, endUser: owner, eventKey: 'signup_finish_setup' });
    return;
  }
  await emailService.dispatch({
    application,
    eventKey: 'signup_existing_account',
    to: owner.email,
    variables: { userEmail: owner.email, appUrl: resolveAppUrl(application, appUrl) ?? '' },
  });
}

/**
 * Mint a verification token and post the `email_verification` mail.
 *
 * Shared by the explicit `/auth/send-verification` endpoint, the public
 * `/auth/resend-verification` endpoint and the automatic sign-up send, so all
 * three produce the same token lifetime, the same link and the same
 * delivery-failure bookkeeping. Never throws for a delivery problem: a
 * transport that is missing (`no_transport`) or broken (`error`) comes back as
 * `emailSent: false`, which is what lets sign-up treat this as best-effort.
 */
export async function deliverVerificationEmail(args: {
  application: Application;
  endUser: Pick<EndUser, 'id' | 'email'>;
  /** Caller-supplied link template; `{token}` is substituted. */
  verifyUrl?: string;
  /** Caller-supplied base URL, first rung of the `resolveAppUrl` chain. */
  appUrl?: string;
  /**
   * Refuse the send outright when no link resolves, instead of mailing a
   * verification email with no button in it.
   *
   * `buildTokenUrl(null, …)` returns '' and `{{#if verifyUrl}}` then drops the
   * button (lib/app-url.ts), right for the welcome mail, whose body still
   * reads without its CTA, and useless here: the `email_verification` template
   * says "click the button below to confirm this is your email address" and
   * there is no button. Composed with `requireEmailVerification`, that mail is
   * the only route into the account, so shipping it strands the user.
   *
   * Set by the UNATTENDED senders, sign-up and the public re-send, where
   * nobody asked for a token and the mail is the entire product of the call.
   * The authenticated `/auth/send-verification` deliberately does NOT set it:
   * that is an explicit integrator call whose documented no-transport contract
   * hands back `verificationToken` so the customer's own server can build the
   * link and send it, and refusing to mint would break integrations that never
   * relied on our template at all. Any caller can also pass `verifyUrl`, which
   * satisfies this on its own.
   */
  requireResolvableUrl?: boolean;
  /**
   * `reserve` counts this mail against the recipient's allowance here and
   * skips it when the allowance is spent. `reserved` is for a caller that
   * already counted it, before it looked the address up.
   */
  allowance: 'reserve' | 'reserved';
}): Promise<{ emailSent: boolean; verificationToken: string | null; cappedForSeconds?: number }> {
  // Resolved BEFORE the token is minted: a send we are about to refuse should
  // not leave a live token in the table either.
  // Refuse a destination this Application has not declared, see
  // assertAllowedTokenUrl. This link carries a live token in an email we send.
  assertAllowedTokenUrl(args.application, args.verifyUrl, 'verifyUrl');
  const page = args.verifyUrl === undefined ? defaultAuthLinkPage(args.application, 'verify', args.appUrl) : null;
  if (args.requireResolvableUrl === true && args.verifyUrl === undefined && page === null) {
    // The only trace this leaves, nothing reaches the transport, so there is
    // no `email_logs` row. Without it the fix would be a silent drop, which is
    // the same class of bug as the button-less mail it replaces.
    void recordAuthEmailDeliveryFailure({
      applicationId: args.application.id,
      tenantId: args.application.tenantId,
      eventKey: 'email_verification',
      endUserId: args.endUser.id,
      reason:
        'No verification link could be built: set authConfig.appUrl (Panel → your product → Settings → Sign-in methods → Product URL), add a redirect URL, turn on the hosted portal, or set DEFAULT_APP_URL.',
    });
    return { emailSent: false, verificationToken: null };
  }
  if (args.allowance === 'reserve') {
    const reserved = await reserveAuthEmail(applicationEmailScope(args.application), args.endUser.email);
    if (!reserved.allowed) {
      return { emailSent: false, verificationToken: null, cappedForSeconds: reserved.retryAfterSeconds };
    }
  }
  const issued = await issueVerificationToken({
    applicationId: args.application.id,
    endUserId: args.endUser.id,
    email: args.endUser.email,
  });
  const outcome = await emailService.dispatch({
    application: args.application,
    eventKey: 'email_verification',
    to: args.endUser.email,
    variables: {
      userEmail: args.endUser.email,
      // `!== undefined`, matching how `page` was decided above, a truthiness
      // test here would send an empty caller template down the `page` branch,
      // where `page` is deliberately null.
      verifyUrl:
        args.verifyUrl !== undefined
          ? args.verifyUrl.replace('{token}', encodeURIComponent(issued.raw))
          : buildTokenUrl(page, '', issued.raw),
      expiresAtIso: issued.record.expiresAt.toISOString(),
    },
  });
  if (outcome.kind === 'sent') {
    return { emailSent: true, verificationToken: null };
  }
  if (outcome.kind === 'error') {
    // Lower stakes than reset/magic-link (this token only flips
    // emailVerified) but the same reasoning: a failed send is not a
    // no-transport deployment, and the token should not land in logs.
    // Skipped for a SUPPRESSED send: that was the operator's own choice, not
    // a transport fault, and alarming them about it is noise.
    if (!outcome.suppressed) {
      void recordAuthEmailDeliveryFailure({
        applicationId: args.application.id,
        tenantId: args.application.tenantId,
        eventKey: 'email_verification',
        endUserId: args.endUser.id,
        reason: outcome.message,
      });
    }
    // OUTSIDE the guard. A suppressed send is still a send that did not
    // happen, so the token stays withheld, only the alarm is skipped.
    return { emailSent: false, verificationToken: null };
  }
  return { emailSent: false, verificationToken: issued.raw };
}

export const authService = {
  async signUp(input: SignUpInput): Promise<AuthResult> {
    ensurePasswordMethodEnabled(input.application);

    const config = AuthConfigSchema.parse(input.application.authConfig);
    assertSignupAllowed(config, input.authKind, input.email);
    const vouched = input.emailVerified === true;
    if (vouched && input.authKind === 'publishable') {
      throw new RekeyError({
        statusCode: 403,
        code: 'EMAIL_VERIFIED_REQUIRES_SECRET_KEY',
        message: 'Only a secret key can create an account with `emailVerified: true`.',
        fix: 'Drop `emailVerified` from the browser call and let the user confirm the address by email, or create the account from your server with a secret key once you have verified the address yourself.',
      });
    }
    assertDeviceBindingSatisfiable(input.application, input.device);
    // Before the account exists: the send below is fire-and-forget and would
    // swallow this refusal.
    assertAllowedTokenUrl(input.application, input.verifyUrl, 'verifyUrl');
    if (input.password.length < config.passwordMinLength) {
      throw new RekeyError({
        statusCode: 400,
        code: 'PASSWORD_TOO_SHORT',
        message: `Password must be at least ${config.passwordMinLength} characters.`,
        fix: `Send a password of length >= ${config.passwordMinLength}.`,
      });
    }
    await ensurePasswordNotBreached(input.application, input.password);
    if (input.metadata !== undefined) {
      // Same ceiling `updateSelf` applies, applied here too, see
      // `METADATA_MAX_BYTES`. Sign-up is reachable with a publishable key, so
      // "the caller is our own backend" was never true of this path.
      assertMetadataWithinLimit(input.metadata);
      // Identity claims are the operator's to assert, never the subject's. A
      // browser-shipped key must not be able to seed `metadata.oidc` at
      // creation time and pick its own `preferred_username`, that is the same
      // hole as the self-service PATCH, through a different door. A SECRET key
      // is the customer's own server, which IS the operator here.
      if (input.authKind === 'publishable') assertNoReservedMetadataKey(input.metadata);
    }
    // Workspace ceiling. Creation-only, see lib/tenant-limits.ts.
    await assertEndUserQuota(input.application.tenantId);

    const passwordHash = await hashPassword(input.password);
    // Look up the Application's default end-user role. New sign-ups always
    // start in the default role, operators can promote later via the
    // tenant PATCH endpoint.
    const defaultRole = await applicationRolesService.getDefault(input.application.id);

    const welcome = welcomeTiming(input.application, vouched);
    let endUser: EndUser;
    let deliveryIds: string[];
    try {
      // `user.created` is written in the same transaction as the row it
      // announces, so a crash after the commit cannot lose it and a create
      // that fails (the P2002 below included) announces nothing.
      ({ endUser, deliveryIds } = await prisma.$transaction(async (tx) => {
        const created = await tx.endUser.create({
          data: {
            applicationId: input.application.id,
            email: input.email.toLowerCase(),
            passwordHash,
            emailVerified: vouched,
            role: defaultRole.name,
            createdVia: 'password',
            welcomeEmailPending: welcome === 'pending',
            ...(input.metadata !== undefined && {
              metadata: input.metadata as never,
            }),
          },
        });
        const ids = await enqueueEvent(tx, {
          applicationId: input.application.id,
          type: 'user.created',
          data: { user: userSnapshot(created), via: 'password' },
        });
        return { endUser: created, deliveryIds: ids };
      }));
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') {
        // Where a new address is refused a session anyway, a taken one gets
        // the very same refusal: a 409 here would tell anyone holding the
        // publishable key which addresses have accounts. The owner is told by
        // mail instead. A secret key is the customer's own server and keeps
        // the 409; so does an Application that hands out a session at sign-up,
        // where a live session is an answer no refusal can imitate.
        if (config.requireEmailVerification && input.authKind === 'publishable') {
          void mailSignUpAttemptNotice(input.application, input.email.toLowerCase(), input.appUrl).catch(
            () => undefined,
          );
          throw emailNotVerifiedError();
        }
        throw new RekeyError({
          statusCode: 409,
          code: 'EMAIL_ALREADY_EXISTS',
          message: 'An end-user with that email already exists in this application.',
          fix: 'Use sign-in instead, or pick a different email. Email is unique per Application, not globally.',
        });
      }
      throw e;
    }

    // Verification email, same fire-and-forget contract as the welcome mail
    // it rides alongside (it does not replace it). On by default: a new
    // account should be able to confirm its address without the customer's
    // server having to call /auth/send-verification itself. An Application
    // with no email transport configured logs a `no_transport` send and moves
    // on; the token stays valid, so a later re-send still works.
    //
    // `requireResolvableUrl` because this send is unattended: nobody asked for
    // it, and an Application with no resolvable app URL would otherwise mail
    // every new user a confirmation with no button in it. Skipped, the
    // operator sees an `auth.email_delivery_failed` event naming the setting
    // to fix instead of nothing at all.
    //
    // Forced when `requireEmailVerification` is on, whatever the send switch
    // says. The gate below refuses this sign-up a session, so the link is the
    // only route into the account, the two settings together would otherwise
    // create accounts nobody, including their owner, could reach. (A user who
    // never got the mail can ask for another from /auth/resend-verification,
    // which needs no session.)
    if (!vouched && (config.sendVerificationEmailOnSignUp || config.requireEmailVerification)) {
      void deliverVerificationEmail({
        application: input.application,
        endUser,
        requireResolvableUrl: true,
        allowance: 'reserve',
        ...(input.appUrl !== undefined && { appUrl: input.appUrl }),
        ...(input.verifyUrl !== undefined && { verifyUrl: input.verifyUrl }),
      }).catch(() => undefined);
    }
    // After the verification mail, which matters more when the recipient's
    // allowance has room for only one. A held welcome goes out on the first
    // verification (`claimPendingWelcome`).
    if (welcome === 'now') sendWelcomeEmail(input.application, endUser.email, input.appUrl);

    // `user.created` was written with the row above; this only asks for the
    // first attempt now instead of at the poller's next pass.
    kickDeliveries(deliveryIds);

    // Throws 403 EMAIL_NOT_VERIFIED when the Application requires a confirmed
    // address. The account IS created and the verification mail IS on its way,
    // what the caller does not get is a session, which is the whole point of
    // the setting. Deliberately not a 201-with-null-tokens: `AuthResult` is a
    // published type across four SDKs, and making the tokens nullable to
    // describe a state only one Application in a hundred is in would push the
    // branch into every integrator's code.
    return issuePair(
      input.application,
      endUser,
      { credential: { via: 'password', isNewUser: true } },
      input.device,
    );
  },

  async signIn(input: SignInInput): Promise<SignInOutcome> {
    ensurePasswordMethodEnabled(input.application);

    let endUser = await prisma.endUser.findUnique({
      where: {
        applicationId_email: {
          applicationId: input.application.id,
          email: input.email.toLowerCase(),
        },
      },
    });

    // Per-(app, email) lockout via the Redis brute-force limiter. We surface
    // 429 TOO_MANY_FAILED_ATTEMPTS (with Retry-After) during the lock window
    // rather than silent INVALID_CREDENTIALS, yes this leaks "this email has
    // been signed-in-against recently," but the alternative is a legit user
    // staring at "wrong password" while their real password works. Matches
    // Clerk's posture. Keyed by email so it works whether or not the user
    // exists; we only record failures for existing users (no enumeration via
    // lockout of never-registered emails).
    // Scope built by the shared helper in lib/brute-force.ts, not locally: the
    // operator panel reads this same lock back and has to derive the key
    // identically or it reports "not locked" for a locked account.
    const lockScope = euLoginLockScope(input.application.id, input.email);
    await assertNotLocked(lockScope);

    // Single error code, never disclose whether email or password was wrong.
    let valid =
      // The decoy variant: an unknown address, or one with no password, costs
      // the same argon2 work as a wrong password, so the response time does
      // not say which accounts exist. The operator sign-in has always done
      // this; the end-user one is reachable with a publishable key.
      (await verifyPasswordOrDecoy(endUser?.passwordHash ?? null, input.password)) && endUser !== null;
    if (valid && endUser !== null && endUser.passwordHash && needsRehash(endUser.passwordHash)) {
      // An imported bcrypt hash just verified: this is the one moment the
      // plaintext is in hand, so upgrade to argon2id now. Written only over
      // the hash that verified. An unconditional write here could land after
      // a claim or a reset and put back the password they had just removed.
      const upgraded = await this.upgradeVerifiedHash(endUser, input.password);
      endUser = upgraded;
      valid = upgraded !== null;
    }
    if (!valid || endUser === null) {
      if (endUser) {
        const failure = await registerFailure(lockScope, LOGIN_POLICY);
        // Durable audit trail for the operator panel. Without these rows,
        // "why can't this user sign in?" is not answerable from the panel at
        // all: the only record of a failure was a Redis counter with a TTL,
        // which is gone by the time anyone asks.
        //
        // Fire-and-forget, like every other `recordSecurityEvent` call, the
        // response below must not wait on a log write, and must not change
        // shape or timing because of one.
        //
        // Emitted only for an end-user that EXISTS, matching the failure
        // counter's own posture two lines up. Recording attempts against
        // never-registered addresses would let anyone write attacker-chosen
        // strings into an operator's audit log, and the account-enumeration
        // signal it would create is the thing this whole path avoids. The
        // trade-off: credential-stuffing against unknown addresses is visible
        // in the request log, not here.
        void recordSecurityEvent({
          type: 'user.sign_in_failed',
          actorType: 'end_user',
          actorId: endUser.id,
          tenantId: input.application.tenantId,
          applicationId: input.application.id,
          ip: input.device?.ip ?? null,
          userAgent: input.device?.userAgent ?? null,
          metadata: { via: 'password', failuresInWindow: failure.failures },
        });
        if (failure.locked) {
          // Once per lockout, on the attempt that tripped it, not on every
          // attempt refused during the window.
          void recordSecurityEvent({
            type: 'user.locked_out',
            actorType: 'end_user',
            actorId: endUser.id,
            tenantId: input.application.tenantId,
            applicationId: input.application.id,
            ip: input.device?.ip ?? null,
            userAgent: input.device?.userAgent ?? null,
            metadata: {
              via: 'password',
              failuresInWindow: failure.failures,
              lockedForSec: failure.lockedForSec,
            },
          });
        }
      }
      throw invalidCredentials();
    }

    // Success, clear the failure counter + any lock.
    await clearFailures(lockScope);

    // MFA-aware: returns a challenge token instead of a session when enrolled.
    // Also where the email-verification gate fires, AFTER the clear above and
    // on purpose: the password WAS correct, so an unverified-address refusal is
    // not a failed attempt and must not push the account toward a lockout. A
    // user waiting on their confirmation link would otherwise lock themselves
    // out by retrying.
    return issueSessionOrMfaChallenge(
      input.application,
      endUser,
      { via: 'password', passwordHash: endUser.passwordHash },
      input.device,
    );
  },

  /**
   * Replace a bcrypt hash that just verified with argon2id, and return the
   * row the sign-in should carry on with. The write is conditional on the old
   * hash. When it loses (another sign-in upgraded first, or the password was
   * removed or changed), the row is read again and the password checked
   * against whatever it holds now: null when it no longer verifies. A failed
   * write keeps the working bcrypt hash for next time.
   */
  async upgradeVerifiedHash(endUser: EndUser, password: string): Promise<EndUser | null> {
    const verified = endUser.passwordHash;
    try {
      const passwordHash = await hashPassword(password);
      const written = await prisma.endUser.updateMany({
        where: { id: endUser.id, passwordHash: verified },
        data: { passwordHash },
      });
      if (written.count === 1) return { ...endUser, passwordHash };
    } catch {
      return endUser;
    }
    const current = await prisma.endUser.findUnique({ where: { id: endUser.id } });
    if (!current || !(await verifyPasswordOrDecoy(current.passwordHash, password))) return null;
    return current;
  },

  /**
   * Exchange an MFA challenge token + TOTP/backup code for a real session.
   *
   * The challenge token proves the user passed the primary factor (password
   * or OAuth) within the last 5 minutes. The TOTP/backup code proves
   * possession of the second factor. Both are required.
   *
   * Application-scope is enforced: the challenge token's `applicationId`
   * must match the calling secret key's Application. The TOTP secret +
   * backup-code hashes live in `MfaCredential` and are checked via
   * `mfaService.verify`.
   */
  async verifyMfaChallenge(input: {
    application: Application;
    mfaChallengeToken: string;
    code: string;
    device?: DeviceContext;
  }): Promise<AuthResult> {
    const claims = verifyMfaChallengeToken(
      input.mfaChallengeToken,
      input.application.id,
      input.application.tokenGeneration,
    );
    if (!claims) {
      throw new RekeyError({
        statusCode: 401,
        code: 'MFA_CHALLENGE_INVALID',
        message: 'MFA challenge token is invalid or expired.',
        fix: 'Sign in again to obtain a fresh challenge token (they expire after 5 minutes).',
      });
    }
    if (claims.applicationId !== input.application.id) {
      throw new RekeyError({
        statusCode: 401,
        code: 'MFA_CHALLENGE_WRONG_APPLICATION',
        message: 'MFA challenge token belongs to a different application.',
        fix: 'Sign in under the Application the calling secret key represents.',
      });
    }
    const endUser = await prisma.endUser.findUniqueOrThrow({ where: { id: claims.sub } });
    // Before the code is matched, so a ban placed after the challenge was
    // issued spends no backup code.
    assertEndUserCanAuthenticate(endUser);
    // A challenge from before the account's sessions were all ended stands
    // for a first factor that no longer counts.
    const firstFactorStamp = boundStamp(claims.sib);
    if (
      firstFactorStamp === undefined ||
      unanchoredTokenEnded(claims, endUser.sessionsInvalidBefore) ||
      (firstFactorStamp?.getTime() ?? null) !== (endUser.sessionsInvalidBefore?.getTime() ?? null)
    ) {
      throw new RekeyError({
        statusCode: 401,
        code: 'MFA_CHALLENGE_INVALID',
        message: 'MFA challenge token is invalid or expired.',
        fix: 'Sign in again to obtain a fresh challenge token (they expire after 5 minutes).',
      });
    }
    const mailboxProven = claims.mbx === true && !endUser.emailVerified;
    if (!mailboxProven) ensureEmailVerified(input.application, endUser);
    if (await isMfaChallengeSpent(input.mfaChallengeToken)) throw mfaChallengeUsedError();
    const codeRefused = (outcome: 'invalid' | 'reused'): RekeyError =>
      outcome === 'reused'
        ? mfaCodeReusedError('sign-in')
        : new RekeyError({
            statusCode: 401,
            code: 'MFA_CODE_INVALID',
            message: 'TOTP or backup code did not verify.',
            fix: 'Enter the current 6-digit code from your authenticator app, or one of the backup codes shown at MFA enrollment.',
          });
    // Two phases. Match first, spending nothing: the device answers below
    // name the user's devices and fire a webhook, so they wait for a proven
    // second factor. Then refuse on the device, still spending nothing, so a
    // user at the limit can release a device and resubmit the same challenge
    // and code. Only then spend the code and claim the challenge.
    const match = await mfaService.match({ endUserId: claims.sub, code: input.code });
    if (match.outcome === 'invalid' && match.spentBackupCode) throw mfaBackupCodeUsedError();
    if (match.outcome !== 'matched') throw codeRefused(match.outcome);
    const plan = await planDeviceBinding(input.application, endUser, input.device);
    if (plan) {
      const check = await devicesService.preflight({
        applicationId: input.application.id,
        endUserId: endUser.id,
        fingerprint: plan.fingerprint,
        ip: plan.ip,
        via: plan.via,
      });
      if (check.kind !== 'ok') throw deviceRefusal(input.application, check);
    }
    const spent = await match.spend();
    if (spent !== 'accepted') throw codeRefused(spent);
    if (!(await claimMfaChallenge(input.mfaChallengeToken, claims.exp))) throw mfaChallengeUsedError();
    // Issued on the stamp the first factor saw. A revocation of every session
    // between the check above and the write below is refused at the write.
    const basisUser = { ...endUser, sessionsInvalidBefore: firstFactorStamp };
    if (!mailboxProven) {
      return issuePair(input.application, basisUser, { credential: { via: 'mfa', challenge: true } }, input.device);
    }
    const promoted = await prisma.$transaction(async (tx) => {
      const done = await promoteAfterMfa(tx, input.application, endUser.id);
      if (claims.lnk) {
        // The identity that proved the mailbox, linked now that the second
        // factor has been given. Already linked (a second challenge from the
        // same provider account passed first) is fine.
        await tx.oAuthIdentity.createMany({
          data: [
            {
              applicationId: input.application.id,
              endUserId: endUser.id,
              provider: claims.lnk.p,
              providerAccountId: claims.lnk.a,
              email: claims.lnk.e,
            },
          ],
          skipDuplicates: true,
        });
      }
      return done;
    });
    kickDeliveries(promoted.deliveryIds);
    if (promoted.welcome) sendWelcomeEmail(input.application, promoted.user.email);
    return issuePair(
      input.application,
      { ...promoted.user, sessionsInvalidBefore: firstFactorStamp },
      { credential: { via: 'mfa', challenge: true } },
      input.device,
    );
  },

  /**
   * Exchange a refresh token for a fresh {access, refresh} pair. The
   * presented refresh is revoked atomically with issuing the replacement,
   * concurrent rotation requests don't both succeed.
   *
   * Cross-application guard: the refresh token's `applicationId` must
   * match the calling secret key's Application.
   */
  async refresh(
    application: Application,
    presentedRaw: string,
    device?: DeviceContext,
  ): Promise<AuthResult> {
    const outcome = await lookupRefreshToken(presentedRaw);
    if (outcome.kind === 'unknown') {
      throw new RekeyError({
        statusCode: 401,
        code: 'REFRESH_TOKEN_INVALID',
        message: 'Refresh token is unknown.',
        fix: 'Sign the user in again to obtain a fresh refresh token.',
      });
    }
    if (outcome.kind === 'revoked') {
      // Two very different things arrive here, and collapsing them made
      // "revoke this one device" revoke every device.
      //
      // `replacedById !== null`, the token was ROTATED and its replacement
      // issued, and someone is now replaying the spent one. That is the
      // compromise signal: either a stolen token or a client racing itself,
      // and we cannot tell which, so the whole chain loses value.
      //
      // `replacedById === null`, the token was DELIBERATELY revoked, by an
      // operator or by the user hitting "sign out this device". The revoked
      // device does not know it was revoked, so its next scheduled refresh
      // replays a dead token, and treating that as compromise signed the
      // user out everywhere, which is the opposite of what they asked for.
      //
      // The operator surface has discriminated on this since it was written
      // (see tenant-auth.service.ts); the end-user path had not.
      //
      // A rotated token presented again within moments of its rotation, while
      // its successor is still unused, is the one exception: that is a client
      // racing itself (two tabs, two instances, a retry after a lost
      // response), and it is refused without revoking anything. See
      // `refuseRotatedReplay`.
      if (outcome.token.replacedById !== null) {
        await refuseRotatedReplay(application, outcome.token, device, 'lookup');
      }
      // Deliberately says nothing about OTHER sessions. A token reaches here
      // either because this one device was signed out, in which case the
      // others are fine, or because it was caught in a family revocation
      // triggered elsewhere, in which case they are not. `replacedById` cannot
      // tell those apart, so the message does not guess.
      throw refreshTokenRevoked();
    }
    if (outcome.kind === 'expired') {
      throw new RekeyError({
        statusCode: 401,
        code: 'REFRESH_TOKEN_EXPIRED',
        message: 'Refresh token has expired.',
        fix: 'Sign the user in again.',
      });
    }
    if (outcome.token.applicationId !== application.id) {
      throw new RekeyError({
        statusCode: 401,
        code: 'REFRESH_TOKEN_WRONG_APPLICATION',
        message: 'Refresh token belongs to a different application.',
        fix: 'Issue a fresh token under the Application the calling secret key represents.',
      });
    }
    // Reject MCP-surface refresh tokens at the session endpoint, they're only
    // valid at the per-app OAuth /token endpoint. Prevents cross-surface
    // confusion (an mcp_account token shouldn't mint a full session).
    if (!refreshableKind(outcome.token.kind, device)) {
      throw new RekeyError({
        statusCode: 401,
        code: 'REFRESH_TOKEN_INVALID',
        message: 'This refresh token is not valid for session refresh.',
        fix: 'Refresh it where it was issued (the OAuth token endpoint for an MCP grant, the hosted portal for a portal session), or sign in again.',
      });
    }
    const portal = outcome.token.kind === 'portal';

    // Everything that can refuse runs BEFORE the rotation. `rotateRefreshToken`
    // spends the presented token: once it has run, a refusal below would leave
    // the client holding a token that is already replaced, and its retry would
    // read as a replay and burn the whole family. A device over the cap, a
    // blocked device and an unverified address are ordinary refusals, not
    // compromise signals, and must cost the client nothing but this request.
    const endUser = await prisma.endUser.findUniqueOrThrow({ where: { id: outcome.token.endUserId } });
    // Erasure and ban: a refresh token issued before either must not mint a
    // fresh access token. Both also revoke every refresh token, but a sign-in
    // racing the ban can commit a new one after that revoke, and this read is
    // what stops it.
    assertEndUserCanAuthenticate(endUser);
    // Email-verification gate, re-checked rather than trusted from issue time.
    // A refresh chain lasts 30 days: without this, an operator who switches
    // `requireEmailVerification` on is switching it on for future sign-ins
    // only, and every unconfirmed account that already holds a refresh token
    // keeps renewing for a month. Re-checking bounds that to one access-token
    // lifetime.
    ensureEmailVerified(application, endUser);
    // Device binding across the rotation.
    //
    // A chain bound at sign-in stays bound: the presented row carries
    // `deviceId` and the rotation copies it. If the caller ALSO sent a
    // fingerprint it must be the same machine, a refresh token replayed from
    // a different device is the stolen-token case, and it is treated like a
    // reuse: the whole family is revoked. A chain that was never bound may be
    // bound now (a client upgraded to send fingerprints mid-session); one that
    // stays unbound is left alone, `deviceBinding: required` gates primary
    // sign-in only, so flipping it never signs existing users out.
    let deviceId = outcome.token.deviceId;
    if (deviceId && device?.fingerprint) {
      const bound = await prisma.device.findUnique({ where: { id: deviceId } });
      if (bound && bound.fingerprint !== device.fingerprint) {
        await revokeAllForEndUser(endUser.id);
        throw new RekeyError({
          statusCode: 401,
          code: 'REFRESH_TOKEN_DEVICE_MISMATCH',
          message:
            'This session is bound to a different device. All sessions for this user have been revoked as a precaution.',
          fix: 'Sign the user in again from this device.',
        });
      }
    }
    //
    // Decision before the rotation, write after it. The device row insert and
    // the `device.registered` webhook are side effects of admitting a machine,
    // and they must wait until the presented token has actually been spent
    // by THIS request: two requests presenting the same token both pass the
    // lookup above, and only one of them wins the rotation. If the loser is a
    // stolen token from a new machine, writing the device first would
    // register the thief's machine and announce it to the operator before
    // the reuse detection burned the family. So the decision (blocked, over
    // the limit, released) is made here with nothing written, and the write
    // happens once `rotateRefreshToken` has succeeded.
    // A portal chain never binds a device, whatever the request sends.
    const plan = portal
      ? null
      : await planDeviceBinding(application, endUser, {
          ...device,
          deviceId,
          primary: false,
        });
    if (plan) {
      const check = await devicesService.preflight({
        applicationId: application.id,
        endUserId: endUser.id,
        fingerprint: plan.fingerprint,
        ip: plan.ip,
        via: plan.via,
      });
      if (check.kind !== 'ok') throw deviceRefusal(application, check);
    }

    let replacement;
    try {
      replacement = await rotateRefreshToken(outcome.token);
    } catch (e) {
      // `rotateRefreshToken` throws `REFRESH_TOKEN_RACE` when a concurrent
      // rotation already flipped the same row: this request passed the lookup
      // and lost the rotation. That is a replay caught mid-flight, so it gets
      // the replay answer, judged on the row as the winner left it (the
      // winner's transaction has committed by the time our conditional update
      // returns 0). Without this catch the race propagated as an unhandled 500.
      if ((e as Error).message === 'REFRESH_TOKEN_RACE') {
        const spent = await prisma.refreshToken.findUniqueOrThrow({ where: { id: outcome.token.id } });
        // Revoked without a successor: the session was ended (a claim, a
        // sign-out, a password change) while this request was in flight. That
        // is not a replay, and answering it as one would revoke the sessions
        // of whoever now holds the account.
        if (spent.replacedById === null) throw refreshTokenRevoked();
        await refuseRotatedReplay(application, spent, device, 'rotation_race');
      }
      throw e;
    }
    // The write. `touch` re-decides under the device lock, so the only way it
    // refuses now is a machine of the same user admitted between the
    // preflight and here. The presented token is already spent, so the
    // replacement is revoked too rather than handed out unbound: the chain
    // ends and the client signs in again, which is what a refusal on a
    // primary sign-in would have told it anyway.
    //
    // And the refusal is re-coded as a REFRESH_TOKEN_* verdict. Thrown as
    // DEVICE_LIMIT_REACHED or DEVICE_BLOCKED, an SDK that clears its cookies
    // only on token verdicts (sdk-nextjs matches the REFRESH_TOKEN_ prefix)
    // kept the spent token, replayed it on the next request, and reuse
    // detection revoked every session the user had. Before the rotation the
    // DEVICE_* codes stay: there the presented token is unspent and valid.
    let rebound = deviceId;
    if (plan) {
      try {
        rebound = await commitDeviceBinding(application, endUser, plan);
      } catch (e) {
        await prisma.refreshToken.updateMany({
          where: { id: replacement.record.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        throw refusalAfterRotation(e);
      }
    }
    // Preserve the session's active org across refresh, but self-heal: if the
    // user left the org since the last token, drop the `oid` (and clear it on
    // the rotated refresh row) so a stale active org can't linger.
    let oid = replacement.record.activeOrganizationId ?? undefined;
    if (oid) {
      const stillMember = await prisma.organizationMembership.findUnique({
        where: { organizationId_endUserId: { organizationId: oid, endUserId: endUser.id } },
        select: { id: true },
      });
      if (!stillMember) {
        oid = undefined;
        await prisma.refreshToken.update({
          where: { id: replacement.record.id },
          data: { activeOrganizationId: null },
        });
      }
    }
    if (rebound !== deviceId) {
      // Unbound chain that just identified itself: persist the binding so the
      // next rotation carries it without the client repeating the fingerprint.
      await prisma.refreshToken.update({
        where: { id: replacement.record.id },
        data: { deviceId: rebound },
      });
      deviceId = rebound;
    }
    await recordActivitySafely(endUser, replacement.record.clientPlatform);
    const access = await issueUserAccessTokenForApp(application, endUser.id, {
      ...(oid && { activeOrganizationId: oid }),
      ...(deviceId && { deviceId }),
      sessionId: replacement.record.sessionId,
      portal,
    });
    return {
      endUser: redact(endUser),
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt,
      refreshToken: replacement.raw,
      refreshTokenExpiresAt: replacement.record.expiresAt,
      deviceId,
      isNewUser: false,
    };
  },

  /**
   * Set (or clear) the session's active organization and mint a fresh
   * {access, refresh} pair carrying the `oid` claim. Membership MUST be
   * validated by the caller (the route does `requireMembership`) before
   * calling this with a non-null org. Pass `null` to switch back to the
   * personal pool. Mirrors the operator-side `switchWorkspace`.
   *
   * `impersonation` is required, not optional: pass `req.impersonation`. An
   * impersonated session is refused by `issuePair` (403
   * IMPERSONATION_ACTION_FORBIDDEN) before anything is written.
   */
  async switchActiveOrganization(args: {
    application: Application;
    endUserId: string;
    activeOrganizationId: string | null;
    impersonation: ImpersonationContext | undefined;
    /** `req.sessionStamp`: the stamp the session middleware admitted this request against. */
    sessionStamp: Date | null;
    /** `req.portalSession`: the current session is a portal session. */
    portalSession?: boolean;
    device?: DeviceContext;
  }): Promise<AuthResult> {
    const endUser = await prisma.endUser.findUniqueOrThrow({ where: { id: args.endUserId } });
    return issuePair(
      args.application,
      endUser,
      { session: { impersonation: args.impersonation, stamp: args.sessionStamp, portal: args.portalSession === true } },
      args.device,
      args.activeOrganizationId ?? undefined,
    );
  },

  /**
   * Revoke a refresh token. Idempotent, calling on an already-revoked or
   * unknown token is a no-op (we don't disclose whether it existed).
   */
  async signOut(presentedRaw: string): Promise<void> {
    await revokeRefreshToken(presentedRaw);
  },

  /**
   * Issue a password-reset token.
   *
   * ENUMERATION, a PUBLISHABLE caller always gets the same body, whatever
   * happened: `{ delivered: true, emailSent: true, resetToken: null }`. That is
   * the classic "if an account exists we have emailed it" response, and for a
   * browser it is the only safe one: the key ships in a JS bundle, so anything
   * that varies with account existence is an oracle anyone can read.
   *
   * Those two booleans therefore carry NO information for a publishable caller.
   * They are not a report on what happened, and a browser cannot act on them
   * anyway, it never receives a token in either case.
   *
   * A SECRET-key caller still gets the truth, because it needs it: the
   * no-transport contract hands it the raw token to forward, so it must be able
   * to tell "there is no such user" from "here is the token". A secret key is a
   * server-side credential, so enumeration there is bounded by the customer's
   * own backend rather than exposed to the internet.
   *
   * Delivery strategy:
   *   - If the Application has BYO Resend creds (or RESEND_DEFAULT_API_KEY
   *     is set), we transport the email ourselves and return
   *     `{ delivered: true, emailSent: true, resetToken: null }`. The
   *     customer's server has no further work.
   *   - Otherwise (no transport configured) a SECRET-key caller gets the raw
   *     token in `resetToken`, the legacy "Rekey does not send email"
   *     contract where the customer's server forwards it via their own
   *     provider. A PUBLISHABLE-key caller never does: that key ships in
   *     browser code, so handing it a reset token is account takeover.
   *
   * `resetUrl` is optional; when unset we substitute a placeholder so the
   * customer's app templates remain valid. Callers should always supply
   * it for working links.
   */
  async requestPasswordReset(input: {
    application: Application;
    email: string;
    /** Optional URL the email's reset button should point at, with `{token}` substituted. */
    resetUrl?: string;
    /**
     * Which credential the caller presented. A publishable key is meant to be
     * embedded in browser code, so it must NEVER receive the raw reset token,
     * see the fallback branch below.
     */
    authKind?: AuthKind;
  }): Promise<{
    delivered: boolean;
    emailSent: boolean;
    resetToken: string | null;
  }> {
    ensurePasswordMethodEnabled(input.application);
    // Before the lookup: refusing only for a known address would tell a
    // publishable-key caller which addresses have accounts.
    assertAllowedTokenUrl(input.application, input.resetUrl, 'resetUrl');
    const publishable = input.authKind === 'publishable';
    // Also before the lookup, so a known and an unknown address spend the
    // recipient's allowance alike, and a counter outage refuses both.
    const reserved = await reserveAuthEmail(applicationEmailScope(input.application), input.email);
    if (!reserved.allowed) {
      if (publishable) return PUBLISHABLE_SEND_RESPONSE;
      throw authEmailCappedError(reserved.retryAfterSeconds);
    }
    const endUser = await prisma.endUser.findUnique({
      where: {
        applicationId_email: {
          applicationId: input.application.id,
          email: input.email.toLowerCase(),
        },
      },
    });
    const mail = endUser && endUser.bannedAt === null
      ? () => this.mailPasswordReset({ application: input.application, endUser, resetUrl: input.resetUrl })
      : null;
    if (publishable) {
      // A browser caller gets the constant body without waiting for the mail:
      // waiting only for addresses that have an account would time them apart
      // from the ones that do not. A banned account is mailed nothing.
      sendOrGiveBack(reserved, mail);
      return PUBLISHABLE_SEND_RESPONSE;
    }
    // A banned account gets exactly the unknown-address answer: no mail, and
    // nothing in the response that tells a caller the address is banned.
    if (!mail) {
      await refuseQuietRequestOverCap(reserved);
      return { delivered: false, emailSent: false, resetToken: null };
    }
    return mail();
  },

  /**
   * Mint a reset token and mail it. Returns what a SECRET-key caller is told;
   * a publishable caller never sees this and is answered before it runs.
   */
  async mailPasswordReset(input: {
    application: Application;
    endUser: EndUser;
    resetUrl?: string | undefined;
    /** The built-in event to send; the sign-up notice reuses this with its own. */
    eventKey?: 'password_reset' | 'signup_finish_setup';
  }): Promise<{ delivered: boolean; emailSent: boolean; resetToken: string | null }> {
    const { endUser } = input;
    const eventKey = input.eventKey ?? 'password_reset';
    const issued = await issueResetToken(input.application.id, endUser.id);

    const outcome = await emailService.dispatch({
      application: input.application,
      eventKey,
      to: endUser.email,
      variables: {
        userEmail: endUser.email,
        // Caller-supplied template wins; otherwise build one on the resolved
        // app URL. Empty string when nothing resolves, the template then
        // renders no button at all instead of linking a live reset token to
        // a domain the operator does not own.
        resetUrl: input.resetUrl
          ? input.resetUrl.replace('{token}', encodeURIComponent(issued.raw))
          : buildTokenUrl(defaultAuthLinkPage(input.application, 'reset'), '', issued.raw),
        expiresAtIso: issued.record.expiresAt.toISOString(),
      },
    });

    if (outcome.kind === 'sent') {
      // Email delivered via our transport, never expose the raw token to
      // the API caller. The user receives it in their inbox.
      return { delivered: true, emailSent: true, resetToken: null };
    }
    // Everything below reports what actually happened, which is exactly what a
    // publishable caller must not learn. Collapse it to the constant response;
    // the security event still records the real outcome for the operator.
    if (outcome.kind === 'error') {
      // Send FAILED (bad key, quota, network), withhold the token rather than
      // hand a live credential to whatever is logging responses.
      //
      // `emailSent: false` deliberately differs from the delivered path above.
      // It reports TRANSPORT health, not account existence: both branches are
      // reached only by an existing user, so it tells a prober nothing about
      // whether an address has an account. (What does differ on existence is
      // `delivered`, see the caveat on this method's docblock.)
      //
      // The alarm is skipped for a SUPPRESSED send: that was the operator's
      // own configuration choice, and filling their activity feed with
      // `auth.email_delivery_failed` about it is noise, not a signal.
      if (!outcome.suppressed) {
        void recordAuthEmailDeliveryFailure({
          applicationId: input.application.id,
          tenantId: input.application.tenantId,
          eventKey,
          endUserId: endUser.id,
          reason: outcome.message,
        });
      }
      // The RETURN stays outside that guard, and this is exactly why
      // suppression returns `error` rather than `no_transport`: falling
      // through from here would reach the legacy branch that hands the RAW
      // RESET TOKEN back to the caller. Turning email off must never turn the
      // API into a token dispenser.
      return { delivered: true, emailSent: false, resetToken: null };
    }
    // No transport. The legacy contract hands the raw token back
    // so the customer's SERVER can forward it via its own provider, but that
    // is only ever safe for a secret-key caller. A publishable key lives in
    // browser code, so returning the token there let anyone holding it reset
    // any end-user's password and sign in as them (full account takeover).
    // Browser-driven reset flows require configured email transport; without
    // it we report undelivered and withhold the token.
    return { delivered: true, emailSent: false, resetToken: issued.raw };
  },

  /**
   * Consume a reset token + set the new password. On success, every existing
   * refresh token for this user is revoked, anyone holding a session via the
   * compromised credential is signed out.
   */
  async resetPassword(input: {
    application: Application;
    token: string;
    newPassword: string;
  }): Promise<{ ok: true }> {
    const config = AuthConfigSchema.parse(input.application.authConfig);
    if (input.newPassword.length < config.passwordMinLength) {
      throw new RekeyError({
        statusCode: 400,
        code: 'PASSWORD_TOO_SHORT',
        message: `Password must be at least ${config.passwordMinLength} characters.`,
        fix: `Send a password of length >= ${config.passwordMinLength}.`,
      });
    }
    await ensurePasswordNotBreached(input.application, input.newPassword);

    const outcome = await lookupResetToken(input.token);
    if (outcome.kind === 'unknown') {
      throw new RekeyError({
        statusCode: 401,
        code: 'PASSWORD_RESET_TOKEN_INVALID',
        message: 'Reset token is unknown.',
        fix: 'Request a fresh reset token via /api/v1/auth/forgot-password.',
      });
    }
    if (outcome.kind === 'consumed') {
      throw new RekeyError({
        statusCode: 401,
        code: 'PASSWORD_RESET_TOKEN_USED',
        message: 'Reset token has already been used.',
        fix: 'Request a fresh reset token. A used token cannot be replayed.',
      });
    }
    if (outcome.kind === 'expired') {
      throw new RekeyError({
        statusCode: 401,
        code: 'PASSWORD_RESET_TOKEN_EXPIRED',
        message: 'Reset token has expired.',
        fix: 'Request a fresh reset token via /api/v1/auth/forgot-password.',
      });
    }
    if (outcome.token.applicationId !== input.application.id) {
      throw new RekeyError({
        statusCode: 401,
        code: 'PASSWORD_RESET_TOKEN_WRONG_APPLICATION',
        message: 'Reset token belongs to a different application.',
        fix: 'Request a fresh token under the correct Application.',
      });
    }

    // Only the mailbox owner holds this token, so naming the ban tells nobody
    // anything new. Checked before the token is spent so a lifted ban leaves
    // it usable. The ban also deletes outstanding reset tokens; this catches
    // one issued by a request that raced it.
    const owner = await prisma.endUser.findUniqueOrThrow({
      where: { id: outcome.token.endUserId },
      select: { erasedAt: true, bannedAt: true },
    });
    assertEndUserCanAuthenticate(owner);

    const consumed = await consumeResetToken(outcome.token);
    if (!consumed) {
      // Lost the race; another request beat us. Treat as already-used.
      throw new RekeyError({
        statusCode: 401,
        code: 'PASSWORD_RESET_TOKEN_USED',
        message: 'Reset token has already been used.',
        fix: 'Request a fresh reset token.',
      });
    }

    const passwordHash = await hashPassword(input.newPassword);
    // Atomic: revoke every refresh BEFORE flipping the password hash, so a
    // crash mid-flight never leaves us with a new password + the old
    // sessions still live. Both writes commit-or-rollback together.
    const { updated, deliveryIds, welcome, noticeDue } = await prisma.$transaction(async (tx) => {
      // The reset link went to the mailbox and nowhere else, so completing it
      // proves the address. On an account nobody had confirmed that is a
      // claim: passkeys, linked providers and anything else set by whoever
      // registered first go with the old password.
      const claim = await claimUnverifiedAccount(
        tx,
        { id: outcome.token.endUserId, applicationId: input.application.id },
        { via: 'password_reset', passwordHash },
      );
      let user: EndUser;
      if (claim.kind === 'claimed') {
        user = claim.user;
      } else {
        await tx.refreshToken.updateMany({
          where: { endUserId: outcome.token.endUserId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        user = await tx.endUser.update({
          where: { id: outcome.token.endUserId },
          // A reset is the compromise-recovery path: the attacker's access token
          // must stop now, not at its expiry.
          data: { passwordHash, sessionsInvalidBefore: new Date() },
        });
      }
      const ids = await enqueueEvent(tx, {
        applicationId: input.application.id,
        type: 'password.changed',
        data: { userId: user.id, email: user.email, via: 'reset' },
      });
      return {
        updated: user,
        deliveryIds: claim.kind === 'claimed' ? [...claim.deliveryIds, ...ids] : ids,
        welcome: claim.kind === 'claimed' && claim.welcome,
        noticeDue: claim.kind === 'claimed' && claim.signInMethodsRemoved,
      };
    });
    if (welcome) sendWelcomeEmail(input.application, updated.email);
    // The reset replaced the password, which `password_changed` below says.
    // When the claim also removed a passkey, a linked provider or a licence
    // key, the address is owed the notice that says so.
    if (noticeDue) sendAccountClaimedEmail(input.application, updated.email);

    // Notify the user that the password changed, security-critical event.
    // Fire-and-forget; we never let a delivery failure block the reset.
    void emailService
      .dispatch({
        application: input.application,
        eventKey: 'password_changed',
        to: updated.email,
        variables: {
          userEmail: updated.email,
          changedAtIso: new Date().toISOString(),
        },
      })
      .catch(() => undefined);
    kickDeliveries(deliveryIds);

    return { ok: true };
  },

  /**
   * Authenticated password change. Verifies the current password before
   * accepting the new one, then revokes every refresh token for this user
   * so other devices are signed out. The caller's *current* session keeps
   * its access token until it naturally expires (15 min).
   */
  async changePassword(input: {
    application: Application;
    endUserId: string;
    currentPassword: string;
    newPassword: string;
  }): Promise<{ ok: true }> {
    const config = AuthConfigSchema.parse(input.application.authConfig);
    if (input.newPassword.length < config.passwordMinLength) {
      throw new RekeyError({
        statusCode: 400,
        code: 'PASSWORD_TOO_SHORT',
        message: `Password must be at least ${config.passwordMinLength} characters.`,
        fix: `Send a password of length >= ${config.passwordMinLength}.`,
      });
    }
    const endUser = await prisma.endUser.findUnique({ where: { id: input.endUserId } });
    if (!endUser || endUser.applicationId !== input.application.id) {
      throw new RekeyError({
        statusCode: 404,
        code: 'END_USER_NOT_FOUND',
        message: 'End-user not found in this application.',
        fix: 'Verify the user id and that the calling secret key belongs to the right Application.',
      });
    }

    // The current password is the secret sign-in checks, so a wrong guess
    // counts toward the same account lockout, and the check runs BEFORE the
    // breach lookup so a guesser cannot spend it (it calls out to HIBP).
    const lockScope = euLoginLockScope(input.application.id, endUser.email);
    await assertNotLocked(lockScope);
    const ok = await verifyPassword(endUser.passwordHash, input.currentPassword);
    if (!ok) {
      await registerFailure(lockScope, LOGIN_POLICY);
      throw new RekeyError({
        statusCode: 401,
        code: 'INVALID_CREDENTIALS',
        message: 'Current password is incorrect.',
        fix: 'Verify the current password and try again.',
      });
    }
    await clearFailures(lockScope);

    await ensurePasswordNotBreached(input.application, input.newPassword);

    const newHash = await hashPassword(input.newPassword);
    // One transaction holding the user's row: the new hash, the stamp and the
    // revocations land together, and a sign-in with the old password that is
    // in flight cannot write a session after them.
    const deliveryIds = await prisma.$transaction(async (tx) => {
      const row = await lockEndUserCredentials(tx, endUser.id);
      // The password that was checked above is no longer the account's.
      if (row?.passwordHash !== endUser.passwordHash) {
        throw new RekeyError({
          statusCode: 401,
          code: 'INVALID_CREDENTIALS',
          message: 'Current password is incorrect.',
          fix: 'Verify the current password and try again.',
        });
      }
      await tx.endUser.update({
        where: { id: endUser.id },
        data: { passwordHash: newHash },
      });
      await revokeAllForEndUser(endUser.id, tx);
      return enqueueEvent(tx, {
        applicationId: input.application.id,
        type: 'password.changed',
        data: { userId: endUser.id, email: endUser.email, via: 'change' },
      });
    });

    void emailService
      .dispatch({
        application: input.application,
        eventKey: 'password_changed',
        to: endUser.email,
        variables: {
          userEmail: endUser.email,
          changedAtIso: new Date().toISOString(),
        },
      })
      .catch(() => undefined);
    kickDeliveries(deliveryIds);

    return { ok: true };
  },

  /**
   * Revoke every active refresh token for this end-user, "sign out
   * everywhere". The caller's access token stays valid until its 15-min
   * expiry; clear it client-side for a true full logout.
   */
  async signOutEverywhere(endUserId: string): Promise<{ revokedCount: number }> {
    const revokedCount = await revokeAllForEndUser(endUserId);
    return { revokedCount };
  },

  /**
   * Request a magic-link sign-in email.
   *
   * Enumeration-safe: same response shape whether the email exists or not.
   * When transport is configured (BYO Resend or RESEND_DEFAULT_*), we send
   * and hide the token. Otherwise the legacy contract applies, caller
   * receives the raw token in `magicLinkToken` to forward via their own
   * provider.
   *
   * When sign-up is enabled and the email has no account yet, we issue a
   * token with `endUserId = null`. The verify path creates the EndUser
   * atomically with the consume, so the token can't be replayed to mint
   * multiple accounts, AND the welcome / verified-email side-effects fire
   * exactly once.
   */
  async requestMagicLink(input: {
    application: Application;
    email: string;
    /** Optional URL containing the literal `{token}` placeholder. */
    signInUrl?: string;
    /** Calling key kind, gates new-user link issuance under `secret_only`. */
    authKind?: AuthKind;
  }): Promise<{
    delivered: boolean;
    emailSent: boolean;
    magicLinkToken: string | null;
  }> {
    ensureMagicLinkMethodEnabled(input.application);
    const config = AuthConfigSchema.parse(input.application.authConfig);
    // Before the lookup, for the same reason as requestPasswordReset.
    assertAllowedTokenUrl(input.application, input.signInUrl, 'signInUrl');

    const email = input.email.toLowerCase();
    const publishable = input.authKind === 'publishable';
    // Before the lookup, so a known and an unknown address spend the
    // recipient's allowance alike, and a counter outage refuses both.
    const reserved = await reserveAuthEmail(applicationEmailScope(input.application), email);
    if (!reserved.allowed) {
      if (publishable) return PUBLISHABLE_MAGIC_LINK_RESPONSE;
      throw authEmailCappedError(reserved.retryAfterSeconds);
    }
    const endUser = await prisma.endUser.findUnique({
      where: { applicationId_email: { applicationId: input.application.id, email } },
    });

    // Refuse to mint a magic link that would auto-create a user when this
    // caller isn't allowed to create one (invite_only, secret_only reached with
    // a publishable key, or an email domain the sign-up rules refuse). Existing
    // users still get a sign-in link. A banned account is answered the same
    // way: no link is minted or mailed.
    //
    // For a SECRET key `delivered` differs: a refused or banned address reads
    // `false`, a sent link `true`. A secret key belongs to the operator's own
    // backend, which may know.
    const refused = (!endUser && !signupAllowed(config, input.authKind, email)) || Boolean(endUser?.bannedAt);
    if (publishable) {
      // A browser caller gets the constant body without waiting for the mail,
      // so a refusal, an unknown address and a real send take the same time.
      sendOrGiveBack(
        reserved,
        refused
          ? null
          : () => this.mailMagicLink({ application: input.application, email, endUser, signInUrl: input.signInUrl }),
      );
      return PUBLISHABLE_MAGIC_LINK_RESPONSE;
    }
    if (refused) {
      await refuseQuietRequestOverCap(reserved);
      return { delivered: false, emailSent: false, magicLinkToken: null };
    }
    return this.mailMagicLink({ application: input.application, email, endUser, signInUrl: input.signInUrl });
  },

  /**
   * Mint a sign-in link and mail it. Returns what a SECRET-key caller is told;
   * a publishable caller never sees this and is answered before it runs.
   */
  async mailMagicLink(input: {
    application: Application;
    email: string;
    endUser: EndUser | null;
    signInUrl?: string | undefined;
  }): Promise<{ delivered: boolean; emailSent: boolean; magicLinkToken: string | null }> {
    const { email, endUser } = input;
    const issued = await issueMagicLinkToken({
      applicationId: input.application.id,
      endUserId: endUser?.id ?? null,
      email,
    });

    const outcome = await emailService.dispatch({
      application: input.application,
      eventKey: 'magic_link_signin',
      to: email,
      variables: {
        userEmail: email,
        // Same rule as the reset link, and the stakes are higher: this token
        // IS a session. No resolvable base ⇒ no button, never a dead href.
        signInUrl: input.signInUrl
          ? input.signInUrl.replace('{token}', encodeURIComponent(issued.raw))
          : buildTokenUrl(defaultAuthLinkPage(input.application, 'signIn'), '', issued.raw),
        expiresAtIso: issued.record.expiresAt.toISOString(),
      },
    });

    if (outcome.kind === 'sent') {
      return { delivered: true, emailSent: true, magicLinkToken: null };
    }
    if (outcome.kind === 'error') {
      // As above, and the stakes are higher: this token IS a session.
      //
      // Skipped for a SUPPRESSED send, the operator's own choice, not a fault.
      if (!outcome.suppressed) {
        void recordAuthEmailDeliveryFailure({
          applicationId: input.application.id,
          tenantId: input.application.tenantId,
          eventKey: 'magic_link_signin',
          endUserId: endUser?.id ?? null,
          reason: outcome.message,
        });
      }
      // The RETURN stays outside that guard. A magic-link token IS a session,
      // so a suppressed send must withhold it exactly as a failed one does.
      return { delivered: true, emailSent: false, magicLinkToken: null };
    }
    // Same rule as requestPasswordReset, and the stakes are higher: a
    // magic-link token IS a session, verifying it signs the holder in with no
    // password involved. The raw-token fallback is for a customer's SERVER to
    // forward via its own provider, so it is only ever safe for a secret key.
    // A publishable key lives in browser code; handing it this token is
    // instant account takeover.
    return { delivered: true, emailSent: false, magicLinkToken: issued.raw };
  },

  /**
   * Consume a magic-link token and complete sign-in.
   *
   * Returns the same `SignInOutcome` discriminated union as password sign-in,
   * so MFA-enrolled users get a challenge token, others get a session.
   *
   * For tokens issued without an `endUserId` (new-user magic link), the
   * EndUser is created atomically inside the consume transaction, with
   * `emailVerified: true` (the magic link is itself proof of email
   * ownership), assigned the Application's default role, and the
   * lifecycle side-effects (welcome email, user.created webhook) fire.
   *
   * An EXISTING user's `emailVerified` is promoted to true on the same
   * reasoning, the proof is identical whether or not the account predates the
   * link. It is only ever set, never cleared.
   *
   * Stale-email guard: if the user's email changed between issue and
   * consume, the token is refused (`MAGIC_LINK_STALE`). It is what makes the
   * promotion above sound: the proof is of the address on the account NOW.
   */
  async verifyMagicLink(input: {
    application: Application;
    token: string;
    device?: DeviceContext;
    /** Calling key kind, a `secret_only` app refuses creation via pub key. */
    authKind?: AuthKind;
  }): Promise<SignInOutcome> {
    ensureMagicLinkMethodEnabled(input.application);

    const outcome = await lookupMagicLinkToken(input.token);
    if (outcome.kind === 'unknown') {
      throw new RekeyError({
        statusCode: 401,
        code: 'MAGIC_LINK_INVALID',
        message: 'Magic-link token is unknown.',
        fix: 'Request a fresh magic link via /api/v1/auth/magic-link/request.',
      });
    }
    if (outcome.kind === 'consumed') {
      throw new RekeyError({
        statusCode: 401,
        code: 'MAGIC_LINK_USED',
        message: 'Magic-link token has already been used.',
        fix: 'Request a fresh magic link.',
      });
    }
    if (outcome.kind === 'expired') {
      throw new RekeyError({
        statusCode: 401,
        code: 'MAGIC_LINK_EXPIRED',
        message: 'Magic-link token has expired.',
        fix: 'Magic links last 15 minutes, request a fresh one.',
      });
    }
    if (outcome.token.applicationId !== input.application.id) {
      throw new RekeyError({
        statusCode: 401,
        code: 'MAGIC_LINK_WRONG_APPLICATION',
        message: 'Magic-link token belongs to a different application.',
        fix: 'Request a fresh token under the correct Application.',
      });
    }

    // Before the token is consumed, so a banned account's link leaves no trace:
    // no `emailVerified` promotion, no `user.updated`, no welcome mail. The ban
    // deletes outstanding links; this catches one minted by a racing request.
    // `issueSessionOrMfaChallenge` still gates whatever slips past this read.
    const holder = await prisma.endUser.findFirst({
      where: outcome.token.endUserId
        ? { id: outcome.token.endUserId }
        : { applicationId: input.application.id, email: outcome.token.email },
      select: { erasedAt: true, bannedAt: true },
    });
    if (holder) assertEndUserCanAuthenticate(holder);

    // Read BEFORE the transaction, as sign-up does: `getDefault` goes through
    // the global client, so inside the callback it checked out a second pool
    // connection while the transaction held the first. N concurrent verifies
    // on a pool of N then each held one connection and waited for another
    // until the transaction timeout.
    const defaultRole = await applicationRolesService.getDefault(input.application.id);

    // Atomic: consume the token + (when needed) create the user. If
    // anything fails, the token stays unconsumed and the user isn't
    // created, operator retry is safe.
    const proof = {
      via: 'magic_link' as const,
      ip: input.device?.ip ?? null,
      userAgent: input.device?.userAgent ?? null,
    };
    const { endUser, deliveryIds, welcomeNow, createdHere, claimed, mailboxProven } = await prisma.$transaction(async (tx): Promise<{
      endUser: EndUser;
      deliveryIds: string[];
      welcomeNow: boolean;
      createdHere: boolean;
      claimed?: { noticeDue: boolean };
      mailboxProven?: boolean;
    }> => {
      // The link is proof of the mailbox, so an account nobody had confirmed
      // goes to its holder with every earlier credential removed: whoever
      // registered the address first must not keep a way in.
      const signInTo = async (existing: EndUser) => {
        const claim = await claimUnverifiedAccount(tx, existing, proof);
        if (claim.kind === 'claimed') {
          return {
            endUser: claim.user,
            deliveryIds: claim.deliveryIds,
            welcomeNow: claim.welcome,
            createdHere: false,
            claimed: { noticeDue: claim.signInMethodsRemoved },
          };
        }
        return {
          endUser: existing.emailVerified
            ? existing
            : await tx.endUser.findUniqueOrThrow({ where: { id: existing.id } }),
          deliveryIds: [],
          welcomeNow: false,
          createdHere: false,
          mailboxProven: claim.kind === 'held_for_mfa',
        };
      };

      const consumed = await tx.magicLinkToken.updateMany({
        where: { id: outcome.token.id, consumedAt: null },
        data: { consumedAt: new Date() },
      });
      if (consumed.count !== 1) {
        // Lost a race with another request; treat as already-used.
        throw new RekeyError({
          statusCode: 401,
          code: 'MAGIC_LINK_USED',
          message: 'Magic-link token has already been used.',
          fix: 'Request a fresh magic link.',
        });
      }

      // Existing user: stale-email check, then return.
      if (outcome.token.endUserId) {
        const existing = await tx.endUser.findUniqueOrThrow({
          where: { id: outcome.token.endUserId },
        });
        if (existing.email !== outcome.token.email) {
          throw new RekeyError({
            statusCode: 401,
            code: 'MAGIC_LINK_STALE',
            message:
              'Magic-link token was issued for a different email than is currently on the account.',
            fix: 'Request a fresh magic link.',
          });
        }
        return signInTo(existing);
      }

      // New user: create with verified email + default role. Re-check the
      // signup policy at the moment of creation, a token minted earlier must
      // not let a publishable key create a user in a `secret_only` app.
      assertSignupAllowed(
        AuthConfigSchema.parse(input.application.authConfig),
        input.authKind,
        outcome.token.email,
      );
      assertDeviceBindingSatisfiable(input.application, input.device);
      // Workspace ceiling, checked inside the same transaction as the create.
      // Throwing here rolls the token consume back too, so a link rejected for
      // quota stays usable and works once the workspace has room again.
      await assertEndUserQuota(input.application.tenantId, tx);
      let created: EndUser;
      try {
        // Inside a savepoint so the P2002 below leaves the transaction usable
        // for the read that recovers from it.
        created = await withSavepoint(tx, () =>
          tx.endUser.create({
            data: {
              applicationId: input.application.id,
              email: outcome.token.email,
              emailVerified: true,
              role: defaultRole.name,
              createdVia: 'magic_link',
            },
          }),
        );
      } catch (e) {
        // The address gained an account after this link was minted: another
        // link's consume won the create, or someone signed up with a password
        // in between. This link is still a valid, now-spent proof of the
        // mailbox, so it signs in to that user, claiming it first when the
        // address was unconfirmed. Whoever created the row announced it, so
        // this consume enqueues no `user.created`.
        if ((e as { code?: string }).code === 'P2002') {
          const winner = await tx.endUser.findUniqueOrThrow({
            where: {
              applicationId_email: {
                applicationId: input.application.id,
                email: outcome.token.email,
              },
            },
          });
          return signInTo(winner);
        }
        throw e;
      }
      const welcomeAtCreation = welcomeTiming(input.application, created.emailVerified) === 'now';
      // Written with the row and the token consume, so the three commit or
      // roll back together.
      const ids = await enqueueEvent(tx, {
        applicationId: input.application.id,
        type: 'user.created',
        data: { user: userSnapshot(created), via: 'magic_link' },
      });
      return { endUser: created, deliveryIds: ids, welcomeNow: welcomeAtCreation, createdHere: true };
    });
    kickDeliveries(deliveryIds);

    // Only when THIS consume created the user, or verified an account whose
    // welcome sign-up held back. A consume that lost the create race to
    // another link signs in to a user it did not create.
    if (welcomeNow) sendWelcomeEmail(input.application, endUser.email);
    if (claimed?.noticeDue) sendAccountClaimedEmail(input.application, endUser.email);

    return issueSessionOrMfaChallenge(
      input.application,
      endUser,
      { via: 'magic_link', isNewUser: createdHere, ...(mailboxProven && { mailboxProven }) },
      input.device,
    );
  },

  /**
   * Send (or re-send) an email-verification link for the current user.
   * Idempotent, repeated calls mint new tokens (a previous token stays
   * valid until expiry/consume, but real-world this is fine because each
   * one is single-use and the user will click the most recent one).
   *
   * Returns a delivery shape mirroring `requestPasswordReset`: when
   * transport is configured we send and hide the token; otherwise we
   * return the raw value for the caller to forward.
   */
  async sendVerificationEmail(input: {
    application: Application;
    endUserId: string;
    /** Optional URL with `{token}` substituted. */
    verifyUrl?: string;
  }): Promise<{
    emailSent: boolean;
    verificationToken: string | null;
  }> {
    const endUser = await prisma.endUser.findUnique({ where: { id: input.endUserId } });
    if (!endUser || endUser.applicationId !== input.application.id) {
      throw new RekeyError({
        statusCode: 404,
        code: 'END_USER_NOT_FOUND',
        message: `EndUser "${input.endUserId}" not found in this application.`,
        fix: 'Verify the user id and that the calling secret key belongs to the right Application.',
      });
    }
    if (endUser.emailVerified) {
      throw new RekeyError({
        statusCode: 400,
        code: 'EMAIL_ALREADY_VERIFIED',
        message: 'This email is already verified.',
        fix: 'No further action is required.',
      });
    }
    // The signed-in caller may not own this mailbox, so the cap applies here
    // too. A session already says the account exists, so the refusal can.
    const { cappedForSeconds, ...sent } = await deliverVerificationEmail({
      application: input.application,
      endUser,
      allowance: 'reserve',
      ...(input.verifyUrl !== undefined && { verifyUrl: input.verifyUrl }),
    });
    if (cappedForSeconds !== undefined) throw authEmailCappedError(cappedForSeconds);
    return sent;
  },

  /**
   * Re-send a verification link to an address, with **no session**.
   *
   * The route above needs one, and `requireEmailVerification` is precisely the
   * setting that refuses one, so a user whose verification mail never arrived
   * had no self-service way back into their own account, and the only fix was
   * an operator marking the address verified by hand.
   *
   * Opening that up is an enumeration and mail-bombing surface, so this
   * borrows wholesale from `requestPasswordReset`, the unauthenticated
   * credential-send that already exists:
   *
   *   - **Constant response.** A publishable caller always gets
   *     `PUBLISHABLE_VERIFICATION_SEND_RESPONSE`, unknown address, verified
   *     address, delivered, broken transport, all identical. A SECRET caller
   *     gets the real outcome (and the raw token when no transport is
   *     configured), because that key is the customer's own server, which can
   *     already list its own end-users.
   *   - **Same path, same time.** A publishable caller is answered before any
   *     mail is built, so "no account" and "account, mail sent" run the same
   *     code and cannot be told apart by a stopwatch.
   *   - **Capped per recipient**, before the lookup, so nobody can fill an
   *     inbox through it and the cap itself says nothing about the address.
   *   - **One status code.** Never throws for a business outcome. There is no
   *     `EMAIL_ALREADY_VERIFIED` here, the authenticated route can afford
   *     that 400 because the caller already proved who they are.
   *   - **Rate limited** per (Application, address, IP) plus the
   *     per-Application ceiling, by `authRateLimit` on the route, the same
   *     cap `/forgot-password` carries, which is the identical surface: an
   *     unauthenticated, address-keyed request that puts one email in flight.
   *
   * `requireResolvableUrl` is set: the requester is a locked-out end user, so
   * a mail with no button in it helps nobody. A caller that wants the link on
   * its own domain passes `verifyUrl`.
   */
  async resendVerificationEmail(input: {
    application: Application;
    email: string;
    /** Optional URL with `{token}` substituted. */
    verifyUrl?: string;
    /** Which credential the caller presented; a publishable key gets the constant. */
    authKind?: AuthKind;
  }): Promise<{ emailSent: boolean; verificationToken: string | null }> {
    // Before the lookup, for the same reason as requestPasswordReset.
    assertAllowedTokenUrl(input.application, input.verifyUrl, 'verifyUrl');
    const publishable = input.authKind === 'publishable';
    // Also before the lookup, so a known and an unknown address spend the
    // recipient's allowance alike, and a counter outage refuses both.
    const reserved = await reserveAuthEmail(applicationEmailScope(input.application), input.email);
    if (!reserved.allowed) {
      if (publishable) return PUBLISHABLE_VERIFICATION_SEND_RESPONSE;
      throw authEmailCappedError(reserved.retryAfterSeconds);
    }
    const endUser = await prisma.endUser.findUnique({
      where: {
        applicationId_email: {
          applicationId: input.application.id,
          email: input.email.toLowerCase(),
        },
      },
    });
    const nothingToVerify =
      !endUser || endUser.emailVerified || endUser.erasedAt !== null || endUser.bannedAt !== null;
    const send = (user: EndUser) =>
      deliverVerificationEmail({
        application: input.application,
        endUser: user,
        requireResolvableUrl: true,
        allowance: 'reserved',
        ...(input.verifyUrl !== undefined && { verifyUrl: input.verifyUrl }),
      });
    if (publishable) {
      // A browser caller gets the constant body without waiting for the mail,
      // so "no account", "already verified" and a real send take the same time.
      sendOrGiveBack(reserved, nothingToVerify ? null : () => send(endUser));
      return PUBLISHABLE_VERIFICATION_SEND_RESPONSE;
    }
    if (nothingToVerify) {
      await refuseQuietRequestOverCap(reserved);
      return { emailSent: false, verificationToken: null };
    }
    return send(endUser);
  },

  /**
   * Consume an email-verification token and flip `emailVerified: true`.
   * Single-use; cross-application guard mirrors password reset.
   *
   * Re-using a consumed token returns `EMAIL_VERIFICATION_TOKEN_USED`.
   * The `email` claim on the token is checked against the current
   * EndUser.email so a stale token (issued before an email change) is
   * refused with `EMAIL_VERIFICATION_STALE`.
   */
  async verifyEmail(input: {
    application: Application;
    token: string;
  }): Promise<{ ok: true; endUser: PublicEndUser }> {
    const outcome = await lookupVerificationToken(input.token);
    if (outcome.kind === 'unknown') {
      throw new RekeyError({
        statusCode: 401,
        code: 'EMAIL_VERIFICATION_TOKEN_INVALID',
        message: 'Verification token is unknown.',
        fix: 'Request a fresh verification email via /api/v1/auth/send-verification.',
      });
    }
    if (outcome.kind === 'consumed') {
      throw new RekeyError({
        statusCode: 401,
        code: 'EMAIL_VERIFICATION_TOKEN_USED',
        message: 'Verification token has already been used.',
        fix: 'No further action needed, the email is already verified.',
      });
    }
    if (outcome.kind === 'expired') {
      throw new RekeyError({
        statusCode: 401,
        code: 'EMAIL_VERIFICATION_TOKEN_EXPIRED',
        message: 'Verification token has expired.',
        fix: 'Request a fresh verification email.',
      });
    }
    if (outcome.token.applicationId !== input.application.id) {
      throw new RekeyError({
        statusCode: 401,
        code: 'EMAIL_VERIFICATION_TOKEN_WRONG_APPLICATION',
        message: 'Verification token belongs to a different application.',
        fix: 'Request a fresh token under the correct Application.',
      });
    }
    const endUser = await prisma.endUser.findUniqueOrThrow({
      where: { id: outcome.token.endUserId },
    });
    // A GDPR-erased account cannot be verified into existence again.
    //
    // `resendVerificationEmail` has always short-circuited on `erasedAt`, but
    // this path did not, so a token minted BEFORE the erasure stayed
    // redeemable after it. Redeeming flipped `emailVerified`, emitted
    // `email.verified` about a record that is supposed to be erased, and told
    // the person "Email confirmed", after which every sign-in was refused by
    // `assertEndUserNotErased` at the session chokepoint. The success message
    // was a lie and the write should not have happened.
    //
    // Checked BEFORE `consumeVerificationToken` so the refusal does not also
    // burn the token, and reusing the same 410 `END_USER_ERASED` the
    // authenticate paths raise rather than inventing a second erasure code.
    //
    // Only the SOFT erasure path needs this: a hard-deleted EndUser takes its
    // tokens with it (`EmailVerificationToken.endUser` is `onDelete: Cascade`),
    // so the lookup misses and the caller already gets
    // EMAIL_VERIFICATION_TOKEN_INVALID.
    //
    // A ban refuses here too: verifying would still promote the address, fire
    // `email.verified` and possibly the welcome mail for an account that
    // cannot sign in.
    assertEndUserCanAuthenticate(endUser);
    if (endUser.email !== outcome.token.email) {
      // Email changed since token was issued, verification belongs to a
      // stale address. Refuse rather than retroactively trust the old one.
      throw new RekeyError({
        statusCode: 401,
        code: 'EMAIL_VERIFICATION_STALE',
        message:
          'Verification token was issued for a different email than is currently on the account.',
        fix: 'Request a fresh verification email for the current address.',
      });
    }
    const consumed = await consumeVerificationToken(outcome.token);
    if (!consumed) {
      // Lost the race; treat as already-used.
      throw new RekeyError({
        statusCode: 401,
        code: 'EMAIL_VERIFICATION_TOKEN_USED',
        message: 'Verification token has already been used.',
        fix: 'No further action needed.',
      });
    }
    const { updated, deliveryIds, welcome } = await prisma.$transaction(async (tx) => {
      // Conditional, so of several tokens redeemed at once only one sees the
      // transition, announces it and takes the held-back welcome.
      const flipped = await tx.endUser.updateMany({
        where: { id: endUser.id, emailVerified: false },
        data: { emailVerified: true },
      });
      const user = await tx.endUser.findUniqueOrThrow({ where: { id: endUser.id } });
      const ids = await enqueueEvent(tx, {
        applicationId: input.application.id,
        type: 'email.verified',
        data: { userId: user.id, email: user.email },
      });
      if (flipped.count === 0) return { updated: user, deliveryIds: ids, welcome: false };
      const updatedIds = await enqueueUserUpdated(tx, {
        user,
        changed: ['emailVerified'],
        via: 'email_verification',
      });
      return {
        updated: user,
        deliveryIds: [...ids, ...updatedIds],
        welcome: await claimPendingWelcome(tx, input.application, user.id),
      };
    });
    kickDeliveries(deliveryIds);
    if (welcome) sendWelcomeEmail(input.application, updated.email);
    return { ok: true, endUser: redact(updated) };
  },

  /**
   * List active sessions (= live refresh tokens) for the current user.
   * Used by /me/sessions to render the "signed in on these devices" panel.
   */
  async listSessions(
    endUserId: string,
    opts: { take?: number; skip?: number } = {},
  ): Promise<{ items: SessionSummary[]; total: number }> {
    return listActiveSessions(endUserId, opts);
  },

  /**
   * Revoke one session by its DB row id. Scoped to the user so cross-user
   * revocation by id is impossible.
   */
  async revokeSession(args: {
    application: Application;
    endUserId: string;
    sessionId: string;
  }): Promise<{ revoked: boolean }> {
    const { revoked, deliveryIds } = await prisma.$transaction(async (tx) => {
      const didRevoke = await revokeSessionForEndUser(args.endUserId, args.sessionId, tx);
      const ids = didRevoke
        ? await enqueueEvent(tx, {
            applicationId: args.application.id,
            type: 'session.revoked',
            data: { userId: args.endUserId, sessionId: args.sessionId, via: 'self' },
          })
        : [];
      return { revoked: didRevoke, deliveryIds: ids };
    });
    kickDeliveries(deliveryIds);
    return { revoked };
  },

  // ---------- Passkeys / WebAuthn ----------

  /**
   * Begin a passkey registration ceremony for the current user.
   *
   * The customer's server receives `{ options, expectedChallenge }`,
   * forwards `options` to the browser (which hands it to
   * `navigator.credentials.create(...)`), then sends the browser's
   * response back to `passkeyRegisterComplete` along with the same
   * `expectedChallenge`. The challenge is persisted server-side
   * (`lib/webauthn-challenge.ts`) and atomically consumed on complete
   * (single-use, 5-minute TTL), so the posted value is validated against
   * the store rather than trusted, a replayed ceremony fails.
   */
  async passkeyRegisterStart(input: {
    application: Application;
    endUserId: string;
  }): Promise<{
    options: unknown;
    expectedChallenge: string;
  }> {
    const endUser = await prisma.endUser.findUniqueOrThrow({
      where: { id: input.endUserId },
    });
    if (endUser.applicationId !== input.application.id) {
      throw new RekeyError({
        statusCode: 404,
        code: 'END_USER_NOT_FOUND',
        message: 'End-user not found in this application.',
        fix: 'Verify the user id and the calling secret key.',
      });
    }
    assertVerifiedForCredential(endUser, 'register a passkey');
    const existing = await prisma.webAuthnCredential.findMany({
      where: { endUserId: endUser.id },
    });
    const { options, expectedChallenge } = await buildRegistrationOptions({
      application: input.application,
      endUserId: endUser.id,
      userEmail: endUser.email,
      excludeCredentials: existing,
    });
    await storeChallenge({
      challenge: expectedChallenge,
      ceremony: 'registration',
      scope: 'end_user',
      applicationId: input.application.id,
      subjectId: endUser.id,
    });
    return { options, expectedChallenge };
  },

  async passkeyRegisterComplete(input: {
    application: Application;
    endUserId: string;
    expectedChallenge: string;
    response: Parameters<typeof verifyRegistration>[0]['response'];
    deviceName?: string;
  }): Promise<{ credentialId: string; deviceName: string | null }> {
    assertVerifiedForCredential(
      await prisma.endUser.findUniqueOrThrow({
        where: { id: input.endUserId },
        select: { emailVerified: true },
      }),
      'register a passkey',
    );
    // Burn the challenge first (single-use, bound to this app + user).
    await consumeChallenge({
      challenge: input.expectedChallenge,
      ceremony: 'registration',
      scope: 'end_user',
      applicationId: input.application.id,
      expectedSubjectId: input.endUserId,
    });
    const verified = await verifyRegistration({
      application: input.application,
      response: input.response,
      expectedChallenge: input.expectedChallenge,
    });
    if (!verified.verified || !verified.registrationInfo) {
      throw new RekeyError({
        statusCode: 401,
        code: 'WEBAUTHN_REGISTRATION_FAILED',
        message: 'Passkey registration did not verify.',
        fix: 'Retry the ceremony. Most failures are due to a stale challenge, start a fresh /register/start before /register/complete.',
      });
    }
    const info = verified.registrationInfo.credential;
    try {
      const { created, deliveryIds } = await prisma.$transaction(async (tx) => {
        const credential = await tx.webAuthnCredential.create({
          data: {
            applicationId: input.application.id,
            endUserId: input.endUserId,
            credentialId: info.id,
            publicKey: Buffer.from(info.publicKey).toString('base64url'),
            counter: BigInt(info.counter),
            transports: info.transports ?? [],
            deviceName: input.deviceName ?? null,
          },
        });
        const ids = await enqueueEvent(tx, {
          applicationId: input.application.id,
          type: 'mfa.enabled', // Passkeys are a strong factor; reuse the existing event channel.
          data: { userId: input.endUserId, via: 'passkey', credentialId: credential.credentialId },
        });
        return { created: credential, deliveryIds: ids };
      });
      kickDeliveries(deliveryIds);
      return { credentialId: created.credentialId, deviceName: created.deviceName };
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') {
        // Credential id already registered, should be caught by the
        // excludeCredentials list at /start, so this means a race.
        throw new RekeyError({
          statusCode: 409,
          code: 'WEBAUTHN_ALREADY_REGISTERED',
          message: 'This passkey is already registered.',
          fix: 'Use the existing credential, registering the same authenticator twice is a no-op.',
        });
      }
      throw e;
    }
  },

  /**
   * Begin a passkey authentication ceremony.
   *
   * Two modes:
   *   - **Usernameless** (`email` omitted): returns options with no
   *     `allowCredentials`. The browser asks the platform / roaming
   *     authenticator to surface any matching resident-key passkey. The
   *     complete path then resolves the user from the credential id the
   *     browser returns (`webauthn_credentials.credential_id` is globally
   *     unique), there is no `userHandle` column.
   *   - **Email-first** (`email` provided): we scope `allowCredentials`
   *     to that user's registered passkeys.
   *
   * An unknown email and a known email with no passkeys both get the
   * usernameless shape, so the response does not reveal which addresses
   * have an account.
   */
  async passkeyAuthenticateStart(input: {
    application: Application;
    email?: string;
  }): Promise<{
    options: unknown;
    expectedChallenge: string;
  }> {
    let allowCredentials: WebAuthnCredential[] | null = null;
    if (input.email) {
      const endUser = await prisma.endUser.findUnique({
        where: {
          applicationId_email: {
            applicationId: input.application.id,
            email: input.email.toLowerCase(),
          },
        },
        include: { webauthnCredentials: true },
      });
      // Enumeration guard: no user and no passkeys both fall through to
      // usernameless options. The complete path refuses without disclosing.
      if (endUser && endUser.webauthnCredentials.length > 0) {
        allowCredentials = endUser.webauthnCredentials;
      }
    }
    const result = await buildAuthenticationOptions({
      application: input.application,
      allowCredentials,
    });
    await storeChallenge({
      challenge: result.expectedChallenge,
      ceremony: 'authentication',
      scope: 'end_user',
      applicationId: input.application.id,
    });
    return result;
  },

  async passkeyAuthenticateComplete(input: {
    application: Application;
    expectedChallenge: string;
    response: Parameters<typeof verifyAuthentication>[0]['response'];
    device?: DeviceContext;
  }): Promise<SignInOutcome> {
    // The credential id the browser returned tells us which row to load.
    const credentialId = (input.response as { id?: string }).id;
    if (typeof credentialId !== 'string') {
      throw new RekeyError({
        statusCode: 400,
        code: 'WEBAUTHN_AUTH_INVALID',
        message: 'Authentication response is missing a credential id.',
        fix: 'Pass the full WebAuthn `AuthenticationResponseJSON` from `navigator.credentials.get(...)`.',
      });
    }
    // Burn the challenge first (single-use, bound to this app) so a captured
    // assertion can't be replayed into a session, the counter check is a
    // no-op for synced platform passkeys (counter = 0), so this is the
    // load-bearing anti-replay control.
    await consumeChallenge({
      challenge: input.expectedChallenge,
      ceremony: 'authentication',
      scope: 'end_user',
      applicationId: input.application.id,
    });
    const credential = await prisma.webAuthnCredential.findUnique({
      where: { credentialId },
    });
    if (!credential || credential.applicationId !== input.application.id) {
      throw new RekeyError({
        statusCode: 401,
        code: 'WEBAUTHN_AUTH_INVALID',
        message: 'Passkey authentication failed.',
        fix: 'Use the passkey registered for this Application, or register a new one.',
      });
    }

    const verified = await verifyAuthentication({
      application: input.application,
      response: input.response,
      expectedChallenge: input.expectedChallenge,
      credential,
    });
    if (!verified.verified) {
      throw new RekeyError({
        statusCode: 401,
        code: 'WEBAUTHN_AUTH_INVALID',
        message: 'Passkey authentication failed.',
        fix: 'Retry, most failures are a stale challenge. Start a fresh /authenticate/start before /authenticate/complete.',
      });
    }
    const newCounter = verified.authenticationInfo.newCounter;
    // Advance the counter monotonically, cloned-authenticator detection.
    // If the new counter is less-than-or-equal, SimpleWebAuthn would have
    // already thrown above, but we still persist defensively.
    await prisma.webAuthnCredential.update({
      where: { id: credential.id },
      data: { counter: BigInt(newCounter), lastUsedAt: new Date() },
    });

    const endUser = await prisma.endUser.findUniqueOrThrow({
      where: { id: credential.endUserId },
    });
    // Passkeys bypass the MFA challenge (typical Clerk/Auth0 behavior), and
    // `verifyAuthentication` is what earns that: it requires user
    // verification, so the assertion above proves possession of the
    // authenticator AND that the human unlocked it. Without that requirement
    // this line downgraded password + TOTP to a bare touch, see the "User
    // verification is REQUIRED" note in lib/webauthn.ts.
    //
    // Customers who want passkey + TOTP belt-and-braces can opt in by not
    // bypassing here in their own flow; we make the simpler trade.
    // Read again after the account row: a claim removes passkeys and moves
    // the stamp together, so either the passkey is already gone here, or the
    // session below is refused because the stamp is no longer the one read.
    const stillRegistered = await prisma.webAuthnCredential.findUnique({
      where: { id: credential.id },
      select: { id: true },
    });
    if (!stillRegistered) {
      throw new RekeyError({
        statusCode: 401,
        code: 'WEBAUTHN_AUTH_INVALID',
        message: 'Passkey authentication failed.',
        fix: 'Use the passkey registered for this Application, or register a new one.',
      });
    }
    const result = await issuePair(input.application, endUser, { credential: { via: 'passkey' } }, input.device);
    return {
      mfaRequired: false,
      ...result,
      ...((await mfaEnrollmentOutstanding(input.application, endUser.id)) && { mfaEnrollmentRequired: true }),
    };
  },

  async listPasskeys(
    endUserId: string,
    opts: { take?: number; skip?: number } = {},
  ): Promise<{
    items: Array<{
      id: string;
      credentialId: string;
      deviceName: string | null;
      lastUsedAt: Date | null;
      createdAt: Date;
    }>;
    total: number;
  }> {
    const [items, total] = await Promise.all([
      prisma.webAuthnCredential.findMany({
        where: { endUserId },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          credentialId: true,
          deviceName: true,
          lastUsedAt: true,
          createdAt: true,
        },
        ...(opts.take !== undefined && { take: opts.take }),
        ...(opts.skip !== undefined && { skip: opts.skip }),
      }),
      prisma.webAuthnCredential.count({ where: { endUserId } }),
    ]);
    return { items, total };
  },

  async deletePasskey(args: {
    application: Application;
    endUserId: string;
    credentialRowId: string;
  }): Promise<{ deleted: boolean }> {
    // Scoped delete: the WHERE matches both id + endUserId so a stolen
    // credentialRowId can't be used to drop another user's passkey.
    const result = await prisma.webAuthnCredential.deleteMany({
      where: {
        id: args.credentialRowId,
        endUserId: args.endUserId,
        applicationId: args.application.id,
      },
    });
    return { deleted: result.count === 1 };
  },

  /**
   * `getById` for the secret-key routes: the same lookup plus `bannedAt`.
   *
   * @example
   *   const user = await authService.getByIdForServer(appId, userId);
   *   if (user.bannedAt) showSuspended();
   */
  async getByIdForServer(applicationId: string, endUserId: string): Promise<ServerEndUser> {
    const endUser = await prisma.endUser.findUnique({ where: { id: endUserId } });
    if (!endUser || endUser.applicationId !== applicationId) {
      throw new RekeyError({
        statusCode: 404,
        code: 'END_USER_NOT_FOUND',
        message: `EndUser "${endUserId}" not found in this application.`,
        fix: 'Verify the user id and that the calling secret key belongs to the right Application.',
      });
    }
    // Erased only, not banned: the customer's backend has to be able to read
    // a banned user.
    assertEndUserNotErased(endUser);
    return { ...redact(endUser), bannedAt: endUser.bannedAt };
  },

  async getById(applicationId: string, endUserId: string): Promise<PublicEndUser> {
    const endUser = await prisma.endUser.findUnique({ where: { id: endUserId } });
    if (!endUser || endUser.applicationId !== applicationId) {
      throw new RekeyError({
        statusCode: 404,
        code: 'END_USER_NOT_FOUND',
        message: `EndUser "${endUserId}" not found in this application.`,
        fix: 'Verify the user id and that the calling secret key belongs to the right Application.',
      });
    }
    // Erased only. Sessions resolve through `getByIdForSession`, which also
    // refuses a ban; this serves `updateSelf`, reached only through one.
    assertEndUserNotErased(endUser);
    return redact(endUser);
  },

  /**
   * `getById` plus what the session middleware needs and never returns:
   * `sessionsInvalidBefore` (the per-user stamp), and whether the token's own
   * session is over (`sid` head revoked, or `dev` no longer ACTIVE, see
   * lib/session-stamp.ts). The session and device rows are read in parallel
   * with the user row, each by an index and only when the claim is present.
   * Same 404 as `getById`, and it refuses banned users as well as erased ones.
   */
  async getByIdForSession(
    applicationId: string,
    endUserId: string,
    session: { sid?: string; dev?: string } = {},
  ): Promise<{ endUser: PublicEndUser; sessionsInvalidBefore: Date | null; sessionEnded: boolean; hasPassword: boolean }> {
    const [row, head, device] = await Promise.all([
      prisma.endUser.findUnique({ where: { id: endUserId } }),
      session.sid
        ? prisma.refreshToken.findFirst({
            // The LIVE head only. A revoked head and no head both end the
            // session, and this exact filter is the predicate of the unique
            // index that keeps the lookup an index scan for old sessions.
            where: { sessionId: session.sid, endUserId, replacedById: null, revokedAt: null },
            select: { revokedAt: true },
          })
        : null,
      session.dev
        ? prisma.device.findFirst({ where: { id: session.dev, endUserId }, select: { status: true } })
        : null,
    ]);
    if (!row || row.applicationId !== applicationId) {
      throw new RekeyError({
        statusCode: 404,
        code: 'END_USER_NOT_FOUND',
        message: `EndUser "${endUserId}" not found in this application.`,
        fix: 'Verify the user id and that the calling secret key belongs to the right Application.',
      });
    }
    assertEndUserCanAuthenticate(row);
    return {
      endUser: redact(row),
      sessionsInvalidBefore: row.sessionsInvalidBefore,
      sessionEnded: sessionEnded(session, head, device),
      hasPassword: row.passwordHash !== null,
    };
  },

  /**
   * Self-service update of the caller's OWN EndUser record.
   *
   * The field list is a **closed allowlist**, and it is closed rather than
   * open (i.e. "everything except a deny-list") on purpose: an open list
   * silently grants whatever column the next schema migration adds. `role` is
   * the concrete danger, it is the per-app RBAC field, so an open shape would
   * let any signed-in user promote themselves the moment the request body
   * happened to name it. `email` is an identity change that must go through
   * verification, `passwordHash` has its own step-up-guarded route, and
   * `erasedAt`/`erasedBy` are the GDPR tombstone, which only an operator sets.
   * None of those are things a user may hand themselves; adding a field here
   * has to be a deliberate act.
   *
   * **Merge semantics for `metadata`: top-level shallow merge.**
   *   - key omitted from the patch → left exactly as it was
   *   - key present with a value  → replaces that top-level key **wholesale**
   *     (nested objects are NOT deep-merged, `{a:{b:1}}` over `{a:{c:2}}`
   *     leaves `{a:{b:1}}`)
   *   - key present with `null`   → deleted from the stored object
   *   - `metadata: null`          → clears the whole column to SQL NULL
   *
   * Merge, not replace, because the verb is PATCH and because replace is the
   * semantics that quietly destroys data: a client that reads, edits one key
   * and writes back would drop every key written concurrently by another
   * device. Deleting on `null` exists so shallow merge still has a way to
   * remove a key without a read-modify-replace race.
   *
   * ONE key inside `metadata` is reserved: `oidc`, which holds the identity
   * claims this Application asserts about the user to relying parties. The rest
   * of the object stays as free-form as it ever was. See lib/oidc-profile.ts
   * for why the namespace exists rather than a list of reserved claim names.
   */
  async updateSelf(args: {
    applicationId: string;
    endUserId: string;
    metadata?: Record<string, unknown> | null;
  }): Promise<PublicEndUser> {
    // Re-read (and re-run the erasure gate) rather than trusting the caller's
    // copy: the merge below is computed from stored state, so it has to be
    // stored state we just looked at.
    const current = await authService.getById(args.applicationId, args.endUserId);

    const data: Prisma.EndUserUpdateInput = {};
    if (args.metadata === null) {
      // Clearing the whole object drops the reserved namespace with it, which
      // is a self-inflicted loss of the user's own claims, not an escalation,
      // they cannot write different ones.
      if (current.metadata !== null) data.metadata = Prisma.DbNull;
    } else if (args.metadata !== undefined) {
      assertNoReservedMetadataKey(args.metadata);
      const base =
        current.metadata && typeof current.metadata === 'object' && !Array.isArray(current.metadata)
          ? (current.metadata as Record<string, unknown>)
          : {};
      const merged: Record<string, unknown> = { ...base };
      for (const [key, value] of Object.entries(args.metadata)) {
        if (value === null) delete merged[key];
        else merged[key] = value;
      }
      assertMetadataWithinLimit(merged);
      if (!isDeepStrictEqual(merged, current.metadata)) {
        data.metadata = merged as Prisma.InputJsonValue;
      }
    }

    // Nothing to write, return the current record rather than bumping
    // `updatedAt` or announcing a change for a no-op request.
    if (Object.keys(data).length === 0) return current;

    // The WHERE is scoped to (id, applicationId) so that even if a token from
    // another Application somehow reached here, it matches zero rows instead of
    // writing across the tenant boundary. `updateMany` (not `update`) because
    // only it accepts a compound WHERE on non-unique columns.
    const deliveryIds = await prisma.$transaction(async (tx) => {
      const result = await tx.endUser.updateMany({
        where: { id: args.endUserId, applicationId: args.applicationId },
        data,
      });
      if (result.count !== 1) {
        throw new RekeyError({
          statusCode: 404,
          code: 'END_USER_NOT_FOUND',
          message: `EndUser "${args.endUserId}" not found in this application.`,
          fix: 'Verify the user id and that the presented user token belongs to this Application.',
        });
      }
      const user = await tx.endUser.findUniqueOrThrow({ where: { id: args.endUserId } });
      return enqueueUserUpdated(tx, { user, changed: ['metadata'], via: 'self' });
    });
    kickDeliveries(deliveryIds);

    return authService.getById(args.applicationId, args.endUserId);
  },
};
