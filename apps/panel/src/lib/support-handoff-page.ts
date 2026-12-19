/**
 * The page the panel answers `/support-agent/handoff` with: it carries a
 * support portal sign-in code to the portal in a POST body, never in a URL.
 * See `app/support-agent/handoff/route.ts`.
 *
 * The page's own Content-Security-Policy allows one inline script and one
 * inline style, by a per-response nonce, and nothing else; `form-action` is
 * the portal's origin only. Browsers apply `form-action` to the redirect
 * that follows the post as well, and the portal's answer redirects within its
 * own origin, so `SUPPORT_PORTAL_URL` must be the origin the portal is served
 * from (not one that redirects elsewhere, such as http to https).
 */

import { NextResponse } from 'next/server';

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * The page that carries the code to the portal: a form that submits itself,
 * with a button for a browser that runs no script.
 *
 * @example
 * handoffPage({ action: 'https://support.example.com/acme/session/handoff', code, nonce }).headers.get('content-security-policy');
 * // "default-src 'none'; script-src 'nonce-…'; style-src 'nonce-…'; form-action https://support.example.com; …"
 */
export function handoffPage(args: { action: string; code: string; nonce: string }): NextResponse {
  const target = new URL(args.action);
  const host = escapeHtml(target.host);
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Signing in to the support portal</title>
<style nonce="${args.nonce}">
  body { font: 14px/1.5 system-ui, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; color: #18181b; background: #fafafa; }
  main { max-width: 22rem; padding: 2rem; text-align: center; }
  button { font: inherit; padding: .6rem 1rem; border-radius: .375rem; border: 1px solid #d4d4d8; background: #fff; cursor: pointer; }
  @media (prefers-color-scheme: dark) { body { color: #fafafa; background: #18181b; } button { color: #fafafa; background: #27272a; border-color: #3f3f46; } }
</style>
</head>
<body>
<main>
<p>Signing you in to the support portal.</p>
<form id="handoff" method="post" action="${escapeHtml(args.action)}">
<input type="hidden" name="code" value="${escapeHtml(args.code)}">
<button type="submit">Continue to ${host}</button>
</form>
</main>
<script nonce="${args.nonce}">document.getElementById('handoff').submit();</script>
</body>
</html>`;
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${args.nonce}'`,
    `style-src 'nonce-${args.nonce}'`,
    `form-action ${target.origin}`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
  return new NextResponse(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': csp,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

