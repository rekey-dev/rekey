# `@rekey.dev/astro`

[Rekey](https://rekey.dev) session handling for **Astro** (4, 5, 6 and 7): middleware that puts the session on `Astro.locals`, cookie helpers, and sign-in/sign-out — built on [`@rekey.dev/node`](https://www.npmjs.com/package/@rekey.dev/node).

```bash
npm i @rekey.dev/astro
# or: pnpm add @rekey.dev/astro / yarn add @rekey.dev/astro
```

Requires an SSR adapter and `output: 'server'`. Sessions are httpOnly cookies read on the server; there is nothing to prerender.

## One route file

The quick path: one file answers provider sign-in, emailed links, token refresh,
sign-out and "who is signed in". Set the variables from [Setup](#setup) and add
the [middleware](#middleware), then:

```ts
// src/pages/api/auth/[...rekey].ts
import { createRekeyAuthHandler } from '@rekey.dev/astro';

export const prerender = false;
export const { GET, POST } = createRekeyAuthHandler({
  afterSignIn: '/dashboard',
  errorPath: '/sign-in',
  mfaPath: '/sign-in/code',
});
```

```astro
---
// src/pages/sign-in.astro
---
<a href="/api/auth/oauth/google?returnTo=/dashboard">Continue with Google</a>
<a href="/api/auth/oauth/github?returnTo=/dashboard">Continue with GitHub</a>

<form action="/api/auth/sign-out" method="post"><button>Sign out</button></form>
```

A React island that calls Rekey from the browser gets its token from the same file:

```tsx
// src/components/Account.tsx
import { RekeyProvider, UserButton } from '@rekey.dev/react';

export function Account({ apiUrl, publishableKey }: { apiUrl: string; publishableKey: string }) {
  return (
    <RekeyProvider apiUrl={apiUrl} publishableKey={publishableKey} refreshUrl="/api/auth/refresh">
      <UserButton />
    </RekeyProvider>
  );
}
```

| Route | What it does |
| --- | --- |
| `GET /api/auth/oauth/:provider` | Starts a provider sign-in, with `state` and PKCE. Takes `?returnTo=/path`. |
| `GET /api/auth/callback/:provider` | Checks `state`, exchanges the code, sets the session cookies and redirects. |
| `GET /api/auth/magic-link?token=…` | Signs in from an emailed link. Takes `&returnTo=/path`. |
| `GET /api/auth/verify-email?token=…` | Confirms an address, then goes to `afterVerify` with `?verified=true`, or `?verified=false&error=CODE`. |
| `POST /api/auth/refresh` | Rotates the session and answers `{ accessToken, expiresAt }`. Only for pages of your own site. |
| `GET /api/auth/session` | `{ user }`, `null` when signed out. Never a token. |
| `POST /api/auth/sign-out` | Revokes the session and clears the cookies. A form is redirected to `afterSignOut`; a `fetch` gets JSON. |

A sign-in goes to `returnTo` when it is a path on your own site, otherwise to
`afterSignIn`. A failed one goes to `errorPath?error=CODE`, where `CODE` is one
of Rekey's [error codes](../../docs/errors.md), or `OAUTH_STATE_MISMATCH`,
`OAUTH_CANCELED`, `MFA_REQUIRED` or `MAGIC_LINK_TOKEN_MISSING` from the route.
Mounted somewhere else? Set `basePath`.

**Set the provider's redirect URI** to
`https://example.com/api/auth/callback/google`, in the provider's console and in
Rekey (Panel, your product, Sign-in providers). If a provider lists several, set
`baseUrl: 'https://example.com'` so the sign-in names this one. Every sign-in
uses PKCE, so a custom OpenID Connect issuer that does not advertise `S256`
answers `OAUTH_PKCE_UNSUPPORTED`; start those with `rekey.auth.startOAuth`.

**Emailed links** point at the route when you ask for them. The address must be
one of your app's own ([auth.md](../../docs/auth.md)):

```ts
import { rekey as rekeyClient } from '@rekey.dev/astro';

const rekey = rekeyClient();

export async function emailSignInLink(email: string): Promise<void> {
  await rekey.auth.requestMagicLink({
    email,
    signInUrl: 'https://example.com/api/auth/magic-link?token={token}',
  });
}
```

A link works once and is spent when it is opened. The route ignores prefetches
and `HEAD` requests, but a mail scanner that opens links with a plain `GET` can
use one up before the person does. If your users sit behind one, point
`signInUrl` at a page of yours whose button does the sign-in.

**Two-factor.** When the user has MFA, the browser goes to `mfaPath` and the
challenge waits five minutes in the httpOnly cookie `MFA_CHALLENGE_COOKIE`. Your
page's form posts the code to a route of yours. Leave `mfaPath` out and such a
sign-in fails with `MFA_REQUIRED`.

<!-- snippet: no-check imports the `astro` package, which the package running the check does not install -->
```ts
// src/pages/api/sign-in-code.ts
import type { APIRoute } from 'astro';
import { MFA_CHALLENGE_COOKIE, setSession, visitorClient } from '@rekey.dev/astro';

export const POST: APIRoute = async (context) => {
  const mfaChallengeToken = context.cookies.get(MFA_CHALLENGE_COOKIE)?.value;
  if (!mfaChallengeToken) return context.redirect('/sign-in', 303);
  const code = String((await context.request.formData()).get('code'));
  const session = await visitorClient(context).auth.mfaVerify({ mfaChallengeToken, code });
  setSession(context.cookies, context.request, session);
  context.cookies.delete(MFA_CHALLENGE_COOKIE, { path: '/' });
  return context.redirect('/dashboard', 303);
};
```

Password sign-in is a page of yours, see [Signing in](#signing-in).

## Why this exists

Astro gives you `cookies` and `locals` and leaves the rest to you, so every Astro app that talks to Rekey ends up writing the same ninety lines. Two of those lines are easy to get wrong, and both fail in the silent direction — no error, no red build, just a bad afternoon that costs more than it should. Those two lines are the reason this package is not "a thin wrapper you could write yourself":

**Only a verdict about the token clears it.** The obvious refresh handler catches everything and signs the user out. That turns a thirty-second API blip into a mass logout, because the refresh cookie, the one credential that could have recovered every session, has been deleted from every browser. Users do not come back from that on their own; they get a login screen and no explanation. The refresh clears cookies on a verdict about the token itself (any `REFRESH_TOKEN_*` code, matched by prefix, because a list is right the day it is written and silently wrong the day the API adds a code), and on a failure that may have come after the API rotated the token: a 5xx, a timeout, or a connection lost mid-request. The API rotates first and does the fallible work after, so keeping the cookie there would replay a spent token, which Rekey reads as theft and answers by revoking every session the user has. A 429, any other non-verdict 4xx, and a connection that was never made (DNS failure, connection refused) all come before the rotation: those keep the cookie, so the next request tries again. Every failure that is not a verdict throws. One `REFRESH_TOKEN_*` code is not a verdict, and it is matched exactly, before the prefix rule: `REFRESH_TOKEN_RACED`, which Rekey answers when another request (a second tab) rotated the same token moments earlier, revoking nothing. The browser already holds, or is about to hold, that request's new pair, so the cookies are kept: the middleware sends a GET or HEAD back to its own URL to pick it up, and anything else renders signed out for that one request. The same token racing a second time means the new pair never reached this browser, and it is cleared like a verdict, since keeping a spent token only turns into `REFRESH_TOKEN_REUSED` later. These are the same rules as `@rekey.dev/nextjs`.

**`Secure` is a per-request decision.** `import.meta.env.PROD` is a build-time answer to a request-time question, and the two ways of guessing wrong are not equally bad: mark a cookie `Secure` on plain HTTP and the browser refuses it — loud, one variable to fix. Omit it on HTTPS and a session credential travels in cleartext — silent, and you find out from someone else. This package reads `x-forwarded-proto` and `Host` per request, treats localhost as the secure context browsers already consider it, and leans `Secure` when it cannot tell.

It deliberately does *not* read `x-forwarded-host`: a client can send that header, so letting it decide would let anyone ask for a session cookie without `Secure`.

## Setup

```bash
REKEY_URL=https://api.rekey.dev   # Rekey Cloud; self-hosted, use your own origin
REKEY_SECRET=rp_live_…            # Application secret key (Panel → your product → Developers → API keys)
```

**`https://api.rekey.dev` is Rekey Cloud's API** — one origin for every Cloud
workspace, scoped by your API key rather than by the URL. Self-hosting, point
`REKEY_URL` at your own deployment's public origin (`http://localhost:3030`
locally). Both variables are required and neither has a default; see
[docs/api-url.md](../../docs/api-url.md).

> **Breaking, from `2.0.0-rc.9`.** Up to and including `2.0.0-rc.8`, `REKEY_URL`
> fell back to `https://api.rekey.dev` when unset. It no longer does — it throws.
>
> If you self-host and were relying on that fallback, every request this SDK made
> went to Rekey Cloud carrying credentials: your `REKEY_SECRET` in an
> `Authorization` header on all of them, plus the **end-user's refresh token**
> (`auth.refresh`, `auth.signOut`) and **access token** (`getCurrentUser`) on the
> session calls. Set `REKEY_URL`, rotate the secret key, and treat any end-user
> session that was live during that period as disclosed.
>
> Note that `^2.0.0-rc.8` matches `2.0.0-rc.9`, so a lockfile refresh alone will
> pick this up. That is deliberate: it fails immediately, loudly, and with the
> value it needs named in the message.

> The built server reads `process.env`, not `.env`. Vite loads `.env` for `astro dev`; in production, pass the variables through your process manager or platform. This is the single most common "works locally, 500s on deploy".

Astro secrets belong in [`astro:env`](https://docs.astro.build/en/guides/environment-variables/), never `import.meta.env` — Vite inlines the latter into `dist/`, which ships your secret key to anyone who reads the bundle.

## Middleware

```ts
// src/middleware.ts
import { rekeyMiddleware } from '@rekey.dev/astro';

export const onRequest = rekeyMiddleware();
```

```ts
// src/env.d.ts
declare namespace App {
  interface Locals {
    session: import('@rekey.dev/astro').Session | null;
  }
}
```

The middleware resolves the session, refreshes it when the access token has expired (the only place that happens by default, see [below](#where-a-session-is-refreshed)), and sets `Astro.locals.session`. It does **not** gate routes: whether a route needs a session is a property of that route, so the check lives in the page.

```astro
---
// src/pages/dashboard.astro
if (!Astro.locals.session) return Astro.redirect('/sign-in?next=/dashboard');
const { user } = Astro.locals.session;
---
<p>Signed in as {user.email}</p>
```

If the session read fails outright, the middleware logs and continues signed out rather than throwing. It runs on every route, so an uncaught error there would take down your public pages, your sign-in page, and the sign-out endpoint that could have cleared a poisoned cookie — leaving a visitor with no way back in.

The one exception is a `RekeyAstroConfigError` — a missing or malformed `REKEY_SECRET` — which is rethrown. A deploy with no credentials would otherwise render perfectly while signing out every user and bouncing every protected page to sign-in, with a log line per request as the only clue. A misconfigured deploy should fail like a misconfigured deploy.

### Where a session is refreshed

Only in the middleware, before the page renders. Anywhere else, `getSession` never refreshes unless you ask it to.

Every refresh rotates the token: the one presented is dead the moment the new pair is issued, and presenting it again reads as a stolen credential, which revokes every session the user has on every device. A refresh is only safe where the new cookies are certain to reach the browser. Once Astro has started streaming a page, they are not: in production `cookies.set()` logs a warning and the value goes nowhere, and under `astro dev` it throws after the token is already spent. Either way the browser keeps the spent token and its next request signs the user out everywhere. Astro gives no reliable way to ask whether that point has passed, so the package does not guess.

- **In a request the middleware handled**, `getSession` returns what the middleware resolved (the same value as `Astro.locals.session`) without calling the API again. Reading `Astro.locals.session` is simpler still.
- **Without the middleware**, `getSession` reads the access token only. When it has expired, it returns `null` and leaves the refresh token alone, and logs one warning per process saying why.
- **In an API endpoint** (or the top-level frontmatter of a page, never a layout or an imported component) without the middleware, pass `{ refresh: true }` to refresh there:

<!-- snippet: no-check imports the `astro` package, which the package running the check does not install -->
```ts
// src/pages/api/me.ts
import type { APIRoute } from 'astro';
import { getSession } from '@rekey.dev/astro';

export const GET: APIRoute = async ({ cookies, request }) => {
  const session = await getSession(cookies, request, {}, { refresh: true });
  return session ? Response.json(session.user) : new Response(null, { status: 401 });
};
```

> **Behaviour change in `2.2.0-rc.3`.** `getSession` used to refresh wherever it was called, guarded by a probe that assumed Astro throws once the response has started. Real Astro does not throw there in production, so called from an imported component it could spend the refresh token without storing the replacement. It no longer refreshes outside the middleware unless you pass `{ refresh: true }`. With `rekeyMiddleware` installed nothing changes. Without it, add the middleware, or pass `{ refresh: true }` where the response has not started; otherwise a visitor whose access token has expired reads as signed out.

## Signing in

```astro
---
// src/pages/sign-in.astro
import { visitorClient, setSession, safePath, cookieSecureFor } from '@rekey.dev/astro';
import { RekeyError } from '@rekey.dev/node';

const next = safePath(Astro.url.searchParams.get('next'), '/dashboard');
let error: string | null = null;

if (Astro.request.method === 'POST') {
  const form = await Astro.request.formData();
  let result;
  try {
    // visitorClient forwards the visitor's address and User-Agent, so rate
    // limits and the session list describe the visitor, not this server.
    result = await visitorClient(Astro).auth.signIn({
      email: String(form.get('email')),
      password: String(form.get('password')),
    });
  } catch (err) {
    // Only the one code means "wrong password". Catching everything here turns
    // a rate limit, a timeout, or a disabled sign-in method into an accusation
    // that the user typed their own password wrong.
    if (err instanceof RekeyError && err.code === 'INVALID_CREDENTIALS') {
      error = 'Email or password is incorrect.';
    } else {
      throw err;
    }
  }

  // signIn returns a union. The MFA arm carries a challenge token, not a
  // session — check it before you reach for the tokens. The challenge is a
  // credential, so it goes in a cookie rather than the URL: query strings end
  // up in access logs and Referer headers.
  if (result?.mfaRequired) {
    Astro.cookies.set('rekey_mfa', result.mfaChallengeToken, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 300,
      secure: cookieSecureFor(Astro.request),
    });
    return Astro.redirect('/mfa');
  }

  if (result) {
    setSession(Astro.cookies, Astro.request, result);
    return Astro.redirect(safePath(form.get('next') as string | null, '/dashboard'));
  }
}
---

<form method="POST">
  <input type="hidden" name="next" value={next} />
  <label>Email <input type="email" name="email" required /></label>
  <label>Password <input type="password" name="password" required /></label>
  {error && <p role="alert">{error}</p>}
  <button type="submit">Sign in</button>
</form>
```

`SignInOutcomeDto` is discriminated on `mfaRequired`, but the shared DTOs are inferred from Zod schemas typed as `any`, so skipping that branch **type-checks cleanly** and then writes `undefined` into your session cookies. `setSession` throws rather than let that through, but the branch is yours to write. The second factor goes to `auth.mfaVerify({ mfaChallengeToken, code })`, which returns a real session.

Pass `form.get('next')` to `safePath` directly rather than through `String(...)`. `String(null)` is the string `"null"`, which is truthy and resolves to the path `/null` — so the fallback never fires and a sign-in without a `next` field lands on a 404. `safePath` special-cases that string anyway, because it is the idiom everyone reaches for, but not every helper you write will.

### Running behind a TLS proxy

Astro's `security.checkOrigin` (on by default since 4.9) rejects `POST`/`PUT`/`PATCH`/`DELETE` form submissions whose `Origin` header does not match **the URL of the request itself**. Behind a proxy that terminates TLS, Astro builds that URL from the connection it actually received — `http://10.0.0.4:4321` — while the browser sends `Origin: https://app.example`. They never match, so every form on the site 403s in production and works perfectly on localhost.

The fix is to let Astro see the public host, which needs `security.allowedDomains` (Astro 5.14.2+):

```js
// astro.config.mjs
export default defineConfig({
  output: 'server',
  security: {
    allowedDomains: [{ hostname: 'app.example', protocol: 'https' }],
  },
});
```

That is an allowlist of `X-Forwarded-Host` values, not blanket trust: a host the operator did not list is ignored and the connection's own host is used. Which is why it does not contradict this package refusing to read the same header for its cookie decision — the package has no allowlist to check against, so for it the header is only ever a claim from the client.

On Astro versions without `allowedDomains`, either configure the proxy to preserve the original host, or set `security: { checkOrigin: false }` and enforce CSRF yourself. Turning the check off without replacing it leaves your forms open to cross-site submission.

## Signing out

<!-- snippet: no-check imports the `astro` package, which the package running the check does not install -->
```ts
// src/pages/sign-out.ts
import type { APIRoute } from 'astro';
import { signOut } from '@rekey.dev/astro';

export const POST: APIRoute = async ({ cookies, redirect }) => {
  const result = await signOut(cookies);
  // Cookies are cleared either way. `revoked: false` means the API could not
  // be reached, so the refresh token is still live server-side — worth a log
  // line, because the user has been told they signed out.
  if (!result.revoked) console.error('[rekey] sign-out not revoked:', result.error);
  return redirect('/');
};
```

`signOut` revokes the refresh token server-side, then clears the cookies. Clearing alone signs the *browser* out; a thirty-day token that is still valid after someone clicks "Sign out" is a credential anyone holding a copy can keep using. It returns `{ revoked }` rather than swallowing failures, because "the token was already dead" and "the API did not answer" are different facts and only one of them means the user is actually signed out. Make it a POST — a GET sign-out can be fired by any `<img>` tag on any site.

## Checkout by the buyer's country

A checkout is created from your server, so Rekey cannot see where the buyer is, and per-country provider routing (Razorpay for India, say) has nothing to go on. `visitorClient(context)` fixes that: the client it returns sends the country your platform reports for the visitor (Cloudflare's `cf-ipcountry`, else Vercel's `x-vercel-ip-country`) with every call. Make the checkout through it:

<!-- snippet: no-check imports the `astro` package, which the package running the check does not install; the next sample checks the same calls -->
```ts
// src/pages/api/checkout.ts
import type { APIRoute } from 'astro';
import { getSession, visitorClient } from '@rekey.dev/astro';

export const POST: APIRoute = async (context) => {
  const session = await getSession(context.cookies, context.request);
  if (!session) return context.redirect('/sign-in');

  const form = await context.request.formData();
  const { url } = await visitorClient(context).billing.createCheckout(session.accessToken, {
    planSlug: String(form.get('planSlug')),
    successUrl: new URL('/billing?status=ok', context.url).href,
    cancelUrl: new URL('/billing?status=cancel', context.url).href,
  });
  return context.redirect(url);
};
```

The result's `price` is always the price charged. When no provider can charge the price selected for the buyer, the checkout charges the plan's default price and `priceFallback` says so. Tell the buyer before you redirect them. A pricing page reads its plans through the same client, so each plan's `price` is the one this visitor's checkout would charge: render `price.formatted`.

```ts
import { priceFallbackMessage } from '@rekey.dev/node';
import { visitorClient } from '@rekey.dev/astro';

// `context` is Astro's request context (`Astro` in a page, `context` in an endpoint).
export async function plansFor(context: { request: Request }, accessToken?: string) {
  const { items } = await visitorClient(context).billing.getPlans(undefined, accessToken ? { accessToken } : {});
  return items.map((plan) => ({
    slug: plan.slug,
    name: plan.name,
    price: plan.price?.formatted ?? (plan.isFree ? 'Free' : 'Usage based'),
    // The price for their country cannot be charged, and the default one is shown: say so.
    isFallback: plan.price?.reason === 'fallback',
  }));
}

export async function startCheckout(context: { request: Request }, accessToken: string, planSlug: string, origin: string) {
  const checkout = await visitorClient(context).billing.createCheckout(accessToken, {
    planSlug,
    successUrl: `${origin}/billing?status=ok`,
    cancelUrl: `${origin}/billing?status=cancel`,
  });
  return {
    url: checkout.url,
    // 'Prices in INR are not available yet. You will pay $19.00.'
    notice: checkout.priceFallback ? priceFallbackMessage(checkout.priceFallback) : null,
  };
}
```

This needs `rekeyMiddleware` installed (see [Middleware](#middleware)), which is what resolves the session `getSession` returns here. `rekey()`, the plain client, does not send the country. If you build your own `@rekey.dev/node` client, set the hint yourself:

```ts
import { Rekey } from '@rekey.dev/node';
import { visitorCountryHintFrom } from '@rekey.dev/astro';

const rekey = new Rekey({ apiUrl: process.env.REKEY_URL!, secretKey: process.env.REKEY_SECRET! });

// Inside an endpoint or page, where `context` is Astro's request context:
export function scopedTo(context: { request: Request }) {
  return rekey.with({ visitorCountryHint: visitorCountryHintFrom(context.request.headers) });
}
```

It is a hint: a visitor who reaches your origin directly can write that header. It routes the buyer to a provider. It selects a plan's local price only when the Application's **Local prices** setting is **Any country** (`billingConfig.localPrices: 'any'`). Under the default, the buyer is charged the default price unless you pass `country` to `createCheckout` yourself, from something the buyer cannot write, such as a billing address.

## API

| Export | Purpose |
| --- | --- |
| `createRekeyAuthHandler(options?)` | `{ GET, POST }` for `src/pages/api/auth/[...rekey].ts`. Also takes everything `config` does. See [One route file](#one-route-file). |
| `MFA_CHALLENGE_COOKIE` | The httpOnly cookie that handler keeps an MFA challenge in. |
| `rekeyMiddleware(config?)` | Astro middleware; sets `locals.session`. |
| `getSession(cookies, request, config?, { refresh? })` | Resolve the session. Returns the middleware's result when it ran; otherwise refreshes only with `refresh: true` (endpoints and top-level page frontmatter). `null` when signed out; throws when the API failed, and throws `REFRESH_TOKEN_RACED` with the cookies kept when another request won the rotation (retry). |
| `setSession(cookies, request, tokens, config?)` | Write both cookies with the right flags. |
| `clearSession(cookies)` | Delete both cookies. |
| `signOut(cookies, config?)` | Revoke the refresh token, then clear. Returns `{ revoked }`. |
| `safePath(next, fallback)` | Reduce a caller-supplied `next` to a path on this site. |
| `rekey(config?)` | The `@rekey.dev/node` client, built on first use. |
| `visitorClient(context, config?)` | That client, carrying the visitor's address, User-Agent and country hint. Use it for sign-in, sign-up, MFA and checkout. |
| `visitorCountryHintFrom(headers)` | The visitor's country from the platform's geo header, or `undefined`. |
| `cookieSecureFor(request, override?)` | The per-request `Secure` decision, for cookies of your own. |
| `ACCESS_COOKIE` / `REFRESH_COOKIE` | Cookie names, shared with `@rekey.dev/nextjs`. |
| `RekeyAstroConfigError` | Thrown for a misconfigured deploy; the middleware lets it through. |

`config` accepts `secretKey`, `apiUrl`, `website`, `cookieSecure` and `device`, defaulting the first four to `REKEY_SECRET`, `REKEY_URL`, `REKEY_WEBSITE_URL` and `REKEY_COOKIE_SECURE`. You only need `cookieSecure` when serving plain HTTP on a hostname that is not localhost.

## Device binding

A website next to a desktop app needs no device: set `REKEY_WEBSITE_URL` (or `website` in the config) to this site's address, list the same address in the panel under Settings, Sign-in methods, Devices, and skip the rest of this section. See [devices.md](https://github.com/rekey-dev/rekey/blob/main/docs/devices.md#a-website-next-to-a-desktop-app).

If your Application sets `authConfig.deviceBinding: 'required'`, every primary sign-in must name its machine or the API answers `400 DEVICE_FINGERPRINT_REQUIRED` and issues no token. The sign-in call is `@rekey.dev/node`'s, so pass it there:

<!-- snippet: no-check a fragment: no imports, and values from the surrounding code -->
```ts
await rekey().auth.signIn({ email, password, device: { fingerprint, label: 'Work laptop' } });
```

Then keep sending it on refresh, which is this package's job. A chain bound at sign-in is re-checked on every rotation, and a bound chain refreshed from a different fingerprint is `REFRESH_TOKEN_DEVICE_MISMATCH`: Rekey treats that as a stolen token and revokes every session the user has. Put the device in the config `getSession` and the middleware already take:

<!-- snippet: no-check a fragment: no imports, and values from the surrounding code -->
```ts
export const onRequest = rekeyMiddleware({ device: { fingerprint } });
```

Leave it unset and nothing changes: no key is sent, and an unbound chain stays unbound. A browser cannot produce a fingerprint worth having, so this is for a site fronting a desktop or mobile client that computes one. Full model: [docs/devices.md](https://github.com/rekey-dev/rekey/blob/main/docs/devices.md).

## Reading a failed sign-in

The sign-in example above catches `INVALID_CREDENTIALS` and rethrows everything else, which is the right shape. Two of the codes it rethrows deserve their own branch rather than a 500, and neither is a wrong password:

| Code | What actually happened | What to render |
| --- | --- | --- |
| `DEVICE_LIMIT_REACHED` (403) | The credentials were right; the account is at its `max_devices` entitlement. `err.details` carries `{ limit, devices: [{ id, label, firstSeenAt, lastSeenAt }] }`. | The device list, so the user can pick one to release. No token was issued, so the release runs through your own backend (`rekey().devices.release(...)`) or an operator. |
| `PASSWORD_VERIFY_BUSY` (503) | The bcrypt pool was saturated and the password was **not checked**. Nothing was counted toward lockout. | "Server busy, try again in `err.retryAfterSeconds` seconds." Telling the user their password is wrong is false, and it sends them to password reset. |

<!-- snippet: no-check a fragment: no imports, and values from the surrounding code -->
```ts
if (err instanceof RekeyError && err.code === 'DEVICE_LIMIT_REACHED') {
  devices = (err.details?.devices ?? []) as { id: string; label: string | null }[];
} else if (err instanceof RekeyError && err.code === 'PASSWORD_VERIFY_BUSY') {
  error = `Server busy. Try again in ${err.retryAfterSeconds ?? 5} seconds.`;
}
```

`err.details` and `err.retryAfterSeconds` are on `RekeyError` already; nothing extra is needed to read them. Every code and `details` shape: [docs/errors.md](https://github.com/rekey-dev/rekey/blob/main/docs/errors.md).

### `safePath`

<!-- snippet: no-check a fragment: no imports, and values from the surrounding code -->
```ts
safePath('/dashboard?tab=usage', '/');  // → '/dashboard?tab=usage'
safePath('/docs/setup#install', '/');   // → '/docs/setup#install'
safePath('//evil.com', '/');            // → '/'
safePath('/\\evil.com', '/');           // → '/'
safePath('/..//evil.com', '/');         // → '/'
safePath('/%09/evil.com', '/');         // → '/'
```

Use its return value as the redirect target, and never the raw `next`:

<!-- snippet: no-check a fragment from inside a function body, shown without the function -->
```ts
return Astro.redirect(safePath(Astro.url.searchParams.get('next'), '/dashboard'));
```

The obvious check, `startsWith('/') && !startsWith('//')`, passes `/\evil.com`, and browsers resolve that off-origin. Handing the value to a URL parser is not enough either: the parser collapses dot segments, so `/..//evil.com` and `/%2e%2e//evil.com` come out as `//evil.com`, which a browser reads as another host. `safePath` refuses control characters, backslashes and encoded separators in the input, requires exactly one leading `/`, keeps the parsed result only if it is still on this site, and checks the rebuilt path again so it cannot start with `//` or `/\`. Anything it refuses becomes the fallback. Versions up to and including 2.2.0-rc.2 returned `//evil.com` for the dot-segment forms.

## Cookie names

`rekey_access` (15 minutes) and `rekey_refresh` (30 days), matching `@rekey.dev/nextjs` on purpose: an app that moves between the two frameworks keeps its sessions instead of signing everybody out on deploy day.

## Licence

MIT
