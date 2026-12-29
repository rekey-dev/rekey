/**
 * What the API-rendered consent pages share: the authorization page in
 * mcp.routes.ts and the device page in device-page.ts.
 */

import type { McpResource } from '@rekey.dev/shared-types';
import type { ResolvedGrant } from './oauth.service.js';

/** HTML-escape untrusted values interpolated into the consent page. */
export function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  );
}

/**
 * What each grantable scope actually gives the client, for the consent screen.
 * A consent page that doesn't say what is being consented to isn't consent,
 * and with OIDC the same form now covers "read my account through an AI tool"
 * and "let this site sign me in", which are not the same decision.
 */
const SCOPE_DESCRIPTIONS: Record<string, string> = {
  openid: 'Know which account is yours',
  profile: 'See your name and profile picture',
  email: 'See your email address',
  'mcp:account':
    'Read your account details, subscription, credits, devices and licences. It can read them but not change them.',
};

function scopeDescription(scope: string, resource: McpResource | null): string {
  return resource?.scopes?.find((s) => s.name === scope)?.description ?? SCOPE_DESCRIPTIONS[scope] ?? scope;
}

/** The list items under "If you allow it, it can". An unknown scope is shown by its name. */
export function grantedItems(grant: ResolvedGrant): string {
  const { resource } = grant;
  const granted = grant.scope.split(' ').filter(Boolean);
  return resource && granted.length === 0
    ? `<li>Use ${esc(resource.name)} as you</li>`
    : granted.map((s) => `<li>${esc(scopeDescription(s, resource))}</li>`).join('');
}

/**
 * Personal is preselected: it is what every connection acted for before
 * organizations could be chosen, and the choice that reaches the least.
 */
export function organizationFieldset(options: Array<{ id: string; name: string; role: string }>): string {
  return `<fieldset class="orgs">
        <legend>Act for</legend>
        <label class="opt"><input type="radio" name="organization" value="personal" checked> Your personal account</label>
        ${options
          .map(
            (o) =>
              `<label class="opt"><input type="radio" name="organization" value="${esc(o.id)}"> ${esc(o.name)} <span class="role">${esc(o.role)}</span></label>`,
          )
          .join('')}
      </fieldset>`;
}

export type PageBranding = { displayName?: string; logoUrl?: string; primaryColor?: string } | null | undefined;

export function pageBranding(appName: string, branding: PageBranding): { logo: string; accent: string; shown: string } {
  // `logoUrl` is operator-authored and ends up in an <img src>. Only http(s)
  // survives, a `javascript:` or `data:` URL here would be script execution on
  // the sign-in page, which is the worst place in the product for it.
  const logo = (() => {
    const raw = branding?.logoUrl;
    if (!raw) return '';
    try {
      const u = new URL(raw);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      return `<img class="logo" src="${esc(u.href)}" alt="">`;
    } catch {
      return '';
    }
  })();
  // Same reasoning for the colour: it lands inside a stylesheet, so anything
  // that is not a plain hex value is dropped rather than interpolated.
  const accent = /^#[0-9a-fA-F]{3,8}$/.test(branding?.primaryColor ?? '')
    ? branding!.primaryColor!
    : '#0d9488';
  const shown = branding?.displayName?.trim() || appName;
  return { logo, accent, shown };
}

/**
 * The sign-in page needs a Content-Security-Policy of its own.
 *
 * The deployment-wide policy is `form-action 'self'`, and browsers enforce
 * `form-action` ACROSS THE REDIRECT that follows a submission. This page is
 * served by the API and its whole purpose is to redirect to the relying
 * party's `redirect_uri` on another origin, so the browser silently refused
 * the navigation. The server issued a correct 302 and nothing happened: no
 * error page, no console message except a CSP violation, and every headless
 * test passed because curl does not enforce CSP.
 *
 * `script-src 'self'` blocked the inline script that acknowledges a click, and
 * `img-src 'self' data:` blocked the Application's own logo, which is a remote
 * https URL. One header, three symptoms.
 *
 * The redirect origin is NOT taken from user input: `redirect_uri` has already
 * been matched against the client's registered allowlist by the time this runs,
 * so widening `form-action` to it grants nothing the flow did not already
 * permit. The nonce is per-response.
 */
export function authorizePageCsp(redirectUri: string | null, nonce: string): string {
  let formAction = "'self'";
  try {
    if (redirectUri !== null) formAction = `'self' ${new URL(redirectUri).origin}`;
  } catch {
    // Unparseable never reaches here, the route rejects it earlier, but a
    // policy that is too narrow is safer than one built from a bad value.
  }
  return [
    "default-src 'self'",
    "base-uri 'self'",
    `form-action ${formAction}`,
    "frame-ancestors 'none'",
    // The Application's logo is an operator-configured remote image.
    "img-src 'self' data: https:",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "object-src 'none'",
  ].join('; ');
}

export function pageStyle(accent: string): string {
  return `<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{font-family:system-ui,-apple-system,sans-serif;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1.5rem;background:#fafaf9;color:#1c1917}
@media(prefers-color-scheme:dark){body{background:#0c0a09;color:#fafaf9}}
.card{width:100%;max-width:24rem;background:#fff;border:1px solid #e7e5e4;border-radius:.75rem;padding:1.75rem}
@media(prefers-color-scheme:dark){.card{background:#1c1917;border-color:#292524}}
h1{font-size:1.125rem;line-height:1.4;margin:0 0 .25rem}
.logo{max-height:2rem;max-width:9rem;display:block;margin:0 0 1rem}
.who{font-size:.8125rem;color:#78716c;margin:0 0 1.25rem}
.dest{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.875rem;word-break:break-all;margin:-.75rem 0 1.25rem}
.grants{margin:0 0 1.25rem;padding:.75rem .875rem;border-radius:.5rem;background:#f5f5f4;font-size:.8125rem;color:#57534e}
@media(prefers-color-scheme:dark){.grants{background:#292524;color:#a8a29e}.who{color:#a8a29e}}
.grants p{margin:0 0 .375rem;font-weight:500}
.grants ul{margin:0;padding-left:1.125rem}
.grants li{margin:.125rem 0}
label{display:block;margin:.875rem 0 .3125rem;font-size:.8125rem;font-weight:500}
input{width:100%;padding:.5rem .625rem;border:1px solid #d6d3d1;border-radius:.375rem;font-size:.9375rem;background:transparent;color:inherit}
@media(prefers-color-scheme:dark){input{border-color:#44403c}}
input:focus{outline:2px solid ${accent};outline-offset:-1px;border-color:transparent}
.row{display:flex;gap:.5rem;margin-top:1.25rem}
button{flex:1;padding:.5625rem 1rem;border-radius:.375rem;border:0;cursor:pointer;font-size:.875rem;font-weight:500}
.allow{background:${accent};color:#fff}
.allow:hover{filter:brightness(.92)}
.deny{background:transparent;border:1px solid #d6d3d1;color:inherit}
@media(prefers-color-scheme:dark){.deny{border-color:#44403c}}
.err{margin:.75rem 0 0;padding:.5rem .625rem;border-radius:.375rem;background:#fef2f2;color:#b91c1c;font-size:.8125rem}
@media(prefers-color-scheme:dark){.err{background:#450a0a;color:#fca5a5}}
.muted{font-size:.75rem;color:#78716c;margin:1rem 0 0;text-align:center}
@media(prefers-color-scheme:dark){.muted{color:#a8a29e}}
.muted a{color:inherit}
.orgs{border:0;margin:0;padding:0}
.orgs legend{font-size:.8125rem;font-weight:500;margin:0 0 .375rem;padding:0}
.opt{display:flex;align-items:center;gap:.5rem;margin:.25rem 0;padding:.5rem .625rem;border:1px solid #d6d3d1;border-radius:.375rem;font-weight:400;font-size:.875rem;cursor:pointer}
@media(prefers-color-scheme:dark){.opt{border-color:#44403c}}
.opt input{width:auto;margin:0}
.role{margin-left:auto;font-size:.75rem;color:#78716c}
</style>`;
}
