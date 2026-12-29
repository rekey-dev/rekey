/**
 * OAuth orchestration, manages the per-Application config layer above the
 * provider implementations.
 *
 * Per-Application OAuth config lives in two columns:
 *   - `Application.oauthConfig: Json`          , public bits per provider
 *     ({ google: { clientId, redirectUri, scopes? }, github: { … } })
 *   - `Application.oauthCredentialsCiphertext` , encrypted secrets
 *     ({ google: { clientSecret }, github: { clientSecret } })
 *
 * The service merges these into a `OAuthProviderConfig` at request time,
 * passes it to the provider implementation, and either signs the user in
 * (existing OAuthIdentity) or creates a new EndUser + OAuthIdentity.
 */

import type { Application } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { credentialSuperseded } from '../../lib/session-refusals.js';
import { RekeyError } from '../../lib/error.js';
import { AuthConfigSchema, createdViaOAuth, isLoopbackHttpUrl } from '@rekey.dev/shared-types';
import { assertSignupAllowed, type AuthKind } from '../../lib/signup-policy.js';
import { assertDeviceBindingSatisfiable, assertEndUserNotBanned } from '../auth/auth.service.js';
import { deliverVerificationEmail } from '../auth/auth.service.js';
import { assertEndUserQuota } from '../../lib/tenant-limits.js';
import { encryptJson, decryptJson } from '../../lib/secrets.js';
import { getOAuthProvider, buildAuthUrl as buildAuthUrlVia } from './providers/index.js';
import { portalReturnUrls, redirectUriFor } from './portal-return.js';
import type { OAuthIdentityResult, OAuthProviderConfig } from './providers/index.js';
import { decodeJwtPayload } from './providers/_oauth2-base.js';
import { claimAssertionOnce, releaseAssertionClaim } from '../../lib/assertion-replay.js';
import { recordSecurityEvent } from '../../lib/security-events.js';
import {
  issueSessionOrMfaChallenge,
  type DeviceContext,
  type SignInOutcome,
} from '../auth/auth.service.js';
import { enqueueEvent, kickDeliveries } from '../webhooks/webhook.service.js';
import {
  claimUnverifiedAccount,
  sendAccountClaimedEmail,
  sendWelcomeEmail,
  userSnapshot,
  welcomeTiming,
} from '../auth/user-lifecycle.js';

export interface OAuthPublicConfigEntry {
  clientId: string;
  redirectUri: string;
  /** Other redirect URIs a caller may name, such as a desktop app's loopback address. */
  additionalRedirectUris?: string[];
  scopes?: string[];
  /** Required for the generic `oidc` provider; ignored by static providers. */
  issuerUrl?: string;
  /** `apple` only: the team and key its client secret is signed with. */
  teamId?: string;
  keyId?: string;
  /** The operator registered the hosted portal's sign-in page with the provider and offers it there. */
  hostedPortal?: boolean;
  /**
   * Who the provider issues the access tokens to that this Application will
   * exchange for a session. Absent or empty: the exchange route is off.
   */
  tokenExchangeAudiences?: string[];
  /**
   * `oidc` only. Every address this issuer returns counts as verified when it
   * sends no `email_verified` (an explicit `false` is still believed). For an issuer the operator runs
   * and whose addresses it already trusts (its own website). It lets that
   * issuer's identity link to and claim any end-user holding the same address,
   * so it is safe only when nobody can register an address at the issuer
   * without owning it. Dropped when the issuer URL changes.
   */
  trustIssuerEmails?: boolean;
}

/** How long a spent access token is remembered when it does not say when it expires. */
const OPAQUE_TOKEN_TTL_SEC = 24 * 60 * 60;

/**
 * When to stop remembering a spent access token: its own `exp` if it is a JWT
 * that carries one, however far off, else a day. Read unverified and used for
 * nothing else: the issuer has already accepted the token, and a wrong value
 * here only changes how long the replay entry lives.
 */
function accessTokenExpiry(token: string): number {
  const now = Date.now() / 1000;
  try {
    const exp = Number(decodeJwtPayload(token)['exp']);
    if (Number.isFinite(exp) && exp > now) return exp;
  } catch {
    // Opaque token.
  }
  return now + OPAQUE_TOKEN_TTL_SEC;
}

/**
 * OAuth callback outcome, same discriminated union as password sign-in so
 * MFA-enrolled users get the challenge-token path uniformly.
 */
export type OAuthSignInResult = SignInOutcome;

function publicConfig(application: Application, providerName: string): OAuthPublicConfigEntry | null {
  const cfg = (application.oauthConfig as unknown as Record<string, OAuthPublicConfigEntry | undefined>)[providerName];
  return cfg ?? null;
}

/**
 * The identity as this Application trusts it: an `oidc` issuer the operator
 * marked `trustIssuerEmails` vouches for every address it returns. Applied
 * where each identity arrives, before any sign-in, link or creation decision.
 */
function withIssuerTrust(
  application: Application,
  providerName: string,
  identity: OAuthIdentityResult,
): OAuthIdentityResult {
  // Silence is trusted; an issuer that says "not verified" is believed.
  if (identity.emailVerified || !identity.email || identity.emailVerifiedDenied) return identity;
  if (providerName !== 'oidc' || publicConfig(application, providerName)?.trustIssuerEmails !== true) return identity;
  return { ...identity, emailVerified: true };
}

/** Whether the operator offers `providerName` in this Application's hosted portal. */
export function offeredInPortal(application: Application, providerName: string): boolean {
  return publicConfig(application, providerName)?.hostedPortal === true;
}

/**
 * The redirect URI of this sign-in, and whether it needs PKCE. A caller that
 * names a loopback address returns the code over plain http to whichever
 * program on the computer holds that port, and the publishable key is public,
 * so the code alone must not be enough to sign in. A portal on localhost is
 * exempt: its page is a server route that checks `state` against a cookie.
 */
function redirectFrom(
  application: Application,
  providerName: string,
  configured: string,
  requested?: string,
): { redirectUri: string; needsPkce: boolean } {
  const redirectUri = redirectUriFor(
    application,
    {
      name: providerName,
      configured,
      additional: publicConfig(application, providerName)?.additionalRedirectUris ?? [],
      offeredInPortal: offeredInPortal(application, providerName),
    },
    requested,
  );
  const needsPkce =
    requested !== undefined &&
    isLoopbackHttpUrl(redirectUri) &&
    !portalReturnUrls(application).includes(redirectUri);
  return { redirectUri, needsPkce };
}

function clientSecretRequired(configured: boolean): RekeyError {
  return new RekeyError({
    statusCode: 400,
    code: 'OAUTH_CLIENT_SECRET_REQUIRED',
    message: configured
      ? 'The client ID, issuer URL, team ID or key ID changed, or no secret is stored, so the client secret is needed again.'
      : 'A client secret is needed to set up this provider.',
    fix: configured
      ? 'Send the `clientSecret` that belongs to the new client, or keep `clientId`, `issuerUrl`, `teamId` and `keyId` as they are saved to use the stored one.'
      : "Send `clientSecret` from the provider's developer console.",
  });
}

function pkceRequired(field: 'codeChallenge' | 'codeVerifier'): RekeyError {
  return new RekeyError({
    statusCode: 400,
    code: 'OAUTH_PKCE_REQUIRED',
    message: `A sign-in that returns to this computer needs PKCE, and \`${field}\` is missing.`,
    fix:
      'Create a random `codeVerifier` of 43 to 128 characters and keep it in the app. Send its base64url SHA-256 hash ' +
      'as `codeChallenge` to /start, and the `codeVerifier` itself with the code to /callback (or /link/complete).',
  });
}

/** The provider config and proof to redeem a code with, once the redirect URI and PKCE rules are met. */
function exchangeInput(
  application: Application,
  providerName: string,
  args: { code: string; redirectUri?: string; codeVerifier?: string },
): { config: OAuthProviderConfig; code: string; codeVerifier?: string } {
  const cfg = buildProviderConfig(application, providerName);
  const { redirectUri, needsPkce } = redirectFrom(application, providerName, cfg.redirectUri, args.redirectUri);
  if (needsPkce && args.codeVerifier === undefined) throw pkceRequired('codeVerifier');
  return {
    config: { ...cfg, redirectUri },
    code: args.code,
    ...(args.codeVerifier !== undefined && { codeVerifier: args.codeVerifier }),
  };
}

function decryptedSecrets(application: Application): Record<string, { clientSecret: string }> {
  if (!application.oauthCredentialsCiphertext) return {};
  return decryptJson<Record<string, { clientSecret: string }>>(application.oauthCredentialsCiphertext);
}

type ProviderResolution =
  | { ok: true; config: OAuthProviderConfig }
  | { ok: false; message: string; fix: string };

/**
 * The one rule for "this Application can start a sign-in with this provider".
 * `/:provider/start`, the callback, linking, and the public provider list all
 * go through it, so a provider is listed exactly when starting it would work.
 */
function resolveProviderConfig(application: Application, providerName: string): ProviderResolution {
  const configUrl = `PUT /api/v1/tenant/applications/${application.id}/oauth-config/${providerName}`;
  const pub = publicConfig(application, providerName);
  if (!pub) {
    return {
      ok: false,
      message: `Application "${application.slug}" has no "${providerName}" OAuth config.`,
      fix: `Configure it via ${configUrl}.`,
    };
  }
  const clientSecret = decryptedSecrets(application)[providerName]?.clientSecret;
  if (!clientSecret) {
    return {
      ok: false,
      message: `Application "${application.slug}" has no clientSecret for "${providerName}".`,
      fix: `Set the secret via ${configUrl}.`,
    };
  }
  if (providerName === 'oidc' && !pub.issuerUrl) {
    return {
      ok: false,
      message: `Application "${application.slug}" has an "oidc" OAuth config with no issuerUrl.`,
      fix: `Set issuerUrl via ${configUrl}.`,
    };
  }
  if (providerName === 'apple' && !(pub.teamId && pub.keyId)) {
    return {
      ok: false,
      message: `Application "${application.slug}" has an "apple" OAuth config with no teamId or keyId.`,
      fix: `Set both via ${configUrl}.`,
    };
  }
  return {
    ok: true,
    config: {
      clientId: pub.clientId,
      redirectUri: pub.redirectUri,
      clientSecret,
      ...(pub.issuerUrl !== undefined && { issuerUrl: pub.issuerUrl }),
      ...(pub.teamId !== undefined && { teamId: pub.teamId }),
      ...(pub.keyId !== undefined && { keyId: pub.keyId }),
    },
  };
}

/**
 * Whether an end-user can sign in with `providerName` on this Application:
 * the provider is registered and its config is complete.
 *
 * @example
 * ```ts
 * usableProvider(application, 'google'); // true once client id + secret are set
 * ```
 */
export function usableProvider(application: Application, providerName: string): boolean {
  return getOAuthProvider(providerName) !== null && resolveProviderConfig(application, providerName).ok;
}

function buildProviderConfig(application: Application, providerName: string): OAuthProviderConfig {
  const resolved = resolveProviderConfig(application, providerName);
  if (!resolved.ok) {
    throw new RekeyError({
      statusCode: 400,
      code: 'OAUTH_PROVIDER_NOT_CONFIGURED',
      message: resolved.message,
      fix: resolved.fix,
    });
  }
  return resolved.config;
}

export const oauthService = {
  async buildAuthUrl(args: {
    application: Application;
    providerName: string;
    state: string;
    /** An additional redirect URI, or the hosted portal's sign-in page, in place of the configured one. */
    redirectUri?: string;
    /** S256 hash of the verifier the caller will redeem the code with. */
    codeChallenge?: string;
  }): Promise<string> {
    const provider = getOAuthProvider(args.providerName);
    if (!provider) {
      throw new RekeyError({
        statusCode: 404,
        code: 'OAUTH_PROVIDER_UNKNOWN',
        message: `OAuth provider "${args.providerName}" is not registered.`,
        fix: 'Use one of: google, github.',
      });
    }
    const cfg = buildProviderConfig(args.application, args.providerName);
    const scopes = publicConfig(args.application, args.providerName)?.scopes;
    const { redirectUri, needsPkce } = redirectFrom(
      args.application,
      args.providerName,
      cfg.redirectUri,
      args.redirectUri,
    );
    if (needsPkce && args.codeChallenge === undefined) throw pkceRequired('codeChallenge');
    return buildAuthUrlVia(provider, {
      config: { ...cfg, redirectUri },
      state: args.state,
      ...(args.codeChallenge !== undefined && { codeChallenge: args.codeChallenge, requirePkce: true }),
      ...(scopes !== undefined && { scopes }),
    });
  },

  /**
   * Handle the provider callback. Exchanges the code, then either:
   *   - finds an existing OAuthIdentity → signs that EndUser in
   *   - finds an EndUser with the same email in this Application → links + signs in
   *   - creates a new EndUser + OAuthIdentity → signs in
   *
   * Always issues a fresh {access, refresh} pair on success.
   */
  async handleCallback(args: {
    application: Application;
    providerName: string;
    code: string;
    /** The redirect URI the sign-in was started with, when it was not the configured one. */
    redirectUri?: string;
    /** The verifier behind the `codeChallenge` the sign-in was started with. */
    codeVerifier?: string;
    device?: DeviceContext;
    /** Calling key kind, a `secret_only` app refuses creation via pub key. */
    authKind?: AuthKind;
  }): Promise<OAuthSignInResult> {
    const provider = getOAuthProvider(args.providerName);
    if (!provider) {
      throw new RekeyError({
        statusCode: 404,
        code: 'OAUTH_PROVIDER_UNKNOWN',
        message: `OAuth provider "${args.providerName}" is not registered.`,
        fix: 'Use one of: google, github.',
      });
    }
    const identity = await provider.exchange(exchangeInput(args.application, args.providerName, args));
    return this.signInWithIdentity({
      ...args,
      identity: withIssuerTrust(args.application, args.providerName, identity),
    });
  },

  /**
   * Exchange an access token the provider already issued for a Rekey session.
   *
   * For an app that signs its user in against the identity provider directly
   * (its own e-mail and password form) and holds that provider's access token,
   * with no browser redirect to run a code flow through. Off unless the
   * operator lists who such tokens are issued to (`tokenExchangeAudiences`).
   *
   * The identity lands on the same `(provider, subject)` row a code sign-in
   * writes, through the same function, so a person is one end-user whichever
   * way they came in.
   */
  async exchangeAccessToken(args: {
    application: Application;
    providerName: string;
    accessToken: string;
    device?: DeviceContext;
    authKind?: AuthKind;
  }): Promise<OAuthSignInResult> {
    const provider = getOAuthProvider(args.providerName);
    if (!provider) {
      throw new RekeyError({
        statusCode: 404,
        code: 'OAUTH_PROVIDER_UNKNOWN',
        message: `OAuth provider "${args.providerName}" is not registered.`,
        fix: 'Use a provider this Application has configured.',
      });
    }
    // Refused before anything leaves this server: a route that is off must not
    // be a way to make Rekey call the issuer.
    const audiences = publicConfig(args.application, args.providerName)?.tokenExchangeAudiences ?? [];
    if (audiences.length === 0 || !provider.identityFromAccessToken) {
      throw new RekeyError({
        statusCode: 403,
        code: 'OAUTH_TOKEN_EXCHANGE_DISABLED',
        message: `Access token exchange is not enabled for "${args.providerName}" on this Application.`,
        fix: `Set \`tokenExchangeAudiences\` via PUT /api/v1/tenant/applications/${args.application.id}/oauth-config/${args.providerName}. Only the generic \`oidc\` provider supports it.`,
      });
    }
    const config = buildProviderConfig(args.application, args.providerName);
    const refused = (reason: string): void => {
      void recordSecurityEvent({
        type: 'user.sign_in_failed',
        actorType: 'system',
        tenantId: args.application.tenantId,
        applicationId: args.application.id,
        ip: args.device?.ip ?? null,
        userAgent: args.device?.userAgent ?? null,
        // The reason only. The token and the issuer's answer are never stored.
        metadata: { via: 'oauth_token_exchange', provider: args.providerName, reason },
      });
    };
    let identity: OAuthIdentityResult;
    try {
      identity = withIssuerTrust(
        args.application,
        args.providerName,
        await provider.identityFromAccessToken({ config, accessToken: args.accessToken, audiences }),
      );
    } catch (e) {
      // The issuer being unreachable is an outage, not a failed sign-in.
      if (e instanceof RekeyError && e.code !== 'OAUTH_USERINFO_FAILED') refused(e.code);
      throw e;
    }
    // One token, one session. A token copied out of the app, a log or a proxy
    // is worth nothing once the app has spent it. Claimed only after the
    // issuer accepted it, so a transient upstream failure does not burn it.
    if (!(await claimAssertionOnce(args.accessToken, accessTokenExpiry(args.accessToken)))) {
      refused('OAUTH_ACCESS_TOKEN_REUSED');
      throw new RekeyError({
        statusCode: 401,
        code: 'OAUTH_ACCESS_TOKEN_REUSED',
        message: 'This access token has already been exchanged.',
        fix: 'Sign in with the identity provider again and exchange the new access token.',
      });
    }
    try {
      return await this.signInWithIdentity({ ...args, identity, verifiedEmailOnly: true });
    } catch (e) {
      // Nothing was issued for the token, so it is not spent: a refusal the
      // client can correct (no device fingerprint, a full quota) must not also
      // send the person back to the identity provider.
      await releaseAssertionClaim(args.accessToken);
      if (e instanceof RekeyError) refused(e.code);
      throw e;
    }
  },

  /**
   * Turn an identity a provider vouched for into a session: find it, link it
   * to the end-user holding its verified address, or create the end-user.
   * Every way of obtaining an identity ends here, so bans, MFA, signup policy,
   * device binding and quota are decided in one place.
   */
  async signInWithIdentity(args: {
    application: Application;
    providerName: string;
    identity: OAuthIdentityResult;
    device?: DeviceContext;
    authKind?: AuthKind;
    /**
     * Only a known identity may sign in without a verified address; nothing is
     * linked or created. For an identity that arrived as a bearer token, where
     * creating an unverified account would also mail a verification link for
     * an address the identity provider owns.
     */
    verifiedEmailOnly?: boolean;
  }): Promise<OAuthSignInResult> {
    const { identity } = args;

    // 1. Existing identity? Sign that user in.
    const existing = await prisma.oAuthIdentity.findUnique({
      where: {
        // Scoped by Application. Globally unique meant the first Application to
        // link a Google account claimed it deployment-wide, the same person
        // signing in to another Application got a hard 401 they could never
        // clear.
        applicationId_provider_providerAccountId: {
          applicationId: args.application.id,
          provider: args.providerName,
          providerAccountId: identity.providerAccountId,
        },
      },
      include: { endUser: true },
    });
    if (existing) {
      // Defence in depth, and now genuinely unreachable: the lookup above is
      // scoped by `applicationId`, so a cross-Application row cannot come back.
      //
      // Kept because it is one branch and it fails closed if that query is ever
      // widened again. The previous version of this comment claimed the case
      // "should never happen via normal flows" while the lookup WAS global,
      // so it happened to every multi-Application deployment, and the person
      // hitting it could never clear it.
      if (existing.applicationId !== args.application.id) {
        throw new RekeyError({
          statusCode: 401,
          code: 'OAUTH_IDENTITY_WRONG_APPLICATION',
          message: 'This provider account is already linked to a different Application.',
          fix: 'Sign in to the Application this account belongs to, or use a different provider account.',
        });
      }
      // Read again after the account row: a claim removes every other linked
      // identity and moves the stamp together, so either this identity is
      // already gone here, or the session is refused when it is written
      // because the stamp is no longer the one read with it.
      const stillLinked = await prisma.oAuthIdentity.findUnique({
        where: { id: existing.id },
        select: { id: true },
      });
      if (!stillLinked) throw credentialSuperseded();
      return issueSessionOrMfaChallenge(args.application, existing.endUser, { via: 'oauth' }, args.device);
    }

    if (args.verifiedEmailOnly && !identity.emailVerified) {
      throw new RekeyError({
        statusCode: 401,
        code: 'OAUTH_EMAIL_NOT_VERIFIED',
        message: `${args.providerName} did not vouch for a verified email, so no account can be linked or created from this token.`,
        fix: 'Verify the email address with the identity provider, then sign in again.',
      });
    }

    // 2. Match by email within this Application → link + sign in.
    //
    // **Auto-link is gated on `identity.emailVerified`.** A provider that
    // returns an unverified email cannot prove the OAuth-side caller
    // actually owns that mailbox, auto-linking on an unverified address
    // would let an attacker with an unverified provider account (Microsoft
    // consumer aliases, self-hosted IdPs, etc.) hijack a pre-existing
    // password account by claiming the same email.
    if (identity.email && identity.emailVerified) {
      const matchedByEmail = await prisma.endUser.findUnique({
        where: {
          applicationId_email: {
            applicationId: args.application.id,
            email: identity.email.toLowerCase(),
          },
        },
      });
      if (matchedByEmail) {
        // Refuse before the link is written, so a banned account does not
        // gain a provider identity it will keep after the ban is lifted.
        assertEndUserNotBanned(matchedByEmail);
        // The address is the only thing tying this subject to the account, and
        // the account already answers to a different subject of the same
        // provider. Two accounts at one provider that have each held the
        // address (it was changed, or freed and registered again) are two
        // people until an operator says otherwise; linking would hand the
        // first one's account, devices and plan to the second.
        //
        // Only once the account's address is confirmed. On an unconfirmed one
        // the first identity proved nothing, and the claim below exists to
        // hand the account to whoever does prove the address; refusing here
        // would let someone who never owned it keep its owner out.
        const otherSubject = matchedByEmail.emailVerified
          ? await prisma.oAuthIdentity.findFirst({
              where: { endUserId: matchedByEmail.id, provider: args.providerName },
              select: { id: true },
            })
          : null;
        if (otherSubject) {
          throw new RekeyError({
            statusCode: 401,
            code: 'OAUTH_EMAIL_HELD_BY_ANOTHER_IDENTITY',
            message: `The account with this email is already linked to a different ${args.providerName} account.`,
            fix: 'Sign in with the provider account that is linked, then link this one from the signed-in account (POST /api/v1/auth/oauth/:provider/link/start), or have an operator erase the old end-user.',
          });
        }
        const email = identity.email;
        // The provider vouches for the mailbox, which is the same proof a
        // sign-in link collects. On an account nobody had confirmed, the link
        // and the claim commit together: the password and every other way in
        // set by whoever registered the address first are removed, and only
        // the identity that did the proving stays.
        const linked = await prisma.$transaction(async (tx) => {
          const link = await tx.oAuthIdentity.create({
            data: {
              applicationId: args.application.id,
              endUserId: matchedByEmail.id,
              provider: args.providerName,
              providerAccountId: identity.providerAccountId,
              email,
            },
          });
          const claim = await claimUnverifiedAccount(tx, matchedByEmail, {
            via: 'oauth',
            keepIdentityId: link.id,
            ip: args.device?.ip ?? null,
            userAgent: args.device?.userAgent ?? null,
          });
          // A second factor holds the claim back, and the link with it. Left
          // in place, the next sign-in through this provider account would
          // find the identity, carry no mailbox proof, and never be asked for
          // one again. The challenge carries the identity and links it when
          // the code is given.
          if (claim.kind === 'held_for_mfa') await tx.oAuthIdentity.delete({ where: { id: link.id } });
          return claim;
        });
        if (linked.kind !== 'claimed') {
          return issueSessionOrMfaChallenge(
            args.application,
            matchedByEmail.emailVerified
              ? matchedByEmail
              : await prisma.endUser.findUniqueOrThrow({ where: { id: matchedByEmail.id } }),
            {
              via: 'oauth',
              ...(linked.kind === 'held_for_mfa' && {
                mailboxProven: true,
                pendingIdentity: {
                  provider: args.providerName,
                  providerAccountId: identity.providerAccountId,
                  email,
                },
              }),
            },
            args.device,
          );
        }
        kickDeliveries(linked.deliveryIds);
        if (linked.welcome) sendWelcomeEmail(args.application, linked.user.email);
        if (linked.signInMethodsRemoved) sendAccountClaimedEmail(args.application, linked.user.email);
        return issueSessionOrMfaChallenge(args.application, linked.user, { via: 'oauth' }, args.device);
      }
    }

    // 3. Email exists locally but the OAuth side didn't verify it. Refuse
    //    to silently create a new user (would hit the unique constraint)
    //    AND refuse to auto-link. Customer's app should prompt the user
    //    to sign in with their existing credential and link explicitly via
    //    POST /api/v1/auth/oauth/:provider/link/{start,complete}.
    if (identity.email && !identity.emailVerified) {
      const existingByEmail = await prisma.endUser.findUnique({
        where: {
          applicationId_email: {
            applicationId: args.application.id,
            email: identity.email.toLowerCase(),
          },
        },
        select: { id: true },
      });
      if (existingByEmail) {
        throw new RekeyError({
          statusCode: 401,
          code: 'OAUTH_EMAIL_NOT_VERIFIED',
          message:
            `${args.providerName} did not verify the email, so auto-linking to your existing account is refused.`,
          fix: 'Sign in with your existing credentials, then explicitly link this OAuth provider from your account settings.',
        });
      }
    }

    // 4. New user. Gate creation on the signup policy first, an OAuth-first
    //    login is a sign-up, so `secret_only` (pub key) and `invite_only` must
    //    refuse it just like password / magic-link sign-up.
    assertSignupAllowed(
      AuthConfigSchema.parse(args.application.authConfig),
      args.authKind,
      identity.email,
    );
    // Before the row exists, for the same reason sign-up asks first.
    assertDeviceBindingSatisfiable(args.application, args.device);
    if (!identity.email) {
      throw new RekeyError({
        statusCode: 400,
        code: 'OAUTH_NO_EMAIL',
        message: `${args.providerName} did not return an email, so Rekey cannot create a new user.`,
        fix: 'Either link this provider to an existing account first, or grant the email scope to this OAuth client.',
      });
    }
    // Workspace ceiling. An OAuth-first login is a sign-up, so it is gated
    // exactly like password / magic-link creation. Linking a provider to an
    // ALREADY-EXISTING user returned above and is never gated.
    await assertEndUserQuota(args.application.tenantId);
    const email = identity.email;
    const welcome = welcomeTiming(args.application, identity.emailVerified);
    // One unit: the user, the identity that signs them in, and the
    // `user.created` that announces them. Written separately, a failed
    // identity insert left a user with no way in, and a crash after the
    // commit lost the event.
    const { created, deliveryIds } = await prisma.$transaction(async (tx) => {
      const user = await tx.endUser.create({
        data: {
          applicationId: args.application.id,
          email: email.toLowerCase(),
          // Reflect the provider's verification claim faithfully, the
          // EndUser.emailVerified column was previously hardcoded `true`
          // which silently laundered unverified emails into trusted state.
          emailVerified: identity.emailVerified,
          welcomeEmailPending: welcome === 'pending',
          createdVia: createdViaOAuth(args.providerName),
        },
      });
      await tx.oAuthIdentity.create({
        data: {
          applicationId: args.application.id,
          endUserId: user.id,
          provider: args.providerName,
          providerAccountId: identity.providerAccountId,
          email,
        },
      });
      // Outbound webhook for new-via-OAuth users, mirrors password sign-up.
      const ids = await enqueueEvent(tx, {
        applicationId: args.application.id,
        type: 'user.created',
        data: {
          user: userSnapshot(user),
          via: 'oauth',
          provider: args.providerName,
        },
      });
      return { created: user, deliveryIds: ids };
    });
    kickDeliveries(deliveryIds);
    // Only here, where this callback created the user: a returning or
    // auto-linked user signed in above without one.
    if (welcome === 'now') sendWelcomeEmail(args.application, created.email);

    // The provider would not vouch for this address, so the account exists and
    // cannot sign in: `requireEmailVerification` refuses it, and nothing has
    // been sent that would let the person prove the address themselves. They
    // are stranded on an account they just created, with no action available.
    //
    // The password sign-up path already sends this. OAuth did not, because it
    // assumed a provider always asserts verification. Google, GitHub, Discord
    // and GitLab do; a Microsoft consumer account and a generic OIDC server
    // may not, and those are the users who were stuck.
    //
    // Fire and forget, like every other send on a sign-in path: the response
    // must not wait on a mail round trip, and a transport failure is recorded
    // as a security event rather than changing what the caller sees.
    if (!identity.emailVerified) {
      void deliverVerificationEmail({
        application: args.application,
        endUser: created,
        allowance: 'reserve',
      }).catch(() => undefined);
    }
    return issueSessionOrMfaChallenge(
      args.application,
      created,
      { via: 'oauth', isNewUser: true },
      args.device,
    );
  },

  /**
   * Begin an OAuth link flow for an *already authenticated* end-user.
   * Returns the provider authorization URL the customer's app must
   * redirect the browser to. `state` is caller-supplied and round-tripped
   * (CSRF guard is the customer's responsibility, same model as
   * unauthenticated OAuth start).
   *
   * Sharing this code path with the unauthenticated `buildAuthUrl` would
   * conflate trust models, keep them parallel.
   */
  async buildLinkAuthUrl(args: {
    application: Application;
    providerName: string;
    state: string;
    redirectUri?: string;
    codeChallenge?: string;
  }): Promise<string> {
    return this.buildAuthUrl(args);
  },

  /**
   * Complete an OAuth link by attaching the provider identity to the
   * currently-authenticated end-user.
   *
   * Refuses if:
   *   - The provider's email is unverified (same gate as sign-in auto-link).
   *   - The provider account is already linked to ANOTHER user in this
   *     Application, that would be a silent merge.
   *   - The provider is already linked to THIS user, idempotency
   *     guarantees no duplicate rows but the response signals what happened.
   */
  async linkIdentity(args: {
    application: Application;
    providerName: string;
    code: string;
    redirectUri?: string;
    codeVerifier?: string;
    endUserId: string;
  }): Promise<{ provider: string; providerAccountId: string; alreadyLinked: boolean }> {
    const provider = getOAuthProvider(args.providerName);
    if (!provider) {
      throw new RekeyError({
        statusCode: 404,
        code: 'OAUTH_PROVIDER_UNKNOWN',
        message: `OAuth provider "${args.providerName}" is not registered.`,
        fix: 'Use one of: google, github, microsoft, discord, gitlab, slack, oidc.',
      });
    }
    const identity = withIssuerTrust(
      args.application,
      args.providerName,
      await provider.exchange(exchangeInput(args.application, args.providerName, args)),
    );

    // No check of the provider's `email_verified` here, unlike sign-in. The
    // session proves who the account belongs to and the code proves they
    // control the provider account; the address the provider reports is not
    // what links them. Microsoft work accounts never assert it, and refusing
    // them here left the sign-in error's own advice impossible to follow.
    const existing = await prisma.oAuthIdentity.findUnique({
      where: {
        // Scoped by Application. Globally unique meant the first Application to
        // link a Google account claimed it deployment-wide, the same person
        // signing in to another Application got a hard 401 they could never
        // clear.
        applicationId_provider_providerAccountId: {
          applicationId: args.application.id,
          provider: args.providerName,
          providerAccountId: identity.providerAccountId,
        },
      },
    });
    if (existing) {
      if (existing.endUserId === args.endUserId && existing.applicationId === args.application.id) {
        // Idempotent: already linked to this same user.
        return {
          provider: args.providerName,
          providerAccountId: identity.providerAccountId,
          alreadyLinked: true,
        };
      }
      throw new RekeyError({
        statusCode: 409,
        code: 'OAUTH_IDENTITY_TAKEN',
        message: 'This provider account is already linked to a different user.',
        fix: 'Sign in with that account instead, or unlink it from the other user first.',
      });
    }

    await prisma.oAuthIdentity.create({
      data: {
        applicationId: args.application.id,
        endUserId: args.endUserId,
        provider: args.providerName,
        providerAccountId: identity.providerAccountId,
        email: identity.email,
      },
    });
    return {
      provider: args.providerName,
      providerAccountId: identity.providerAccountId,
      alreadyLinked: false,
    };
  },

  /**
   * Unlink an OAuth provider from the current user.
   *
   * Lockout guard: refuses if removing the provider would leave the user
   * with no sign-in method (no password set + no other linked OAuth).
   * Operators can override by enrolling MFA + setting a password first.
   */
  async unlinkIdentity(args: {
    application: Application;
    providerName: string;
    endUserId: string;
  }): Promise<{ unlinked: boolean }> {
    const endUser = await prisma.endUser.findUnique({ where: { id: args.endUserId } });
    if (!endUser || endUser.applicationId !== args.application.id) {
      throw new RekeyError({
        statusCode: 404,
        code: 'END_USER_NOT_FOUND',
        message: 'End-user not found in this application.',
        fix: 'Verify the user id and that the calling secret key belongs to the right Application.',
      });
    }
    const identities = await prisma.oAuthIdentity.findMany({
      where: { endUserId: args.endUserId },
    });
    const remainingProviders = identities.filter((i) => i.provider !== args.providerName);
    const hasPassword = endUser.passwordHash !== null;
    if (!hasPassword && remainingProviders.length === 0) {
      throw new RekeyError({
        statusCode: 409,
        code: 'OAUTH_UNLINK_WOULD_LOCK_OUT',
        message: 'Unlinking this provider would leave the account with no way to sign in.',
        fix: 'Set a password first, or link a different OAuth provider, then retry.',
      });
    }
    const target = identities.find((i) => i.provider === args.providerName);
    if (!target) return { unlinked: false };
    await prisma.oAuthIdentity.delete({ where: { id: target.id } });
    return { unlinked: true };
  },

  /** List the OAuth providers linked to a user. Read-only. */
  async listIdentities(endUserId: string): Promise<
    Array<{ provider: string; providerAccountId: string; email: string | null; createdAt: Date }>
  > {
    const rows = await prisma.oAuthIdentity.findMany({
      where: { endUserId },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => ({
      provider: r.provider,
      providerAccountId: r.providerAccountId,
      email: r.email,
      createdAt: r.createdAt,
    }));
  },

  /** Configure (or rotate) an OAuth provider's public config + secret for an Application. */
  async setProviderConfig(args: {
    applicationId: string;
    providerName: string;
    public: Omit<
      OAuthPublicConfigEntry,
      'additionalRedirectUris' | 'hostedPortal' | 'tokenExchangeAudiences' | 'trustIssuerEmails'
    >;
    /** Omitted keeps what is stored; an empty list leaves only `redirectUri`. */
    additionalRedirectUris?: string[];
    /** Omitted keeps what is stored, so a secret rotation does not turn the portal offer off. */
    hostedPortal?: boolean;
    /** Omitted keeps what is stored; an empty list turns the token exchange off. */
    tokenExchangeAudiences?: string[];
    /**
     * `oidc` only. Omitted keeps what is stored. A save that changes the issuer
     * URL always turns it off, even with `true` sent: trust was given to one
     * issuer, and a form that still shows the box ticked must not carry it to
     * another. It is given to the new issuer by saving again.
     */
    trustIssuerEmails?: boolean;
    /** Omitted keeps the stored one, while the client id and issuer stay the same. */
    clientSecret?: string;
  }): Promise<{ additionalRedirectUris: string[]; hostedPortal: boolean; trustIssuerEmails: boolean }> {
    return prisma.$transaction(async (tx) => {
      // One save at a time: an edit that keeps the stored secret must not write back one just replaced.
      await tx.$queryRaw`SELECT id FROM applications WHERE id = ${args.applicationId} FOR NO KEY UPDATE`;
      const application = await tx.application.findUniqueOrThrow({
        where: { id: args.applicationId },
      });
      const stored = (application.oauthConfig as unknown as Record<string, OAuthPublicConfigEntry>) ?? {};
      const prev = stored[args.providerName];
      const additionalRedirectUris = [...new Set(args.additionalRedirectUris ?? prev?.additionalRedirectUris ?? [])];
      const hostedPortal = args.hostedPortal ?? prev?.hostedPortal ?? false;
      const tokenExchangeAudiences = args.tokenExchangeAudiences ?? prev?.tokenExchangeAudiences ?? [];
      const issuerChanged = prev !== undefined && prev.issuerUrl !== args.public.issuerUrl;
      const trustIssuerEmails =
        args.providerName === 'oidc' &&
        !issuerChanged &&
        (args.trustIssuerEmails ?? prev?.trustIssuerEmails === true);
      const newOauthConfig: Record<string, OAuthPublicConfigEntry> = {
        ...stored,
        [args.providerName]: {
          ...args.public,
          ...(additionalRedirectUris.length > 0 && { additionalRedirectUris }),
          hostedPortal,
          ...(tokenExchangeAudiences.length > 0 && { tokenExchangeAudiences }),
          ...(trustIssuerEmails && { trustIssuerEmails }),
        },
      };
      const oldSecrets = decryptedSecrets(application);
      // Security: the stored secret belongs to one client at one issuer, and must not be sent to another.
      const sameClient =
        prev?.clientId === args.public.clientId &&
        !issuerChanged &&
        prev.teamId === args.public.teamId &&
        prev.keyId === args.public.keyId;
      const clientSecret = args.clientSecret ?? (sameClient ? oldSecrets[args.providerName]?.clientSecret : undefined);
      if (clientSecret === undefined) throw clientSecretRequired(prev !== undefined);
      const newSecrets: Record<string, { clientSecret: string }> = {
        ...oldSecrets,
        [args.providerName]: { clientSecret },
      };
      await tx.application.update({
        where: { id: application.id },
        data: {
          oauthConfig: newOauthConfig as never,
          oauthCredentialsCiphertext: encryptJson(newSecrets),
        },
      });
      return { additionalRedirectUris, hostedPortal, trustIssuerEmails };
    });
  },

  async removeProviderConfig(args: {
    applicationId: string;
    providerName: string;
  }): Promise<void> {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM applications WHERE id = ${args.applicationId} FOR NO KEY UPDATE`;
      const application = await tx.application.findUniqueOrThrow({
        where: { id: args.applicationId },
      });
      const newOauthConfig = {
        ...((application.oauthConfig as unknown as Record<string, OAuthPublicConfigEntry>) ?? {}),
      };
      delete newOauthConfig[args.providerName];
      const newSecrets = { ...decryptedSecrets(application) };
      delete newSecrets[args.providerName];
      await tx.application.update({
        where: { id: application.id },
        data: {
          oauthConfig: newOauthConfig as never,
          oauthCredentialsCiphertext:
            Object.keys(newSecrets).length === 0 ? null : encryptJson(newSecrets),
        },
      });
    });
  },
};

