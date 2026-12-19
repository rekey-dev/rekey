/**
 * Links from the support portal to the operator panel.
 *
 * This app has no pages for two-factor sign-in, passkeys, passwords or
 * sessions, and no sign-in with a provider. Those live in the operator panel,
 * which opens them to a support agent and nothing else of itself. `PANEL_URL`
 * is the panel's public address; with it set, this app links straight to the
 * page. It is optional: without it the copy says where to go in words, and
 * never shows an address that might not open.
 */

/**
 * The panel's public base address, or null when `PANEL_URL` is unset or is
 * not an address a browser can open. An in-cluster host such as
 * `http://panel:3031` is refused: it would be a dead link for the agent and
 * would show the deployment's internal names.
 *
 * @example
 * panelBase('https://panel.example.com/'); // 'https://panel.example.com'
 * panelBase('http://panel:3031');           // null
 */
export function panelBase(raw: string | undefined = process.env.PANEL_URL): string | null {
  const value = raw?.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const host = url.hostname;
  const isLocalDev = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  if (!isLocalDev && !host.includes('.')) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * The panel's "Account, Security" page, reached through its sign-in page so
 * an agent who is signed out there signs in first and lands on it.
 *
 * @example
 * panelSecurityUrl('https://panel.example.com/'); // 'https://panel.example.com/login?next=%2Faccount%2Fsecurity'
 * panelSecurityUrl(undefined);                     // null
 */
export function panelSecurityUrl(raw: string | undefined = process.env.PANEL_URL): string | null {
  const base = panelBase(raw);
  return base === null ? null : `${base}/login?next=${encodeURIComponent('/account/security')}`;
}

/** The panel's "Forgot password?" page, or null without a usable `PANEL_URL`. */
export function panelForgotPasswordUrl(raw: string | undefined = process.env.PANEL_URL): string | null {
  const base = panelBase(raw);
  return base === null ? null : `${base}/forgot-password`;
}

/**
 * The panel page that signs its session in to the portal at `slug` (see
 * `session/start`). `binding` is the hash of the value this portal keeps in
 * its own cookie for the round trip.
 *
 * @example
 * panelHandoffUrl('acme', 'b1nd', 'https://panel.example.com'); // 'https://panel.example.com/support-agent/handoff?slug=acme&binding=b1nd'
 */
export function panelHandoffUrl(slug: string, binding: string, raw: string | undefined = process.env.PANEL_URL): string | null {
  const base = panelBase(raw);
  if (base === null) return null;
  const q = new URLSearchParams({ slug, binding });
  return `${base}/support-agent/handoff?${q.toString()}`;
}
