/**
 * Keeping a proxy from rewriting the HTML of a page.
 *
 * A CDN in front of an app may edit HTML on its way to the browser.
 * Cloudflare's Email Address Obfuscation is the common case: it replaces
 * every email address in a page with a link and a decoding script. React
 * then finds markup it did not render, hydration fails on every page that
 * shows an address, and the page is rendered a second time in the browser.
 *
 * `Cache-Control: no-transform` is the standard way to say "do not alter
 * this body" (RFC 9111, section 5.2.2.6), and Cloudflare documents it as
 * switching that feature off. Next writes a page's `Cache-Control` only when
 * none is set, so the value here is the whole header: what Next sends for a
 * page rendered per request, plus the one directive. These apps render every
 * page for the visitor in front of them, so none of it may be stored anyway.
 */

export const PAGE_CACHE_CONTROL = 'private, no-cache, no-store, max-age=0, must-revalidate, no-transform';

interface HeaderReader {
  get(name: string): string | null;
}

/**
 * True for a request whose answer a browser will parse as a page: a
 * navigation. A browser says so in `Sec-Fetch-Dest`; where that is absent
 * (an old browser, a proxy that drops it) `Accept` naming HTML decides.
 * Scripts, images, fetches and React's own payload requests are not pages,
 * and keep whatever caching their route gives them.
 */
export function isPageRequest(method: string, headers: HeaderReader): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  // A React Server Components fetch asks for a payload, never a document.
  if (headers.get('rsc') !== null) return false;
  const dest = headers.get('sec-fetch-dest');
  if (dest !== null) return dest === 'document' || dest === 'iframe';
  return (headers.get('accept') ?? '').includes('text/html');
}

/**
 * Mark `res` as a page no intermediary may alter, when `req` asked for one.
 * Replaces a `Cache-Control` already on it: these apps only ever set
 * `no-store` there, which the page value includes. Returns `res`.
 */
export function protectPage<R extends { headers: { set(name: string, value: string): void } }>(
  req: { method: string; headers: HeaderReader },
  res: R,
): R {
  if (isPageRequest(req.method, req.headers)) {
    res.headers.set('Cache-Control', PAGE_CACHE_CONTROL);
  }
  return res;
}
