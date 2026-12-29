/**
 * Offline licence files: a JSON document an installed app verifies against
 * public keys compiled into it, with no network.
 *
 * The signed bytes are the RFC 8785 encoding of the document without `sig`.
 * Ed25519 and ML-DSA-65 always both sign those same bytes. A `dual` verifier
 * accepts the file only when both hold, so breaking one algorithm is not
 * enough to forge a licence.
 */

import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
  type KeyPairKeyObjectResult,
} from 'node:crypto';
import { canonicalJson } from './canonical-json.js';

export const LICENSE_FILE_VERSION = 1;

export interface LicenseFilePublicKeySet {
  kid: string;
  /** Raw 32-byte Ed25519 public key, base64url. */
  ed25519: string;
  /** Raw 1952-byte ML-DSA-65 public key, base64url. */
  mlDsa65: string;
}

export interface LicenseFileSigningKeySet {
  kid: string;
  ed25519: KeyObject;
  mlDsa65: KeyObject;
}

export interface LicenseFileKeySetPrivateKeys {
  ed25519: string;
  mlDsa65: string;
}

function rawPublicKey(privateKey: KeyObject): string {
  const jwk = privateKey.export({ format: 'jwk' }) as { x?: string; pub?: string };
  const raw = jwk.x ?? jwk.pub;
  if (!raw) throw new Error(`No public key in the exported ${privateKey.asymmetricKeyType} key.`);
  return raw;
}

/** SHA-256 over both raw public keys, so the kid names the pair, not either half. */
export function licenseFileKid(ed25519: string, mlDsa65: string): string {
  return createHash('sha256')
    .update(Buffer.from(ed25519, 'base64url'))
    .update(Buffer.from(mlDsa65, 'base64url'))
    .digest('base64url');
}

/**
 * A fresh key set, both private halves as PKCS#8 PEM.
 *
 * @example
 * const { publicKeys, privateKeys } = generateLicenseFileKeySet();
 */
export function generateLicenseFileKeySet(): { publicKeys: LicenseFilePublicKeySet; privateKeys: LicenseFileKeySetPrivateKeys } {
  const ed = generateKeyPairSync('ed25519').privateKey;
  // Node 24 generates ML-DSA keys; @types/node does not list the type yet.
  const ml = (generateKeyPairSync as (type: string) => KeyPairKeyObjectResult)('ml-dsa-65').privateKey;
  const ed25519 = rawPublicKey(ed);
  const mlDsa65 = rawPublicKey(ml);
  return {
    publicKeys: { kid: licenseFileKid(ed25519, mlDsa65), ed25519, mlDsa65 },
    privateKeys: {
      ed25519: ed.export({ type: 'pkcs8', format: 'pem' }).toString(),
      mlDsa65: ml.export({ type: 'pkcs8', format: 'pem' }).toString(),
    },
  };
}

export interface LicenseFileClaims {
  v: typeof LICENSE_FILE_VERSION;
  kid: string;
  licenseId: string;
  applicationId: string;
  /** `user:<id>`, `org:<id>` or `trial:<id>`. */
  subject: string;
  fingerprint: string;
  policy: string;
  entitlements: Record<string, boolean | number | string>;
  issuedAt: string;
  leaseUntil: string;
  graceUntil: string;
  updatesUntil: string | null;
}

export interface LicenseFile extends LicenseFileClaims {
  sig: { ed25519: string; mlDsa65: string };
}

export type LicenseFileErrorCode =
  | 'LICENSE_FILE_UNKNOWN_VERSION'
  | 'LICENSE_FILE_UNKNOWN_KID'
  | 'LICENSE_FILE_BAD_ED25519_SIGNATURE'
  | 'LICENSE_FILE_BAD_ML_DSA_SIGNATURE'
  | 'LICENSE_FILE_WRONG_FINGERPRINT'
  | 'LICENSE_FILE_LEASE_EXPIRED';

/**
 * Which signatures a verifier checks, fixed when the verifier is built and
 * never read from the file: `dual` checks both, `ed25519` checks only that one,
 * for clients with no audited ML-DSA-65 implementation.
 */
export type LicenseFileVerifyProfile = 'dual' | 'ed25519';

export type LicenseFileVerification =
  | { ok: true; claims: LicenseFileClaims; signaturesChecked: Array<'ed25519' | 'mlDsa65'> }
  | { ok: false; code: LicenseFileErrorCode };

/** RFC 3339 UTC to the second, the form every timestamp in the file takes. */
export function licenseFileTimestamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function signedBytes(file: object): Buffer {
  const { sig: _sig, ...claims } = file as Record<string, unknown>;
  return Buffer.from(canonicalJson(claims as Parameters<typeof canonicalJson>[0]), 'utf8');
}

/**
 * Sign the claims with both halves of a key set.
 *
 * @example
 * const file = signLicenseFile(claims, await getActiveLicenseFileKeySet());
 */
export function signLicenseFile(
  claims: Omit<LicenseFileClaims, 'v' | 'kid'>,
  keys: LicenseFileSigningKeySet,
): LicenseFile {
  const unsigned: LicenseFileClaims = { v: LICENSE_FILE_VERSION, kid: keys.kid, ...claims };
  return { ...unsigned, sig: dualSignature(signedBytes(unsigned), keys) };
}

function dualSignature(bytes: Buffer, keys: LicenseFileSigningKeySet): { ed25519: string; mlDsa65: string } {
  return {
    ed25519: sign(null, bytes, keys.ed25519).toString('base64url'),
    mlDsa65: sign(null, bytes, keys.mlDsa65).toString('base64url'),
  };
}

/**
 * Sign any other document the deployment publishes the way a licence file is
 * signed: both signatures over the RFC 8785 encoding of the document without
 * `sig`. The document must carry a `type`, which a licence file does not
 * have: a verifier of these documents checks it, and so refuses a licence
 * file or a document of another type that the same keys signed. The licence
 * file verifier refuses these documents because they carry no `fingerprint`.
 *
 * @example
 * const signed = signDocument({ type: 'rekey.release-manifest', v: 1, version: '1.4.0' }, await getActiveLicenseFileKeySet());
 */
export function signDocument<T extends { type: string }>(
  document: T,
  keys: LicenseFileSigningKeySet,
): T & { kid: string; sig: { ed25519: string; mlDsa65: string } } {
  const unsigned = { ...document, kid: keys.kid };
  return { ...unsigned, sig: dualSignature(signedBytes(unsigned), keys) };
}

function signatureHolds(bytes: Buffer, key: KeyObject, signature: unknown): boolean {
  if (typeof signature !== 'string') return false;
  try {
    return verify(null, bytes, key, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

/**
 * Check a licence file the way an installed app does: version, key set, the
 * signatures the profile calls for, the device it is bound to, then the lease.
 * Each failure has its own code, and a pass names the signatures it checked.
 * Grace is the app's decision after `LICENSE_FILE_LEASE_EXPIRED`.
 *
 * @example
 * const result = verifyLicenseFile(file, { profile: 'dual', publicKeys, fingerprint, now: new Date() });
 * if (!result.ok) console.error(result.code);
 */
export function verifyLicenseFile(
  file: Record<string, unknown>,
  ctx: {
    profile: LicenseFileVerifyProfile;
    publicKeys: readonly LicenseFilePublicKeySet[];
    fingerprint: string;
    now: Date;
  },
): LicenseFileVerification {
  if (file.v !== LICENSE_FILE_VERSION) return { ok: false, code: 'LICENSE_FILE_UNKNOWN_VERSION' };
  const keySet = ctx.publicKeys.find((k) => k.kid === file.kid);
  if (!keySet) return { ok: false, code: 'LICENSE_FILE_UNKNOWN_KID' };

  const bytes = signedBytes(file);
  const sig = (file.sig ?? {}) as Record<string, unknown>;
  const ed25519 = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: keySet.ed25519 }, format: 'jwk' });
  if (!signatureHolds(bytes, ed25519, sig.ed25519)) return { ok: false, code: 'LICENSE_FILE_BAD_ED25519_SIGNATURE' };
  if (ctx.profile === 'dual') {
    const mlDsa65 = createPublicKey({ key: { kty: 'AKP', alg: 'ML-DSA-65', pub: keySet.mlDsa65 }, format: 'jwk' });
    if (!signatureHolds(bytes, mlDsa65, sig.mlDsa65)) return { ok: false, code: 'LICENSE_FILE_BAD_ML_DSA_SIGNATURE' };
  }

  if (file.fingerprint !== ctx.fingerprint) return { ok: false, code: 'LICENSE_FILE_WRONG_FINGERPRINT' };
  if (!(Date.parse(String(file.leaseUntil)) > ctx.now.getTime())) {
    return { ok: false, code: 'LICENSE_FILE_LEASE_EXPIRED' };
  }
  const { sig: _sig, ...claims } = file;
  return {
    ok: true,
    claims: claims as unknown as LicenseFileClaims,
    signaturesChecked: ctx.profile === 'dual' ? ['ed25519', 'mlDsa65'] : ['ed25519'],
  };
}
