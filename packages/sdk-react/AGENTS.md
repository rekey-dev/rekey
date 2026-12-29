# AGENTS.md — `@rekey.dev/react`

React hooks **plus drop-in UI components** (Clerk-shaped) for end-user auth, organizations and billing.

## When to use

The user wants browser-side knowledge of "is this user signed in" — to render `<SignedIn>` / `<SignedOut>` regions, show the user's email in a header, gate UI features — or wants working auth/billing UI without building forms.

**Do NOT use** for:
- Server-only auth (use `@rekey.dev/nextjs/server` `auth()`).
- Enforcing entitlements. `<Protect>` renders a decision; it does not make one. Anything that must actually hold goes through the customer's server.

You *can* hand-roll a form — `useUser()` + `RekeyBrowserClient` are the primitives — but reach for `<SignIn>` / `<SignUp>` first and theme them via `Appearance`.

## Surface

<!-- snippet: no-check a fragment: no imports, and values from the surrounding code -->
```ts
<RekeyProvider apiUrl publishableKey? initialUser? accessToken? refreshUrl? getToken? onSignedOut? meEndpoint?>{children}</RekeyProvider>
useUser()                       → { user, signedIn, loading }
useRekey()                      → { refresh, client, getAccessToken }
<SignedIn> / <SignedOut> / <Loading> / <RekeyLoading> / <RekeyLoaded>
<Protect authorization={…}>     → renders a server-resolved entitlement/role decision
Auth widgets                    → SignIn, SignUp, UserProfile, UserButton, SignInButton, SignUpButton, SignOutButton
Org widgets                     → OrganizationSwitcher, CreateOrganization, OrganizationProfile
Billing widgets                 → PricingTable, CheckoutButton, ProviderPicker, PriceFallbackNotice, CouponQuote
Theming                         → Themed, useAppearance, Appearance
Backendless client              → RekeyBrowserClient (publishable key + user token)
mcpConnectionInfo()
```

## Auth model — important to internalise

The browser **never sees the Application secret key**. The flow is:

```
Browser → your customer's server → @rekey.dev/node → Rekey
                                                    ↓
                                returns { user, accessToken } via cookie
                                                    ↓
SSR seeds <RekeyProvider initialUser={user} accessToken={accessToken}>
```

The `accessToken` here is the **end-user's** JWT, *not* the Application secret. It's safe to expose to client JS for the duration of the user's session — but rotate it via cookie on the server, and pass `refreshUrl` (your route that returns `{ accessToken }` from `refreshSession()`) so an open page does not go stale after 15 minutes. Never return the refresh token to the browser.

The provider's `meEndpoint` defaults to `/api/v1/auth/me`, which takes the user token alone, so no passthrough route is needed. Pre-fetch `initialUser` server-side (the recommended pattern) and the first render needs no round-trip.

## What NOT to do

- Don't ship the Application secret key to the browser. Ever. Even in a hidden field, even encoded.
- Don't use `useUser()` outside `<RekeyProvider>` — it throws explicitly.
- Don't throw from an `action` or `mfaAction` given to `<SignIn>`. Return `{ error: { code, message } }`: Next.js hides thrown messages in production.
- Don't keep the session from `<SignIn onSuccess>` in `localStorage`. Send it to your server for httpOnly cookies.
- Don't pre-render `<SignedIn>` content during SSR with `loading=true` — the helper returns null until the provider resolves, which is correct.
