import type { Application } from '@prisma/client';
import { RekeyError } from '../../lib/error.js';
import { sharedPortalUrl } from '../../lib/portal-origins.js';

/** The hosted portal page a provider sends the browser back to, under the portal's base for this Application. */
const PORTAL_RETURN_PATH = '/oauth/callback';

type PortalFacts = Pick<Application, 'slug' | 'hostedPortalEnabled' | 'portalDomain' | 'portalDomainVerifiedAt'>;

/**
 * The redirect URIs this Application's hosted portal may name in place of the
 * provider's configured one: its sign-in landing page on the shared portal
 * host, and on its verified custom domain. None while the portal is off.
 *
 * @example
 * portalReturnUrls({ slug: 'acme', hostedPortalEnabled: true, portalDomain: null, portalDomainVerifiedAt: null });
 * // ['https://portal.rekey.dev/acme/oauth/callback']
 */
export function portalReturnUrls(application: PortalFacts): string[] {
  if (!application.hostedPortalEnabled) return [];
  const shared = sharedPortalUrl(application.slug);
  const urls = shared === null ? [] : [`${shared}${PORTAL_RETURN_PATH}`];
  if (application.portalDomain && application.portalDomainVerifiedAt) {
    urls.push(`https://${application.portalDomain}${PORTAL_RETURN_PATH}`);
  }
  return urls;
}

/**
 * The redirect URI for this sign-in: the provider's configured one, or
 * another the caller names. Taken only on an exact match with the configured
 * one, one of the provider's additional ones, or the portal's landing page.
 * The portal page also needs the provider to be offered in the portal: until
 * its console lists the page, the provider would answer with its own redirect
 * error instead of a sign-in.
 *
 * @example
 * redirectUriFor(
 *   application,
 *   { name: 'google', configured: 'https://acme.com/cb', additional: ['http://127.0.0.1:47613/cb'], offeredInPortal: false },
 *   'http://127.0.0.1:47613/cb',
 * );
 * // 'http://127.0.0.1:47613/cb'
 */
export function redirectUriFor(
  application: PortalFacts,
  provider: { name: string; configured: string; additional: readonly string[]; offeredInPortal: boolean },
  requested: string | undefined,
): string {
  if (requested === undefined || requested === provider.configured) return provider.configured;
  if (provider.additional.includes(requested)) return requested;
  const portalPages = portalReturnUrls(application);
  if (portalPages.includes(requested)) {
    if (provider.offeredInPortal) return requested;
    throw new RekeyError({
      statusCode: 400,
      code: 'OAUTH_PROVIDER_NOT_IN_PORTAL',
      message: `"${provider.name}" is not offered in this Application's hosted portal.`,
      fix:
        `First add ${portalPages.join(' and ')} as an authorized redirect URI in the ${provider.name} developer console. ` +
        `Then tick "Offer in the hosted portal" on ${provider.name} under Panel → your product → Developers → ` +
        `Sign-in providers, or PUT /api/v1/tenant/applications/:id/oauth-config/${provider.name} with ` +
        "the provider's `clientId`, `clientSecret` and `redirectUri` plus `hostedPortal: true`.",
    });
  }
  throw new RekeyError({
    statusCode: 400,
    code: 'OAUTH_REDIRECT_URI_NOT_ALLOWED',
    message: `\`redirectUri\` is not one of the redirect URIs allowed for ${provider.name} on this Application.`,
    fix:
      `Register it in the ${provider.name} developer console, then add it to "Additional redirect URIs" on ${provider.name} ` +
      'under Panel → your product → Settings → Sign-in providers, or to `additionalRedirectUris` with PUT ' +
      `/api/v1/tenant/applications/:id/oauth-config/${provider.name}. It is compared exactly, including any trailing ` +
      'slash and port. Leave `redirectUri` out to use the one configured for the provider.',
  });
}
