'use client';

/**
 * Auth widgets, the drop-in `<SignIn>` / `<SignUp>` / `<UserButton>` family.
 *
 * ── Why these take server actions instead of calling the API ──
 *
 * Not because the browser *can't* reach the API, the signed-out bootstrap
 * routes (sign-up, sign-in, mfa-verify, magic-link, passkey-authenticate,
 * refresh, password reset) accept the Application's publishable key via
 * `requirePublishableOrSecretKey`, and `RekeyBrowserClient` in client.ts is
 * exactly that path. These widgets delegate anyway, because your server is
 * where the httpOnly session cookie lives: a token in JS is a token an XSS can
 * read.
 *
 * So, exactly like Clerk's components talk to Clerk's FAPI, they delegate
 * writes to *your* server: you pass a Server Action (or a route URL) and the
 * widget renders the form/buttons around it. Your action runs `@rekey.dev/node`
 * server-side (with the secret) and rotates the session cookie; the provider
 * then reflects the new user on the next load. Reach for `RekeyBrowserClient`
 * instead when you genuinely have no backend. The exceptions are in `<SignIn>`:
 * a passkey, an emailed code, and a sign-in with no `action` run in the
 * browser, and hand the session to `onSuccess`.
 *
 * Two integration styles, pick per prop:
 *   - `action`: a function (Next.js Server Action) wired to `<form action={…}>`.
 *     Progressive-enhancement friendly; the action does the redirect.
 *   - `*Url`: a string the form POSTs to (classic route handler). Used when you
 *     aren't on the App Router server-action model.
 *
 * Implementation note: each widget is a thin `<Themed>` wrapper around an inner
 * `…Body` component. `useCx()` (which reads the appearance context `<Themed>`
 * provides) is only ever called inside the body, so per-element className
 * overrides resolve correctly.
 */

import * as React from 'react';
import type { AuthResultDto } from '@rekey.dev/shared-types';
import { Alert, BusyButton, describedBy } from './form-parts.js';
import { useUser } from './hooks.js';
import { useOAuthProviders } from './oauth-providers.js';
import { useSignInFlow, type SignInAction, type SignInFlow } from './sign-in-flow.js';
import { EmailCodeStep, MfaStep } from './sign-in-steps.js';
import { Themed, useCx, type AppearanceProp } from './theme.js';
import { browserSupportsPasskeys } from './webauthn.js';

/** A Next.js Server Action bound to a `<form>`, `(formData) => void | Promise<void>`. */
export type FormAction = (formData: FormData) => void | Promise<void>;

/** A provider button descriptor for OAuth sign-in. The `startUrl`/`startAction`
 *  kicks off your server's OAuth redirect for that provider. */
export interface OAuthProvider {
  /** Provider id, e.g. `"google"`, `"github"`. */
  provider: string;
  /** Human label, e.g. `"Continue with Google"`. Defaults from `provider`. */
  label?: string;
  /** Server Action that begins the OAuth dance (returns/redirects to provider). */
  startAction?: FormAction;
  /** Or a URL to navigate to that begins the OAuth dance. */
  startUrl?: string;
}

function titleCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const PROVIDER_PLACEHOLDER = '{provider}';

/** Read through `globalThis`: a browser page with no bundler has no `process` at all. */
function isProductionBuild(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.NODE_ENV === 'production';
}

/**
 * Where a fetched provider's button starts the OAuth flow. Only used when
 * `oauthProviders` is not passed, see `SignInProps.oauthStartUrl`.
 */
interface OAuthStartTarget {
  oauthStartUrl?: string;
  oauthStartAction?: FormAction;
}

/**
 * The buttons to render: the `oauthProviders` prop when given, otherwise the
 * Application's enabled providers, fetched once a start target says where each
 * button should go. With neither, no buttons, as before the fetch existed.
 */
function useResolvedOAuthProviders(
  explicit: OAuthProvider[] | undefined,
  { oauthStartUrl, oauthStartAction }: OAuthStartTarget,
): OAuthProvider[] {
  const shouldFetch = explicit === undefined && (oauthStartUrl !== undefined || oauthStartAction !== undefined);
  const fetched = useOAuthProviders({ enabled: shouldFetch });
  const startUrlMissesPlaceholder =
    shouldFetch && oauthStartAction === undefined && !(oauthStartUrl ?? '').includes(PROVIDER_PLACEHOLDER);
  React.useEffect(() => {
    if (startUrlMissesPlaceholder && !isProductionBuild()) {
      console.warn(
        `@rekey.dev/react: oauthStartUrl "${oauthStartUrl}" has no ${PROVIDER_PLACEHOLDER}, so every ` +
          `OAuth button would start the same URL. Write it as e.g. "/oauth/${PROVIDER_PLACEHOLDER}/start".`,
      );
    }
  }, [startUrlMissesPlaceholder, oauthStartUrl]);
  if (explicit !== undefined) return explicit;
  if (!fetched) return [];
  return fetched.map((p) => ({
    provider: p.id,
    label: `Continue with ${p.name}`,
    ...(oauthStartAction !== undefined
      ? { startAction: oauthStartAction }
      : { startUrl: (oauthStartUrl ?? '').replaceAll(PROVIDER_PLACEHOLDER, encodeURIComponent(p.id)) }),
  }));
}

/** Shared OAuth button list. Renders one button per configured provider. */
function OAuthButtons({ providers }: { providers: OAuthProvider[] }): React.JSX.Element | null {
  const cx = useCx();
  if (providers.length === 0) return null;
  return (
    <div className="rekey-oauth-list">
      {providers.map((p) => {
        const label = p.label ?? `Continue with ${titleCase(p.provider)}`;
        if (p.startAction) {
          return (
            <form key={p.provider} action={p.startAction}>
              <input type="hidden" name="provider" value={p.provider} />
              <button
                type="submit"
                className={cx('rekey-btn rekey-btn-secondary rekey-btn-block', 'buttonSecondary')}
              >
                {label}
              </button>
            </form>
          );
        }
        return (
          <a
            key={p.provider}
            href={p.startUrl ?? '#'}
            className={cx('rekey-btn rekey-btn-secondary rekey-btn-block', 'buttonSecondary')}
          >
            {label}
          </a>
        );
      })}
    </div>
  );
}

/** Form props spread helper, prefer the Server Action, else POST to the URL. */
function formProps(action?: FormAction | SignInAction, url?: string): { action: FormAction } | { action: string; method: 'post' } | Record<string, never> {
  if (action) return { action: action as FormAction };
  if (url) return { action: url, method: 'post' };
  return {};
}

// ---------------------------------------------------------------------------
// <SignIn>
// ---------------------------------------------------------------------------

export interface SignInProps {
  /**
   * Server Action for email+password sign-in. Reads `email` + `password` from
   * FormData. With `mfaAction` or `onSuccess` set it may return a
   * `SignInActionResult`: a two-factor challenge opens the code step, and an
   * `error` is shown in the card.
   */
  action?: SignInAction;
  /** Or a route URL the form POSTs to. The code step cannot open from a POST; use `action`. */
  actionUrl?: string;
  /**
   * Server Action that finishes a sign-in with a two-factor code. Reads
   * `mfaChallengeToken` + `code` from FormData and sets your session cookie.
   * Without it the code is checked from the browser and `onSuccess` gets the session.
   */
  mfaAction?: SignInAction;
  /**
   * Called once when the user is signed in. The argument is the session, with
   * its tokens, when the browser signed them in (a passkey, an emailed code, or
   * no `action`): hand it to your server for an httpOnly cookie. It is `null`
   * when your Server Action did, and holds the cookie already.
   */
  onSuccess?: (session: AuthResultDto | null) => void | Promise<void>;
  /**
   * Offer "Sign in with a passkey" where the browser supports it. The browser
   * cannot read whether the Application has passkeys on, so set this when you
   * have turned them on in the panel. Needs `onSuccess` and the publishable key.
   */
  passkey?: boolean;
  /**
   * Offer "Email me a code", which mails a 6-digit sign-in code. It works when
   * the `magic_link` method is on. Needs `onSuccess` and the publishable key.
   */
  emailCode?: boolean;
  /** Magic-link Server Action (reads `email`). Renders the magic-link affordance when set. */
  magicLinkAction?: FormAction;
  /** Or a magic-link route URL. */
  magicLinkUrl?: string;
  /**
   * OAuth providers to render as buttons. Omit it and set `oauthStartUrl` or
   * `oauthStartAction` to render the providers enabled on the Application
   * instead, fetched with the publishable key from `<RekeyProvider>`.
   */
  oauthProviders?: OAuthProvider[];
  /**
   * Start URL for each fetched provider, with `{provider}` replaced by its id,
   * e.g. `"/api/auth/oauth/{provider}/start"`. Ignored when `oauthProviders` is set.
   */
  oauthStartUrl?: string;
  /**
   * Server Action that starts OAuth for a fetched provider. It receives the
   * provider id as the `provider` form field. Ignored when `oauthProviders` is set.
   */
  oauthStartAction?: FormAction;
  /** Link target for "Create account". Omit to hide. */
  signUpUrl?: string;
  /** Link target for "Forgot password?". Omit to hide. */
  forgotPasswordUrl?: string;
  /** Error message to surface (e.g. mapped from `?error=` after a failed POST). */
  error?: React.ReactNode;
  /** Heading. */
  title?: string;
  subtitle?: string;
  appearance?: AppearanceProp;
  className?: string;
}

/** False while server-rendering and on the first client render, so hydration matches. */
function usePasskeySupport(): boolean {
  const [supported, setSupported] = React.useState(false);
  React.useEffect(() => setSupported(browserSupportsPasskeys()), []);
  return supported;
}

function useMissingOnSuccessWarning({ passkey, emailCode, onSuccess }: SignInProps): void {
  const sessionIsDropped = Boolean(passkey || emailCode) && !onSuccess;
  React.useEffect(() => {
    if (sessionIsDropped && !isProductionBuild()) {
      console.warn(
        '@rekey.dev/react: <SignIn passkey> and <SignIn emailCode> sign the user in from the browser. ' +
          'Pass onSuccess to receive the session, or it is lost.',
      );
    }
  }, [sessionIsDropped]);
}

function SignInBody(props: SignInProps): React.JSX.Element {
  const flow = useSignInFlow(props);
  useMissingOnSuccessWarning(props);
  const { step } = flow;
  if (step.name === 'mfa') return <MfaStep flow={flow} />;
  if (step.name === 'email-code') return <EmailCodeStep flow={flow} email={step.email} />;
  return <SignInStart {...props} flow={flow} />;
}

function SignInStart({ flow, ...props }: SignInProps & { flow: SignInFlow }): React.JSX.Element {
  const cx = useCx();
  const {
    action, actionUrl, mfaAction, onSuccess, magicLinkAction, magicLinkUrl,
    signUpUrl, forgotPasswordUrl, title = 'Sign in', subtitle,
  } = props;
  const id = React.useId();
  const emailField = React.useRef<HTMLInputElement>(null);
  const oauthProviders = useResolvedOAuthProviders(props.oauthProviders, props);
  const offersPasskey = usePasskeySupport() && props.passkey === true;
  const handledHere = Boolean(mfaAction || onSuccess) && !actionUrl;
  const waiting = flow.task !== null;
  const error = flow.error?.message ?? (waiting ? null : props.error);
  const wrongCredentials = flow.error?.code === 'INVALID_CREDENTIALS';
  const fieldState = {
    'aria-invalid': wrongCredentials || undefined,
    'aria-describedby': describedBy(wrongCredentials && `${id}-error`),
  };

  const cameBack = React.useRef(flow.email !== '' || flow.error !== null);
  React.useEffect(() => {
    if (cameBack.current) emailField.current?.focus();
  }, []);

  function onSubmit(e: React.FormEvent<HTMLFormElement>): void {
    e.preventDefault();
    flow.submitPassword(new FormData(e.currentTarget));
  }

  return (
    <div className={cx('rekey-card', 'card')}>
      <div className={cx('rekey-header', 'header')}>
        <h1 className={cx('rekey-title', 'title')}>{title}</h1>
        {subtitle && <p className={cx('rekey-subtitle', 'subtitle')}>{subtitle}</p>}
      </div>

      <Alert kind="error" id={`${id}-error`}>{error}</Alert>

      {offersPasskey && (
        <BusyButton
          block busy={flow.task === 'passkey'} busyLabel="Waiting for your passkey…"
          disabled={waiting} onClick={flow.startPasskey}
        >
          Sign in with a passkey
        </BusyButton>
      )}
      <OAuthButtons providers={oauthProviders} />
      {(offersPasskey || oauthProviders.length > 0) && <div className={cx('rekey-divider', 'divider')}>or</div>}

      {/* method="post" keeps the password out of the URL if the form is sent before the page has hydrated. */}
      <form
        {...(handledHere && !action ? { method: 'post' } : formProps(action, actionUrl))}
        {...(handledHere && { onSubmit })}
        className="rekey-stack"
      >
        <div className="rekey-field">
          <label className={cx('rekey-label', 'label')} htmlFor="rekey-signin-email">Email</label>
          <input
            {...fieldState}
            ref={emailField}
            id="rekey-signin-email" name="email" type="email" required defaultValue={flow.email}
            autoComplete={offersPasskey ? 'username webauthn' : 'email'}
            placeholder="you@example.com" className={cx('rekey-input', 'input')}
          />
        </div>
        <div className="rekey-field">
          <label className={cx('rekey-label', 'label')} htmlFor="rekey-signin-password">Password</label>
          <input
            {...fieldState}
            id="rekey-signin-password" name="password" type="password" required autoComplete="current-password"
            placeholder="Your password" className={cx('rekey-input', 'input')}
          />
        </div>
        <BusyButton
          type="submit" variant="primary" block
          busy={flow.task === 'password'} busyLabel="Signing in…" disabled={waiting}
        >
          Sign in
        </BusyButton>
        {props.emailCode && (
          <BusyButton
            block busy={flow.task === 'email-code-start'} busyLabel="Sending…" disabled={waiting}
            onClick={() => {
              const field = emailField.current;
              if (field?.reportValidity()) flow.startEmailCode(field.value.trim());
            }}
          >
            Email me a code
          </BusyButton>
        )}
      </form>

      {(magicLinkAction || magicLinkUrl) && (
        <>
          <div className={cx('rekey-divider', 'divider')}>or</div>
          <form {...formProps(magicLinkAction, magicLinkUrl)} className="rekey-field">
            <label className={cx('rekey-label', 'label')} htmlFor={`${id}-link-email`}>
              Email for a sign-in link
            </label>
            <div className="rekey-row">
              <input
                id={`${id}-link-email`} name="email" type="email" required autoComplete="email"
                placeholder="you@example.com" className={cx('rekey-input', 'input')}
              />
              <button
                type="submit" className={cx('rekey-btn rekey-btn-secondary', 'buttonSecondary')}
                style={{ flexShrink: 0 }}
              >
                Email me a link
              </button>
            </div>
          </form>
        </>
      )}

      {(signUpUrl || forgotPasswordUrl) && (
        <div className={cx('rekey-footer', 'footer')}>
          {signUpUrl && <a className="rekey-link" href={signUpUrl}>Create account</a>}
          {signUpUrl && forgotPasswordUrl && ' · '}
          {forgotPasswordUrl && <a className="rekey-link" href={forgotPasswordUrl}>Forgot password?</a>}
        </div>
      )}
    </div>
  );
}

/**
 * Drop-in sign-in card: email + password, and optionally a passkey, an emailed
 * code, a magic link and OAuth. Delegates the password sign-in to your server
 * (`action` / `actionUrl`), or signs in from the browser with the publishable
 * key when you pass only `onSuccess`.
 *
 * An account with two-factor on needs a second step. Pass `mfaAction` and
 * return what `signIn()` returned from `action`: the card then asks for the
 * authenticator or recovery code.
 *
 * OAuth buttons come from `oauthProviders` when you pass it. Otherwise, with
 * `oauthStartUrl` or `oauthStartAction` set, the card shows whichever providers
 * the Application has enabled in the panel, so enabling one there is enough.
 *
 * @example (Next.js App Router)
 * ```tsx
 * import { signInAction, magicLinkAction } from "@/lib/actions";
 * <SignIn
 *   action={signInAction}
 *   magicLinkAction={magicLinkAction}
 *   oauthProviders={[{ provider: "google", startAction: startGoogle }]}
 *   signUpUrl="/signup"
 *   forgotPasswordUrl="/forgot-password"
 * />
 *
 * // Buttons for every provider enabled on the Application, each starting
 * // `startOAuth` in one Server Action that reads `formData.get("provider")`.
 * <SignIn action={signInAction} oauthStartAction={startOAuthAction} />
 *
 * // Two-factor on your server, and a passkey or an emailed code from the browser.
 * <SignIn action={signInAction} mfaAction={mfaAction} passkey emailCode onSuccess={saveSession} />
 * ```
 */
export function SignIn(props: SignInProps): React.JSX.Element {
  return (
    <Themed appearance={props.appearance} className={props.className}>
      <SignInBody {...props} />
    </Themed>
  );
}

// ---------------------------------------------------------------------------
// <SignUp>
// ---------------------------------------------------------------------------

export interface SignUpProps {
  /** Server Action for sign-up. Reads `email` + `password` from FormData. */
  action?: FormAction;
  /** Or a route URL the form POSTs to. */
  actionUrl?: string;
  /** OAuth providers to render as buttons. See `SignInProps.oauthProviders`. */
  oauthProviders?: OAuthProvider[];
  /** See `SignInProps.oauthStartUrl`. */
  oauthStartUrl?: string;
  /** See `SignInProps.oauthStartAction`. */
  oauthStartAction?: FormAction;
  /** Link target for "Already have an account?". Omit to hide. */
  signInUrl?: string;
  /** Error message to surface. */
  error?: React.ReactNode;
  title?: string;
  subtitle?: string;
  appearance?: AppearanceProp;
  className?: string;
}

function SignUpBody(props: SignUpProps): React.JSX.Element {
  const cx = useCx();
  const {
    action, actionUrl, signInUrl, error,
    title = 'Create your account', subtitle,
  } = props;
  const oauthProviders = useResolvedOAuthProviders(props.oauthProviders, props);
  return (
    <div className={cx('rekey-card', 'card')}>
      <div className={cx('rekey-header', 'header')}>
        <h1 className={cx('rekey-title', 'title')}>{title}</h1>
        {subtitle && <p className={cx('rekey-subtitle', 'subtitle')}>{subtitle}</p>}
      </div>

      <Alert kind="error">{error}</Alert>

      <OAuthButtons providers={oauthProviders} />
      {oauthProviders.length > 0 && <div className={cx('rekey-divider', 'divider')}>or</div>}

      <form {...formProps(action, actionUrl)} className="rekey-stack">
        <div className="rekey-field">
          <label className={cx('rekey-label', 'label')} htmlFor="rekey-signup-email">Email</label>
          <input
            id="rekey-signup-email" name="email" type="email" required autoComplete="email"
            placeholder="you@example.com" className={cx('rekey-input', 'input')}
          />
        </div>
        <div className="rekey-field">
          <label className={cx('rekey-label', 'label')} htmlFor="rekey-signup-password">Password</label>
          <input
            id="rekey-signup-password" name="password" type="password" required autoComplete="new-password"
            placeholder="Choose a strong password" className={cx('rekey-input', 'input')}
          />
        </div>
        <button type="submit" className={cx('rekey-btn rekey-btn-primary rekey-btn-block', 'buttonPrimary')}>
          Create account
        </button>
      </form>

      {signInUrl && (
        <div className={cx('rekey-footer', 'footer')}>
          Already have an account? <a className="rekey-link" href={signInUrl}>Sign in</a>
        </div>
      )}
    </div>
  );
}

/**
 * Drop-in sign-up card. Like `<SignIn>` but posts to your sign-up action.
 *
 * @example
 * ```tsx
 * <SignUp action={signUpAction} signInUrl="/login" />
 * ```
 */
export function SignUp(props: SignUpProps): React.JSX.Element {
  return (
    <Themed appearance={props.appearance} className={props.className}>
      <SignUpBody {...props} />
    </Themed>
  );
}

// ---------------------------------------------------------------------------
// Button helpers: <SignInButton> / <SignUpButton> / <SignOutButton>
// ---------------------------------------------------------------------------

export interface NavButtonProps {
  /** Where to send the user (your sign-in/up page). */
  url?: string;
  /** Or a Server Action (e.g. sign-out) to invoke instead of navigating. */
  action?: FormAction;
  children?: React.ReactNode;
  appearance?: AppearanceProp;
  className?: string;
  /** Visual variant. */
  variant?: 'primary' | 'secondary' | 'danger';
}

function NavButtonBody({
  url, action, children, variant, fallbackLabel,
}: NavButtonProps & { variant: 'primary' | 'secondary' | 'danger'; fallbackLabel: string }): React.JSX.Element {
  const cx = useCx();
  const slot = variant === 'primary' ? 'buttonPrimary' : variant === 'danger' ? 'buttonDanger' : 'buttonSecondary';
  const klass = cx(`rekey-btn rekey-btn-${variant}`, slot);
  const label = children ?? fallbackLabel;
  return action ? (
    <form action={action}>
      <button type="submit" className={klass}>{label}</button>
    </form>
  ) : (
    <a href={url ?? '#'} className={klass}>{label}</a>
  );
}

function NavButton(props: NavButtonProps & { variant: 'primary' | 'secondary' | 'danger'; fallbackLabel: string }): React.JSX.Element {
  return (
    <Themed appearance={props.appearance} className={props.className} style={{ display: 'inline-block' }}>
      <NavButtonBody {...props} />
    </Themed>
  );
}

/** A button that navigates to your sign-in page. */
export function SignInButton(props: NavButtonProps): React.JSX.Element {
  return <NavButton {...props} variant={props.variant ?? 'primary'} fallbackLabel="Sign in" />;
}

/** A button that navigates to your sign-up page. */
export function SignUpButton(props: NavButtonProps): React.JSX.Element {
  return <NavButton {...props} variant={props.variant ?? 'secondary'} fallbackLabel="Sign up" />;
}

/** A button (form) that invokes your sign-out Server Action. */
export function SignOutButton(props: NavButtonProps): React.JSX.Element {
  return <NavButton {...props} variant={props.variant ?? 'secondary'} fallbackLabel="Sign out" />;
}

// ---------------------------------------------------------------------------
// <UserButton>
// ---------------------------------------------------------------------------

export interface UserButtonProps {
  /** Sign-out Server Action. Rendered as the menu's "Sign out" item. */
  signOutAction?: FormAction;
  /** Or a sign-out route URL. */
  signOutUrl?: string;
  /** "Manage account" link target (e.g. /account). Omit to hide. */
  manageAccountUrl?: string;
  /** "Active sessions / devices" link target. Omit to hide. */
  sessionsUrl?: string;
  /** Extra menu items, rendered above sign-out. */
  extraItems?: Array<{ label: string; href?: string; onClick?: () => void }>;
  appearance?: AppearanceProp;
  className?: string;
}

function UserButtonBody({
  signOutAction, signOutUrl, manageAccountUrl, sessionsUrl, extraItems = [],
}: UserButtonProps): React.JSX.Element | null {
  const { user, signedIn, loading } = useUser();
  const cx = useCx();
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    if (!open) return;
    function onDoc(e: MouseEvent): void {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  if (loading || !signedIn || !user) return null;
  const initial = (user.email?.[0] ?? '?').toUpperCase();

  return (
    <div className="rekey-userbtn" ref={ref}>
      <button
        type="button"
        className={cx('rekey-avatar', 'avatar')}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Account menu"
        onClick={() => setOpen((v) => !v)}
      >
        {initial}
      </button>
      {open && (
        <div className={cx('rekey-menu', 'menu')} role="menu">
          <div className="rekey-menu-head">
            <div className="rekey-menu-head-email">{user.email}</div>
          </div>
          {manageAccountUrl && (
            <a className={cx('rekey-menu-item', 'menuItem')} href={manageAccountUrl} role="menuitem">
              Manage account
            </a>
          )}
          {sessionsUrl && (
            <a className={cx('rekey-menu-item', 'menuItem')} href={sessionsUrl} role="menuitem">
              Sessions &amp; devices
            </a>
          )}
          {extraItems.map((it, i) =>
            it.href ? (
              <a key={i} className={cx('rekey-menu-item', 'menuItem')} href={it.href} role="menuitem">
                {it.label}
              </a>
            ) : (
              <button
                key={i} type="button" className={cx('rekey-menu-item', 'menuItem')}
                role="menuitem" onClick={it.onClick}
              >
                {it.label}
              </button>
            ),
          )}
          {signOutAction ? (
            <form action={signOutAction}>
              <button
                type="submit" className={cx('rekey-menu-item rekey-menu-item-danger', 'menuItem')}
                role="menuitem"
              >
                Sign out
              </button>
            </form>
          ) : (
            <a
              className={cx('rekey-menu-item rekey-menu-item-danger', 'menuItem')}
              href={signOutUrl ?? '#'} role="menuitem"
            >
              Sign out
            </a>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Avatar + dropdown menu for the signed-in user.
 * Renders nothing when signed out. The avatar shows the user's email initial.
 *
 * @example
 * ```tsx
 * <UserButton
 *   manageAccountUrl="/account"
 *   sessionsUrl="/account#sessions"
 *   signOutAction={signOutAction}
 * />
 * ```
 */
export function UserButton(props: UserButtonProps): React.JSX.Element | null {
  const { signedIn, loading } = useUser();
  // Skip the themed wrapper entirely when signed out, avoids injecting an empty
  // root node into the header.
  if (loading || !signedIn) return null;
  return (
    <Themed appearance={props.appearance} className={props.className} style={{ display: 'inline-block' }}>
      <UserButtonBody {...props} />
    </Themed>
  );
}
