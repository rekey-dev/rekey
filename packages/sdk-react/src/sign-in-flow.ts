'use client';

/**
 * What happens between the first form of `<SignIn>` and a finished sign-in:
 * the emailed code, the two-factor code, and the errors along the way. The
 * views in `sign-in-steps.tsx` and `auth-components.tsx` render it.
 */

import * as React from 'react';
import type { AuthResultDto, SignInOutcomeDto } from '@rekey.dev/shared-types';
import { RekeyError } from '@rekey.dev/shared-types/error';
import type { RekeyBrowserClient } from './client.js';
import { useOptionalRekeyContext } from './context.js';
import { toFormError, type FormError } from './form-parts.js';
import { isPasskeyPromptDismissed, signInWithPasskey } from './webauthn.js';

/**
 * What a `<SignIn>` Server Action may return. Returning nothing means the user
 * is signed in. `signIn()` from `@rekey.dev/nextjs/server` and from
 * `@rekey.dev/node` both return a shape accepted here when the account has
 * two-factor on. Return `error` for a refusal: Next.js hides the message of an
 * error that a Server Action throws in production.
 */
export type SignInActionResult =
  | { mfaRequired: true; mfaChallengeToken: string }
  | { kind: 'mfa_required'; mfaChallengeToken: string }
  | { mfaRequired: false }
  | { kind: 'session' }
  | { error: { message: string; code?: string } };

/** A Server Action for `<SignIn>`: like `FormAction`, and it may return a `SignInActionResult`. */
export type SignInAction = (
  formData: FormData,
) => void | SignInActionResult | Promise<void | SignInActionResult>;

export type SignInStep =
  | { name: 'start' }
  | { name: 'mfa'; mfaChallengeToken: string }
  | { name: 'email-code'; email: string };

/** Which button is working, so only that one says so while all of them wait. */
export type SignInTask = 'password' | 'passkey' | 'email-code-start' | 'email-code-verify' | 'mfa';

export interface SignInFlowOptions {
  action?: SignInAction;
  mfaAction?: SignInAction;
  onSuccess?: (session: AuthResultDto | null) => void | Promise<void>;
}

export interface SignInFlow {
  step: SignInStep;
  task: SignInTask | null;
  error: FormError | null;
  notice: string | null;
  /** The address last typed, so going back does not lose it. */
  email: string;
  submitPassword: (formData: FormData) => void;
  submitMfaCode: (code: string) => void;
  startEmailCode: (email: string, again?: boolean) => void;
  submitEmailCode: (code: string) => void;
  startPasskey: () => void;
  goBack: () => void;
  clearError: () => void;
}

const CHALLENGE_OVER = new Set(['MFA_CHALLENGE_INVALID', 'MFA_CHALLENGE_USED', 'MFA_CHALLENGE_WRONG_APPLICATION']);
const CHALLENGE_OVER_MESSAGE = 'Your sign-in attempt timed out. Sign in again to get a new code prompt.';

/** A refused result from a Server Action, given the same class as an API refusal. */
function throwIfRefused(result: SignInActionResult | void): void {
  if (result && 'error' in result) {
    throw new RekeyError({ code: result.error.code ?? 'SIGN_IN_FAILED', message: result.error.message });
  }
}

function challengeIn(result: SignInActionResult | SignInOutcomeDto | void): string | null {
  if (!result) return null;
  if ('mfaRequired' in result && result.mfaRequired) return result.mfaChallengeToken;
  if ('kind' in result && result.kind === 'mfa_required') return result.mfaChallengeToken;
  return null;
}

/** Next.js signals `redirect()` and `notFound()` by throwing. Its boundaries must catch them. */
function isNextNavigation(err: unknown): boolean {
  const digest = (err as { digest?: unknown } | null)?.digest;
  return typeof digest === 'string' && digest.startsWith('NEXT_');
}

function missingProvider(): RekeyError {
  return new RekeyError({
    code: 'CONFIG_MISSING_PROVIDER',
    message: '@rekey.dev/react: this way to sign in needs <RekeyProvider publishableKey="rp_pub_…">.',
    fix: 'Wrap <SignIn> in <RekeyProvider> with your publishable key.',
  });
}

export function useSignInFlow({ action, mfaAction, onSuccess }: SignInFlowOptions): SignInFlow {
  const rekey = useOptionalRekeyContext();
  const [step, setStep] = React.useState<SignInStep>({ name: 'start' });
  const [task, setTask] = React.useState<SignInTask | null>(null);
  const [error, setError] = React.useState<FormError | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [email, setEmail] = React.useState('');
  const [navigation, setNavigation] = React.useState<{ thrown: unknown } | null>(null);
  const working = React.useRef(false);
  if (navigation) throw navigation.thrown;

  function browserClient(): RekeyBrowserClient {
    if (!rekey) throw missingProvider();
    return rekey.client;
  }

  function goTo(next: SignInStep): void {
    setStep(next);
    setError(null);
    setNotice(null);
  }

  async function finishOnServer(): Promise<void> {
    await rekey?.refresh();
    await onSuccess?.(null);
  }

  async function finishInBrowser(outcome: SignInOutcomeDto): Promise<void> {
    if (outcome.mfaRequired) goTo({ name: 'mfa', mfaChallengeToken: outcome.mfaChallengeToken });
    else await onSuccess?.(outcome);
  }

  async function run(name: SignInTask, work: () => Promise<void>): Promise<void> {
    if (working.current) return;
    working.current = true;
    setTask(name);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (err) {
      if (isNextNavigation(err)) setNavigation({ thrown: err });
      else if (name === 'passkey' && isPasskeyPromptDismissed(err)) return;
      else if (name === 'mfa' && err instanceof RekeyError && CHALLENGE_OVER.has(err.code)) {
        goTo({ name: 'start' });
        setError({ code: err.code, message: CHALLENGE_OVER_MESSAGE });
      } else setError(toFormError(err));
    } finally {
      working.current = false;
      setTask(null);
    }
  }

  return {
    step,
    task,
    error,
    notice,
    email,
    submitPassword: (formData) => {
      const typed = String(formData.get('email') ?? '').trim();
      setEmail(typed);
      void run('password', async () => {
        if (!action) {
          const password = String(formData.get('password') ?? '');
          return finishInBrowser(await browserClient().signIn({ email: typed, password }));
        }
        const result = await action(formData);
        throwIfRefused(result);
        const mfaChallengeToken = challengeIn(result);
        if (mfaChallengeToken) goTo({ name: 'mfa', mfaChallengeToken });
        else await finishOnServer();
      });
    },
    submitMfaCode: (code) => {
      if (step.name !== 'mfa') return;
      const { mfaChallengeToken } = step;
      void run('mfa', async () => {
        if (!mfaAction) return finishInBrowser(await browserClient().mfaVerify({ mfaChallengeToken, code }));
        const formData = new FormData();
        formData.set('mfaChallengeToken', mfaChallengeToken);
        formData.set('code', code);
        throwIfRefused(await mfaAction(formData));
        await finishOnServer();
      });
    },
    startEmailCode: (address, again = false) => {
      setEmail(address);
      void run('email-code-start', async () => {
        await browserClient().startEmailCode({ email: address });
        if (again) setNotice('New code requested. Only the most recent code works.');
        else goTo({ name: 'email-code', email: address });
      });
    },
    submitEmailCode: (code) => {
      if (step.name !== 'email-code') return;
      const { email: address } = step;
      void run('email-code-verify', async () =>
        finishInBrowser(await browserClient().verifyEmailCode({ email: address, code })),
      );
    },
    startPasskey: () => {
      void run('passkey', async () => finishInBrowser(await signInWithPasskey(browserClient())));
    },
    goBack: () => goTo({ name: 'start' }),
    clearError: () => setError(null),
  };
}
