/** The website and redirect addresses an operator lists on an Application. */

import { z } from 'zod';

// This package builds with neither DOM nor Node types; every runtime it serves has a global URL.
declare const URL: new (value: string) => {
  href: string;
  origin: string;
  protocol: string;
  hostname: string;
  hash: string;
  username: string;
  password: string;
};

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '[::1]', 'localhost']);

/**
 * Whether `value` is an `http` URL on this computer (`127.0.0.1`, `[::1]` or
 * `localhost`), the address a desktop app listens on to receive a sign-in.
 *
 * @example
 * isLoopbackHttpUrl('http://127.0.0.1:47613/oauth/callback'); // true
 */
export function isLoopbackHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/**
 * The origin of a website address, or null when it is not one Rekey accepts:
 * `https`, or `http` on this computer, with no path, query, or credentials.
 *
 * @example
 * websiteOriginOf('https://Example.com/'); // 'https://example.com'
 * websiteOriginOf('https://example.com/app'); // null
 */
export function websiteOriginOf(value: string): string | null {
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && !isLoopbackHttpUrl(url.href)) return null;
  return url.href === `${url.origin}/` ? url.origin : null;
}

export const WEBSITE_ORIGINS_MAX = 20;

/** One entry of `authConfig.websiteOrigins`, stored as a bare origin. */
export const WebsiteOriginSchema = z
  .string()
  .max(300)
  .transform((value, ctx) => {
    const origin = websiteOriginOf(value);
    if (origin !== null) return origin;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        'Use a website address with no path, such as https://example.com. Only https is accepted, except http on localhost.',
    });
    return z.NEVER;
  });

export const OAUTH_ADDITIONAL_REDIRECT_URIS_MAX = 20;

/**
 * One extra redirect URI of a sign-in provider: `https`, or `http` on this
 * computer for a desktop app. Kept exactly as written, since providers compare
 * redirect URIs byte for byte.
 */
export const OAuthRedirectUriSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (value) => {
      try {
        const url = new URL(value);
        const plain = url.hash === '' && !value.includes('#') && url.username === '' && url.password === '';
        return plain && value.trim() === value && (url.protocol === 'https:' || isLoopbackHttpUrl(value));
      } catch {
        return false;
      }
    },
    {
      message:
        'A redirect URI must use https, or http on 127.0.0.1, [::1] or localhost for a desktop app, and carry no fragment.',
    },
  );
