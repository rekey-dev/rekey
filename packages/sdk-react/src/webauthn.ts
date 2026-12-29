/**
 * The browser half of the passkey ceremonies. The API speaks the JSON form of
 * WebAuthn, where every binary field is unpadded base64url, and the browser
 * speaks ArrayBuffers. The conversion is done here because
 * `PublicKeyCredential.parseRequestOptionsFromJSON` and `toJSON` are missing
 * from browsers that otherwise support passkeys.
 */

import type { RekeyBrowserClient } from './client.js';

type SignInOutcome = Awaited<ReturnType<RekeyBrowserClient['verifyPasskeyAuthentication']>>;

interface CredentialDescriptorJson {
  id: string;
  type: PublicKeyCredentialType;
  transports?: AuthenticatorTransport[];
}

type RequestOptionsJson = Omit<PublicKeyCredentialRequestOptions, 'challenge' | 'allowCredentials'> & {
  challenge: string;
  allowCredentials?: CredentialDescriptorJson[];
};

type CreationOptionsJson = Omit<PublicKeyCredentialCreationOptions, 'challenge' | 'user' | 'excludeCredentials'> & {
  challenge: string;
  user: { id: string; name: string; displayName: string };
  excludeCredentials?: CredentialDescriptorJson[];
};

export function toBase64Url(buffer: ArrayBuffer): string {
  let binary = '';
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(value: string): ArrayBuffer {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function toDescriptor({ id, ...rest }: CredentialDescriptorJson): PublicKeyCredentialDescriptor {
  return { ...rest, id: fromBase64Url(id) };
}

/** Whether this browser can use passkeys. False on the server. */
export function browserSupportsPasskeys(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential === 'function' &&
    typeof navigator.credentials?.get === 'function'
  );
}

/** The person closed the browser's passkey prompt, or let it time out. */
export function isPasskeyPromptDismissed(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'NotAllowedError' || name === 'AbortError';
}

/** The authenticator is one of those already on the account. */
export function isPasskeyAlreadyOnDevice(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === 'InvalidStateError';
}

function assertionToJson(credential: PublicKeyCredential): Record<string, unknown> {
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: toBase64Url(credential.rawId),
    type: credential.type,
    response: {
      authenticatorData: toBase64Url(response.authenticatorData),
      clientDataJSON: toBase64Url(response.clientDataJSON),
      signature: toBase64Url(response.signature),
      ...(response.userHandle && { userHandle: toBase64Url(response.userHandle) }),
    },
    clientExtensionResults: credential.getClientExtensionResults(),
  };
}

function attestationToJson(credential: PublicKeyCredential): Record<string, unknown> {
  const response = credential.response as AuthenticatorAttestationResponse;
  const transports = response.getTransports?.();
  return {
    id: credential.id,
    rawId: toBase64Url(credential.rawId),
    type: credential.type,
    response: {
      attestationObject: toBase64Url(response.attestationObject),
      clientDataJSON: toBase64Url(response.clientDataJSON),
      ...(transports && { transports }),
    },
    clientExtensionResults: credential.getClientExtensionResults(),
  };
}

function dismissed(): Error {
  const err = new Error('No passkey was chosen.');
  err.name = 'NotAllowedError';
  return err;
}

/** Ask the browser for a passkey of this Application and sign in with it. */
export async function signInWithPasskey(client: RekeyBrowserClient): Promise<SignInOutcome> {
  const started = await client.startPasskeyAuthentication();
  const { challenge, allowCredentials, ...rest } = started.options as RequestOptionsJson;
  const credential = await navigator.credentials.get({
    publicKey: {
      ...rest,
      challenge: fromBase64Url(challenge),
      ...(allowCredentials && { allowCredentials: allowCredentials.map(toDescriptor) }),
    },
  });
  if (!credential) throw dismissed();
  return client.verifyPasskeyAuthentication({
    response: assertionToJson(credential as PublicKeyCredential),
    expectedChallenge: started.expectedChallenge,
  });
}

/** Create a passkey on this device and store it on the signed-in user's account. */
export async function addPasskey(
  client: RekeyBrowserClient,
  accessToken: string,
  input: { proof: { password?: string; code?: string }; deviceName?: string },
): Promise<void> {
  const started = await client.startPasskeyRegistration(accessToken, input.proof);
  const { challenge, user, excludeCredentials, ...rest } = started.options as CreationOptionsJson;
  const credential = await navigator.credentials.create({
    publicKey: {
      ...rest,
      challenge: fromBase64Url(challenge),
      user: { ...user, id: fromBase64Url(user.id) },
      ...(excludeCredentials && { excludeCredentials: excludeCredentials.map(toDescriptor) }),
    },
  });
  if (!credential) throw dismissed();
  await client.verifyPasskeyRegistration(accessToken, {
    response: attestationToJson(credential as PublicKeyCredential),
    expectedChallenge: started.expectedChallenge,
    ...(input.deviceName && { deviceName: input.deviceName }),
  });
}
