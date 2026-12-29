/**
 * `<UserProfile>`: what each section does through the API, when it hides, and
 * what the user is told when a change ends their session.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { UserProfile, type UserProfileProps } from '../src/index.js';
import {
  AWKWARD_BASE64URL,
  page,
  promptDismissed,
  removeWebAuthn,
  signedInApp,
  signedOutApp,
  stubApi,
  stubWebAuthn,
} from './api-stub.js';
import { fakeUser } from './helpers.js';

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0 Safari/537.36';
const FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; rv:130.0) Gecko/20100101 Firefox/130.0';
const OFF = { data: { enabled: false, remainingBackupCodes: null, policy: 'optional' } };
const ON = { data: { enabled: true, remainingBackupCodes: 9, policy: 'optional' } };
const me = (hasPassword = true): { data: unknown } => ({ data: { ...fakeUser, hasPassword } });
const ok = { data: { ok: true } };

const type = (label: string, value: string): void => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};
const press = (name: string | RegExp): void => {
  fireEvent.click(screen.getByRole('button', { name }));
};
const pressWhenShown = async (name: string | RegExp): Promise<void> => {
  fireEvent.click(await screen.findByRole('button', { name }));
};
const section = (name: string): Promise<HTMLElement> => screen.findByRole('region', { name });

function show(props: UserProfileProps): void {
  render(signedInApp(<UserProfile {...props} />));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  removeWebAuthn();
});

describe('which sections show', () => {
  it('renders nothing when signed out', () => {
    stubApi({});
    const { container } = render(signedOutApp(<UserProfile />));
    expect(container.textContent).toBe('');
  });

  it('shows profile, two-factor and sessions by default, and passkeys only when asked', async () => {
    stubApi({ 'GET /me': me(), 'GET /mfa/status': OFF, 'GET /sessions': page([]) });
    show({});
    await section('Two-factor');
    expect(screen.getAllByRole('region').map((r) => within(r).getByRole('heading').textContent)).toEqual([
      'Profile',
      'Two-factor',
      'Where you are signed in',
    ]);
  });

  it('hides two-factor when the Application has it off', async () => {
    const sent = stubApi({
      'GET /me': me(),
      'GET /mfa/status': { data: { enabled: false, remainingBackupCodes: null, policy: 'off' } },
    });
    show({ sections: ['profile', 'two-factor'] });
    await screen.findByLabelText('Current password');
    expect(sent.some((r) => r.route === 'GET /mfa/status')).toBe(true);
    expect(screen.queryByRole('region', { name: 'Two-factor' })).toBeNull();
  });

  it('shows a load that failed, and loads it again on request', async () => {
    stubApi({ 'GET /me': me(), 'GET /mfa/status': [{ status: 503, code: 'DOWN', message: 'Try later.' }, OFF] });
    show({ sections: ['two-factor'] });
    expect((await screen.findByRole('alert')).textContent).toBe('Try later.');
    press('Try again');
    expect(await screen.findByRole('button', { name: 'Set up two-factor' })).not.toBeNull();
  });
});

describe('the profile section', () => {
  it('changes the password, then says the session ended and calls onSessionEnded', async () => {
    const sent = stubApi({
      'GET /me': [me(), me(), { status: 401, code: 'USER_TOKEN_INVALID', message: 'Ended.' }],
      'POST /change-password': ok,
    });
    const onSessionEnded = vi.fn();
    show({ sections: ['profile'], signInUrl: '/login', onSessionEnded });
    await screen.findByLabelText('Current password');
    expect(screen.getByText('jane@example.com')).not.toBeNull();
    type('Current password', 'old one');
    type('New password', 'new one');
    press('Change password');
    expect((await screen.findByRole('status')).textContent).toContain('Sign in again');
    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/login');
    expect(onSessionEnded).toHaveBeenCalledTimes(1);
    expect(sent.find((r) => r.route === 'POST /change-password')?.body).toEqual({
      currentPassword: 'old one',
      newPassword: 'new one',
    });
  });

  it.each([
    ['INVALID_CREDENTIALS', 'Current password'],
    ['PASSWORD_TOO_SHORT', 'New password'],
  ])('points at the field %s is about', async (code, label) => {
    stubApi({ 'GET /me': me(), 'POST /change-password': { status: 400, code, message: 'Refused.' } });
    show({ sections: ['profile'] });
    await screen.findByLabelText('Current password');
    type('Current password', 'a');
    type('New password', 'b');
    press('Change password');
    const alert = await screen.findByRole('alert');
    const field = screen.getByLabelText(label);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(field.getAttribute('aria-describedby')).toContain(alert.id);
    await waitFor(() => expect(document.activeElement).toBe(field));
  });

  it('offers no password change to an account without a password', async () => {
    stubApi({ 'GET /me': me(false) });
    show({ sections: ['profile'] });
    expect(await screen.findByText('This account signs in without a password.')).not.toBeNull();
    expect(screen.queryByLabelText('Current password')).toBeNull();
  });
});

describe('the two-factor section', () => {
  const setUp = {
    data: { otpauthUrl: 'otpauth://totp/Acme:jane?secret=JBSWY3DP&issuer=Acme', backupCodes: ['aaaaa-11111', 'bbbbb-22222'], warning: '' },
  };

  it('sets up, confirms with a code, and shows the recovery codes once', async () => {
    const sent = stubApi({
      'GET /me': me(),
      'GET /mfa/status': [OFF, ON],
      'POST /mfa/setup': setUp,
      'POST /mfa/setup-confirm': [{ status: 422, code: 'MFA_CODE_INVALID', message: 'Did not verify.' }, ok],
    });
    show({ sections: ['two-factor'] });
    await pressWhenShown('Set up two-factor');
    expect(await screen.findByText('JBSWY3DP')).not.toBeNull();
    expect(screen.getByRole('link').getAttribute('href')).toBe(setUp.data.otpauthUrl);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Set up two-factor' }));
    expect(screen.queryByText('aaaaa-11111')).toBeNull();

    const CODE = '6-digit code from your app';
    type(CODE, '000000');
    press('Turn on two-factor');
    expect((await screen.findByRole('alert')).textContent).toBe('Did not verify.');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText(CODE)));

    type(CODE, '123 456');
    press('Turn on two-factor');
    const codes = await screen.findByRole('list', { name: 'Recovery codes' });
    expect(within(codes).getAllByRole('listitem').map((li) => li.textContent)).toEqual(setUp.data.backupCodes);
    expect(sent.filter((r) => r.route === 'POST /mfa/setup-confirm').at(-1)?.body).toEqual({ code: '123456' });

    press('I have saved these');
    expect((await section('Two-factor')).textContent).toContain('You have 9 recovery codes left.');
    expect(screen.queryByText('aaaaa-11111')).toBeNull();
  });

  it('turns off with a code', async () => {
    const sent = stubApi({ 'GET /me': me(), 'GET /mfa/status': [ON, OFF], 'POST /mfa/disable': { data: { disabled: true } } });
    show({ sections: ['two-factor'] });
    await pressWhenShown('Turn off two-factor');
    const field = screen.getByLabelText('Authenticator or recovery code');
    expect(document.activeElement).toBe(field);
    type('Authenticator or recovery code', '123456');
    press('Turn off two-factor');
    expect((await screen.findByText('Two-factor is off.')).getAttribute('role')).toBe('status');
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Two-factor' }));
    expect(sent.find((r) => r.route === 'POST /mfa/disable')?.body).toEqual({ code: '123456' });
  });

  it('cannot be turned off where it is required', async () => {
    stubApi({ 'GET /me': me(), 'GET /mfa/status': { data: { ...ON.data, policy: 'required' } } });
    show({ sections: ['two-factor'] });
    await screen.findByText(/cannot be turned off/);
    expect(screen.queryByRole('button', { name: 'Turn off two-factor' })).toBeNull();
  });
});

describe('the passkeys section', () => {
  const laptop = { id: 'pk_1', credentialId: 'c', deviceName: 'Work laptop', lastUsedAt: null, createdAt: '2026-01-02T00:00:00Z' };
  const registration = {
    data: {
      options: {
        challenge: AWKWARD_BASE64URL,
        rp: { id: 'example.com', name: 'Acme' },
        user: { id: AWKWARD_BASE64URL, name: 'jane@example.com', displayName: '' },
        pubKeyCredParams: [],
        excludeCredentials: [{ id: AWKWARD_BASE64URL, type: 'public-key' }],
      },
      expectedChallenge: AWKWARD_BASE64URL,
    },
  };

  it('adds a passkey after a password check', async () => {
    const { create } = stubWebAuthn();
    const sent = stubApi({
      'GET /me': me(),
      'GET /passkeys': [page([]), page([laptop])],
      'POST /passkey/register/start': registration,
      'POST /passkey/register/complete': { data: { credentialId: 'c', deviceName: 'Work laptop' } },
    });
    show({ sections: ['passkeys'] });
    await pressWhenShown('Add a passkey');
    expect(document.activeElement).toBe(screen.getByLabelText('Your password'));
    type('Your password', ' pass word ');
    type('Name for this passkey (optional)', 'Work laptop');
    press('Create passkey');
    expect(await screen.findByText('Passkey added.')).not.toBeNull();
    expect(await screen.findByText('Work laptop')).not.toBeNull();

    expect(sent.find((r) => r.route === 'POST /passkey/register/start')?.body).toEqual({ password: ' pass word ' });
    expect(sent.find((r) => r.route === 'POST /passkey/register/complete')?.body).toMatchObject({
      expectedChallenge: AWKWARD_BASE64URL,
      deviceName: 'Work laptop',
      response: { rawId: AWKWARD_BASE64URL, response: { attestationObject: AWKWARD_BASE64URL, transports: ['internal'] } },
    });
    const { publicKey } = (create.mock.calls[0] as unknown as [{ publicKey: PublicKeyCredentialCreationOptions }])[0];
    expect((publicKey.user.id as ArrayBuffer).byteLength).toBe(4);
    expect((publicKey.excludeCredentials![0]!.id as ArrayBuffer).byteLength).toBe(4);
  });

  it('says nothing when the person closes the prompt', async () => {
    const { create } = stubWebAuthn();
    create.mockRejectedValueOnce(promptDismissed());
    stubApi({ 'GET /me': me(), 'GET /passkeys': page([]), 'POST /passkey/register/start': registration });
    show({ sections: ['passkeys'] });
    await pressWhenShown('Add a passkey');
    type('Your password', 'pw');
    press('Create passkey');
    await waitFor(() => expect(create).toHaveBeenCalled());
    await screen.findByRole('button', { name: 'Create passkey' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks an account without a password for a two-factor code', async () => {
    stubWebAuthn();
    stubApi({ 'GET /me': me(false), 'GET /passkeys': page([]) });
    show({ sections: ['passkeys'] });
    await pressWhenShown('Add a passkey');
    expect(screen.getByLabelText('Authenticator or recovery code')).not.toBeNull();
    expect(screen.queryByLabelText('Your password')).toBeNull();
  });

  it('removes a passkey after asking, even where the browser has no WebAuthn', async () => {
    const sent = stubApi({
      'GET /me': me(),
      'GET /passkeys': [page([laptop]), page([])],
      'DELETE /passkeys/pk_1': { data: { deleted: true } },
    });
    show({ sections: ['passkeys'] });
    await pressWhenShown(/^Remove Work laptop/);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remove passkey' }));
    expect(sent.some((r) => r.route.startsWith('DELETE'))).toBe(false);
    press('Remove passkey');
    expect(await screen.findByText('You have no passkeys yet.')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Add a passkey' })).toBeNull();
  });
});

describe('the sessions section', () => {
  const row = (id: string, userAgent: string, current = false): Record<string, unknown> => ({
    id, userAgent, current, createdAt: '2026-01-02T12:00:00Z', expiresAt: '2026-02-02T00:00:00Z', ip: null, deviceId: null,
  });
  const here = row('here', CHROME, true);
  const revoked = { data: { revoked: true } };

  it('names each device and signs one out', async () => {
    stubApi({
      'GET /me': me(),
      'GET /sessions': [page([here, row('away', FIREFOX)]), page([here])],
      'DELETE /sessions/away': revoked,
    });
    show({ sections: ['sessions'] });
    const list = await screen.findByRole('list', { name: 'Your sessions' });
    expect(list.textContent).toContain('Chrome on macOS');
    expect(list.textContent).toContain('This session');
    expect(list.textContent).toContain('Last active');
    press(/^Sign out Firefox on Windows/);
    expect(await screen.findByText('Firefox on Windows was signed out.')).not.toBeNull();
    expect(screen.queryByRole('button', { name: /^Sign out Firefox/ })).toBeNull();
  });

  it('signs out every other session and keeps this one', async () => {
    const sent = stubApi({
      'GET /me': me(),
      'GET /sessions': [page([here, row('a', FIREFOX), row('b', FIREFOX)]), page([here, row('a', FIREFOX), row('b', FIREFOX)]), page([here])],
      'DELETE /sessions/a': revoked,
      'DELETE /sessions/b': revoked,
    });
    show({ sections: ['sessions'] });
    await pressWhenShown('Sign out all other sessions');
    press('Sign out the others');
    expect(await screen.findByText('Every other session was signed out.')).not.toBeNull();
    expect(sent.filter((r) => r.route.startsWith('DELETE')).map((r) => r.route)).toEqual([
      'DELETE /sessions/a',
      'DELETE /sessions/b',
    ]);
  });

  it('does not offer it when no row is known to be this session', async () => {
    stubApi({ 'GET /me': me(), 'GET /sessions': page([row('a', FIREFOX), row('b', CHROME)]) });
    show({ sections: ['sessions'] });
    await screen.findByRole('list', { name: 'Your sessions' });
    expect(screen.queryByRole('button', { name: 'Sign out all other sessions' })).toBeNull();
  });

  it('ends this session when the user signs out of it', async () => {
    stubApi({ 'GET /me': me(), 'GET /sessions': page([here]), 'DELETE /sessions/here': revoked });
    const onSessionEnded = vi.fn();
    show({ sections: ['sessions'], onSessionEnded });
    await pressWhenShown('Sign out of this session');
    expect(await screen.findByText('You are signed out.')).not.toBeNull();
    expect(onSessionEnded).toHaveBeenCalledTimes(1);
  });
});
