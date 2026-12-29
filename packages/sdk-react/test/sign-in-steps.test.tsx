/**
 * What `<SignIn>` does after its first form: the two-factor code step, the
 * emailed code, the passkey button, and how each failure is shown.
 */

import { Component } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SignIn, type SignInProps } from '../src/index.js';
import {
  AWKWARD_BASE64URL,
  AWKWARD_BYTES,
  promptDismissed,
  removeWebAuthn,
  session,
  signedOutApp,
  stubApi,
  stubWebAuthn,
} from './api-stub.js';

const CHALLENGE = { mfaRequired: true, mfaChallengeToken: 'challenge', endUser: {}, mfaChallengeExpiresAt: '' };
const WRONG_CODE = { status: 401, code: 'MFA_CODE_INVALID', message: 'TOTP or backup code did not verify.' };
const CODE_FIELD = 'Authenticator code';

const type = (label: string, value: string): void => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};
const press = (name: string): void => {
  fireEvent.click(screen.getByRole('button', { name }));
};
const field = (label: string): HTMLInputElement => screen.getByLabelText(label);

function show(props: SignInProps): void {
  render(signedOutApp(<SignIn {...props} />));
}

function signInWithPassword(): void {
  type('Email', 'jane@example.com');
  type('Password', 'correct horse');
  press('Sign in');
}

async function openCodeStep(props: SignInProps): Promise<void> {
  show(props);
  signInWithPassword();
  await screen.findByLabelText(CODE_FIELD);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  removeWebAuthn();
});

describe('a password sign-in in the browser', () => {
  it('gives the session to onSuccess once', async () => {
    const sent = stubApi({ 'POST /sign-in': { data: session } });
    const onSuccess = vi.fn();
    show({ onSuccess });
    signInWithPassword();
    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith(session));
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([{ route: 'POST /sign-in', body: { email: 'jane@example.com', password: 'correct horse' } }]);
  });

  it('announces a refusal and marks the fields it is about', async () => {
    stubApi({ 'POST /sign-in': { status: 401, code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' } });
    show({ onSuccess: vi.fn() });
    signInWithPassword();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Invalid email or password.');
    expect(field('Password').getAttribute('aria-invalid')).toBe('true');
    expect(field('Password').getAttribute('aria-describedby')).toBe(alert.id);
    expect(field('Email').value).toBe('jane@example.com');
  });

  it('says it is working and takes no second press meanwhile', async () => {
    let answer: (r: Response) => void = () => undefined;
    const fetchSpy = vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)));
    vi.stubGlobal('fetch', fetchSpy);
    const onSuccess = vi.fn();
    show({ onSuccess });
    signInWithPassword();
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: 'Signing in…' });
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-busy')).toBe('true');
    fireEvent.submit(button.closest('form')!);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await act(async () => answer(new Response(JSON.stringify({ success: true, data: session }))));
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });
});

describe('the two-factor step', () => {
  it('opens on a challenge with the code field focused, and finishes the sign-in once', async () => {
    const sent = stubApi({ 'POST /sign-in': { data: CHALLENGE }, 'POST /mfa-verify': { data: session } });
    const onSuccess = vi.fn();
    await openCodeStep({ onSuccess });
    expect(onSuccess).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field(CODE_FIELD));
    expect(field(CODE_FIELD).autocomplete).toBe('one-time-code');
    expect(field(CODE_FIELD).inputMode).toBe('numeric');

    type(CODE_FIELD, '123 456');
    press('Verify');
    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith(session));
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(sent.at(-1)).toEqual({
      route: 'POST /mfa-verify',
      body: { mfaChallengeToken: 'challenge', code: '123456' },
    });
  });

  it('keeps the step on a wrong code, says why, and returns focus to the field', async () => {
    stubApi({ 'POST /sign-in': { data: CHALLENGE }, 'POST /mfa-verify': [WRONG_CODE, { data: session }] });
    const onSuccess = vi.fn();
    await openCodeStep({ onSuccess });
    type(CODE_FIELD, '000000');
    press('Verify');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(WRONG_CODE.message);
    expect(field(CODE_FIELD).getAttribute('aria-invalid')).toBe('true');
    expect(field(CODE_FIELD).getAttribute('aria-describedby')).toContain(alert.id);
    await waitFor(() => expect(document.activeElement).toBe(field(CODE_FIELD)));

    type(CODE_FIELD, '123456');
    press('Verify');
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
  });

  it.each(['MFA_CHALLENGE_INVALID', 'MFA_CHALLENGE_USED'])('starts again on %s, keeping the address', async (code) => {
    stubApi({ 'POST /sign-in': { data: CHALLENGE }, 'POST /mfa-verify': { status: 401, code, message: 'Expired.' } });
    await openCodeStep({ onSuccess: vi.fn() });
    type(CODE_FIELD, '123456');
    press('Verify');
    expect((await screen.findByRole('alert')).textContent).toContain('timed out');
    expect(field('Email').value).toBe('jane@example.com');
    await waitFor(() => expect(document.activeElement).toBe(field('Email')));
  });

  it('takes a recovery code instead', async () => {
    const sent = stubApi({ 'POST /sign-in': { data: CHALLENGE }, 'POST /mfa-verify': { data: session } });
    await openCodeStep({ onSuccess: vi.fn() });
    press('Use a recovery code instead');
    expect(document.activeElement).toBe(field('Recovery code'));
    expect(field('Recovery code').inputMode).toBe('text');
    type('Recovery code', 'abcde-fghij');
    press('Verify');
    await waitFor(() => expect(sent.at(-1)?.body).toEqual({ mfaChallengeToken: 'challenge', code: 'abcde-fghij' }));
  });
});

describe('two-factor through Server Actions', () => {
  it.each([
    ['@rekey.dev/nextjs', { kind: 'mfa_required' as const, mfaChallengeToken: 'challenge' }],
    ['@rekey.dev/node', { mfaRequired: true as const, mfaChallengeToken: 'challenge' }],
  ])('opens the step on the outcome of %s and sends the code to mfaAction', async (_sdk, outcome) => {
    const action = vi.fn(async () => outcome);
    const mfaAction = vi.fn(async (_formData: FormData) => undefined);
    const onSuccess = vi.fn();
    await openCodeStep({ action, mfaAction, onSuccess });
    type(CODE_FIELD, '123456');
    press('Verify');
    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith(null));
    expect(action).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(mfaAction.mock.calls[0]![0])).toEqual({ mfaChallengeToken: 'challenge', code: '123456' });
  });

  it('shows an error the action returns, and keeps or leaves the step by its code', async () => {
    const mfaAction = vi
      .fn()
      .mockResolvedValueOnce({ error: { code: 'MFA_CODE_INVALID', message: 'That code did not match.' } })
      .mockResolvedValueOnce({ error: { code: 'MFA_CHALLENGE_INVALID', message: 'Expired.' } });
    await openCodeStep({ action: async () => ({ kind: 'mfa_required', mfaChallengeToken: 'challenge' }), mfaAction });
    type(CODE_FIELD, '000000');
    press('Verify');
    expect((await screen.findByRole('alert')).textContent).toBe('That code did not match.');
    press('Verify');
    await screen.findByLabelText('Password');
  });

  it('does not show the text of an error that is not from the API', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    show({ action: async () => Promise.reject(new Error('db host 10.0.0.4 refused')), onSuccess: vi.fn() });
    signInWithPassword();
    expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. Try again.');
    expect(log).toHaveBeenCalled();
  });

  it('lets a Next.js redirect reach the framework', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;push;/dashboard;307;' });
    class Framework extends Component<{ children: React.ReactNode }, { digest?: string }> {
      override state: { digest?: string } = {};
      static getDerivedStateFromError(err: { digest: string }): { digest: string } {
        return { digest: err.digest };
      }
      override render(): React.ReactNode {
        return this.state.digest ?? this.props.children;
      }
    }
    render(
      <Framework>
        <SignIn action={async () => Promise.reject(redirect)} onSuccess={vi.fn()} />
      </Framework>,
    );
    signInWithPassword();
    expect(await screen.findByText(redirect.digest)).not.toBeNull();
  });
});

describe('the passkey button', () => {
  const PASSKEY = 'Sign in with a passkey';
  const started = {
    options: { challenge: AWKWARD_BASE64URL, rpId: 'example.com', allowCredentials: [], userVerification: 'required' },
    expectedChallenge: AWKWARD_BASE64URL,
  };

  it('is hidden without WebAuthn support', () => {
    show({ onSuccess: vi.fn(), passkey: true });
    expect(screen.queryByRole('button', { name: PASSKEY })).toBeNull();
    expect(field('Email').autocomplete).toBe('email');
  });

  it('is hidden unless the prop asks for it', () => {
    stubWebAuthn();
    show({ onSuccess: vi.fn() });
    expect(screen.queryByRole('button', { name: PASSKEY })).toBeNull();
  });

  it('runs the ceremony in unpadded base64url and signs in', async () => {
    const { get } = stubWebAuthn();
    const sent = stubApi({
      'POST /passkey/authenticate/start': { data: started },
      'POST /passkey/authenticate/complete': { data: session },
    });
    const onSuccess = vi.fn();
    show({ onSuccess, passkey: true });
    expect(field('Email').autocomplete).toBe('username webauthn');
    press(PASSKEY);
    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith(session));
    expect(onSuccess).toHaveBeenCalledTimes(1);

    const { publicKey } = (get.mock.calls[0] as unknown as [{ publicKey: PublicKeyCredentialRequestOptions }])[0];
    expect(new Uint8Array(publicKey.challenge as ArrayBuffer)).toEqual(new Uint8Array(AWKWARD_BYTES));
    expect(publicKey).toMatchObject({ rpId: 'example.com', userVerification: 'required' });
    expect(sent.at(-1)?.body).toEqual({
      expectedChallenge: AWKWARD_BASE64URL,
      response: {
        id: AWKWARD_BASE64URL,
        rawId: AWKWARD_BASE64URL,
        type: 'public-key',
        response: {
          authenticatorData: btoa('auth').replace(/=+$/, ''),
          clientDataJSON: btoa('client'),
          signature: AWKWARD_BASE64URL,
          userHandle: btoa('eu_123'),
        },
        clientExtensionResults: {},
      },
    });
  });

  it('says nothing when the person closes the prompt, and gives the button its focus back', async () => {
    const { get } = stubWebAuthn();
    get.mockRejectedValueOnce(promptDismissed());
    stubApi({ 'POST /passkey/authenticate/start': { data: started } });
    const onSuccess = vi.fn();
    show({ onSuccess, passkey: true });
    press(PASSKEY);
    await waitFor(() => expect(get).toHaveBeenCalled());
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: PASSKEY });
    expect(button.disabled).toBe(false);
    expect(document.activeElement).toBe(button);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('shows the refusal when passkeys are off for the Application', async () => {
    stubWebAuthn();
    stubApi({
      'POST /passkey/authenticate/start': { status: 400, code: 'WEBAUTHN_NOT_CONFIGURED', message: 'No passkeys here.' },
    });
    show({ onSuccess: vi.fn(), passkey: true });
    press(PASSKEY);
    expect((await screen.findByRole('alert')).textContent).toBe('No passkeys here.');
  });
});

describe('an emailed code', () => {
  const start = { data: { emailSent: true, expiresInSeconds: 600 } };
  const EMAIL_CODE = 'Code from the email';

  async function requestCode(props: SignInProps): Promise<void> {
    show({ emailCode: true, ...props });
    type('Email', 'jane@example.com');
    press('Email me a code');
    await screen.findByLabelText(EMAIL_CODE);
  }

  it('is offered only when the prop asks for it', () => {
    show({ onSuccess: vi.fn() });
    expect(screen.queryByRole('button', { name: 'Email me a code' })).toBeNull();
  });

  it('asks for the address first', () => {
    const sent = stubApi({});
    show({ emailCode: true, onSuccess: vi.fn() });
    press('Email me a code');
    expect(sent).toEqual([]);
  });

  it('mails a code, takes it in a focused field, and signs in', async () => {
    const sent = stubApi({ 'POST /email-code/start': start, 'POST /email-code/verify': { data: session } });
    const onSuccess = vi.fn();
    await requestCode({ onSuccess });
    expect(document.activeElement).toBe(field(EMAIL_CODE));
    type(EMAIL_CODE, '048213');
    press('Sign in');
    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith(session));
    expect(sent.map((r) => r.body)).toEqual([
      { email: 'jane@example.com' },
      { email: 'jane@example.com', code: '048213' },
    ]);
  });

  it('keeps the step on a wrong code and can send a new one', async () => {
    const sent = stubApi({
      'POST /email-code/start': start,
      'POST /email-code/verify': { status: 401, code: 'SIGN_IN_CODE_INVALID', message: 'That sign-in code is wrong.' },
    });
    await requestCode({ onSuccess: vi.fn() });
    type(EMAIL_CODE, '000000');
    press('Sign in');
    expect((await screen.findByRole('alert')).textContent).toBe('That sign-in code is wrong.');
    press('Send a new code');
    expect((await screen.findByRole('status')).textContent).toContain('Only the most recent code works');
    expect(sent.filter((r) => r.route === 'POST /email-code/start')).toHaveLength(2);
  });

  it('goes on to the two-factor step for an account that has it', async () => {
    stubApi({ 'POST /email-code/start': start, 'POST /email-code/verify': { data: CHALLENGE } });
    await requestCode({ onSuccess: vi.fn() });
    type(EMAIL_CODE, '048213');
    press('Sign in');
    await waitFor(() => expect(document.activeElement).toBe(field(CODE_FIELD)));
  });

  it('warns the developer when nothing receives the session', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    show({ emailCode: true });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('onSuccess'));
  });
});
