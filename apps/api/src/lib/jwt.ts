/**
 * End-user JWT issuance + verification.
 *
 * Token shapes (discriminated by `typ`):
 *
 *   "eu_access"       , full session access token.
 *                        { typ, sub, applicationId, iat, exp }
 *   "eu_portal"       , session of the hosted billing portal on an app that
 *                        requires a device binding. Holds no device slot, so
 *                        it is accepted only from a request that proved
 *                        INTERNAL_CALLER_SECRET, and always HS256 so that no
 *                        offline JWKS verifier can accept it.
 *   "eu_website"      , the same for a website the operator listed in
 *                        authConfig.websiteOrigins: accepted only from that
 *                        site's server (lib/website-caller.ts).
 *   "eu_mfa_challenge", short-lived intermediate token issued at sign-in
 *                        when MFA is required. Holds an unauthenticated
 *                        identity; can only be exchanged at /auth/mfa-verify
 *                        for a real access+refresh pair.
 *                        { typ, sub, applicationId, iat, exp }
 *
 * The `typ` claim is load-bearing. Verifiers refuse tokens of the wrong
 * type, an `eu_mfa_challenge` MUST NOT pass as an `eu_access`, and an
 * end-user access token MUST NOT pass as an operator token (those have
 * `typ = "to_access"`, see lib/tenant-jwt.ts).
 *
 * `applicationId` is the second load-bearing claim. Request middleware
 * checks it matches the Application that the calling secret key resolved
 * to. Without that check, a token issued by Application A could be
 * presented to Application B.
 *
 * Algorithms: HS256 with a per-app derived key by default. Applications can
 * opt into RS256 access tokens (`authConfig.tokenAlg = "RS256"`), those are
 * signed with the deployment's JWKS key (lib/signing-keys.ts, published at
 * /.well-known/jwks.json) and carry `kid` + `gen`. Verifiers accept both via
 * `verifyUserAccessTokenAnyAlg` (strict per-alg dispatch, see its docblock).
 * MFA-challenge, hosted MCP, impersonation, portal and website tokens stay HS256 regardless.
 *
 * Two kinds are ALWAYS RS256, because someone who only ever sees our JWKS reads
 * them: OIDC ID Tokens (`issueIdToken`), and MCP access tokens for a server the
 * developer runs (`issueMcpResourceAccessToken`).
 */

import jwt from 'jsonwebtoken';
import { createHash, createHmac, createSecretKey, randomUUID, type KeyObject } from 'node:crypto';
import type { Application } from '@prisma/client';
import { AuthConfigSchema } from '@rekey.dev/shared-types';
import { env } from '../config/env.js';
import {
  getActiveSigningKey,
  getPublicKeyByKid,
  type ActiveSigningKey,
} from './signing-keys.js';

/**
 * Per-Application signing key, derived (not stored) from the root `JWT_SECRET`.
 *
 *   key = HMAC-SHA256(JWT_SECRET, `${applicationId}:${tokenGeneration}`)
 *
 * Two properties fall out of this:
 *   1. **App-scoped crypto.** A token signed for Application A can't even be
 *      verified against Application B's key, isolation no longer rests solely
 *      on the `applicationId` claim check.
 *   2. **Instant per-app session kill-switch.** Bumping `Application.tokenGeneration`
 *      changes the derived key, so every previously-issued access/challenge
 *      token for that app fails verification immediately. The bump alone leaves
 *      refresh tokens usable, so `applicationsService.rotateSessions` (route
 *      `POST /tenant/applications/:id/rotate-sessions`) does both in ONE
 *      transaction, that is the full "log everyone out now" control; don't
 *      hand-roll the halves. No new key material lives at rest, only a
 *      non-secret integer counter on the Application row.
 *
 * NB: after first deploy of this scheme, tokens minted under the old global
 * secret stop verifying, end-users transparently re-mint via refresh (the
 * access token is short-lived and refresh tokens survive). A one-time
 * blip, not a logout storm.
 */
// jsonwebtoken, handed a string, first tries to parse it as a PEM public or
// private key and only then falls back to an HMAC secret. That failed parse
// ran on every sign and verify; a KeyObject skips it.
const APP_SIGNING_KEYS_REMEMBERED = 5_000;
const appSigningKeys = new Map<string, KeyObject>();

function appSigningKey(applicationId: string, tokenGeneration: number): KeyObject {
  const cacheKey = `${applicationId}:${tokenGeneration}`;
  const cached = appSigningKeys.get(cacheKey);
  if (cached) return cached;
  const derived = createHmac('sha256', env.JWT_SECRET).update(cacheKey).digest('hex');
  const key = createSecretKey(Buffer.from(derived, 'utf8'));
  if (appSigningKeys.size >= APP_SIGNING_KEYS_REMEMBERED) appSigningKeys.clear();
  appSigningKeys.set(cacheKey, key);
  return key;
}

/**
 * Decode an end-user token WITHOUT verifying it, to read its `applicationId`
 * claim. Used only by the key-less `/auth/me` route to look up the app's
 * `tokenGeneration` before the real signature verification (the verify is what
 * actually authenticates). NEVER trust this result on its own.
 */
export function peekTokenApplicationId(token: string): string | null {
  try {
    const decoded = jwt.decode(token);
    if (
      decoded &&
      typeof decoded === 'object' &&
      typeof (decoded as Record<string, unknown>).applicationId === 'string'
    ) {
      return (decoded as { applicationId: string }).applicationId;
    }
    return null;
  } catch {
    return null;
  }
}

/** A session that holds no device slot on an Application that requires one, by who may use it. */
export type SlotlessSession = 'portal' | 'website';

const SLOTLESS_TOKEN_TYPE = { portal: 'eu_portal', website: 'eu_website' } as const;
type SlotlessTokenType = (typeof SLOTLESS_TOKEN_TYPE)[SlotlessSession];

/** Which kind of slotless session an access token belongs to, or null for an ordinary one. */
export function slotlessSessionOf(typ: 'eu_access' | SlotlessTokenType): SlotlessSession | null {
  if (typ === 'eu_portal') return 'portal';
  return typ === 'eu_website' ? 'website' : null;
}

export type EndUserTokenType = 'eu_access' | SlotlessTokenType | 'eu_mfa_challenge';

export interface EndUserClaims<TType extends EndUserTokenType = EndUserTokenType> {
  /** Token-type discriminator. */
  typ: TType;
  /** EndUser id. */
  sub: string;
  /** Application this token is bound to. */
  applicationId: string;
  /**
   * Impersonation marker. When present on an `eu_access` token, this
   * TenantUser id originated the session, the operator is acting as
   * the EndUser at `sub`. Lifetime is forced to 5 minutes regardless of
   * caller; refresh is disabled. Used by audit + by routes that want
   * to gate "operator-impersonating" actions differently from "real user".
   */
  imp?: string;
  /**
   * The `impersonation_audits` row this token belongs to. Present exactly when
   * `imp` is.
   *
   * This is what makes an impersonation session **revocable**. Without it the
   * token was a bearer credential with no server-side handle at all: the audit
   * row recorded that impersonation had started and nothing, no endpoint, no
   * code path, could stop it, so `endedAt` was documented in the schema and
   * never written by anything. `requireUserSession` now resolves this id and
   * refuses the token once the row is ended, which turns the end-impersonation
   * endpoint into a real kill switch rather than a bookkeeping entry.
   */
  impid?: string;
  /**
   * Token-generation counter, present on RS256-signed tokens only. RS256 keys
   * are deployment-wide (not derived from `Application.tokenGeneration`), so
   * the per-app session kill-switch is preserved by embedding the generation
   * as a claim, API-side verification rejects tokens whose `gen` doesn't
   * match the app's current counter. Offline (JWKS) verifiers can't see a
   * bump; the access lifetime bounds that window.
   */
  gen?: number;
  /**
   * Active organization id. When present, the session is "acting as" this org:
   * read endpoints (e.g. GET /billing/entitlements) default the subject to it
   * instead of the personal pool. Set via POST /users/me/organizations/:id/switch
   * and persisted on the RefreshToken so it survives refresh. Membership is
   * always re-confirmed server-side, a stale `oid` never grants access.
   */
  oid?: string;
  /**
   * Device id the session is bound to (`devices.id`), present when the client
   * identified itself at sign-in or refresh. A claim, not an authorization:
   * `requireUserSession` surfaces it as `request.deviceId`, and anything that
   * needs to trust it resolves the row and checks `status`, a device blocked
   * after the token was minted is still blocked. The access lifetime
   * bounds that window exactly as it does for `gen`.
   */
  dev?: string;
  /**
   * The session this access token belongs to (`refresh_tokens.session_id`,
   * the refresh-token family). `requireUserSession` refuses the token once
   * that session's newest refresh row is revoked, so revoking ONE session
   * ends its access token early without touching the user's others. Absent
   * on tokens minted before the claim existed (they run to their expiry) and
   * on impersonation tokens, which have no refresh token.
   */
  sid?: string;
  /**
   * MFA challenges only. The primary factor behind this challenge proved the
   * mailbox (an emailed sign-in link, or a provider that verified the
   * address) for an account whose address was still unconfirmed.
   */
  mbx?: true;
  /**
   * A provider identity that proved the mailbox behind a held challenge. It
   * is linked to the account when the challenge passes, never before.
   */
  lnk?: PendingIdentity;
  /**
   * MFA challenges only. `sessionsInvalidBefore` of the account when the
   * first factor verified, in milliseconds, 0 for none. The session the
   * challenge turns into is issued on that basis, so a challenge from before
   * every session was ended cannot become one.
   */
  sib?: number;
  /** MFA challenges only: issue time in milliseconds (lib/session-stamp.ts). */
  iat_ms?: number;
  iat: number;
  exp: number;
}

export type UserSessionClaims = EndUserClaims<'eu_access' | SlotlessTokenType>;
export type MfaChallengeClaims = EndUserClaims<'eu_mfa_challenge'>;

// Short access lifetime, paired with a 30-day refresh token.
// Configurable per deployment (END_USER_ACCESS_TOKEN_TTL_SECONDS, default 15 minutes).
const DEFAULT_ACCESS_LIFETIME_SECONDS = env.END_USER_ACCESS_TOKEN_TTL_SECONDS;
// MFA challenge is even shorter, enough to scan a code, not enough to be useful if leaked.
const DEFAULT_MFA_CHALLENGE_LIFETIME_SECONDS = 5 * 60;

/** A provider identity waiting on an MFA challenge: provider name, the provider's account id, its email. */
export interface PendingIdentity {
  p: string;
  a: string;
  e: string;
}

export interface IssueOptions {
  /** Token lifetime in seconds. Defaults to END_USER_ACCESS_TOKEN_TTL_SECONDS for access; 5 minutes for challenge. */
  lifetimeSeconds?: number;
  /** Active organization id → embedded as the `oid` claim (access tokens only). */
  activeOrganizationId?: string;
  /** Bound device id → embedded as the `dev` claim (access tokens only). */
  deviceId?: string;
  /** Refresh-token family → embedded as the `sid` claim (access tokens only). */
  sessionId?: string;
  /** Access tokens only: mint this kind's token type instead of `eu_access`. */
  slotless?: SlotlessSession | null;
  /** Embedded as the `mbx` claim (MFA challenges only). */
  mailboxProven?: boolean;
  /** Challenge tokens only, and only with `mailboxProven`: the identity to link once the code is given. */
  pendingIdentity?: PendingIdentity;
  /** Challenge tokens only: the account's `sessionsInvalidBefore` when the first factor verified. */
  basisStamp?: Date | null;
}

function signEndUserToken(
  typ: EndUserTokenType,
  endUserId: string,
  applicationId: string,
  tokenGeneration: number,
  lifetimeSeconds: number,
  activeOrganizationId?: string,
  deviceId?: string,
  sessionId?: string,
  mailboxProven?: boolean,
  pendingIdentity?: PendingIdentity,
  basisStamp?: Date | null,
): { token: string; expiresAt: Date } {
  const token = jwt.sign(
    {
      typ,
      sub: endUserId,
      applicationId,
      ...(activeOrganizationId && { oid: activeOrganizationId }),
      ...(deviceId && { dev: deviceId }),
      ...(sessionId && { sid: sessionId }),
      ...(typ === 'eu_mfa_challenge' && mailboxProven === true && { mbx: true as const }),
      ...(typ === 'eu_mfa_challenge' && mailboxProven === true && pendingIdentity && { lnk: pendingIdentity }),
      ...(typ === 'eu_mfa_challenge' && { iat_ms: Date.now() }),
      ...(typ === 'eu_mfa_challenge' && basisStamp !== undefined && { sib: basisStamp?.getTime() ?? 0 }),
    },
    appSigningKey(applicationId, tokenGeneration),
    {
      expiresIn: lifetimeSeconds,
      algorithm: 'HS256',
      // A challenge is spent by recording its hash (lib/mfa-replay.ts). Two
      // sign-ins in the same second would otherwise mint identical tokens, and
      // spending one would spend both.
      ...(typ === 'eu_mfa_challenge' && { jwtid: randomUUID() }),
    },
  );
  return { token, expiresAt: new Date(Date.now() + lifetimeSeconds * 1000) };
}

export function issueUserAccessToken(
  endUserId: string,
  applicationId: string,
  tokenGeneration: number,
  options: IssueOptions = {},
): { token: string; expiresAt: Date } {
  return signEndUserToken(
    options.slotless ? SLOTLESS_TOKEN_TYPE[options.slotless] : 'eu_access',
    endUserId,
    applicationId,
    tokenGeneration,
    options.lifetimeSeconds ?? DEFAULT_ACCESS_LIFETIME_SECONDS,
    options.activeOrganizationId,
    options.deviceId,
    options.sessionId,
  );
}

/**
 * RS256 variant of `issueUserAccessToken`. Signs with the deployment's RSA
 * key (`kid` in the header, so verifiers, ours and offline JWKS consumers,
 * can pick the right public key) and embeds the app's `tokenGeneration` as a
 * `gen` claim to preserve the per-app kill-switch (see `EndUserClaims.gen`).
 */
export function issueUserAccessTokenRS256(
  endUserId: string,
  applicationId: string,
  tokenGeneration: number,
  key: ActiveSigningKey,
  options: IssueOptions = {},
): { token: string; expiresAt: Date } {
  // Refused rather than minted as `eu_access`, which would hand out a slotless session as an ordinary one.
  if (options.slotless) throw new Error('A slotless access token is always HS256.');
  const lifetime = options.lifetimeSeconds ?? DEFAULT_ACCESS_LIFETIME_SECONDS;
  const token = jwt.sign(
    {
      typ: 'eu_access' as const,
      sub: endUserId,
      applicationId,
      gen: tokenGeneration,
      ...(options.activeOrganizationId && { oid: options.activeOrganizationId }),
      ...(options.deviceId && { dev: options.deviceId }),
      ...(options.sessionId && { sid: options.sessionId }),
    },
    key.privatePem,
    { expiresIn: lifetime, algorithm: 'RS256', keyid: key.kid },
  );
  return { token, expiresAt: new Date(Date.now() + lifetime * 1000) };
}

/**
 * Issue an end-user ACCESS token honouring the Application's
 * `authConfig.tokenAlg` (HS256 default; RS256 = JWKS-verifiable). The single
 * entry point session flows should use, sign-in, refresh, org-switch all
 * route through here so an app's opt-in applies uniformly.
 */
export async function issueUserAccessTokenForApp(
  application: Pick<Application, 'id' | 'tokenGeneration' | 'authConfig'>,
  endUserId: string,
  options: IssueOptions = {},
): Promise<{ token: string; expiresAt: Date }> {
  const { tokenAlg } = AuthConfigSchema.parse(application.authConfig);
  // A slotless token holds no device. Signed with the JWKS key, any customer
  // backend verifying offline with a library that ignores `typ` would accept it
  // and the user would carry the session out of the portal or website.
  if (tokenAlg === 'RS256' && !options.slotless) {
    const key = await getActiveSigningKey();
    return issueUserAccessTokenRS256(
      endUserId,
      application.id,
      application.tokenGeneration,
      key,
      options,
    );
  }
  return issueUserAccessToken(endUserId, application.id, application.tokenGeneration, options);
}

export function issueMfaChallengeToken(
  endUserId: string,
  applicationId: string,
  tokenGeneration: number,
  options: IssueOptions = {},
): { token: string; expiresAt: Date } {
  return signEndUserToken(
    'eu_mfa_challenge',
    endUserId,
    applicationId,
    tokenGeneration,
    options.lifetimeSeconds ?? DEFAULT_MFA_CHALLENGE_LIFETIME_SECONDS,
    undefined,
    undefined,
    undefined,
    options.mailboxProven,
    options.pendingIdentity,
    options.basisStamp,
  );
}

/**
 * MCP access token for the hosted account tools (issued by the per-app OAuth AS). Signed with the SAME
 * per-app derived key as session tokens, so the session kill-switch
 * (tokenGeneration bump) revokes live MCP tokens too. `aud` binds the token to
 * one MCP resource (the app's MCP URL) so it can't be replayed elsewhere;
 * `scope` carries the granted OAuth scopes.
 */
export interface McpAccessClaims {
  typ: 'mcp_access';
  sub: string; // endUserId
  applicationId: string;
  aud: string; // MCP resource URL
  scope: string;
  /**
   * The organization this `mcp:account` grant acts for, chosen at consent.
   * Absent on personal grants and on every token minted before the binding
   * existed. Verified against a live membership on every use, never trusted
   * from the token alone.
   */
  oid?: string;
  iat: number;
  /** Issue time in milliseconds, for the per-user stamp (lib/session-stamp.ts). */
  iat_ms: number;
  exp: number;
}

const DEFAULT_MCP_ACCESS_LIFETIME_SECONDS = 60 * 60; // 1 hour; paired with a refresh token.

export function issueMcpAccessToken(args: {
  endUserId: string;
  applicationId: string;
  tokenGeneration: number;
  audience: string;
  scope: string;
  organizationId?: string | null | undefined;
  lifetimeSeconds?: number;
}): { token: string; expiresAt: Date } {
  const lifetime = args.lifetimeSeconds ?? DEFAULT_MCP_ACCESS_LIFETIME_SECONDS;
  const token = jwt.sign(
    {
      typ: 'mcp_access' as const,
      sub: args.endUserId,
      applicationId: args.applicationId,
      scope: args.scope,
      ...(args.organizationId && { oid: args.organizationId }),
      iat_ms: Date.now(),
    },
    appSigningKey(args.applicationId, args.tokenGeneration),
    { expiresIn: lifetime, algorithm: 'HS256', audience: args.audience },
  );
  return { token, expiresAt: new Date(Date.now() + lifetime * 1000) };
}

/**
 * Verify an MCP access token. Requires the expected audience (the MCP resource
 * URL) to match, a token minted for app A's MCP resource won't verify against
 * app B's. Returns claims or null.
 */
export function verifyMcpAccessToken(
  token: string,
  applicationId: string,
  tokenGeneration: number,
  expectedAudience: string,
): McpAccessClaims | null {
  try {
    const decoded = jwt.verify(token, appSigningKey(applicationId, tokenGeneration), {
      algorithms: ['HS256'],
      audience: expectedAudience,
    });
    if (
      typeof decoded !== 'object' ||
      decoded === null ||
      (decoded as Record<string, unknown>).typ !== 'mcp_access' ||
      typeof (decoded as Record<string, unknown>).sub !== 'string' ||
      (decoded as Record<string, unknown>).applicationId !== applicationId
    ) {
      return null;
    }
    return decoded as unknown as McpAccessClaims;
  } catch {
    return null;
  }
}

/**
 * MCP access token for a server the developer runs, in the RFC 9068 shape, so
 * that server can verify it against the JWKS without calling this API.
 *
 * It names its Application by `iss` and carries no `applicationId` on purpose.
 * The key is the one RS256 session tokens are signed with, and verifiers of
 * those are told to require `applicationId`: without the claim, an MCP client
 * cannot pass this token off as the user's session at one of them.
 */
export interface McpResourceAccessClaims {
  typ: 'mcp_access';
  iss: string;
  sub: string;
  aud: string;
  client_id: string;
  scope: string;
  jti: string;
  /** `Application.tokenGeneration` at issue, so the sign-out-everyone switch ends it (see `EndUserClaims.gen`). */
  gen: number;
  /** The organization the grant acts for, as on {@link McpAccessClaims}. */
  oid?: string;
  iat: number;
  iat_ms: number;
  exp: number;
}

/** RFC 9068 §2.1. Tells an access token from an ID Token signed with the same key. */
const ACCESS_TOKEN_HEADER_TYPE = 'at+jwt';

export function issueMcpResourceAccessToken(args: {
  endUserId: string;
  tokenGeneration: number;
  issuer: string;
  audience: string;
  clientId: string;
  scope: string;
  organizationId?: string | null | undefined;
  key: ActiveSigningKey;
  lifetimeSeconds?: number;
}): { token: string; expiresAt: Date } {
  const lifetime = args.lifetimeSeconds ?? DEFAULT_MCP_ACCESS_LIFETIME_SECONDS;
  const token = jwt.sign(
    {
      typ: 'mcp_access' as const,
      sub: args.endUserId,
      client_id: args.clientId,
      scope: args.scope,
      gen: args.tokenGeneration,
      ...(args.organizationId && { oid: args.organizationId }),
      iat_ms: Date.now(),
    },
    args.key.privatePem,
    {
      expiresIn: lifetime,
      algorithm: 'RS256',
      header: { alg: 'RS256', typ: ACCESS_TOKEN_HEADER_TYPE },
      keyid: args.key.kid,
      issuer: args.issuer,
      audience: args.audience,
      jwtid: randomUUID(),
    },
  );
  return { token, expiresAt: new Date(Date.now() + lifetime * 1000) };
}

/** Verify a token from `issueMcpResourceAccessToken` for any of `audiences`. Never accepts another algorithm. */
export async function verifyMcpResourceAccessToken(
  token: string,
  expected: { issuer: string; tokenGeneration: number; audiences: readonly string[] },
): Promise<McpResourceAccessClaims | null> {
  let header: { alg?: unknown; kid?: unknown; typ?: unknown } | undefined;
  try {
    header = jwt.decode(token, { complete: true })?.header;
  } catch {
    return null;
  }
  if (header?.alg !== 'RS256' || header.typ !== ACCESS_TOKEN_HEADER_TYPE) return null;
  if (typeof header.kid !== 'string' || header.kid.length === 0) return null;
  const publicPem = await getPublicKeyByKid(header.kid);
  if (!publicPem) return null;
  try {
    const decoded = jwt.verify(token, publicPem, { algorithms: ['RS256'], issuer: expected.issuer });
    if (typeof decoded !== 'object' || decoded === null) return null;
    const claims = decoded as Record<string, unknown>;
    if (
      claims.typ !== 'mcp_access' ||
      typeof claims.sub !== 'string' ||
      claims.gen !== expected.tokenGeneration ||
      typeof claims.aud !== 'string' ||
      !expected.audiences.includes(claims.aud)
    ) {
      return null;
    }
    return claims as unknown as McpResourceAccessClaims;
  } catch {
    return null;
  }
}

/**
 * Proof, carried between the steps of the device page (RFC 8628), that the
 * end-user signed in moments ago. Without a `code` it only lets them type
 * one; with one it lets them answer that request, for that scope, and no
 * other, so an answer always follows a page that showed what it is about.
 */
export interface DeviceSignInClaims {
  typ: 'device_sign_in';
  sub: string; // endUserId
  applicationId: string;
  /** The user code whose request was shown. */
  code?: string;
  /** The granted scope that was shown with it. */
  scope?: string;
  /** The stamp the sign-in stood on, see `boundStamp` (lib/session-basis.ts). */
  sib: number;
  /** When the end-user signed in, in milliseconds. Kept when the token is minted again for a code. */
  auth_ms: number;
  iat: number;
  exp: number;
}

export function issueDeviceSignInToken(args: {
  endUserId: string;
  applicationId: string;
  tokenGeneration: number;
  sessionsInvalidBefore: Date | null;
  signedInAt: number;
  shown?: { code: string; scope: string } | undefined;
}): string {
  return jwt.sign(
    {
      typ: 'device_sign_in' as const,
      sub: args.endUserId,
      applicationId: args.applicationId,
      sib: args.sessionsInvalidBefore?.getTime() ?? 0,
      auth_ms: args.signedInAt,
      ...args.shown,
      exp: Math.floor(args.signedInAt / 1000) + MCP_CONSENT_LIFETIME_SECONDS,
    },
    appSigningKey(args.applicationId, args.tokenGeneration),
    { algorithm: 'HS256' },
  );
}

export function verifyDeviceSignInToken(
  token: string,
  applicationId: string,
  tokenGeneration: number,
): DeviceSignInClaims | null {
  try {
    const decoded = jwt.verify(token, appSigningKey(applicationId, tokenGeneration), {
      algorithms: ['HS256'],
    }) as Partial<DeviceSignInClaims>;
    const valid =
      decoded.typ === 'device_sign_in' &&
      typeof decoded.sub === 'string' &&
      decoded.applicationId === applicationId &&
      typeof decoded.sib === 'number' &&
      typeof decoded.auth_ms === 'number';
    return valid ? (decoded as DeviceSignInClaims) : null;
  } catch {
    return null;
  }
}

/**
 * Proof, carried between the two steps of the MCP consent page, that the
 * end-user signed in (password, and MFA when required) moments ago. The second
 * step asks which account the connection acts for; without this the page would
 * have to ask for the password twice.
 *
 * Everything the first step validated is pinned into the token (client,
 * redirect URI, PKCE challenge, granted scope, nonce), so the hidden form
 * fields cannot be edited between the steps to redirect the resulting code
 * elsewhere. Short-lived, HS256 under the per-app key like every other
 * end-user token, and its own `typ`, so it never passes as an access token.
 */
export interface McpConsentClaims {
  typ: 'mcp_consent';
  sub: string; // endUserId
  applicationId: string;
  cid: string; // OAuth client_id
  ruri: string; // redirect_uri
  cc: string; // PKCE code_challenge
  scope: string; // granted scope
  /** The MCP server of the Application's own the consent is for. Absent for the hosted account tools. */
  aud?: string;
  nonce?: string;
  iat: number;
  /** Issue time in milliseconds, for the per-user stamp (lib/session-stamp.ts). */
  iat_ms: number;
  exp: number;
}

const MCP_CONSENT_LIFETIME_SECONDS = 10 * 60;

export function issueMcpConsentToken(args: {
  endUserId: string;
  applicationId: string;
  tokenGeneration: number;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  audience?: string | null | undefined;
  nonce?: string | undefined;
}): string {
  return jwt.sign(
    {
      typ: 'mcp_consent' as const,
      sub: args.endUserId,
      applicationId: args.applicationId,
      cid: args.clientId,
      ruri: args.redirectUri,
      cc: args.codeChallenge,
      scope: args.scope,
      ...(args.audience && { aud: args.audience }),
      ...(args.nonce !== undefined && { nonce: args.nonce }),
      iat_ms: Date.now(),
    },
    appSigningKey(args.applicationId, args.tokenGeneration),
    { expiresIn: MCP_CONSENT_LIFETIME_SECONDS, algorithm: 'HS256' },
  );
}

export function verifyMcpConsentToken(
  token: string,
  applicationId: string,
  tokenGeneration: number,
): McpConsentClaims | null {
  try {
    const decoded = jwt.verify(token, appSigningKey(applicationId, tokenGeneration), {
      algorithms: ['HS256'],
    }) as Record<string, unknown>;
    if (
      typeof decoded !== 'object' ||
      decoded === null ||
      decoded.typ !== 'mcp_consent' ||
      typeof decoded.sub !== 'string' ||
      decoded.applicationId !== applicationId
    ) {
      return null;
    }
    return decoded as unknown as McpConsentClaims;
  } catch {
    return null;
  }
}

/**
 * ID Token lifetime. Short on purpose: an ID Token is a statement that "this
 * user authenticated at auth_time", consumed by the relying party during the
 * callback it was minted for. Nothing re-presents it later, RPs mint their own
 * session from it, so a long window only widens the replay surface. Ten
 * minutes leaves generous room for clock skew on the RP side.
 */
const ID_TOKEN_LIFETIME_SECONDS = 10 * 60;

export interface IssueIdTokenArgs {
  /** OIDC issuer, the per-Application authorization-server URL. */
  issuer: string;
  /** `sub`. The EndUser id, which is already unique per Application. */
  endUserId: string;
  /** `aud`. The OAuth client the token was issued to. */
  clientId: string;
  /** Deployment RSA key from lib/signing-keys.ts, the SAME key as the JWKS. */
  key: ActiveSigningKey;
  /** `auth_time`, when the end-user actually authenticated. */
  authTime: Date;
  /** `nonce` from the authentication request, when the client sent one. */
  nonce?: string | undefined;
  /**
   * The access token issued in the same response. Present → `at_hash` is
   * emitted, binding the two halves together (OIDC Core §3.1.3.6). Optional in
   * the code flow, included anyway: it is the cheap half of the defence against
   * an attacker swapping in an access token from a different grant.
   */
  accessToken?: string | undefined;
  /**
   * Scope-gated identity claims (email, name, …). The CALLER decides what the
   * granted scopes allow; this function never reads the user record, so it
   * cannot leak a claim nobody asked for.
   *
   * Structural claims are stripped, see `RESERVED_ID_TOKEN_CLAIMS`.
   */
  claims?: Record<string, unknown> | undefined;
  lifetimeSeconds?: number;
}

/**
 * Claim names `issueIdToken` refuses to take from its caller.
 *
 * Two groups, both load-bearing. The JWT/OIDC structural claims (`iss`, `sub`,
 * `aud`, …) are what a relying party's identity decision rests on. `typ`,
 * `applicationId` and `gen` are what `verifyMcpAccessToken` authenticates an
 * ACCESS token by, the three checks that stop an ID Token being presented as
 * one, which is otherwise a cross-application account takeover because both
 * come out of the same grant.
 *
 * Today the only source of `claims` is `identityClaims`, whose own allowlist
 * cannot produce any of these. That is one allowlist deep, in a file whose
 * values come from `EndUser.metadata`, and the next person to widen it will not
 * be thinking about `typ`. Stripping here makes the property structural instead
 * of a coincidence between two files.
 */
const RESERVED_ID_TOKEN_CLAIMS = new Set([
  'iss',
  'sub',
  'aud',
  'exp',
  'iat',
  'nbf',
  'jti',
  'auth_time',
  'nonce',
  'at_hash',
  'typ',
  'applicationId',
  'gen',
  'imp',
  'scope',
]);

/**
 * Mint an OpenID Connect ID Token (OIDC Core §2), signed RS256 with the
 * deployment's active JWKS key so any relying party can verify it offline
 * against `GET /.well-known/jwks.json`.
 *
 * `sub` is the EndUser id. That is stable for the life of the account and
 * scoped to one Application by construction (`EndUser` rows are per-app), so
 * the same human signing into two Applications on one deployment presents two
 * unrelated subject identifiers under two different issuers, a pairwise
 * pseudonym scheme would add nothing here.
 *
 * No `gen` claim (unlike RS256 access tokens): bumping `tokenGeneration` is a
 * session kill-switch, and an ID Token is not a session, it is a record of an
 * authentication that did happen, already consumed by the time a bump lands.
 */
export function issueIdToken(args: IssueIdTokenArgs): { token: string; expiresAt: Date } {
  const lifetime = args.lifetimeSeconds ?? ID_TOKEN_LIFETIME_SECONDS;
  const safeClaims = Object.fromEntries(
    Object.entries(args.claims ?? {}).filter(([k]) => !RESERVED_ID_TOKEN_CLAIMS.has(k)),
  );
  const token = jwt.sign(
    {
      ...safeClaims,
      sub: args.endUserId,
      auth_time: Math.floor(args.authTime.getTime() / 1000),
      ...(args.nonce !== undefined && { nonce: args.nonce }),
      ...(args.accessToken !== undefined && { at_hash: accessTokenHash(args.accessToken) }),
    },
    args.key.privatePem,
    {
      expiresIn: lifetime,
      algorithm: 'RS256',
      keyid: args.key.kid,
      issuer: args.issuer,
      audience: args.clientId,
    },
  );
  return { token, expiresAt: new Date(Date.now() + lifetime * 1000) };
}

/** The claims an operator assertion is allowed to rest on. */
export interface AssertedIdTokenClaims {
  sub: string;
  email: string;
  emailVerified: boolean;
  /** Seconds since the epoch, when the ID Token stops being acceptable. */
  exp: number;
}

/**
 * Verify an ID Token presented as proof of identity for an OPERATOR sign-in.
 *
 * Only ever accepts tokens THIS deployment minted: the signature is checked
 * against the local JWKS by `kid`, so there is no remote key fetch and no
 * discovery document to poison. `issuer` and `audience` are supplied by
 * deployment config, never by the caller, a token that is valid for a
 * different Application, or for a different client of the same Application,
 * must not become an operator session.
 *
 * Returns null on every failure rather than throwing, so the caller emits one
 * indistinguishable refusal. Telling a caller *why* an assertion was rejected
 * is a probing oracle over which issuers and audiences a deployment trusts.
 *
 * `email_verified` is required to be literally true. The whole federation
 * rests on the email: `findOrCreateOAuthOperator` matches an existing operator
 * by it, so an unverified address would let anyone who can register it under
 * the upstream Application take over that operator account.
 */
export async function verifyOperatorAssertionIdToken(
  token: string,
  expected: { issuer: string; audience: string },
): Promise<AssertedIdTokenClaims | null> {
  let header;
  try {
    header = jwt.decode(token, { complete: true })?.header;
  } catch {
    return null;
  }
  // RS256 only, and only with a kid we can resolve. Never fall back to
  // guessing a key, and never honour `alg: none` or an HS256 token signed with
  // something the caller could know.
  if (!header || header.alg !== 'RS256') return null;
  if (typeof header.kid !== 'string' || header.kid.length === 0) return null;
  const publicPem = await getPublicKeyByKid(header.kid);
  if (!publicPem) return null;

  let decoded: unknown;
  try {
    decoded = jwt.verify(token, publicPem, {
      algorithms: ['RS256'],
      issuer: expected.issuer,
      audience: expected.audience,
    });
  } catch {
    return null;
  }
  if (typeof decoded !== 'object' || decoded === null) return null;
  const claims = decoded as Record<string, unknown>;

  // An ACCESS token and an ID Token are both RS256 under the same key. Refuse
  // anything carrying the access-token marker so one can never be substituted
  // for the other (the reverse substitution is already covered by `aud`).
  if (claims.typ !== undefined) return null;
  if (typeof claims.sub !== 'string' || claims.sub.length === 0) return null;
  if (typeof claims.email !== 'string' || claims.email.length === 0) return null;
  if (claims.email_verified !== true) return null;
  if (typeof claims.exp !== 'number') return null;

  return {
    sub: claims.sub,
    email: claims.email,
    emailVerified: true,
    exp: claims.exp,
  };
}

/**
 * `at_hash` (OIDC Core §3.1.3.6): base64url of the left-most half of the
 * SHA-256 digest of the ASCII access token. SHA-256 because the ID Token is
 * signed RS256, the hash always follows the signing algorithm's digest.
 */
function accessTokenHash(accessToken: string): string {
  const digest = createHash('sha256').update(accessToken, 'ascii').digest();
  return digest.subarray(0, digest.length / 2).toString('base64url');
}

const DEFAULT_IMPERSONATION_LIFETIME_SECONDS = 5 * 60;

/**
 * Mint an impersonation access token. Carries the same `eu_access` typ
 * as a real session token but with an extra `imp` claim recording the
 * operator user id, and `impid` naming the audit row. Lifetime is bounded to
 * 5 minutes; no refresh token is issued alongside (operators re-mint via
 * /impersonate on demand).
 *
 * `auditId` is required, not optional: the audit row has to exist before the
 * token does, because that row is the token's revocation handle. A token
 * without one could not be ended, which is the state this parameter was added
 * to make unrepresentable.
 */
export function issueImpersonationToken(
  endUserId: string,
  applicationId: string,
  operatorUserId: string,
  tokenGeneration: number,
  auditId: string,
  options: IssueOptions = {},
): { token: string; expiresAt: Date } {
  const lifetime = options.lifetimeSeconds ?? DEFAULT_IMPERSONATION_LIFETIME_SECONDS;
  const token = jwt.sign(
    { typ: 'eu_access' as const, sub: endUserId, applicationId, imp: operatorUserId, impid: auditId },
    appSigningKey(applicationId, tokenGeneration),
    { expiresIn: lifetime, algorithm: 'HS256' },
  );
  return { token, expiresAt: new Date(Date.now() + lifetime * 1000) };
}

function verifyEndUserToken<TType extends EndUserTokenType>(
  token: string,
  acceptedTypes: readonly TType[],
  applicationId: string,
  tokenGeneration: number,
): EndUserClaims<TType> | null {
  try {
    const decoded = jwt.verify(token, appSigningKey(applicationId, tokenGeneration), {
      algorithms: ['HS256'],
    });
    if (
      typeof decoded !== 'object' ||
      decoded === null ||
      !(acceptedTypes as readonly unknown[]).includes((decoded as Record<string, unknown>).typ) ||
      typeof (decoded as Record<string, unknown>).sub !== 'string' ||
      typeof (decoded as Record<string, unknown>).applicationId !== 'string'
    ) {
      return null;
    }
    return decoded as unknown as EndUserClaims<TType>;
  } catch {
    return null;
  }
}

export interface VerifyAccessOptions {
  /**
   * Accept an `eu_portal` token too. Pass `request.internalCaller` and nothing
   * else: a portal session holds no device slot, so honoured on any other
   * request it would let a browser sidestep `max_devices`.
   */
  acceptPortal?: boolean;
  /** Accept an `eu_website` token too. Pass `websiteClaim(request)?.allowed` and nothing else. */
  acceptWebsite?: boolean;
}

function acceptedAccessTypes(options: VerifyAccessOptions): readonly UserSessionClaims['typ'][] {
  return [
    'eu_access',
    ...(options.acceptPortal === true ? (['eu_portal'] as const) : []),
    ...(options.acceptWebsite === true ? (['eu_website'] as const) : []),
  ];
}

/**
 * Verify a presented end-user access token. Returns claims on success,
 * `null` on any failure (bad signature, expired, malformed, wrong typ).
 * Never throws, callers map `null` to a `RekeyError`.
 *
 * **Refuses non-access typ.** An MFA challenge token (`eu_mfa_challenge`)
 * presented here returns `null`, it must be exchanged via /auth/mfa-verify
 * first. An `eu_portal` or `eu_website` token returns `null` unless
 * `acceptPortal` or `acceptWebsite` is set.
 *
 * @example
 *   const claims = verifyUserAccessToken(token, app.id, app.tokenGeneration, { acceptPortal: req.internalCaller });
 */
export function verifyUserAccessToken(
  token: string,
  applicationId: string,
  tokenGeneration: number,
  options: VerifyAccessOptions = {},
): UserSessionClaims | null {
  return verifyEndUserToken(token, acceptedAccessTypes(options), applicationId, tokenGeneration);
}

/**
 * Verify a presented end-user access token of EITHER algorithm, dispatching
 * on the token header, with a strict allowlist per path (the header is
 * attacker-controlled; it only ever selects between two fixed verifiers, it
 * never picks the key):
 *
 *   - `alg: "HS256"` → verified against the per-app derived secret, exactly
 *     as `verifyUserAccessToken` (algorithms pinned to HS256). Any `kid` the
 *     attacker puts in the header is ignored, HS256 never consults the JWKS,
 *     so an HS256 token "claiming" an RSA kid cannot trick the verifier into
 *     using a public key as an HMAC secret.
 *   - `alg: "RS256"` → requires a `kid` that maps to one of OUR published
 *     signing keys (`getPublicKeyByKid`, strict). Verified with that public
 *     key only (algorithms pinned to RS256), then the `gen` claim must match
 *     the app's current `tokenGeneration` (kill-switch parity with HS256's
 *     derived key). `eu_access` only: a slotless token is never RS256, so one
 *     arriving that way was not minted by `issueUserAccessTokenForApp`.
 *   - anything else → null.
 *
 * Returns claims on success, null on any failure. Never throws.
 */
export async function verifyUserAccessTokenAnyAlg(
  token: string,
  applicationId: string,
  tokenGeneration: number,
  options: VerifyAccessOptions = {},
): Promise<UserSessionClaims | null> {
  let header: { alg?: unknown; kid?: unknown } | undefined;
  try {
    header = jwt.decode(token, { complete: true })?.header;
  } catch {
    return null;
  }
  if (!header) return null;

  if (header.alg === 'HS256') {
    return verifyUserAccessToken(token, applicationId, tokenGeneration, options);
  }

  if (header.alg === 'RS256') {
    if (typeof header.kid !== 'string' || header.kid.length === 0) return null;
    const publicPem = await getPublicKeyByKid(header.kid);
    if (!publicPem) return null; // unknown kid, never verify against guessed keys
    try {
      const decoded = jwt.verify(token, publicPem, { algorithms: ['RS256'] });
      if (
        typeof decoded !== 'object' ||
        decoded === null ||
        (decoded as Record<string, unknown>).typ !== 'eu_access' ||
        typeof (decoded as Record<string, unknown>).sub !== 'string' ||
        (decoded as Record<string, unknown>).applicationId !== applicationId ||
        (decoded as Record<string, unknown>).gen !== tokenGeneration
      ) {
        return null;
      }
      return decoded as unknown as UserSessionClaims;
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Verify a presented MFA challenge token. Used by /auth/mfa-verify to
 * exchange for a real session after the user passes TOTP/backup code.
 */
export function verifyMfaChallengeToken(
  token: string,
  applicationId: string,
  tokenGeneration: number,
): MfaChallengeClaims | null {
  return verifyEndUserToken(token, ['eu_mfa_challenge'], applicationId, tokenGeneration);
}
