/**
 * Resolve an Application's public portal config from its slug.
 *
 * Hits `GET /api/v1/portal/config/:slug`, unauthenticated, returns only public
 * facts (name, publishable key, billing flag, branding). 404 when the app
 * doesn't exist or hasn't enabled the hosted portal → we render notFound().
 */

import 'server-only';
import { cache } from 'react';
import { rekeyApiUrl } from './env';
import { API_TIMEOUT_MS, forwardedClientHeaders } from './client-ip';
import { readableAccent, readableDarkAccent, readableDarkSurface, readableSurface, visibleDarkFill } from './checkout-format';

export interface PortalBranding {
  /** Overrides the Application name in the portal header. */
  displayName?: string;
  /** Primary/brand color (any CSS color), drives buttons + accents. */
  primaryColor?: string;
  /** Page background color (any CSS color). Falls back to a neutral default. */
  backgroundColor?: string;
  /** Card/surface color (any CSS color). Falls back to white. */
  surfaceColor?: string;
  /** Logo image URL shown in the header. */
  logoUrl?: string;
  /** One-line tagline under the title. */
  tagline?: string;
  /** Support contact email, rendered as a mailto: link in the footer/errors. */
  supportEmail?: string;
  /** Support page URL, takes precedence over supportEmail when both are set. */
  supportUrl?: string;
  /** Terms of service page, linked in the footer. */
  termsUrl?: string;
  /** Privacy policy page, linked in the footer. */
  privacyUrl?: string;
}

export interface PortalConfig {
  slug: string;
  name: string;
  publishableKey: string;
  billingEnabled: boolean;
  billingSubject: 'user' | 'org';
  branding: PortalBranding;
  /** The application has a referral program, so customers get the referrals page. */
  referrals: boolean;
  auth: PortalAuthFacts;
}

/** Which sign-in paths the application allows, as the API enforces them. */
export interface PortalAuthFacts {
  password: boolean;
  magicLink: boolean;
  /** A browser may self sign-up (`signupMode: public`). */
  signup: boolean;
  emailVerificationRequired: boolean;
  mfaRequired: boolean;
  /** Sign-in is bound to a device, so customers can see and remove theirs. */
  devices: boolean;
  /** Customers may create organizations, so the organization page is for all of them. */
  organizations: boolean;
}

/**
 * Whitelist an operator-supplied CSS color before it's injected into an inline
 * `style` (a `--color-*` custom property). React HTML-escapes the attribute, so
 * there's no attribute breakout, but an unguarded value like `red;display:none`
 * would still inject extra declarations onto the element. Accept only hex,
 * rgb/rgba/hsl/hsla(), and bare named colors; anything else falls back to the
 * default token. CSS-wide keywords, `transparent` and `currentColor` are
 * rejected because they paint nothing or inherit, leaving invisible buttons.
 * Returns undefined for empty/invalid input.
 */
export function safeCssColor(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const s = value.trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(s)) return s;
  if (/^(rgb|rgba|hsl|hsla)\([0-9.,%\s/]+\)$/i.test(s)) return s;
  if (/^(transparent|currentcolor|inherit|initial|unset|revert|revert-layer)$/i.test(s)) return undefined;
  if (/^[a-zA-Z]+$/.test(s)) return s; // named color (e.g. rebeccapurple)
  return undefined;
}

/**
 * The `--color-*` overrides for the operator's brand colours. A colour is kept
 * only when the portal's text stays readable on it (see `readableSurface` and
 * `readableAccent`); otherwise its token is left out and the default stands.
 * The contrast check reads hex only, so `rgb()` and named colours fall back.
 *
 * @example
 * brandTokens({ primaryColor: '#0f766e', backgroundColor: '#111111' });
 * // { '--color-primary': '#0f766e', '--color-primary-hover': 'color-mix(in srgb, #0f766e 85%, black)' }
 */
export function brandTokens(branding: PortalBranding): Record<string, string> {
  const darkBackground = readableDarkSurface(safeCssColor(branding.backgroundColor) ?? null);
  if (darkBackground) return darkBrandTokens(branding, darkBackground);
  const vars: Record<string, string> = {};
  const background = readableSurface(safeCssColor(branding.backgroundColor) ?? null);
  const surface = readableSurface(safeCssColor(branding.surfaceColor) ?? null);
  const primary = safeCssColor(branding.primaryColor);
  if (primary && readableAccent(primary, [background, surface]) === primary) {
    vars['--color-primary'] = primary;
    // Darker, never lighter: the accent already passed 4.5:1 against white text.
    vars['--color-primary-hover'] = `color-mix(in srgb, ${primary} 85%, black)`;
  }
  if (background) vars['--color-bg'] = background;
  if (surface) vars['--color-surface'] = surface;
  return vars;
}

/**
 * Whether the portal may follow the visitor's dark preference. Only with no
 * operator colour or logo at all: a brand was chosen, and a logo previewed in
 * the panel, against a light page, and the contrast checks in `brandTokens`
 * read the light tokens. A dark logo on a dark page would vanish.
 */
export function followsColorScheme(branding: PortalBranding): boolean {
  return !branding.primaryColor && !branding.backgroundColor && !branding.surfaceColor && !branding.logoUrl;
}

/**
 * On a dark page the accent is kept two ways: light enough to read against
 * the dark surfaces, with the dark tokens' near-black label; or dark enough
 * for white text, which the API requires of every saved accent, and 3:1 off
 * the dark surfaces so a button or tab marker does not vanish. The second is
 * drawn as a fill with a white label, and the focus outline switches to the
 * text colour, since a dark accent outline would not show.
 */
function darkBrandTokens(branding: PortalBranding, background: string): Record<string, string> {
  const vars: Record<string, string> = { '--color-bg': background };
  const surface = readableDarkSurface(safeCssColor(branding.surfaceColor) ?? null);
  if (surface) vars['--color-surface'] = surface;
  const chosen = safeCssColor(branding.primaryColor) ?? null;
  const light = readableDarkAccent(chosen, [background, surface]);
  if (light) {
    vars['--color-primary'] = light;
    vars['--color-primary-hover'] = `color-mix(in srgb, ${light} 85%, white)`;
  } else if (chosen && visibleDarkFill(chosen, [background, surface]) === chosen) {
    vars['--color-primary'] = chosen;
    vars['--color-primary-hover'] = `color-mix(in srgb, ${chosen} 85%, black)`;
    vars['--color-primary-fg'] = '#ffffff';
    vars['--color-focus'] = 'var(--color-fg)';
  }
  return vars;
}

export function brandScheme(branding: PortalBranding): 'auto' | 'light' | 'dark' {
  if (followsColorScheme(branding)) return 'auto';
  return readableDarkSurface(safeCssColor(branding.backgroundColor) ?? null) ? 'dark' : 'light';
}

/**
 * Resolve the operator's support contact into a safe href: an http(s) URL when
 * supportUrl is set (validated), else a mailto: when supportEmail looks like an
 * email. Returns undefined when neither is usable, callers hide the link.
 */
export function supportLink(branding: PortalBranding): string | undefined {
  const url = safeHttpUrl(branding.supportUrl);
  if (url) return url;
  const email = branding.supportEmail?.trim();
  if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return `mailto:${email}`;
  return undefined;
}

/**
 * Whitelist an operator-supplied image URL before it's rendered into an `<img
 * src>`. Only absolute http(s) URLs are allowed, this rejects `javascript:`,
 * `data:`, and other schemes an operator could set to phish their own customers
 * or smuggle a tracking payload. Returns undefined for empty/invalid input so
 * the caller can skip rendering the logo entirely.
 */
export function safeHttpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const u = new URL(value.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Cached per-request so layout + page don't double-fetch.
 *
 * Forwards the visitor's address (see lib/client-ip.ts): the API limits this
 * route per (slug, client IP) with a per-IP ceiling, and without the header
 * every visitor would count as the portal itself. Bounded by a timeout so a
 * stalled API fails the page instead of holding a server worker.
 *
 * Throws {@link PortalConfigUnavailableError} for every failure but a 404.
 */
export const getPortalConfig = cache(async (slug: string): Promise<PortalConfig | null> => {
  let res: Response;
  try {
    res = await fetch(`${rekeyApiUrl()}/api/v1/portal/config/${encodeURIComponent(slug)}`, {
      cache: 'no-store',
      headers: await forwardedClientHeaders(),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch (err) {
    throw new PortalConfigUnavailableError(slug, 'no response', DEFAULT_RETRY_AFTER_SECONDS, err);
  }
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new PortalConfigUnavailableError(slug, `HTTP ${res.status}`, retryAfterFrom(res.headers.get('retry-after')));
  }
  const json = (await res.json().catch(() => null)) as { success: true; data: PortalConfig } | null;
  if (!json?.data) throw new PortalConfigUnavailableError(slug, 'unreadable body', DEFAULT_RETRY_AFTER_SECONDS);
  return json.data;
});

/**
 * The config lookup got no usable answer: a status other than 200 or 404, an
 * unreadable body, a timeout, or no connection. It says nothing about the
 * visitor's session, so whatever catches it must leave the session cookies
 * alone. `retryAfterSeconds` is the upstream `Retry-After`, or a short default.
 */
export class PortalConfigUnavailableError extends Error {
  readonly retryAfterSeconds: number;

  constructor(slug: string, detail: string, retryAfterSeconds: number, cause?: unknown) {
    super(`portal config lookup failed for "${slug}" (${detail})`, cause === undefined ? undefined : { cause });
    this.name = 'PortalConfigUnavailableError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export const DEFAULT_RETRY_AFTER_SECONDS = 5;

/** Whole seconds from a `Retry-After` header; the default for a date, junk or nothing. */
export function retryAfterFrom(header: string | null): number {
  const trimmed = header?.trim() ?? '';
  if (!/^\d+$/.test(trimmed)) return DEFAULT_RETRY_AFTER_SECONDS;
  return Math.max(1, Number(trimmed));
}
