/**
 * Which MCP server a token is for (RFC 8707 resource indicators).
 *
 * Throughout this module `null` is Rekey's hosted account tools, whose
 * audience is the Application's issuer. Anything else is the canonical URI of
 * a server the operator listed in `authConfig.mcpResources`, and is the `aud`
 * of every token granted for it.
 */

import type { Application } from '@prisma/client';
import { AuthConfigSchema, canonicalResourceUri, type McpResource } from '@rekey.dev/shared-types';
import { EMAIL_SCOPE, OIDC_SCOPES_SUPPORTED, OPENID_SCOPE, PROFILE_SCOPE, scopeSet } from './oidc.service.js';

/** The Application's own MCP servers. None while its MCP switch is off, so the switch cuts their tokens too. */
export function ownMcpResources(application: Pick<Application, 'authConfig'>): McpResource[] {
  const config = AuthConfigSchema.parse(application.authConfig);
  return config.mcpEnabled ? (config.mcpResources ?? []) : [];
}

export function findOwnMcpResource(application: Pick<Application, 'authConfig'>, uri: string): McpResource | undefined {
  return ownMcpResources(application).find((r) => r.uri === uri);
}

/** The canonical form of a `resource` parameter, or null for anything but one valid URI (a repeated one arrives as an array). */
function resourceParameter(value: unknown): string | null {
  return typeof value === 'string' ? canonicalResourceUri(value) : null;
}

/**
 * The server an authorization request names, or undefined when it names one
 * this Application does not list. Never falls back to the hosted tools: the
 * client would hold a token for a server it did not ask for.
 */
export function requestedMcpResource(
  application: Pick<Application, 'authConfig'>,
  hostedUri: string,
  value: unknown,
): McpResource | null | undefined {
  if (value === undefined) return null;
  const uri = resourceParameter(value);
  if (uri === null) return undefined;
  if (uri === canonicalResourceUri(hostedUri)) return null;
  return findOwnMcpResource(application, uri);
}

/** Whether a token request's `resource`, when sent at all, names the server the grant is bound to. */
export function namesBoundResource(boundUri: string | null, hostedUri: string, value: unknown): boolean {
  return value === undefined || resourceParameter(value) === (boundUri ?? canonicalResourceUri(hostedUri));
}

/**
 * The scopes a grant for `resource` carries, or null when none of the ones
 * asked for can be granted. Only the resource's own scopes and the identity
 * scopes the Application already offers: `mcp:account` reads the hosted tools
 * and is never grantable here. A request naming no scope gets every scope the
 * resource declares, which may be none.
 */
export function grantResourceScopes(
  resource: McpResource,
  supportedScopes: readonly string[],
  requested: string | undefined,
): string | null {
  const declared = (resource.scopes ?? []).map((s) => s.name);
  const asked = scopeSet(requested);
  if (asked.size === 0) return declared.join(' ');
  const identity = OIDC_SCOPES_SUPPORTED.filter((s) => supportedScopes.includes(s) && asked.has(s)).filter(
    (s) => asked.has(OPENID_SCOPE) || (s !== PROFILE_SCOPE && s !== EMAIL_SCOPE),
  );
  const granted = [...identity, ...declared.filter((s) => asked.has(s))];
  return granted.length > 0 ? granted.join(' ') : null;
}
