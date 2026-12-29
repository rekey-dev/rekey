# React components (`@rekey.dev/react`)

`@rekey.dev/react` ships hooks, control primitives, and a set of drop-in UI
components for sign-in, teams and billing. This page is the reference: what
each component takes, what it renders, and a working example per component.

```bash
pnpm add @rekey.dev/react     # peer: react@^18 || ^19
```

No CSS framework is required. The package injects one stylesheet, once per
document, scoped under `.rekey-root` and keyed on `--rekey-*` custom
properties — see [Theming](#theming).

## The one rule that shapes every component

**The browser never holds your Application secret key.** It may hold the
end-user's short-lived access token, and optionally the Application's
publishable key (`rp_pub_…`), which is public by design.

So every component here is *render + delegate*:

- **Reads** come from `<RekeyProvider>` (which calls the user-token-only
  `GET /api/v1/auth/me`), or from props you resolved on your server.
- **Writes** — sign-in, sign-up, create-org, invite, checkout — go to *your*
  server as a Next.js Server Action or a form POST. Your server runs
  `@rekey.dev/node` with the secret key and rotates the session cookie.

Two components also call the API from the browser, with the publishable key:
`<SignIn>` for [a passkey or an emailed code](#passkeys-and-emailed-codes), and
[`<UserProfile>`](#userprofile), which acts on the signed-in user's own account.

That is why the mutating components take an `action` prop rather than
credentials. Two integration styles, and every component accepts both:

| Prop shape | Use when |
|---|---|
| `action={serverAction}` | Next.js App Router. Wired to `<form action={…}>`; progressive-enhancement friendly, the action does the redirect. |
| `actionUrl="/api/sign-in"` | Anything else. The form does a plain `POST` to your route handler. |

There is also a backendless path for apps with no server at all — see
[Backendless mode](#backendless-mode).

---

## `<RekeyProvider>`

Wrap the app once, seeded from your server session.

| Prop | Type | Default | What |
|---|---|---|---|
| `apiUrl` | `string` | **required** | Base URL of your Rekey deployment. Not a secret. |
| `publishableKey` | `string` | — | `rp_pub_…`. Required for [backendless mode](#backendless-mode), `<UserProfile>`, and `<SignIn>`'s passkey, emailed-code and fetched OAuth buttons. |
| `initialUser` | `EndUserDto \| null` | `null` | Pre-fetched user, so the first render needs no fetch. |
| `accessToken` | `string \| null` | `null` | The end-user's access token. The provider re-fetches when it changes. |
| `meEndpoint` | `string` | `/api/v1/auth/me` | Override only if you front Rekey with your own passthrough. |
| `refreshUrl` | `string` | — | Your endpoint that returns a fresh access token. See [Keeping the token fresh](#keeping-the-token-fresh). |
| `getToken` | `() => Promise<string \| null>` | — | The same as a function. Wins over `refreshUrl`. |
| `onSignedOut` | `() => void` | — | Called when a refresh finds the session is over. |

```tsx
// app/layout.tsx (Server Component)
import { auth } from '@rekey.dev/nextjs/server';
import { RekeyProvider } from '@rekey.dev/react';

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const session = await auth(); // { user, accessToken } | null
  return (
    <html>
      <body>
        <RekeyProvider
          apiUrl={process.env.NEXT_PUBLIC_REKEY_URL!}
          initialUser={session?.user ?? null}
          accessToken={session?.accessToken ?? null}
        >
          {children}
        </RekeyProvider>
      </body>
    </html>
  );
}
```

Pass no `accessToken` and the provider resolves to signed-out without a
network call, unless `refreshUrl` or `getToken` is set. Pass one with no
`initialUser` and it fetches on mount.

### Keeping the token fresh

An access token lives 15 minutes by default. A page left open longer holds an
expired one, and its calls fail with `401 USER_TOKEN_INVALID`. The refresh token
that could replace it is in your server's httpOnly cookie, where the browser
cannot read it. So give the provider an endpoint of yours that spends it and
returns only the new access token. On Next.js and Astro one file does it:

```ts
// app/api/auth/[...rekey]/route.ts
import { createRekeyAuthHandler } from '@rekey.dev/nextjs/server';

export const { GET, POST } = createRekeyAuthHandler();
```

Then add `refreshUrl="/api/auth/refresh"` to `<RekeyProvider>`. The same file
answers provider sign-in, emailed links and sign-out; pass
`authHandlerPath: '/api/auth'` to `rekeyMiddleware` so those routes are left
alone. On Astro the file is `src/pages/api/auth/[...rekey].ts` and the import is
`@rekey.dev/astro`.

On another framework, write a `POST` route that rotates the refresh cookie and
answers `{ "accessToken": "..." }` with `Cache-Control: no-store`, or a 401 when
there is no session, and point `refreshUrl` at it.

The provider then:

- asks for a new token a minute before the current one expires;
- when the API refuses a token as expired, asks once, however many calls failed
  together, and sends each call one more time. Another 401 goes to your code. A
  wrong password or a missing step-up is never sent twice;
- signs the user out and calls `onSignedOut` when the endpoint answers 401 or
  403, or `accessToken: null`;
- keeps the user signed in when the endpoint fails some other way (offline, a
  5xx) and tries again after 30 seconds. A call that needed the new token
  rejects with `SESSION_REFRESH_FAILED`.

Not using a URL? Pass `getToken`, a function that resolves the token, or `null`
when signed out. `getToken` and `onSignedOut` are functions, which a server
component cannot pass, so set them from a client component of yours that renders
the provider. Leave `accessToken` out and the provider asks
for its first token on mount; `accessToken={null}` means signed out, and nothing
is asked.

The retry covers calls made through the provider's `client`. Get it, and a
current token, from `useRekey()`:

```tsx
'use client';
import { useState } from 'react';
import { useRekey } from '@rekey.dev/react';

export function SignOutOtherDevices() {
  const { client, getAccessToken } = useRekey();
  const [ended, setEnded] = useState<number | null>(null);

  async function endOthers() {
    const token = await getAccessToken();
    if (!token) return;
    const { items } = await client.listSessions(token);
    const others = items.filter((s) => !s.current);
    for (const s of others) await client.revokeSession(token, s.id);
    setEnded(others.length);
  }

  return <button onClick={endOthers}>{ended === null ? 'Sign out other devices' : `Ended ${ended}`}</button>;
}
```

## Hooks

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
'use client';
import { useUser, useRekey } from '@rekey.dev/react';

function Profile() {
  const { user, signedIn, loading } = useUser();
  const { refresh } = useRekey();

  if (loading) return <Spinner />;
  // Narrow on `user`, not on `signedIn` — the boolean is a sibling field and
  // does not narrow the union for TypeScript.
  if (!user) return <a href="/sign-in">Sign in</a>;
  return <p>Hi {user.email}</p>;
}
```

`useUser()` → `{ user, signedIn, loading }`. `useRekey()` →
`{ refresh, client, getAccessToken }`: a manual re-fetch for after a sign-in
round-trip your server handled, the provider's `RekeyBrowserClient`, and the
user's access token (`null` when signed out).

Both throw if called outside `<RekeyProvider>`, with a message that says so.

`useOAuthProviders()` → `[{ id, name }]` or `null`: the OAuth providers enabled
on the Application, for a sign-in page you build yourself. `null` until loaded,
on the server, without a publishable key, and when the request fails.

---

## Control components

Gate a region of UI. No styling, no markup of their own.

| Component | Renders `children` when |
|---|---|
| `<SignedIn>` | a user is signed in (nothing while loading) |
| `<SignedOut>` | no user is signed in (nothing while loading) |
| `<RekeyLoading>` | the provider is still resolving the session |
| `<RekeyLoaded>` | the provider has resolved, either way |
| `<Protect>` | the supplied entitlement / feature / role check passes |

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
import { SignedIn, SignedOut, RekeyLoading, RekeyLoaded } from '@rekey.dev/react';

<RekeyLoading><Spinner /></RekeyLoading>
<RekeyLoaded>
  <SignedIn><Dashboard /></SignedIn>
  <SignedOut><Landing /></SignedOut>
</RekeyLoaded>
```

### `<Protect>`

| Prop | Type | Default | What |
|---|---|---|---|
| `authorization` | `{ features?, role? }` | `{}` | The resolved facts. **Omitted means every feature/role check fails** — it is fail-closed on purpose. |
| `feature` | `string` | — | Require `authorization.features[feature]` to be truthy. |
| `role` | `string \| string[]` | — | Require `authorization.role` to match one of these. |
| `condition` | `(auth) => boolean` | — | Arbitrary predicate — numeric limits, compound checks. |
| `children` | `ReactNode` | **required** | Rendered when signed in **and** every supplied check passes. |
| `fallback` | `ReactNode` | `null` | Rendered otherwise. |

`<Protect>` does not fetch entitlements. It could — `/billing/entitlements`
accepts the publishable key plus the user's own token — but a UI gate should
render a decision, not make one. Resolve entitlements on your server with
`billing.getEntitlements()` and pass them down. Whatever this component hides
is still reachable by anyone who edits the DOM, so the *enforcing* check has to
live on your server regardless.

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
// Feature flag
<Protect authorization={{ features }} feature="analytics" fallback={<UpgradeCard />}>
  <AnalyticsTab />
</Protect>

// Role in the active organization
<Protect authorization={{ role }} role={['OWNER', 'ADMIN']}>
  <InviteMembersButton />
</Protect>

// Numeric limit
<Protect authorization={{ features }} condition={(a) => Number(a.features?.max_seats) >= 10}>
  <BulkTools />
</Protect>
```

---

## Auth widgets

### `<SignIn>`

A card with email + password, a two-factor step, and optional passkey, emailed
code, magic-link and OAuth sign-in.

| Prop | Type | Default | What |
|---|---|---|---|
| `action` / `actionUrl` | `SignInAction` / `string` | — | Where the password form goes. Reads `email` + `password` from `FormData`. An action may return a [`SignInActionResult`](#two-factor). |
| `mfaAction` | `SignInAction` | — | Finishes a sign-in with a two-factor code. Reads `mfaChallengeToken` + `code`. See [Two-factor](#two-factor). |
| `onSuccess` | `(session: AuthResultDto \| null) => void` | — | Called once when the user is signed in. The session when the browser signed them in, `null` when your action did. |
| `passkey` | `boolean` | `false` | "Sign in with a passkey", where the browser supports it. Needs `onSuccess`. |
| `emailCode` | `boolean` | `false` | "Email me a code". Needs `onSuccess`. |
| `magicLinkAction` / `magicLinkUrl` | `FormAction` / `string` | — | Renders the magic-link row when set. Reads `email`. |
| `oauthProviders` | `OAuthProvider[]` | `[]` | One button each. `{ provider, label?, startAction?, startUrl? }`; the label defaults to `Continue with <Provider>`. |
| `oauthStartAction` / `oauthStartUrl` | `FormAction` / `string` | none | With `oauthProviders` left out, renders the providers enabled on the Application, each starting here. The action gets the id as the `provider` field; the URL has `{provider}` replaced. See below. |
| `signUpUrl` | `string` | — | "Create account" link. Omit to hide. |
| `forgotPasswordUrl` | `string` | — | "Forgot password?" link. Omit to hide. |
| `error` | `ReactNode` | — | Rendered in an `role="alert"` banner — map it from your `?error=` param. |
| `title` | `string` | `Sign in` | Heading. |
| `subtitle` | `string` | — | Optional sub-heading. |
| `appearance` | `AppearanceProp` | — | See [Theming](#theming). |
| `className` | `string` | — | Applied to the themed root. |

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
'use client';
import { SignIn } from '@rekey.dev/react';
import { signInAction, magicLinkAction, startGoogle } from '@/lib/actions';

export default function Page({ searchParams }: { searchParams: { error?: string } }) {
  return (
    <SignIn
      action={signInAction}
      magicLinkAction={magicLinkAction}
      oauthProviders={[{ provider: 'google', startAction: startGoogle }]}
      signUpUrl="/signup"
      forgotPasswordUrl="/forgot-password"
      error={searchParams.error === 'bad_credentials' ? 'Email or password is incorrect.' : undefined}
    />
  );
}
```

The matching action:

```ts
// lib/actions.ts
'use server';
import { signIn } from '@rekey.dev/nextjs/server';
import { redirect } from 'next/navigation';

export async function signInAction(formData: FormData) {
  const email = String(formData.get('email'));
  const password = String(formData.get('password'));
  await signIn({ email, password }); // sets the session cookie
  redirect('/dashboard');
}
```

That is enough while no account has two-factor on. An action given to `<SignIn>`
without `mfaAction` or `onSuccess` cannot open the code step.

#### Two-factor

When the account has two-factor on, a sign-in answers with a challenge instead
of a session. Give the card a second Server Action, `mfaAction`, and return the
challenge from the first. The card then asks for the 6-digit authenticator code,
with "Use a recovery code instead" beside it, and posts `mfaChallengeToken` and
`code` to `mfaAction`:

```ts
// app/login/actions.ts
'use server';
import { createSession, mfaVerify, signIn } from '@rekey.dev/nextjs/server';
import { RekeyError } from '@rekey.dev/node';
import type { SignInActionResult } from '@rekey.dev/react';

function refusal(err: unknown): SignInActionResult {
  if (err instanceof RekeyError) return { error: { code: err.code, message: err.message } };
  throw err;
}

export async function signInAction(formData: FormData): Promise<SignInActionResult | void> {
  try {
    const outcome = await signIn({
      email: String(formData.get('email')),
      password: String(formData.get('password')),
    });
    if (outcome.kind === 'mfa_required') {
      return { kind: 'mfa_required', mfaChallengeToken: outcome.mfaChallengeToken };
    }
  } catch (err) {
    return refusal(err);
  }
}

export async function mfaAction(formData: FormData): Promise<SignInActionResult | void> {
  try {
    await mfaVerify({
      mfaChallengeToken: String(formData.get('mfaChallengeToken')),
      code: String(formData.get('code')),
    });
  } catch (err) {
    return refusal(err);
  }
}

// For a passkey or an emailed code, which sign in from the browser.
export async function saveSession(tokens: { accessToken: string; refreshToken: string }) {
  await createSession(tokens);
}
```

```tsx
// app/login/sign-in-card.tsx
'use client';
import { SignIn } from '@rekey.dev/react';
import type { AuthResultDto } from '@rekey.dev/react';
import { mfaAction, saveSession, signInAction } from './actions';

export function SignInCard() {
  async function onSuccess(session: AuthResultDto | null) {
    if (session) {
      await saveSession({ accessToken: session.accessToken, refreshToken: session.refreshToken });
    }
    window.location.assign('/dashboard');
  }

  return <SignIn action={signInAction} mfaAction={mfaAction} passkey emailCode onSuccess={onSuccess} />;
}
```

- **Return** a refusal, do not throw it. Next.js replaces the message of an error
  thrown in a Server Action in production, so the card shows "Something went
  wrong" for one. It needs the `code` too, to tell a wrong code from an expired
  challenge.
- A wrong code keeps the step and shows your message. A challenge that is spent
  or older than 5 minutes goes back to the first form and says so.
- An action may call `redirect()` instead of returning; `onSuccess` is then not called.
- The API and the panel call recovery codes *backup codes*.
- `actionUrl` is a plain form POST, so the card cannot see a challenge in its
  answer. Use `action`, or show your own code page from that route.
- Without `mfaAction` the card sends the code from the browser and gives the
  session to `onSuccess`.

The card handles the result of `action` itself only when `mfaAction` or
`onSuccess` is set. With neither, `action` is the form's action, as before.

#### Passkeys and emailed codes

`passkey` adds "Sign in with a passkey" in a browser that supports it. Turn
passkeys on for the Application [in the panel](auth.md#passkeys) first: the
browser cannot read that setting, so the button is off until you ask for it. A
passkey counts as both factors, so no code step follows. Closing the browser's
prompt shows no error.

`emailCode` adds "Email me a code", which mails a 6-digit code to the address in
the email field and opens a step to enter it. It works whenever the `magic_link`
method is on. An account with two-factor goes on to that step.

Both run in the browser with the publishable key, so set `publishableKey` on
`<RekeyProvider>` and pass `onSuccess`: it receives the session, tokens
included. Send them to your server straight away, as `saveSession` does above,
so they end up in httpOnly cookies. Do not put them in `localStorage`, where any
script on the page can read them.

With no server at all, leave `action` out too. The card then signs in with the
password from the browser and gives `onSuccess` the session.

(The server helper's `signIn` returns a union on **`kind`**. The **browser**
client's `signIn` returns `SignInOutcomeDto`, which uses a boolean
`mfaRequired`. An action may return either. See [auth.md](auth.md).)

#### OAuth buttons from the panel

Leave `oauthProviders` out and give the card a start target instead, and it
renders a button for every provider enabled on the Application in the panel:

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
// One Server Action for every provider; it reads the id from the form.
<SignIn action={signInAction} oauthStartAction={startOAuthAction} />

// Or a route per provider. `{provider}` is replaced with the id.
<SignIn action={signInAction} oauthStartUrl="/api/auth/oauth/{provider}/start" />
```

```ts
// lib/actions.ts
'use server';
import { redirect } from 'next/navigation';
import { Rekey } from '@rekey.dev/node';

const rekey = new Rekey({ apiUrl: process.env.REKEY_URL!, secretKey: process.env.REKEY_SECRET! });

export async function startOAuthAction(formData: FormData) {
  const provider = String(formData.get('provider'));
  const state = crypto.randomUUID(); // store it (httpOnly cookie) and check it on the callback
  const { authorizationUrl } = await rekey.auth.startOAuth(provider, state);
  redirect(authorizationUrl);
}
```

The list comes from `GET /api/v1/auth/oauth/providers` with the publishable key
on `<RekeyProvider>`, so it needs `publishableKey` set there. It is fetched in
the browser after hydration, so the buttons appear a moment after the card. To
have them on the first paint, fetch on the server and pass the result:

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
const { providers } = await rekey.auth.listOAuthProviders();
<SignIn
  action={signInAction}
  oauthProviders={providers.map((p) => ({ provider: p.id, label: `Continue with ${p.name}`, startAction: startOAuthAction }))}
/>
```

The list is fetched once per `<RekeyProvider>` and kept for the life of the
page, so a card that remounts (a modal, a client-side route change) shows its
buttons at once. A provider enabled in the panel therefore appears after the
next full page load. A failed request is not kept, and the next mount retries.

`oauthProviders` always wins. With neither it nor a start target, no request is
made and no buttons render. A failed request renders the card without buttons,
and a start URL with no `{provider}` logs a warning outside production.
`useOAuthProviders()` exposes the same list for a custom sign-in page.

### `<SignUp>`

Same shape as `<SignIn>`, minus the magic-link row.

| Prop | Type | Default |
|---|---|---|
| `action` / `actionUrl` | `FormAction` / `string` | — |
| `oauthProviders` | `OAuthProvider[]` | `[]` |
| `oauthStartAction` / `oauthStartUrl` | `FormAction` / `string` | none (as on `<SignIn>`) |
| `signInUrl` | `string` | — ("Already have an account?" link) |
| `error` | `ReactNode` | — |
| `title` | `string` | `Create your account` |
| `subtitle`, `appearance`, `className` | | — |

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
<SignUp action={signUpAction} signInUrl="/login" />
```

### `<UserButton>`

Avatar (the email's first letter) plus a dropdown. Renders **nothing** when
signed out or still loading, so it is safe to drop straight into a header.

| Prop | Type | What |
|---|---|---|
| `signOutAction` / `signOutUrl` | `FormAction` / `string` | The "Sign out" item. |
| `manageAccountUrl` | `string` | "Manage account" item. Omit to hide. |
| `sessionsUrl` | `string` | "Sessions & devices" item. Omit to hide. |
| `extraItems` | `Array<{ label, href?, onClick? }>` | Extra items, above sign-out. |
| `appearance`, `className` | | |

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
<UserButton
  manageAccountUrl="/account"
  sessionsUrl="/account#sessions"
  signOutAction={signOutAction}
  extraItems={[{ label: 'Billing', href: '/billing' }]}
/>
```

The menu closes on outside click and carries `role="menu"` / `aria-haspopup`.

### `<UserProfile>`

The signed-in user's own account settings, one card per section. Renders nothing
when signed out.

| Section | What the user can do |
|---|---|
| `profile` | See their email address. Change their password with the current one. An account without a password is told so instead. |
| `two-factor` | Set up an authenticator app from a setup key or an `otpauth://` link, confirm it with a code, save the recovery codes (shown once), and turn it off with a code. Hidden when the Application's policy is `off`; cannot be turned off when it is `required`. |
| `passkeys` | List, add and remove passkeys. Adding one asks for the password first, or a two-factor code on an account without one. |
| `sessions` | See each browser and app with when it was last active, sign one out, or sign out all the others. |

| Prop | Type | Default | What |
|---|---|---|---|
| `sections` | `UserProfileSection[]` | `['profile', 'two-factor', 'sessions']` | Which sections, in which order. Add `'passkeys'` once they are on for the Application: the browser cannot read that setting. |
| `signInUrl` | `string` | none | Linked once the user has ended their own session. |
| `onSessionEnded` | `() => void` | none | Called then too. Clear your session cookie here. |
| `appearance`, `className` | | | See [Theming](#theming). |

```tsx
// app/account/account-settings.tsx
'use client';
import { UserProfile } from '@rekey.dev/react';
import { signOutAction } from './actions';

export function AccountSettings() {
  return (
    <UserProfile
      sections={['profile', 'two-factor', 'passkeys', 'sessions']}
      signInUrl="/login"
      onSessionEnded={() => void signOutAction()}
    />
  );
}
```

Unlike the widgets above it takes no Server Actions. These routes accept the
publishable key with the user's own access token, so `<RekeyProvider>` needs
`publishableKey` and an access token, and `refreshUrl` if the page stays open
longer than the token lives.

Changing the password ends every session, this one included, and so does signing
out of the current session. The component then replaces itself with a message and
the `signInUrl` link. Keep it outside `<SignedIn>`, which would remove that
message as soon as the user is signed out.

The setup link is shown as text, not as a QR code: the package has no QR
renderer. To show one, build the step yourself with `mfaSetup` and
`confirmMfaSetup` from [the browser client](#backendless-mode).

### `<SignInButton>` / `<SignUpButton>` / `<SignOutButton>`

Small affordances sharing one prop shape: `url` (renders an `<a>`), or
`action` (renders a one-button `<form>`), plus `children` to replace the
label, `variant` (`primary` | `secondary` | `danger`), `appearance`,
`className`. Defaults: sign-in `primary`, sign-up and sign-out `secondary`.

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
<SignedOut>
  <SignInButton url="/login" />
  <SignUpButton url="/signup" />
</SignedOut>
<SignedIn>
  <SignOutButton action={signOutAction}>Log out</SignOutButton>
</SignedIn>
```

---

## Organization widgets

Reads come in as props you resolved server-side with `@rekey.dev/node`
(`organizations.listMine`, `organizations.listMembers`); writes are your
actions.

Both list methods resolve to `{ items, page }`, so pass `.items` to the
component and use `page.total` / `page.hasMore` if you render a count or a
pager: `const { items: orgs, page } = await rekey.organizations.listMine(token)`.

### `<OrganizationSwitcher>`

| Prop | Type | Default | What |
|---|---|---|---|
| `organizations` | `OrgSummary[]` | **required** | `{ id, name, role? }`. From `organizations.listMine()` — pass its `.items`. |
| `activeOrganizationId` | `string \| null` | `null` | The current active org. |
| `switchAction` | `FormAction` | **required** | Receives `orgId` (empty string = back to personal). |
| `createAction` | `FormAction` | — | Reads `name`. Enables the "Create team" affordance. |
| `billingSubject` | `'user' \| 'org'` | `'user'` | `'org'` surfaces the "select a team to continue" nudge. |
| `allowPersonal` | `boolean` | `true` | Ignored when `billingSubject === 'org'`. |
| `label` | `string` | `Workspace` | Heading. |

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
<OrganizationSwitcher
  organizations={orgs}
  activeOrganizationId={activeOrgId}
  switchAction={switchOrgAction}
  createAction={createOrgAction}
  billingSubject={billingConfig.billingSubject}
/>
```

`organizations.switch()` returns a **fresh token pair** — your action must
persist both, or later reads use the stale org view.

When the app bills per team and the user has no teams yet, the switcher drops
the switch form entirely rather than rendering a control that would post an
empty `orgId` (which org-billing forbids) and steers them to "Create team".

### `<CreateOrganization>`

| Prop | Type | Default |
|---|---|---|
| `action` | `FormAction` | **required** (reads `name`, and `slug` when `withSlug`) |
| `withSlug` | `boolean` | `false` |
| `error` | `ReactNode` | — |
| `title` | `string` | `Create a team` |

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
<CreateOrganization action={createOrgAction} error={nameTaken ? 'That name is taken.' : undefined} />
```

### `<OrganizationProfile>`

Members list plus pending invitations, with manage affordances that render
only when `viewerRole` is `OWNER` or `ADMIN`.

| Prop | Type | What |
|---|---|---|
| `organization` | `OrgSummary` | **Required.** The org being managed. |
| `members` | `OrgMember[]` | **Required.** `{ id, endUserId, email, role }` — **both** ids. `id` keys the row; `endUserId` is what `setRoleAction` / `removeAction` post, so omitting it ships forms that submit `undefined`. From `organizations.listMembers()` (pass its `.items`), which returns both. |
| `invitations` | `OrgInvitation[]` | Optional pending invites. |
| `viewerRole` | `string` | Gates the manage affordances. |
| `inviteAction` | `FormAction` | Reads `email` + `role`. |
| `setRoleAction` | `FormAction` | Reads `endUserId` + `role`. |
| `removeAction` | `FormAction` | Reads `endUserId`. |
| `revokeInviteAction` | `FormAction` | Reads `invitationId`. |
| `hiddenFields` | `Record<string, string>` | Appended to every form — this is where the org id goes. |
| `title` | `string` | Defaults to `<org name> · Members`. |

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
<OrganizationProfile
  organization={{ id: org.id, name: org.name }}
  members={members} // [{ id, endUserId, email, role }, …]
  invitations={pendingInvites}
  viewerRole={myRole}
  inviteAction={inviteMemberAction}
  setRoleAction={setRoleAction}
  removeAction={removeMemberAction}
  revokeInviteAction={revokeInviteAction}
  hiddenFields={{ orgId: org.id }}
/>
```

The role selects offer `MEMBER` / `ADMIN` / `OWNER`; invites default to
`MEMBER`. The last-OWNER guard lives in the API, not here — your action will
get an error back if someone tries to demote or remove the final owner.

---

## Billing widgets

### `<PricingTable>`

The table renders the price the API resolved for the buyer. It does no
arithmetic and picks no price: each card shows `plan.price.formatted` as it
arrived. So fetch the plans for the buyer you are rendering for.

| Prop | Type | Default | What |
|---|---|---|---|
| `plans` | `PricingPlan[]` | **required** | The `items` of `billing.getPlans()` (server) or `getPlans()` (browser), passed as they are. |
| `checkoutAction` | `FormAction` | **required** | Reads `planSlug` (+ `provider` when a picker is shown). |
| `currentPlanSlug` | `string \| null` | `null` | Marks that plan "Current" and disables its button. |
| `hiddenFields` | `Record<string, string>` | none | Appended to every checkout form. |
| `orgGateBlocking` | `boolean` | `false` | Renders a "team required" gate in place of the grid. |
| `orgGate` | `ReactNode` | built-in notice | What that gate renders. |
| `hideFreeCta` | `boolean` | `true` | A free plan (`isFree: true`) has no checkout, so its button is hidden. |
| `ctaLabel` | `string` | `Choose` | CREDIT-kind plans say `Buy` regardless. |
| `priceFallbackNote` | `ReactNode` | built-in sentence | What a card says when the plan's `price.reason` is `fallback`: the price selected for the buyer cannot be charged, and the default price is shown and charged. The default is "Prices in INR are not available yet. You will pay $19.00.", naming `price.requestedCurrency` and the plan's own price. |
| `unavailableLabel` | `ReactNode` | `Not available right now` | What a paid plan's card shows in place of its button when the plan's `checkout.ready` is false, meaning a checkout for it would be refused. A free plan is never shown this way. |
| `providers` | `ProviderOption[]` | none | Adds a `<ProviderPicker>` above the grid. **Makes the table a client component**; without it, it stays a Server Component with no client JS. The selected provider is posted as `provider` only with a plan it can charge, and for a plan with more than one price only once the buyer has changed the picker (see below). |
| `routedProvider` | `string \| null` | none | `routedProvider` from the same provider list response. Selected in the picker by default. Without it the first provider is. |

The `currency` prop is removed. The table cannot show a plan in a currency of
your choosing any more, because the price shown has to be the price charged.
To show a buyer a particular currency, fetch the plans for that buyer: pass
their `country`, and their access token when they are signed in.

#### `PricingPlan`

`PricingPlan` is a slice of what `getPlans()` returns. Four fields are
required:

| Field | Type | What |
|---|---|---|
| `price` | `{ currency, amount, formatted, reason? } \| null` | The price this buyer would be charged, or `null` for a plan with no flat price. The card shows `formatted`. With `null`, the card reads "Free" when `isFree` is true and "Usage based" otherwise. |
| `prices` | `{ currency, amount, countries? }[]` | Every price the plan sells at, the default one included. Read to decide which providers can take the plan, never to pick the price shown. A free plan lists none. |
| `isFree` | `boolean` | Whether the plan charges nothing at all. |
| `checkout` | `{ ready: boolean }` | Whether a checkout for the plan would be accepted. |

`id`, `slug` and `name` are required as before. `interval`, `kind`,
`creditsAmount`, `trialDays`, `description` and `features` stay optional.
`amount` and `currency` are no longer part of `PricingPlan`: the table does not
read them.

A plan built by hand for a marketing page supplies the same fields, with the
text already written:

```tsx
import { PricingTable, formatMoney } from '@rekey.dev/react';
import type { PricingPlan } from '@rekey.dev/react';
import { checkout } from './actions';

const pro: PricingPlan = {
  id: 'plan_pro',
  slug: 'pro',
  name: 'Pro',
  isFree: false,
  checkout: { ready: true },
  price: { currency: 'USD', amount: 1900, formatted: formatMoney(1900, 'USD') },
  prices: [{ currency: 'USD', amount: 1900 }],
  interval: 'MONTH',
  kind: 'SUBSCRIPTION',
};

export function Pricing() {
  return <PricingTable plans={[pro]} checkoutAction={checkout} />;
}
```

#### A pricing page for the buyer in front of you

```tsx
// app/pricing/page.tsx (Server Component)
import { PricingTable } from '@rekey.dev/react';
import { auth, visitorCountryHint } from '@rekey.dev/nextjs/server';
import { rekey } from '@/lib/rekey';
import { checkout } from './actions';

export default async function Pricing() {
  const session = await auth();
  // The country your platform reported for the visitor, as a hint.
  const scoped = rekey.with({ visitorCountryHint: await visitorCountryHint() });
  // getPlans() resolves to `{ items, page }`. With the buyer's token, a buyer
  // who already pays in a currency is shown that currency.
  const { items } = await scoped.billing.getPlans(undefined, session ? { accessToken: session.accessToken } : {});

  return (
    <PricingTable
      plans={items}
      checkoutAction={checkout}
      priceFallbackNote="We cannot charge your local currency yet. This is the price you will pay."
      unavailableLabel="Coming soon"
    />
  );
}
```

When your server knows the buyer's country from a source they cannot rewrite,
such as a billing address, pass it as `country`:
`rekey.billing.getPlans(undefined, { country: 'IN' })`. A declared country
selects a local price under either **Local prices** setting; a hint selects one
only under **Any country** (see
[Which country counts](billing.md#a-plan-in-more-than-one-currency)).

In a browser-only app, `client.getPlans(undefined, { accessToken })` returns
the same shape. The API places the visitor from the CDN in front of it.

#### One provider list, plans in different currencies

Each provider in the list carries `currencies`, what that account charges.
One list serves the whole table, so the table checks it per plan:

- a plan with one price posts `provider` when the selected provider can charge
  that price;
- a plan with more than one price (`plan.prices`) posts `provider` only after
  the buyer has changed the picker. The provider the picker preselected is not
  a choice: posted, it would decide which of the plan's prices the buyer pays.
  Left off, Rekey selects the price for the buyer and then the provider that
  can charge it;
- a plan the selected provider cannot charge at any of its prices posts no
  `provider`, Rekey routes that checkout, and the plan's card says checkout
  opens with another provider;
- a provider that can charge none of the plans shown, at any of their prices,
  is left out of the picker.

`ProviderOption.currencies` has three states, and they are not the same:

| `currencies` | Meaning |
|---|---|
| `['USD', 'EUR']` | The account charges these. |
| `[]` | The account charges nothing. The provider is never posted with a paid plan. |
| left out | Not judged. You have no list for this provider, and the table treats it as able to charge. |

An empty list used to mean any currency. It now means none. Pass the providers
as `getProviders()` returned them and the difference is handled for you.

A plan is judged by every price it has, not by the price shown: which price a
buyer pays is decided at checkout. Your checkout action needs no change: keep
forwarding `provider` when the form posted one, and nothing when it did not.

```tsx
import { PricingTable } from '@rekey.dev/react';
import { rekey } from '@/lib/rekey';
import { checkout } from './actions';

export default async function Pricing() {
  const { items } = await rekey.billing.getPlans(undefined, { country: 'IN' });
  const { providers, routedProvider } = await rekey.billing.getProviders('IN');

  return <PricingTable plans={items} providers={providers} routedProvider={routedProvider} checkoutAction={checkout} />;
}
```

### `<PriceFallbackNotice>`

Tells the buyer, before they pay, that the price in their own currency cannot
be charged and what they will pay instead. It renders nothing when there was
no fallback, so it can sit in the page unconditionally.

| Prop | Type | What |
|---|---|---|
| `fallback` | `PriceFallbackDto \| null \| undefined` | `priceFallback` from `createCheckout()` or `validateCoupon()`. |
| `children` | `ReactNode` | Your own wording, in place of the default sentence. |
| `appearance`, `className` | | As on the other widgets. |

The default sentence is the one `priceFallbackMessage` writes: "Prices in INR
are not available yet. You will pay $19.00."

```tsx
'use client';
import { PriceFallbackNotice } from '@rekey.dev/react';
import type { CheckoutResultDto } from '@rekey.dev/react';

// `checkout` is what your server action got from rekey.billing.createCheckout().
export function ConfirmCheckout({ checkout }: { checkout: Pick<CheckoutResultDto, 'url' | 'price' | 'priceFallback'> }) {
  return (
    <div>
      <PriceFallbackNotice fallback={checkout.priceFallback} />
      <a href={checkout.url}>Pay {checkout.price?.formatted}</a>
    </div>
  );
}
```

A checkout whose `priceFallback` is null can be redirected to straight away.
One whose `priceFallback` is set charges a different currency from the one the
buyer was shown or asked for, so show this first.

### `<CouponQuote>`

Renders the result of a coupon preview: what the code takes off and what the
buyer pays, in the currency their checkout charges. When the quote is for the
plan's default price because the price selected could not be charged, it says
that first.

| Prop | Type | What |
|---|---|---|
| `quote` | `ValidateCouponResultDto` (its `coupon`, `formatted` and `priceFallback`) | What `validateCoupon()` resolved to. |
| `appearance`, `className` | | As on the other widgets. |

It renders "LAUNCH50 takes ₹750.00 off. You pay ₹749.00." from
`quote.formatted`. It computes nothing.

A refused code throws from `validateCoupon()`. Show that error's `message` in
place of the component. For `COUPON_CURRENCY_NOT_COVERED` the message says the
code does not work for prices in the buyer's currency, and the buyer can
continue without the code.

```tsx
'use client';
import { useState } from 'react';
import { CouponQuote, RekeyBrowserClient, RekeyError } from '@rekey.dev/react';
import type { ValidateCouponResultDto } from '@rekey.dev/react';

export function CouponField({ client, accessToken }: { client: RekeyBrowserClient; accessToken: string }) {
  const [quote, setQuote] = useState<ValidateCouponResultDto | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);

  async function preview(code: string) {
    setQuote(null);
    setRefusal(null);
    try {
      setQuote(await client.validateCoupon(accessToken, { code, planSlug: 'pro' }));
    } catch (err) {
      if (err instanceof RekeyError) setRefusal(err.message);
      else throw err;
    }
  }

  return (
    <div>
      <input name="couponCode" onBlur={(event) => void preview(event.currentTarget.value)} />
      {quote && <CouponQuote quote={quote} />}
      {refusal && <p role="alert">{refusal}</p>}
    </div>
  );
}
```

### `<CheckoutButton>`

A single-plan CTA, for pages that aren't a full pricing grid.

| Prop | Type | Default |
|---|---|---|
| `planSlug` | `string` | **required** (posted as `planSlug`) |
| `action` | `FormAction` | **required** |
| `hiddenFields` | `Record<string, string>` | — |
| `variant` | `'primary' \| 'secondary'` | `primary` |
| `block` | `boolean` | `false` (full width when `true`) |
| `disabled` | `boolean` | `false` |

```tsx
import { CheckoutButton } from '@rekey.dev/react';
import { checkout } from './actions';

export function Upgrade() {
  return (
    <CheckoutButton planSlug="pro_monthly" action={checkout}>
      Upgrade to Pro
    </CheckoutButton>
  );
}
```

### `<ProviderPicker>`

An Application can enable more than one billing provider. `createCheckout`'s
`provider` is optional — omit it and a server-side geo router picks. This
component lets the end-user override that with a "Pay with…" radio group.

| Prop | Type | Default | What |
|---|---|---|---|
| `providers` | `ProviderOption[]` | **required** | `{ provider, label?, priority?, countries?, currencies? }`. An empty `currencies` means the account charges nothing; leave the field out when you have no list. |
| `routedProvider` | `string \| null` | none | `routedProvider` from the provider list response. Selected by default when the list offers it. |
| `currency` | `string` | none | ISO 4217 code of the one plan this picker is for. Providers that cannot charge it are left out. Not needed when the list was fetched with that plan's `planSlug`. |
| `name` | `string` | `provider` | Form field name. It matches `createCheckout`'s `provider`. |
| `defaultValue` | `BillingProvider` | `routedProvider`, else the first entry | Uncontrolled initial selection. |
| `value` + `onChange` | | — | Controlled mode. |
| `label` | `ReactNode` | `Pay with` | Pass `null` to omit the heading. |

The list comes from `GET /api/v1/billing/providers`, which sits at the same
trust level as `/plans`: it accepts the **publishable key** as well as a secret
key, so either side can fetch it: `billing.getProviders()` on your server, or
`listBillingProviders()` in the browser. The component itself issues no API
calls.

When the picker is for one plan, ask for that plan's list. It then holds only
the providers that plan's checkout accepts for this buyer, each judged at the
price the checkout would charge, and `routedProvider` is the one a checkout of
that plan gets when it names none. The buyer is never offered a provider the
checkout would refuse:

```ts
// Server
export async function providersForPlan() {
  return rekey.billing.getProviders(undefined, { planSlug: 'pro_monthly' });
}
// Browser
export async function providersForPlanInBrowser() {
  return client.listBillingProviders({ planSlug: 'pro_monthly' });
}
```

On a server the list is ordered for the buyer's country only if Rekey knows
it. Pass `country` to `getProviders`, or put your platform's geo header on the
client as a hint. In Astro, `visitorClient(context)` does that for you. In
Next.js you do it yourself, on your own `@rekey.dev/node` client:

```ts
import { visitorCountryHint } from '@rekey.dev/nextjs/server';

export async function providersForVisitor() {
  const scoped = rekey.with({ visitorCountryHint: await visitorCountryHint() });
  return scoped.billing.getProviders(undefined, { planSlug: 'pro_monthly' });
}
```

See [Which provider a buyer gets](billing.md#which-provider-a-buyer-gets). The
hint orders providers. It selects a local price only when the Application's
**Local prices** setting is **Any country**; under the default, pass `country`
to `createCheckout` for that.

Standalone, inside any checkout form. Uncontrolled mode needs no JS:

```tsx
import { ProviderPicker } from '@rekey.dev/react';
import type { ProviderOption } from '@rekey.dev/react';
import { checkout } from './actions';

export function PayWith({ providers, routedProvider }: { providers: ProviderOption[]; routedProvider: string | null }) {
  return (
    <form action={checkout}>
      <input type="hidden" name="planSlug" value="pro_monthly" />
      <ProviderPicker providers={providers} routedProvider={routedProvider} />
      <button type="submit">Continue</button>
    </form>
  );
}
```

Your action has to forward the choice, or the router will quietly re-pick:

```ts
'use server';
import { redirect } from 'next/navigation';
import { auth } from '@rekey.dev/nextjs/server';
import { rekey } from '@/lib/rekey';

export async function checkout(formData: FormData) {
  const session = await auth();
  if (!session) redirect('/sign-in');
  const planSlug = String(formData.get('planSlug'));
  const provider = formData.get('provider');
  const result = await rekey.billing.createCheckout(session.accessToken, {
    planSlug,
    successUrl,
    cancelUrl,
    ...(provider ? { provider: String(provider) } : {}), // left out, Rekey routes the checkout
  });
  // result.priceFallback is set when the default price is charged because the
  // selected one could not be. Send the buyer to a page that says so first.
  if (result.priceFallback) redirect(`/checkout/confirm?session=${result.checkoutSessionId}`);
  redirect(result.url);
}
```

### Billing must be enabled first

`billingConfig.enabled` is `false` on a new Application, and every billing
endpoint answers `403 BILLING_DISABLED` until an operator turns it on in
**Panel → your product → Settings → Billing setup**. `getPlans()` is one of them, so a pricing
page built against a fresh Application renders empty until that is done.

### Org-scoped billing

When `billingConfig.billingSubject === 'org'`, an individual cannot hold a
subscription:

- `<OrganizationSwitcher billingSubject="org">` hides the personal option and
  nudges the user into a team.
- `<PricingTable orgGateBlocking>` replaces the upgrade buttons with a
  "team required" gate rather than leaving dead controls on the page.
- `hiddenFields={{ orgId }}` carries the team into checkout; your action passes
  it as `organizationId`. Omitting it throws `BILLING_ORGANIZATION_REQUIRED`.

Read `billingSubject` from `rekey.applications.me()` on the server rather than
hardcoding it — it is per-Application configuration, and driving the UI from
the live value is the difference between a gate that stays correct and one that
silently rots.

---

## List forms

A newsletter or waitlist signup, and a contact form, for lists (see
[lists.md](lists.md)). Each renders the list's consent checkbox when its lawful
basis is consent, and a hidden honeypot.

### `<NewsletterForm>` and `<ContactForm>`

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
<NewsletterForm list="waitlist" title="Join the waitlist" />
<ContactForm list="contact" title="Get in touch" />
```

`<ContactForm>` also renders the list's own fields from its field schema.

| Prop | |
|---|---|
| `list` | The list key. |
| `action` | Your Server Action. The form posts `email`, `name`, `consent`, `consentVersion`, `hp` and each field, which is what `subscribeToList` from `@rekey.dev/nextjs/server` reads. `subscribeToList` always resolves `{ status: 'received' }`; do not return anything more specific to the page. Without it the browser subscribes with the publishable key, which needs Public capture on the list. |
| `form` | The list's form from `rekey.lists.get(key)` on your server. Needed with `action` when Public capture is off, since the browser cannot load it then. |
| `title`, `submitLabel`, `successMessage`, `appearance`, `className` | As on the other widgets. |

A browser subscribe always gets the same answer whatever happened to the
address, so the success message cannot tell a person they were already on
the list.

### `useListSubscribe(key, form?)`

The hook both components use: `{ form, status, error, submit }`. `submit({
email, name?, fields?, consent?, hp? })` resolves `true` once the API accepted
the request.

## Theming

Every component that renders markup takes `appearance` and `className`. The
seven that render none of their own — `<RekeyProvider>`, `<SignedIn>`,
`<SignedOut>`, `<Loading>`, `<RekeyLoading>`, `<RekeyLoaded>` and `<Protect>` —
take neither, because there is nothing to style. The stylesheet is tokens-based:
one `<style>` block, injected once, scoped under `.rekey-root`, depending on
nothing but the cascade.

### Light / dark

Defaults follow `prefers-color-scheme`. A string is shorthand for pinning it:

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
<SignIn appearance="dark" action={signInAction} />
```

An explicit pin wins over the OS preference.

### Tokens

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
<SignIn
  appearance={{
    baseTheme: 'light',
    variables: {
      colorPrimary: '#6d28d9',
      colorBackground: '#faf5ff',
      borderRadius: '8px',
      fontFamily: 'Inter, sans-serif',
    },
  }}
  action={signInAction}
/>
```

| Variable | Controls |
|---|---|
| `colorPrimary` / `colorPrimaryText` | brand colour + the label colour on top of it |
| `colorBackground` / `colorSurface` | page and card backgrounds |
| `colorText` / `colorTextMuted` | primary and secondary text |
| `colorBorder` | cards, inputs, dividers |
| `colorDanger` | destructive actions and errors |
| `borderRadius`, `fontFamily`, `fontSize`, `spacing` | shape and typography |

The same values are readable as `--rekey-*` custom properties, so you can theme
app-wide from your own CSS instead of per component. The property name is the
kebab-cased variable — `colorPrimary` → `--rekey-color-primary` — with **two
exceptions that are shortened**:

| Variable | Custom property |
|---|---|
| `borderRadius` | `--rekey-radius` (not `--rekey-border-radius`) |
| `fontFamily` | `--rekey-font` (not `--rekey-font-family`) |

### Per-element classes

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
<SignIn
  appearance={{ elements: { buttonPrimary: 'my-cta', card: 'shadow-2xl' } }}
  action={signInAction}
/>
```

Slots: `root`, `card`, `header`, `title`, `subtitle`, `label`, `input`,
`button`, `buttonPrimary`, `buttonSecondary`, `buttonDanger`, `divider`,
`footer`, `avatar`, `menu`, `menuItem`, `badge`, `alert`, `planCard`, `price`.

---

## Backendless mode

For an SPA, mobile or desktop app with no server of its own, pass the
Application's publishable key and call the bootstrap methods directly. The
publishable key only identifies the app; the user still proves who they are.

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
<RekeyProvider apiUrl={apiUrl} publishableKey="rp_pub_myapp-prod_…">
  <App />
</RekeyProvider>
```

<!-- snippet: no-check a fragment: no imports, and values from the surrounding code -->
```ts
import { RekeyBrowserClient } from '@rekey.dev/react';

const client = new RekeyBrowserClient({ apiUrl, publishableKey: 'rp_pub_…' });

const outcome = await client.signIn({ email, password }); // branch on mfaRequired
const { items: plans } = await client.getPlans();          // {items, page}
const lic     = await client.verifyLicense({ key, machineFingerprint });
```

Available on the browser client: `signUp`, `signIn`, `mfaVerify`,
`requestMagicLink`, `verifyMagicLink`, `startEmailCode`, `verifyEmailCode`,
`refresh`, `signOut`,
`startPasskeyAuthentication`, `verifyPasskeyAuthentication`, `getCurrentUser`,
`getPlans`, `listBillingProviders`, `verifyLicense`, `getSubscription`,
`getEntitlements`, `getFeature`, `hasFeature`, `listMyLicenses`, `getMe`,
`getUsageRemaining`, `listMyCreditLedger`, `listPayments`, `listOrganizations`,
`createCheckout`, `cancelSubscription`, `subscribe`, `getTrialEligibility`,
`listMyDevices`, `releaseMyDevice`.

Account management, for your own settings page. Every method takes the user's
access token first, except those marked *signed out*:

| Area | Methods |
|---|---|
| Password | `requestPasswordReset`, `resetPassword` (*signed out*), `changePassword`, `setPassword` |
| Email | `verifyEmail`, `resendVerificationEmail` (*signed out*), `sendVerificationEmail`, `requestEmailChange`, `confirmEmailChange` (either) |
| Sessions | `listSessions`, `revokeSession`, `signOutEverywhere` |
| Two-factor | `mfaStatus`, `mfaSetup`, `confirmMfaSetup`, `mfaChallenge`, `replaceBackupCodes`, `disableMfa` |
| Passkeys | `startPasskeyRegistration`, `verifyPasskeyRegistration`, `listPasskeys`, `deletePasskey` |
| Organizations | `createOrganization`, `getOrganization`, `updateOrganization`, `leaveOrganization`, `listOrganizationRoles`, `listOrganizationMembers`, `setOrganizationMemberRole`, `removeOrganizationMember` |
| Invitations | `inviteOrganizationMember`, `listOrganizationInvitations`, `resendOrganizationInvitation`, `revokeOrganizationInvitation`, `previewOrganizationInvitation` (*signed out*), `acceptOrganizationInvitation` |

A stolen access token must not be enough to change how someone signs in, so from
a browser some of these also need proof. `startPasskeyRegistration` takes the
`password`, or a two-factor `code`. `disableMfa` takes a `code`, and so does
`mfaSetup` when two-factor is already on. `changePassword`, `signOutEverywhere`
and `confirmEmailChange` end every session, this one included: send the user to
sign in again.

Each plan from `getPlans` carries `checkout.ready`, false when checkout for it
would be refused, so a pricing page can leave it out.

Restrict where the key works with the Application's CORS origin allowlist
(Panel → your product → Settings → Allowed origins & IPs); an off-allowlist origin gets
`403 ORIGIN_NOT_ALLOWED`. Reads across users and operator routes require the
secret key on a server. See [api-keys.md → Publishable key](api-keys.md).

---

## See also

- [quickstart.md](quickstart.md) — get an Application and a key first.
- [auth.md](auth.md) — tokens, MFA, the cross-application guard.
- [billing.md](billing.md) — why checkout is asynchronous and what that means
  for your success page.
- [portal.md](portal.md) — if you would rather not build billing UI at all.
- `packages/sdk-react/README.md` — the same surface, in npm-page form.
