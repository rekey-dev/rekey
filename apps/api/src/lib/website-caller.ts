import type { FastifyRequest } from 'fastify';
import { AuthConfigSchema, websiteOriginOf } from '@rekey.dev/shared-types';

/** The header a website's own server names its site in. */
export const WEBSITE_HEADER = 'x-rekey-website';

/** What a request that names a website proved about it. */
export type WebsiteClaim =
  | { allowed: true }
  | { allowed: false; reason: 'needs_secret_key' | 'not_listed' };

/**
 * Whether this request comes from the server of a website the operator listed
 * in `authConfig.websiteOrigins`. Null when it names no website.
 *
 * Security invariant: the address alone proves nothing, since any client can
 * write a header. The secret key is the proof, because it never ships in a
 * browser or a desktop app. The list is the operator's control over which of
 * their sites may use it.
 *
 * @example
 * websiteClaim(req); // { allowed: true } for a listed site calling with its secret key
 */
export function websiteClaim(req: FastifyRequest): WebsiteClaim | null {
  const named = req.headers[WEBSITE_HEADER];
  if (typeof named !== 'string' || named.trim() === '') return null;
  if (req.authKind !== 'secret' || !req.application) return { allowed: false, reason: 'needs_secret_key' };
  const origin = websiteOriginOf(named);
  const { websiteOrigins } = AuthConfigSchema.parse(req.application.authConfig);
  if (origin === null || !websiteOrigins.includes(origin)) return { allowed: false, reason: 'not_listed' };
  return { allowed: true };
}
