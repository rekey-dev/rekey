/**
 * Protect your own MCP server with Rekey as its OAuth authorization server.
 *
 * Tokens for your server are signed with the deployment's JWKS key, so they are
 * checked here without calling the API. `verify: 'introspect'` asks the API
 * about each one instead, which is how a revoked token stops at once.
 */

import type { JwkRsaPublic, OAuthIntrospectionResponse } from '@rekey.dev/shared-types';
import { RekeyError } from '@rekey.dev/shared-types/error';
import { canonicalResourceUri } from '@rekey.dev/shared-types/resource-uri';
import { Rekey, _findJwksKey } from './index.js';

const RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';
const BEARER = /^Bearer +([A-Za-z0-9\-._~+/]+=*) *$/i;
const MIN_JWKS_REFETCH_INTERVAL_MS = 10_000;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface ProtectMcpOptions {
  /** Base URL of the Rekey API, the same as `new Rekey({ apiUrl })`. */
  apiUrl: string;
  /** The Application's secret key. Needed with `verify: 'introspect'` only. */
  secretKey?: string;
  /**
   * How a token is checked. `'jwks'` (the default) verifies its signature and
   * claims here, against the keys the API publishes, and cannot see that a
   * token was revoked: it stays good until it expires, an hour after issue.
   * `'introspect'` asks the API on every request, so revocation, sign-out
   * everywhere and removal from an organization apply at once.
   */
  verify?: 'jwks' | 'introspect';
  /** The Application's slug, the last part of its MCP URL in the panel. */
  applicationSlug: string;
  /**
   * The public URL of your MCP server, exactly as clients are given it and as
   * it is listed in the panel. Only tokens issued for it are accepted.
   */
  resource: string;
  /**
   * The authorization server's public URL. Defaults to
   * `<apiUrl>/api/v1/mcp/<applicationSlug>`. Set it when `apiUrl` is an
   * internal address that MCP clients cannot reach: tokens name the public
   * address, and one that names another issuer is refused.
   */
  issuer?: string;
  /**
   * Scopes every token must carry, from the ones the panel lists for this
   * server. Defaults to none: a token issued for `resource` is enough.
   */
  requiredScopes?: string[];
  /** A name clients may show for your server. */
  resourceName?: string;
  /** Optional fetch override (test stubs, custom agents). */
  fetch?: typeof fetch;
  /** Deadline for each call to the API, in milliseconds. */
  timeoutMs?: number;
}

/** Who an accepted token acts for. */
export interface VerifiedMcpToken {
  /** The end-user's id. */
  userId: string;
  scopes: string[];
  /** The organization the connection acts for, or null for the person's own account. */
  organizationId: string | null;
  /** The token's claims in the introspection shape: as the API sent them, or as the signed token carries them. */
  claims: OAuthIntrospectionResponse;
}

export type McpTokenErrorCode = 'MCP_TOKEN_MISSING' | 'MCP_TOKEN_INVALID' | 'MCP_SCOPE_INSUFFICIENT';

/**
 * The caller's token was refused. Answer with `statusCode` and send
 * `challenge` as `WWW-Authenticate`.
 */
export class McpTokenError extends RekeyError {
  declare readonly code: McpTokenErrorCode;
  declare readonly statusCode: 401 | 403;
  readonly challenge: string;

  constructor(code: McpTokenErrorCode, message: string, challenge: string) {
    super({
      code,
      message,
      fix: 'Have the MCP client connect again, so the user signs in and approves it.',
      statusCode: code === 'MCP_SCOPE_INSUFFICIENT' ? 403 : 401,
    });
    this.name = 'McpTokenError';
    this.challenge = challenge;
  }
}

/** RFC 9728 protected-resource metadata. */
export interface McpProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  scopes_supported?: string[];
  bearer_methods_supported: ['header'];
  resource_name?: string;
}

export interface McpChallenge {
  error: 'invalid_token' | 'insufficient_scope';
}

export interface McpProtection {
  /** Check a request's bearer token, or an `Authorization` header value. Throws {@link McpTokenError}. */
  verify(input: Request | string | null | undefined): Promise<VerifiedMcpToken>;
  /** The document to serve at {@link McpProtection.metadataUrl}. */
  protectedResourceMetadata(): McpProtectedResourceMetadata;
  /** Where clients look for that document (RFC 9728 section 3.1). */
  metadataUrl: string;
  /** The `WWW-Authenticate` value for a refused request. */
  challenge(reason?: McpChallenge): string;
  /** Wrap a Web-standard handler: serves the metadata, refuses bad tokens, passes good ones on. */
  fetchHandler(
    inner: (request: Request, token: VerifiedMcpToken) => Response | Promise<Response>,
  ): (request: Request) => Promise<Response>;
}

function configError(message: string, fix: string): RekeyError {
  return new RekeyError({ code: 'CONFIG_INVALID_MCP_OPTIONS', message, fix });
}

function resourceUrl(raw: string): URL {
  const canonical = canonicalResourceUri(raw);
  const url = canonical === null ? null : new URL(canonical);
  if (!url || (url.protocol !== 'https:' && !LOOPBACK_HOSTS.has(url.hostname))) {
    throw configError(
      '`resource` must be the https URL of your MCP server, with no fragment.',
      'Pass the URL clients connect to, such as `https://mcp.example.com/mcp`. Plain http works on localhost only.',
    );
  }
  return url;
}

/** RFC 9728 section 3.1: the well-known segment goes between the host and the resource's path. */
function metadataUrlFor(resource: URL): string {
  const path = resource.pathname === '/' ? '' : resource.pathname;
  return `${resource.origin}${RESOURCE_METADATA_PATH}${path}${resource.search}`;
}

function decodeBase64Url(segment: string): Uint8Array<ArrayBuffer> {
  const binary = atob(segment.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeJsonObject(segment: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(segment)));
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const RS256 = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };

/** Web Crypto rather than `node:crypto`, so `fetchHandler` keeps working on edge runtimes. */
async function rs256SignatureHolds(signed: string, signature: string, jwk: JwkRsaPublic): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e }, RS256, false, ['verify']);
    return await crypto.subtle.verify(RS256, key, decodeBase64Url(signature), new TextEncoder().encode(signed));
  } catch {
    return false;
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function scopesOf(claims: OAuthIntrospectionResponse): string[] {
  return (claims.scope ?? '').split(' ').filter(Boolean);
}

/**
 * Accept Rekey sign-ins on an MCP server you run.
 *
 * The Application needs MCP turned on and `resource` listed under "Your own
 * MCP servers" (Panel, your product, Developers, MCP).
 * Each token is verified here against the API's published keys, which are
 * cached for five minutes. A failure to fetch them is a plain `RekeyError`,
 * never an {@link McpTokenError}: the token was not judged, so do not answer
 * 401 for it. Pass `verify: 'introspect'` with your secret key to ask the API
 * about every request instead, when revocation must apply at once.
 *
 * A token is accepted only when it was issued for `resource` (RFC 8707). One
 * for Rekey's hosted account server, for another MCP server of the same
 * Application, or from a plain OpenID Connect sign-in is refused.
 *
 * @example
 * ```ts
 * import { protectMcp } from '@rekey.dev/node/mcp';
 *
 * const mcp = protectMcp({
 *   apiUrl: process.env.REKEY_URL!,
 *   applicationSlug: 'acme',
 *   resource: 'https://mcp.example.com/mcp',
 * });
 *
 * export default {
 *   fetch: mcp.fetchHandler(async (request, { userId }) => {
 *     return Response.json({ userId, method: request.method });
 *   }),
 * };
 * ```
 */
export function protectMcp(options: ProtectMcpOptions): McpProtection {
  const resource = resourceUrl(options.resource);
  if (!options.applicationSlug) {
    throw configError('protectMcp requires `applicationSlug`.', 'Copy it from the end of the MCP URL in the panel.');
  }
  if (!URL.canParse(options.apiUrl)) {
    throw configError('`apiUrl` must be the URL of the Rekey API.', 'Pass a full URL, such as `https://rekey.example.com`.');
  }
  const apiUrl = options.apiUrl.replace(/\/+$/, '');
  const transport = {
    ...(options.fetch && { fetch: options.fetch }),
    ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
  };
  const authServerPath = `/api/v1/mcp/${encodeURIComponent(options.applicationSlug)}`;
  const issuer = options.issuer ?? `${apiUrl}${authServerPath}`;
  const audience = canonicalResourceUri(options.resource);
  const requiredScopes = options.requiredScopes ?? [];
  const metadataUrl = metadataUrlFor(resource);

  function challenge(reason?: McpChallenge): string {
    const parts = [
      ...(reason ? [`error="${reason.error}"`] : []),
      ...(reason?.error === 'insufficient_scope' ? [`scope="${requiredScopes.join(' ')}"`] : []),
      `resource_metadata="${metadataUrl}"`,
    ];
    return `Bearer ${parts.join(', ')}`;
  }

  function invalidToken(message: string): McpTokenError {
    return new McpTokenError('MCP_TOKEN_INVALID', message, challenge({ error: 'invalid_token' }));
  }

  function introspector(): (token: string) => Promise<OAuthIntrospectionResponse> {
    if (!options.secretKey) {
      throw configError(
        "`verify: 'introspect'` requires `secretKey`.",
        'Pass the Application secret key, or drop `verify` to check tokens against the published keys.',
      );
    }
    const rekey = new Rekey({ apiUrl: options.apiUrl, secretKey: options.secretKey, ...transport });
    return (token) =>
      rekey.requestRaw<OAuthIntrospectionResponse>('POST', `${authServerPath}/oauth/introspect`, { token });
  }

  async function verifiedClaims(token: string): Promise<OAuthIntrospectionResponse> {
    const [head = '', body = '', signature = '', ...rest] = token.split('.');
    const header = decodeJsonObject(head);
    const payload = decodeJsonObject(body);
    if (!header || !payload || !signature || rest.length > 0) throw invalidToken('The token is not a signed JWT.');
    // Security invariant: the algorithm is fixed here, never taken from the
    // token. Honouring `none`, or HS256 with the public key as its secret,
    // would let anyone mint one.
    if (header.alg !== 'RS256' || header.typ !== 'at+jwt' || typeof header.kid !== 'string') {
      throw invalidToken('The token is not an RS256 access token for an MCP server of your own.');
    }
    const jwk = await _findJwksKey(header.kid, {
      jwksUrl: `${apiUrl}/.well-known/jwks.json`,
      minRefetchIntervalMs: MIN_JWKS_REFETCH_INTERVAL_MS,
      ...transport,
    });
    if (!jwk || !(await rs256SignatureHolds(`${head}.${body}`, signature, jwk))) {
      throw invalidToken('The token was not signed by this Rekey deployment.');
    }
    if (payload.iss !== issuer) {
      throw invalidToken(`The token was issued by ${String(payload.iss)}, not ${issuer}. If that is your Application's public address, set \`issuer\`.`);
    }
    const [sub, scope, aud, clientId, oid] = [payload.sub, payload.scope, payload.aud, payload.client_id, payload.oid].map(text);
    return {
      active: payload.typ === 'mcp_access',
      iss: issuer,
      token_type: 'Bearer',
      ...(sub !== undefined && { sub }),
      ...(scope !== undefined && { scope }),
      ...(aud !== undefined && { aud }),
      ...(clientId !== undefined && { client_id: clientId }),
      ...(oid !== undefined && { oid }),
      ...(typeof payload.exp === 'number' && { exp: payload.exp }),
      ...(typeof payload.iat === 'number' && { iat: payload.iat }),
    };
  }

  const claimsOf = options.verify === 'introspect' ? introspector() : verifiedClaims;

  async function verify(input: Request | string | null | undefined): Promise<VerifiedMcpToken> {
    const header = typeof input === 'object' && input !== null ? input.headers.get('authorization') : input;
    if (!header) throw new McpTokenError('MCP_TOKEN_MISSING', 'The request carries no bearer token.', challenge());
    const token = BEARER.exec(header)?.[1];
    if (!token) throw invalidToken('The Authorization header is not a bearer token.');

    const claims = await claimsOf(token);
    if (claims.active !== true || !claims.sub) {
      throw invalidToken('The token is expired, revoked, or was not issued by this Application.');
    }
    if (typeof claims.exp !== 'number' || claims.exp * 1000 <= Date.now()) {
      throw invalidToken('The token has expired.');
    }
    // The API issues, signs and answers for tokens of every server of the Application.
    if (typeof claims.aud !== 'string' || canonicalResourceUri(claims.aud) !== audience) {
      throw invalidToken(`The token was issued for another server, not ${options.resource}.`);
    }
    const scopes = scopesOf(claims);
    if (!requiredScopes.every((scope) => scopes.includes(scope))) {
      throw new McpTokenError(
        'MCP_SCOPE_INSUFFICIENT',
        `The token lacks a required scope (${requiredScopes.join(' ')}).`,
        challenge({ error: 'insufficient_scope' }),
      );
    }
    return { userId: claims.sub, scopes, organizationId: claims.oid ?? null, claims };
  }

  function protectedResourceMetadata(): McpProtectedResourceMetadata {
    return {
      resource: options.resource,
      authorization_servers: [issuer],
      ...(requiredScopes.length > 0 && { scopes_supported: [...requiredScopes] }),
      bearer_methods_supported: ['header'],
      ...(options.resourceName && { resource_name: options.resourceName }),
    };
  }

  function refusal(err: unknown): Response {
    if (err instanceof McpTokenError) {
      return Response.json(
        { error: err.statusCode === 403 ? 'insufficient_scope' : 'invalid_token', error_description: err.message },
        { status: err.statusCode, headers: { 'WWW-Authenticate': err.challenge, 'Cache-Control': 'no-store' } },
      );
    }
    if (!(err instanceof RekeyError)) throw err;
    console.error('[rekey] an MCP token could not be checked:', err);
    return Response.json(
      { error: 'temporarily_unavailable', error_description: 'The token could not be checked. Try again.' },
      { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } },
    );
  }

  const metadataPath = new URL(metadataUrl).pathname;

  return {
    verify,
    protectedResourceMetadata,
    metadataUrl,
    challenge,
    fetchHandler: (inner) => async (request) => {
      if (request.method === 'GET' && new URL(request.url).pathname === metadataPath) {
        return Response.json(protectedResourceMetadata(), { headers: { 'Access-Control-Allow-Origin': '*' } });
      }
      let token: VerifiedMcpToken;
      try {
        token = await verify(request);
      } catch (err) {
        return refusal(err);
      }
      return inner(request, token);
    },
  };
}
