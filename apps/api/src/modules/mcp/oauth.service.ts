/**
 * Per-Application OAuth 2.1 authorization server.
 *
 * Rekey acts as the AS that clients authenticate an Application's end-users
 * against. It fronts two resources, each gated by its own `authConfig` toggle:
 *
 *   - `mcpEnabled` , the hosted MCP server at `/api/v1/mcp/<slug>`, reached
 *                     with the `mcp:account` scope.
 *   - `oidcEnabled`, the Application as an OpenID Provider: `openid` grants an
 *                     ID Token and access to `/oauth/userinfo` (oidc.service.ts).
 *
 * The grant is the same either way, one client registry, one authorization
 * code, one token endpoint, so a client can hold both, and neither surface can
 * be reached with the other's scope. Standards:
 *   - RFC 8414  authorization-server metadata
 *   - RFC 9728  protected-resource metadata
 *   - RFC 7591  dynamic client registration (public clients, PKCE)
 *   - RFC 7636  PKCE (S256 only)
 *   - RFC 8707  resource indicators (mcp-resources.ts)
 *   - OIDC Core 1.0 + Discovery 1.0 (see oidc.service.ts)
 *
 * With BOTH toggles off the whole surface 404s.
 */

import type { Application, EndUser, OrganizationBaseRole, Prisma } from '@prisma/client';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { AuthConfigSchema, type McpResource } from '@rekey.dev/shared-types';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { env } from '../../config/env.js';
import { unanchoredTokenEnded } from '../../lib/session-stamp.js';
import {
  assertBasisHolds,
  lockEndUserCredentials,
  sessionBasis,
  type SessionBasis,
} from '../../lib/session-basis.js';
import { organizationsService } from '../organizations/organizations.service.js';
import { getOrganizationRoles } from '../../lib/organization-role-cache.js';
import {
  issueRefreshToken,
  lookupRefreshToken,
  rotateRefreshToken,
} from '../../lib/refresh-tokens.js';
import { recordActivitySafely } from '../end-users/daily-activity.js';
import {
  OIDC_SCOPES_SUPPORTED,
  OPENID_SCOPE,
  PROFILE_SCOPE,
  EMAIL_SCOPE,
  hasScope,
  identityClaims,
  issueIdTokenForGrant,
  oidcDiscoveryDocument,
  scopeSet,
} from './oidc.service.js';
import { issueGrantAccessToken, verifyForAnyResource, type GrantAccessClaims } from './access-tokens.js';
import {
  findOwnMcpResource,
  grantResourceScopes,
  namesBoundResource,
  requestedMcpResource,
} from './mcp-resources.js';

/** Read access to the end-user's own account through the hosted MCP server. */
export const MCP_SCOPE = 'mcp:account';

const AUTH_CODE_TTL_MS = 60 * 1000; // 60s, single-use.

/**
 * OAuth error (RFC 6749 §5.2). Carried distinctly from RekeyError because the
 * token endpoint must emit the `{ error, error_description }` shape OAuth
 * clients parse, not the Rekey envelope.
 */
export class OAuthError extends Error {
  constructor(
    public readonly error: string,
    public readonly errorDescription: string,
    public readonly status = 400,
  ) {
    super(errorDescription);
    this.name = 'OAuthError';
  }
}

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function base64urlSha256(input: string): string {
  return createHash('sha256').update(input).digest('base64url');
}

function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** Externally-reachable base origin for issuer/endpoint URLs in metadata. */
function publicBase(): string {
  return (env.PUBLIC_WEBHOOK_BASE_URL ?? env.API_URL).replace(/\/$/, '');
}

/**
 * The Application's authorization-server URL. It is simultaneously the MCP
 * resource URL, the OAuth issuer and, when `oidcEnabled`, the OIDC `iss`.
 * The `/api/v1/mcp` path is historic (MCP got here first) and is now load-
 * bearing: it is baked into registered clients, live tokens' `aud`, and the
 * discovery documents third parties have already fetched. One AS, one issuer.
 */
export function mcpIssuer(slug: string): string {
  return `${publicBase()}/api/v1/mcp/${slug}`;
}

/** Deployment-wide JWKS, for ID Tokens and for access tokens of the developer's own MCP servers. */
function jwksUri(): string {
  return `${publicBase()}/.well-known/jwks.json`;
}

/**
 * Resolve an Application by slug, asserting the caller's surface is switched on.
 * Throws 404 when the Application is missing, when the surface toggle is off,
 * or when the Application itself is disabled, we don't disclose which, so all
 * three are indistinguishable to an anonymous caller.
 *
 * ("disabled app" in the original wording of this comment meant a switched-off
 * MCP/OIDC surface, written before `Application.disabledAt` existed. Both
 * senses now apply and both produce the same 404.)
 */
async function resolveApp(
  slug: string,
  wanted: 'mcp' | 'oidc' | 'either',
): Promise<Application> {
  const found = await prisma.application.findUnique({ where: { slug } });
  // A disabled Application is treated as a missing one on this surface, and
  // the non-disclosure the docblock above describes does the rest: the MCP and
  // OIDC discovery endpoints are unauthenticated and internet-facing, so
  // "exists but switched off" and "does not exist" must look identical to an
  // anonymous prober. Folding it in here rather than adding a branch keeps
  // that property automatic for both surfaces and any third one added later.
  const app = found && found.disabledAt === null ? found : null;
  const cfg = app ? AuthConfigSchema.parse(app.authConfig) : null;
  const enabled =
    cfg === null
      ? false
      : wanted === 'mcp'
        ? cfg.mcpEnabled
        : wanted === 'oidc'
          ? cfg.oidcEnabled
          : cfg.mcpEnabled || cfg.oidcEnabled;
  if (!app || !enabled) {
    // OIDC-only surfaces get their own code: an operator who hit /userinfo on
    // an Application that never enabled OIDC is not helped by being told about
    // MCP. The shared endpoints keep MCP_NOT_FOUND, clients and docs have been
    // reading that code since before OIDC existed.
    if (wanted === 'oidc') {
      throw new RekeyError({
        statusCode: 404,
        code: 'OIDC_NOT_FOUND',
        message: 'No OpenID Provider is available at this path.',
        fix: 'Enable OIDC for the Application (authConfig.oidcEnabled = true), and check the slug.',
      });
    }
    throw new RekeyError({
      statusCode: 404,
      code: 'MCP_NOT_FOUND',
      message: 'No MCP server is available at this path.',
      fix: 'Enable MCP for the Application (authConfig.mcpEnabled = true) via the panel, and check the slug.',
    });
  }
  return app;
}

/** MCP-only surfaces: the JSON-RPC endpoint and its RFC 9728 metadata. */
export async function resolveMcpApp(slug: string): Promise<Application> {
  return resolveApp(slug, 'mcp');
}

/** OIDC-only surfaces: `/.well-known/openid-configuration` and `/oauth/userinfo`. */
export async function resolveOidcApp(slug: string): Promise<Application> {
  return resolveApp(slug, 'oidc');
}

/**
 * The shared grant endpoints, authorize, token, register, introspect, and the
 * RFC 8414 metadata that describes them. Either toggle mounts them; which
 * scopes they will actually grant still depends on the individual toggles
 * (`supportedScopes`).
 */
export async function resolveAuthServerApp(slug: string): Promise<Application> {
  return resolveApp(slug, 'either');
}

/**
 * Every scope this Application's AS will grant, in metadata-advertised order.
 * Driven by the toggles, so the advertised list is exactly the grantable one,
 * a client can never read `openid` out of the metadata of an Application that
 * would refuse to grant it.
 *
 * `email` carries an extra condition: `authConfig.requireEmailVerification`.
 * An `id_token` saying `"email":"ceo@bigcorp.example"` for an address nobody
 * ever proved is an account-takeover primitive at any relying party that keys
 * on the claim, and RPs routinely ignore `email_verified`. Rather than emit a
 * claim we cannot stand behind, an Application that does not require verified
 * addresses simply does not offer the scope, and says so in discovery, since
 * this same function feeds `scopes_supported`.
 */
export function supportedScopes(application: Application): string[] {
  const cfg = AuthConfigSchema.parse(application.authConfig);
  const scopes: string[] = [];
  if (cfg.oidcEnabled) {
    scopes.push(
      ...OIDC_SCOPES_SUPPORTED.filter((s) => s !== EMAIL_SCOPE || cfg.requireEmailVerification),
    );
  }
  if (cfg.mcpEnabled) scopes.push(MCP_SCOPE);
  return scopes;
}

/** Is RFC 7591 open registration switched on for this Application? */
export function registrationOpen(application: Application): boolean {
  return AuthConfigSchema.parse(application.authConfig).dynamicClientRegistration;
}

export function deviceAuthorizationEnabled(application: Pick<Application, 'authConfig'>): boolean {
  return AuthConfigSchema.parse(application.authConfig).deviceAuthorizationEnabled;
}

/** The `grant_type` of RFC 8628. */
export const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

function grantTypes(application: Application): string[] {
  return ['authorization_code', 'refresh_token', ...(deviceAuthorizationEnabled(application) ? [DEVICE_CODE_GRANT] : [])];
}

/**
 * Resolve the scopes actually granted from a client's `scope` request.
 *
 * Requested ∩ supported, in supported order, deduped. Unrecognised values are
 * dropped silently (RFC 6749 §3.3 lets the AS ignore part of the request),
 * a client cannot talk itself into a scope this AS does not define, or into one
 * the operator has switched off.
 *
 * Two shaping rules on top of the intersection:
 *   - `profile` / `email` survive only alongside `openid`. They are OIDC scopes
 *     whose claims are reachable exclusively through `/userinfo` and the ID
 *     Token, both of which demand `openid`; granting them alone would put a
 *     scope on a token that unlocks nothing.
 *   - A request that names NO scope at all falls back to `mcp:account` when MCP
 *     is on, preserving the pre-OIDC behaviour for MCP clients that send no
 *     `scope` parameter. With MCP off there is nothing safe to assume, so the
 *     caller gets `''` and turns it into `invalid_scope`.
 *
 * The fallback is deliberately keyed on "the client asked for nothing", not on
 * "nothing survived the intersection". Those were the same condition until OIDC
 * arrived, and conflating them meant an Application with MCP on and OIDC off
 * answered `scope=openid`, a request to sign someone in, with a working
 * `mcp:account` token that reached `tools/list`. An operator who deliberately
 * left OIDC off does not thereby consent to handing account-read access to
 * anything that asks for sign-in, and `scope=admin root` is not a request for
 * anything either. A non-empty request this AS cannot satisfy is an error.
 */
export function grantScopes(application: Application, requested: string | undefined): string {
  const asked = scopeSet(requested);
  const supported = supportedScopes(application);
  let granted = supported.filter((s) => asked.has(s));
  if (!granted.includes(OPENID_SCOPE)) {
    granted = granted.filter((s) => s !== PROFILE_SCOPE && s !== EMAIL_SCOPE);
  }
  if (granted.length === 0) {
    if (asked.size > 0) return '';
    return supported.includes(MCP_SCOPE) ? MCP_SCOPE : '';
  }
  return granted.join(' ');
}

/** What an authorization request will be granted, and the MCP server it is for (null: the hosted account tools). */
export interface ResolvedGrant {
  scope: string;
  resource: McpResource | null;
}

/** The one reading of a request's `scope` and `resource`, shared by the page, its submission and the handoff routes. */
export function resolveGrant(
  application: Application,
  request: { scope?: string | undefined; resource?: unknown },
): ResolvedGrant | { error: 'invalid_target' | 'invalid_scope' } {
  const resource = requestedMcpResource(application, mcpIssuer(application.slug), request.resource);
  if (resource === undefined) return { error: 'invalid_target' };
  if (resource === null) {
    const scope = grantScopes(application, request.scope);
    return scope === '' ? { error: 'invalid_scope' } : { scope, resource };
  }
  const scope = grantResourceScopes(resource, supportedScopes(application), request.scope);
  return scope === null ? { error: 'invalid_scope' } : { scope, resource };
}

/**
 * Whether a grant can act for an organization: one that reads the hosted
 * account tools, or one for an MCP server of the Application's own, which
 * reads the choice from introspection (`oid`). A plain sign-in cannot.
 */
export function canActForOrganization(scope: string, resourceUri: string | null): boolean {
  return resourceUri !== null || hasScope(scope, MCP_SCOPE);
}

export function assertNamesBoundResource(application: Application, boundUri: string | null, value: unknown): void {
  if (!namesBoundResource(boundUri, mcpIssuer(application.slug), value)) {
    throw new OAuthError('invalid_target', 'The resource is not the one this grant was approved for.');
  }
}

export function assertResourceStillListed(application: Application, boundUri: string | null): void {
  if (boundUri !== null && !findOwnMcpResource(application, boundUri)) {
    throw new OAuthError('invalid_grant', 'The MCP server this grant is for is no longer accepted by the application.');
  }
}

export function authServerMetadata(application: Application): Record<string, unknown> {
  const issuer = mcpIssuer(application.slug);
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    jwks_uri: jwksUri(),
    // Omitted, not advertised-and-broken, when the operator has closed
    // registration: RFC 8414 makes the member optional precisely so a client
    // can tell "register here" from "do not try".
    ...(registrationOpen(application) && {
      registration_endpoint: `${issuer}/oauth/register`,
    }),
    introspection_endpoint: `${issuer}/oauth/introspect`,
    scopes_supported: supportedScopes(application),
    response_types_supported: ['code'],
    grant_types_supported: grantTypes(application),
    ...(deviceAuthorizationEnabled(application) && {
      device_authorization_endpoint: `${issuer}/oauth/device_authorization`,
    }),
    // PKCE is mandatory; only S256 is accepted (never `plain`).
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    resource_indicators_supported: true,
  };
}

/**
 * OpenID Provider Metadata for an Application. A superset of the RFC 8414
 * document above (same issuer, same endpoints) plus the OIDC-specific fields,
 * `userinfo_endpoint`, `jwks_uri`, `id_token_signing_alg_values_supported`.
 */
export function openidConfiguration(application: Application): Record<string, unknown> {
  const issuer = mcpIssuer(application.slug);
  return oidcDiscoveryDocument({
    issuer,
    jwksUri: jwksUri(),
    scopesSupported: supportedScopes(application),
    grantTypes: grantTypes(application),
    ...(deviceAuthorizationEnabled(application) && {
      deviceAuthorizationEndpoint: `${issuer}/oauth/device_authorization`,
    }),
    ...(registrationOpen(application) && {
      registrationEndpoint: `${issuer}/oauth/register`,
    }),
  });
}

export function protectedResourceMetadata(slug: string): Record<string, unknown> {
  const issuer = mcpIssuer(slug);
  return {
    resource: issuer,
    authorization_servers: [issuer],
    scopes_supported: ['mcp:account'],
    bearer_methods_supported: ['header'],
  };
}

export interface RegisterClientInput {
  redirectUris: string[];
  clientName?: string | undefined;
}

// Schemes that are never valid OAuth redirect targets, reject even though
// they parse as a "custom scheme".
const DENIED_REDIRECT_SCHEMES = new Set([
  'ftp:',
  'file:',
  'data:',
  // The scheme is named here because this list is what REFUSES it.
  // eslint-disable-next-line no-script-url
  'javascript:',
  'vbscript:',
  'gopher:',
  'ws:',
  'wss:',
  'mailto:',
  'tel:',
  'blob:',
]);

/** A redirect URI is acceptable if it's an https URL, an http loopback URL, or
 * a custom app scheme (claude://, cursor://, …), the shapes MCP clients use.
 * Non-loopback http and known-dangerous schemes are rejected. */
function isAcceptableRedirectUri(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.protocol === 'https:') return true;
  if (u.protocol === 'http:') return u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (DENIED_REDIRECT_SCHEMES.has(u.protocol.toLowerCase())) return false;
  // Custom app scheme, must be a well-formed scheme token.
  return /^[a-z][a-z0-9+.-]*:$/i.test(u.protocol);
}

/**
 * The GDPR erasure gate for this surface, the OAuth/OIDC counterpart of
 * `assertEndUserNotErased` in modules/auth/auth.service.ts.
 *
 * It is a second implementation rather than a call to that one because the two
 * speak different error dialects: the session API answers `410 END_USER_ERASED`
 * in the Rekey envelope, and the token endpoint MUST answer
 * `{ error, error_description }` (RFC 6749 §5.2) or clients cannot parse it.
 * The RULE is identical and must stay identical, a tombstoned end-user has had
 * their credentials hard-deleted and can never authenticate again, whichever
 * door is tried.
 *
 * Returns `null` rather than throwing so `/userinfo` and the MCP endpoint can
 * phrase their own RFC 6750 challenges; `requireLiveGrantSubject` is the
 * throwing form the grants use.
 */
async function liveGrantSubject(
  applicationId: string,
  endUserId: string,
): Promise<EndUser | null> {
  const user = await prisma.endUser.findFirst({ where: { id: endUserId, applicationId } });
  // An erased end-user is a tombstone: `email` is a synthetic
  // `…@deleted.invalid` address and the profile is nulled. Serving that as
  // claims would be worse than serving nothing, and the account can no longer
  // authenticate anywhere else either, so every token naming it reads as
  // invalid.
  if (!user || user.erasedAt !== null) return null;
  // Operator ban, the same rule `assertEndUserNotBanned` enforces on the
  // session API: every grant naming a banned user reads as invalid.
  if (user.bannedAt !== null) return null;

  // `requireEmailVerification` has to hold here too. It was enforced at every
  // door on the first-party auth surface and at none on this one, so an
  // unconfirmed account refused a session by `/auth/refresh` could still renew
  // an MCP/OIDC grant indefinitely, a longer-lived credential than the one
  // being denied. Both grants funnel through this function, which is why the
  // check belongs here rather than in each of them.
  const application = await prisma.application.findUnique({ where: { id: applicationId } });
  if (!application) return null;
  const authConfig = AuthConfigSchema.parse(application.authConfig);
  if (authConfig.requireEmailVerification && !user.emailVerified) return null;

  return user;
}

async function requireLiveGrantSubject(
  applicationId: string,
  endUserId: string,
): Promise<EndUser> {
  const user = await liveGrantSubject(applicationId, endUserId);
  if (!user) {
    // `invalid_grant`, not `invalid_request`: the code / refresh token itself
    // was well-formed, and what stopped it is a property of the grant. The
    // description says nothing about erasure, a client cannot act on it and it
    // would answer "was this person deleted" for anyone holding a stale token.
    throw new OAuthError('invalid_grant', 'This grant is no longer valid for its subject.');
  }
  return user;
}

/** The organization an MCP grant acts for, with the end-user's role in it. */
export interface GrantOrganization {
  id: string;
  role: string;
  baseRole: OrganizationBaseRole;
}

/**
 * Is `organizationId` an organization this end-user may bind an MCP grant to
 * right now? A member of it, in THIS Application, holding a role that is not
 * disabled. The same rule the session API applies to an `oid` claim
 * (`organizationsService.activeRoleFor`), so a connection can never act for an
 * organization the user could not act for in the product itself.
 */
export async function grantOrganization(
  applicationId: string,
  endUserId: string,
  organizationId: string,
): Promise<GrantOrganization | null> {
  const role = await organizationsService.activeRoleFor({ applicationId, endUserId, organizationId });
  return role && { id: organizationId, ...role };
}

/**
 * The organizations offered at consent: only when the Application has
 * organizations switched on, the grant can act for one (see
 * `canActForOrganization`), and only those the user can act for.
 * Empty means no choice is offered and the grant is personal, as it always was.
 */
export async function consentOrganizationChoices(
  application: Application,
  endUserId: string,
  grant: ResolvedGrant,
): Promise<Array<{ id: string; name: string; role: string }>> {
  if (!canActForOrganization(grant.scope, grant.resource?.uri ?? null)) return [];
  if (!AuthConfigSchema.parse(application.authConfig).organizationsEnabled) return [];
  // One membership query and one (cached) role-catalog read, not a lookup per
  // organization: this runs on every authorize POST. The usable-role test is
  // the one `organizationRolesService.isUsable` applies (the role exists in
  // the catalog and is not disabled), and the choice is re-checked with
  // `grantOrganization` when submitted, so a role disabled in between still
  // cannot be bound.
  const [mine, roles] = await Promise.all([
    organizationsService.listMine({ application: { id: application.id }, endUserId, take: 100 }),
    getOrganizationRoles(application.id),
  ]);
  const usable = new Set(roles.filter((r) => !r.disabled).map((r) => r.name));
  return mine
    .filter((o) => usable.has(o.role))
    .map((o) => ({ id: o.id, name: o.name, role: o.role }));
}

/**
 * The refusal for a grant whose organization binding no longer holds: the
 * end-user left the organization, was removed, or their role was disabled.
 * Fails closed rather than degrading to the personal account, because a client
 * that was told "this connection acts for Acme" would otherwise go on reporting
 * the user's own plan and balance as Acme's.
 */
function organizationBindingLapsed(): OAuthError {
  return new OAuthError(
    'invalid_grant',
    'This connection acts for an organization you can no longer act for. Connect again and choose an account.',
  );
}

/**
 * `liveGrantSubject` for a presented ACCESS token: also refuses one issued
 * before `EndUser.sessionsInvalidBefore`. A password change or reset, sign-out
 * everywhere, or refresh-token reuse revokes the MCP refresh tokens with every
 * other refresh token, but the one-hour access JWT is stateless and used to
 * keep working until it expired. Same stamp and second granularity the session
 * middleware uses (lib/session-stamp.ts). Grants are not checked this way: a
 * refresh token's own `revokedAt` already answers for it.
 */
async function liveAccessTokenSubject(
  applicationId: string,
  claims: GrantAccessClaims,
): Promise<{ user: EndUser; organization: GrantOrganization | null } | null> {
  const user = await liveGrantSubject(applicationId, claims.sub);
  if (!user || unanchoredTokenEnded(claims, user.sessionsInvalidBefore)) return null;
  // An organization-bound token is live only while the binding is. Checked on
  // every use, not only at refresh: the access token lives an hour, and
  // removal from an organization has to take effect before that.
  if (!claims.oid) return { user, organization: null };
  const organization = await grantOrganization(applicationId, user.id, claims.oid);
  return organization && { user, organization };
}

async function bindRefreshToken(
  id: string,
  resource: string,
  client: Prisma.TransactionClient = prisma,
): Promise<void> {
  await client.refreshToken.update({ where: { id }, data: { resource } });
}

export const mcpOAuthService = {
  /**
   * The live subject of an access token, for the MCP resource server, which
   * answers with an RFC 6750 challenge rather than an OAuth error body: the
   * end-user (not erased, token issued after their last revoke-everything) and
   * the organization the grant is bound to (null for a personal grant). Null
   * when the token must be refused, including when its binding has lapsed.
   */
  async liveAccessToken(
    applicationId: string,
    claims: GrantAccessClaims,
  ): Promise<{ user: EndUser; organization: GrantOrganization | null } | null> {
    return liveAccessTokenSubject(applicationId, claims);
  },

  /** RFC 7591 dynamic client registration. Public client (PKCE, no secret). */
  async registerClient(
    application: Application,
    input: RegisterClientInput,
  ): Promise<Record<string, unknown>> {
    const redirectUris = input.redirectUris.map((u) => u.trim()).filter(Boolean);
    if (redirectUris.length === 0 || redirectUris.length > 20) {
      throw new RekeyError({
        statusCode: 400,
        code: 'INVALID_REDIRECT_URI',
        message: 'redirect_uris must contain between 1 and 20 entries.',
        fix: 'Register at least one redirect URI (and no more than 20).',
      });
    }
    for (const uri of redirectUris) {
      if (!isAcceptableRedirectUri(uri)) {
        throw new RekeyError({
          statusCode: 400,
          code: 'INVALID_REDIRECT_URI',
          message: `redirect_uri "${uri}" is not acceptable.`,
          fix: 'Use an https URL, an http(s) loopback URL, or a custom-scheme URL.',
        });
      }
    }
    const client = await prisma.oAuthClient.create({
      data: {
        applicationId: application.id,
        clientName: input.clientName ?? null,
        redirectUris,
      },
    });
    return {
      client_id: client.id,
      client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
      client_name: client.clientName ?? undefined,
      redirect_uris: client.redirectUris,
      grant_types: grantTypes(application),
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  },

  /** Load a registered client scoped to the Application; null if not found. */
  async getClient(
    applicationId: string,
    clientId: string,
  ): Promise<{ id: string; redirectUris: string[]; clientName: string | null } | null> {
    const client = await prisma.oAuthClient.findUnique({ where: { id: clientId } });
    if (!client || client.applicationId !== applicationId) return null;
    return { id: client.id, redirectUris: client.redirectUris, clientName: client.clientName };
  },

  /**
   * Mint a single-use authorization code bound to the authenticated end-user,
   * the client, redirect_uri, PKCE challenge and scope. Returns the raw code
   * (stored hashed). 60-second TTL.
   *
   * `nonce` and `authTime` are the OIDC half: both belong to the authentication
   * that just happened, and both must reach the ID Token minted at redemption,
   * so the code row is where they live in between. Neither is ever read back
   * from the client.
   */
  async createAuthCode(args: {
    applicationId: string;
    clientId: string;
    endUserId: string;
    redirectUri: string;
    codeChallenge: string;
    scope: string;
    nonce?: string | undefined;
    authTime: Date;
    /** Canonical URI of the MCP server the user approved, or null for the hosted account tools. */
    resource: string | null;
    /** The organization chosen at consent. See `canActForOrganization`. */
    organizationId?: string | null | undefined;
    /**
     * What the code is issued on the strength of: `sessionsInvalidBefore` as
     * it stood when the sign-in, consent or session behind this request was
     * checked. The code is written holding the user's row and only while the
     * row still carries that stamp (lib/session-basis.ts). Without it, a code
     * written just after a claim, on a sign-in from just before it, would be
     * exchanged for a full grant.
     */
    basis: SessionBasis;
  }): Promise<string> {
    if (args.organizationId && !canActForOrganization(args.scope, args.resource)) {
      // Callers only offer the choice for MCP grants; a binding on anything
      // else would be carried into tokens that no tool ever reads.
      throw new Error('An organization binding requires an MCP grant.');
    }
    const raw = randomBytes(32).toString('base64url');
    await prisma.$transaction(async (tx) => {
      assertBasisHolds(args.basis, await lockEndUserCredentials(tx, args.endUserId));
      await tx.oAuthAuthCode.create({
        data: {
          codeHash: sha256(raw),
          applicationId: args.applicationId,
          clientId: args.clientId,
          endUserId: args.endUserId,
          redirectUri: args.redirectUri,
          codeChallenge: args.codeChallenge,
          scope: args.scope,
          nonce: args.nonce ?? null,
          authTime: args.authTime,
          organizationId: args.organizationId ?? null,
          resource: args.resource,
          expiresAt: new Date(Date.now() + AUTH_CODE_TTL_MS),
        },
      });
    });
    return raw;
  },

  /** authorization_code grant: validate + PKCE-verify + burn the code, issue tokens. */
  async exchangeCode(args: {
    application: Application;
    code: string;
    codeVerifier: string;
    redirectUri: string;
    clientId: string;
    /** The token request's own `resource`, as sent. */
    resource?: unknown;
  }): Promise<Record<string, unknown>> {
    const row = await prisma.oAuthAuthCode.findUnique({ where: { codeHash: sha256(args.code) } });
    const invalid = (): never => {
      throw new OAuthError('invalid_grant', 'Authorization code is invalid, expired, or already used.');
    };
    if (
      !row ||
      row.applicationId !== args.application.id ||
      row.clientId !== args.clientId ||
      row.redirectUri !== args.redirectUri ||
      row.expiresAt <= new Date()
    ) {
      invalid();
    }
    assertNamesBoundResource(args.application, row!.resource, args.resource);
    assertResourceStillListed(args.application, row!.resource);
    // Read before the code is spent. A claim deletes unspent codes and moves
    // the stamp under the user's row lock, so either the spend below finds
    // nothing, or the tokens are refused when they are written because the
    // stamp is no longer this one.
    const seen = await prisma.endUser.findUnique({
      where: { id: row!.endUserId },
      select: { sessionsInvalidBefore: true },
    });
    // The backstop to the check `createAuthCode` makes when it writes the
    // code: a code whose authentication is not after the last time every
    // session was ended stands for a sign-in that no longer counts.
    const authenticatedAt = row!.authTime ?? row!.createdAt;
    if (seen?.sessionsInvalidBefore && authenticatedAt <= seen.sessionsInvalidBefore) invalid();
    // Atomic single-use claim, a replayed code loses the race.
    const claimed = await prisma.oAuthAuthCode.updateMany({
      where: { id: row!.id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    if (claimed.count !== 1) invalid();
    // PKCE S256: base64url(sha256(verifier)) must equal the stored challenge.
    if (!constantTimeEqual(base64urlSha256(args.codeVerifier), row!.codeChallenge)) {
      throw new OAuthError('invalid_grant', 'PKCE verification failed.');
    }
    return this.redeemApproval(args.application, args.clientId, {
      endUserId: row!.endUserId,
      scope: row!.scope,
      resource: row!.resource,
      organizationId: row!.organizationId,
      nonce: row!.nonce ?? undefined,
      // Codes minted before `auth_time` existed have none. The authorize form
      // authenticates the user seconds before the code is redeemed, so the
      // row's own creation time is the authentication time for those.
      authTime: row!.authTime ?? row!.createdAt,
      sessionsInvalidBefore: seen?.sessionsInvalidBefore ?? null,
    });
  },

  /**
   * Tokens for something the user approved and that has just been spent: an
   * authorization code or a device code. Who the user is, and whom they may act
   * for, is checked again here, because the approval was given earlier.
   */
  async redeemApproval(
    application: Application,
    clientId: string,
    approved: {
      endUserId: string;
      scope: string;
      resource: string | null;
      organizationId: string | null;
      nonce?: string | undefined;
      authTime: Date;
      /** The stamp the approval stands on, read before it was spent. */
      sessionsInvalidBefore: Date | null;
    },
  ): Promise<Record<string, unknown>> {
    // Erasure gate. Codes live 60 seconds, but erasure does not delete them
    // atomically with the request that redeems them, and a code minted before
    // an erasure was redeemable after it, yielding an `id_token` about a
    // person whose data we had just promised to destroy.
    const user = await requireLiveGrantSubject(application.id, approved.endUserId);
    // The binding was checked at consent, up to 60 seconds ago (ten minutes for
    // a device code). Checked again here so a removal in that window is not
    // carried into a 30-day chain.
    const { organizationId, scope, resource } = approved;
    if (organizationId && !(await grantOrganization(application.id, user.id, organizationId))) {
      throw organizationBindingLapsed();
    }
    const subject = { ...user, sessionsInvalidBefore: approved.sessionsInvalidBefore };
    return this.issueTokens(application, subject, { scope, resource }, clientId, organizationId, {
      nonce: approved.nonce,
      authTime: approved.authTime,
    });
  },

  /** refresh_token grant: rotate the refresh token, issue a fresh access token. */
  async refreshGrant(args: {
    application: Application;
    refreshToken: string;
    clientId: string;
    scope?: string | undefined;
    /** The token request's own `resource`, as sent. */
    resource?: unknown;
  }): Promise<Record<string, unknown>> {
    const outcome = await lookupRefreshToken(args.refreshToken);
    if (outcome.kind !== 'ok' || outcome.token.applicationId !== args.application.id) {
      throw new OAuthError('invalid_grant', 'Refresh token is invalid, expired, or revoked.');
    }
    // Only MCP-surface tokens bound to THIS client may refresh here, a session
    // refresh token (or another client's) is rejected.
    if (outcome.token.kind !== 'mcp' || outcome.token.clientId !== args.clientId) {
      throw new OAuthError('invalid_grant', 'Refresh token is not valid for this client.');
    }
    const resource = outcome.token.resource;
    assertNamesBoundResource(args.application, resource, args.resource);
    assertResourceStillListed(args.application, resource);
    // Erasure gate, checked BEFORE the rotation so a refused refresh leaves the
    // chain exactly as it was. Erasure hard-deletes every refresh row for the
    // user, MCP-surface ones included, so this normally cannot fire, but the
    // window worth closing is not the 60 seconds of a code, it is the 30 days
    // of a refresh chain, and a token rotated by a concurrent request could
    // still land here.
    await requireLiveGrantSubject(args.application.id, outcome.token.endUserId);
    // The organization binding, re-checked before the rotation for the same
    // reason: a refused refresh leaves the chain as it was, so a user who is
    // added back to the organization (or whose role is re-enabled) finds the
    // connection working again, the way a re-enabled role resumes everywhere.
    const organizationId = outcome.token.grantOrganizationId;
    if (
      organizationId &&
      !(await grantOrganization(args.application.id, outcome.token.endUserId, organizationId))
    ) {
      throw organizationBindingLapsed();
    }
    // The scope granted at consent, carried down the whole rotation chain. NOT
    // a constant: re-issuing `mcp:account` here would silently widen a grant
    // the end-user approved as `openid email` into MCP tool access. Null on
    // rows minted before the column existed, those could only ever have been
    // MCP grants, which is exactly what this used to hard-code.
    const scope = outcome.token.scope ?? MCP_SCOPE;
    // Minted before the rotation, and thrown away if the rotation is refused.
    // This token names no session, so all that can end it early is its `iat`
    // falling at or before a later stamp. Minted after the rotation commits,
    // a claim could stamp in between and the token would outlive it.
    const access = await issueGrantAccessToken({
      application: args.application,
      issuer: mcpIssuer(args.application.slug),
      endUserId: outcome.token.endUserId,
      clientId: args.clientId,
      scope,
      resource,
      organizationId,
    });
    let replacement;
    try {
      replacement = await rotateRefreshToken(outcome.token);
    } catch {
      throw new OAuthError('invalid_grant', 'Refresh token could not be rotated (possible reuse).');
    }
    await recordActivitySafely(outcome.token.endUserId, 'mcp');
    // Deliberately NO `id_token` here, though OIDC Core §12.2 permits one. A
    // refresh performs no authentication: the only honest `auth_time` would be
    // the original sign-in, and re-asserting it hours later reads to a relying
    // party as a fresh authentication event that never happened. Clients that
    // need a current assertion send the user back through /oauth/authorize.
    return {
      access_token: access.token,
      token_type: 'Bearer',
      expires_in: Math.max(1, Math.round((access.expiresAt.getTime() - Date.now()) / 1000)),
      refresh_token: replacement.raw,
      scope,
    };
  },

  /**
   * Shared token-response builder for the authorization_code path.
   *
   * Takes the resolved `EndUser` rather than an id: the caller has already had
   * to load it to run the erasure gate, and re-reading here once meant the row
   * the ID Token described was not necessarily the row that passed the gate.
   */
  async issueTokens(
    application: Application,
    user: EndUser,
    grant: { scope: string; resource: string | null },
    clientId: string,
    organizationId: string | null,
    oidc?: { nonce?: string | undefined; authTime: Date },
  ): Promise<Record<string, unknown>> {
    const endUserId = user.id;
    const { scope, resource } = grant;
    const access = await issueGrantAccessToken({
      application,
      issuer: mcpIssuer(application.slug),
      endUserId,
      clientId,
      scope,
      resource,
      organizationId,
    });
    // MCP-surface refresh token, bound to the OAuth client. Rejected at the
    // session /auth/refresh endpoint and only redeemable by the same client.
    // The granted scope rides along so the refresh grant can reproduce it
    // exactly instead of assuming.
    const refresh = await prisma.$transaction(async (tx) => {
      const issued = await issueRefreshToken(
        application.id,
        endUserId,
        { kind: 'mcp', clientId, scope, grantOrganizationId: organizationId },
        sessionBasis(
          user,
          () => new OAuthError('invalid_grant', 'Authorization code is invalid, expired, or already used.'),
        ),
        tx,
      );
      if (resource !== null) await bindRefreshToken(issued.record.id, resource, tx);
      return issued;
    });
    await recordActivitySafely(user, 'mcp');
    const response: Record<string, unknown> = {
      access_token: access.token,
      token_type: 'Bearer',
      expires_in: Math.max(1, Math.round((access.expiresAt.getTime() - Date.now()) / 1000)),
      refresh_token: refresh.raw,
      scope,
    };
    if (oidc && hasScope(scope, OPENID_SCOPE)) {
      const idToken = await issueIdTokenForGrant({
        issuer: mcpIssuer(application.slug),
        clientId,
        user,
        scope,
        authTime: oidc.authTime,
        nonce: oidc.nonce,
        accessToken: access.token,
      });
      response.id_token = idToken.token;
    }
    return response;
  },

  /**
   * Identity claims for a bearer access token, for `GET|POST /oauth/userinfo`.
   *
   * Returns null when the token is not a live `mcp_access` token for THIS
   * Application (wrong signature, wrong `aud`, expired, revoked generation) or
   * when its holder has since been erased. `insufficient_scope`, a valid token
   * that was never granted `openid`, is the caller's to raise, because RFC 6750
   * gives it a different status code than a bad token.
   */
  async userInfo(
    application: Application,
    token: string,
  ): Promise<
    | { ok: true; claims: Record<string, unknown> }
    | { ok: false; reason: 'invalid_token' | 'insufficient_scope' }
  > {
    const claims = await verifyForAnyResource(application, mcpIssuer(application.slug), token);
    if (!claims) return { ok: false, reason: 'invalid_token' };
    if (!hasScope(claims.scope, OPENID_SCOPE)) return { ok: false, reason: 'insufficient_scope' };
    const live = await liveAccessTokenSubject(application.id, claims);
    if (!live) return { ok: false, reason: 'invalid_token' };
    return { ok: true, claims: identityClaims(live.user, claims.scope) };
  },

  /**
   * RFC 7662 token introspection. Returns the active claims or `{ active:false }`.
   * A token the resource server would refuse (erased user, or issued before a
   * revoke-everything) is reported inactive, so a customer's own MCP server
   * agrees with ours. `aud` says which server the token is for: a resource
   * server must refuse one that does not name it. `client_id` is present for a
   * token that names its client: one for a server of the Application's own. A
   * hosted account token does not carry it.
   */
  async introspect(application: Application, token: string): Promise<Record<string, unknown>> {
    const claims = await verifyForAnyResource(application, mcpIssuer(application.slug), token);
    if (!claims) return { active: false };
    if (!(await liveAccessTokenSubject(application.id, claims))) return { active: false };
    return {
      active: true,
      sub: claims.sub,
      scope: claims.scope,
      // The organization the grant acts for, already confirmed above, so a
      // customer's own MCP server can scope its answers the way ours does.
      ...(claims.oid && { oid: claims.oid }),
      aud: claims.aud,
      exp: claims.exp,
      iat: claims.iat,
      iss: mcpIssuer(application.slug),
      token_type: 'Bearer',
      ...('client_id' in claims && { client_id: claims.client_id }),
    };
  },
};
