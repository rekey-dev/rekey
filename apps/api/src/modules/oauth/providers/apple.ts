/**
 * Sign in with Apple. Three things differ from the other providers:
 *
 *   - the client secret is not a stored string but a JWT signed with the
 *     seller's private key, so `config.clientSecret` holds that key;
 *   - asking for the email address obliges Apple to POST the code to the
 *     redirect URI (`response_mode=form_post`) instead of using the query;
 *   - `email_verified` may be the string "true".
 */

import { createPrivateKey, createPublicKey, type JsonWebKey, type KeyObject } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { RekeyError } from '../../../lib/error.js';
import { challengeFor, fetchJsonWithTimeout, tokenExchangeRefused } from './_oauth2-base.js';
import type {
  BuildAuthUrlInput,
  ExchangeInput,
  OAuthIdentityResult,
  OAuthProvider,
  OAuthProviderConfig,
} from './types.js';

const ISSUER = 'https://appleid.apple.com';
const AUTH_URL = `${ISSUER}/auth/authorize`;
const TOKEN_URL = `${ISSUER}/auth/token`;
const JWKS_URL = `${ISSUER}/auth/keys`;
/** The only claim Rekey uses besides `sub`; a name would come outside the signed token. */
const DEFAULT_SCOPES = ['email'];
const CLIENT_SECRET_TTL_SEC = 5 * 60;
const CLOCK_SKEW_SEC = 60;
const JWKS_TTL_MS = 60 * 60 * 1000;
/** A token naming an unknown key refetches the set at most this often. */
const JWKS_REFETCH_MIN_MS = 60 * 1000;
const APPLE_ID = /^[A-Z0-9]{10}$/;

type Jwk = JsonWebKey & { kid?: string };
let signingKeys: { keys: Jwk[]; fetchedAt: number } | null = null;

/** Forget Apple's signing keys. Test-only: the cache outlives a test. */
export function __resetForTests(): void {
  signingKeys = null;
}

function configInvalid(message: string, fix: string): RekeyError {
  return new RekeyError({ statusCode: 400, code: 'OAUTH_APPLE_CONFIG_INVALID', message, fix });
}

function readPrivateKey(pem: string): KeyObject {
  const refused = configInvalid(
    'The Sign in with Apple private key is not a P-256 private key.',
    'Send the whole contents of the .p8 file Apple gave you, including the BEGIN PRIVATE KEY and END PRIVATE KEY lines.',
  );
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw refused;
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw refused;
  return key;
}

/**
 * Refuse Apple settings that could never sign anyone in, when they are saved.
 * `privateKey` is absent on an edit that keeps the stored one.
 *
 * @example
 * assertAppleConfig({ teamId: 'A1B2C3D4E5', keyId: 'F6G7H8J9K0', privateKey: p8 });
 */
export function assertAppleConfig(args: { teamId?: string; keyId?: string; privateKey?: string }): void {
  for (const [field, name] of [['teamId', 'Team ID'], ['keyId', 'Key ID']] as const) {
    if (!APPLE_ID.test(args[field] ?? '')) {
      throw configInvalid(
        `Sign in with Apple needs a ${name} of 10 capital letters and digits.`,
        `Send \`${field}\` as the Apple Developer site shows it.`,
      );
    }
  }
  if (args.privateKey !== undefined) readPrivateKey(args.privateKey);
}

/** The client secret Apple expects: a short-lived ES256 token naming the team, the key and the Services ID. */
function signClientSecret(config: OAuthProviderConfig): string {
  assertAppleConfig(config);
  return jwt.sign({}, readPrivateKey(config.clientSecret), {
    algorithm: 'ES256',
    keyid: config.keyId!,
    issuer: config.teamId!,
    subject: config.clientId,
    audience: ISSUER,
    expiresIn: CLIENT_SECRET_TTL_SEC,
  });
}

function refuseIdentity(what: string): never {
  throw new RekeyError({
    statusCode: 502,
    code: 'OAUTH_ID_TOKEN_INVALID',
    message: `Apple returned an identity that ${what}.`,
    fix: 'Check that the client ID saved for Apple is the Services ID, then start the sign-in again.',
  });
}

async function fetchSigningKeys(): Promise<Jwk[]> {
  const res = await fetchJsonWithTimeout(JWKS_URL, { headers: { Accept: 'application/json' } });
  const keys = (res.data as { keys?: unknown } | null)?.keys;
  if (!res.ok || !Array.isArray(keys)) {
    throw new RekeyError({
      statusCode: 502,
      code: 'OAUTH_TOKEN_EXCHANGE_FAILED',
      message: `Apple's signing keys could not be read (HTTP ${res.status}).`,
      fix: 'Start the sign-in again. If it keeps failing, check that this server can reach appleid.apple.com.',
    });
  }
  signingKeys = { keys: keys as Jwk[], fetchedAt: Date.now() };
  return signingKeys.keys;
}

async function signingKey(kid: string | undefined): Promise<KeyObject> {
  const age = signingKeys ? Date.now() - signingKeys.fetchedAt : Infinity;
  const find = (keys: Jwk[]): Jwk | undefined => keys.find((k) => k.kid === kid && k.kty === 'RSA');
  let found = signingKeys && age < JWKS_TTL_MS ? find(signingKeys.keys) : undefined;
  // Apple rotates its keys, so an unknown one is looked up again before it is refused.
  if (!found && age >= JWKS_REFETCH_MIN_MS) found = find(await fetchSigningKeys());
  if (!kid || !found) return refuseIdentity('is signed with a key Apple does not publish');
  return createPublicKey({ key: found, format: 'jwk' });
}

async function verifyIdToken(idToken: string, clientId: string): Promise<jwt.JwtPayload> {
  const key = await signingKey(jwt.decode(idToken, { complete: true })?.header.kid);
  let claims: jwt.JwtPayload | string;
  try {
    claims = jwt.verify(idToken, key, {
      algorithms: ['RS256'],
      issuer: ISSUER,
      audience: clientId,
      clockTolerance: CLOCK_SKEW_SEC,
    });
  } catch {
    return refuseIdentity('is expired, badly signed, or was issued by or for someone else');
  }
  // The library accepts a token with no `exp`.
  if (typeof claims === 'string' || typeof claims.exp !== 'number') return refuseIdentity('never expires');
  if (typeof claims.sub !== 'string' || claims.sub.length === 0) return refuseIdentity('carries no subject');
  return claims;
}

export class AppleProvider implements OAuthProvider {
  readonly name = 'apple';

  buildAuthUrl(input: BuildAuthUrlInput): string {
    const params = new URLSearchParams({
      client_id: input.config.clientId,
      redirect_uri: input.config.redirectUri,
      response_type: 'code',
      response_mode: 'form_post',
      scope: (input.scopes ?? DEFAULT_SCOPES).join(' '),
      state: input.state,
      // Apple does not document PKCE. The challenge goes out as the `nonce`
      // the signed id_token brings back, which ties the code to the verifier.
      ...(input.codeChallenge !== undefined && { nonce: input.codeChallenge }),
    });
    return `${AUTH_URL}?${params.toString()}`;
  }

  async exchange(input: ExchangeInput): Promise<OAuthIdentityResult> {
    const { config } = input;
    const res = await fetchJsonWithTimeout(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: input.code,
        client_id: config.clientId,
        client_secret: signClientSecret(config),
        redirect_uri: config.redirectUri,
      }).toString(),
    });
    if (!res.ok) throw tokenExchangeRefused('Apple', res);
    const { id_token: idToken } = (res.data ?? {}) as { id_token?: unknown };
    if (typeof idToken !== 'string') return refuseIdentity('has no id_token');
    const claims = await verifyIdToken(idToken, config.clientId);
    // Compared even without a verifier, so leaving it out does not skip the check.
    const expectedNonce = input.codeVerifier === undefined ? undefined : challengeFor(input.codeVerifier);
    if ((claims['nonce'] || undefined) !== expectedNonce) {
      throw new RekeyError({
        statusCode: 400,
        code: 'OAUTH_CODE_VERIFIER_MISMATCH',
        message: 'This sign-in code was not started with this `codeVerifier`.',
        fix: 'Start the sign-in again, and send the `codeVerifier` whose S256 hash you passed to /start as `codeChallenge`.',
      });
    }
    const email = typeof claims['email'] === 'string' && claims['email'].length > 0 ? claims['email'] : null;
    const verified = claims['email_verified'] === true || claims['email_verified'] === 'true';
    return { providerAccountId: claims.sub!, email, emailVerified: verified && email !== null };
  }
}
