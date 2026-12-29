/**
 * Checks a release file's minisign signature against the Application's
 * release signing key, the way Tauri's updater will: the file signature and
 * the global signature over the trusted comment must both verify.
 *
 * A prehashed signature (`ED`) signs the file's BLAKE2b-512, which the upload
 * check stores, so it can be checked at any time. A legacy one (`Ed`) signs
 * the file itself and can only be checked while the upload check reads the
 * bytes; what passed then is recorded on the upload.
 */

import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { Release, ReleaseSigningKey, ReleaseUpload } from '@prisma/client';
import { RekeyError } from '../../lib/error.js';

/** A legacy signature is checked over the whole file in memory, so only up to this size. */
export const LEGACY_SIGNATURE_MAX_BYTES = 64 * 1024 * 1024;

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export interface MinisignPublicKey {
  keyId: Buffer;
  key: KeyObject;
}

export interface MinisignSignature {
  algorithm: 'Ed' | 'ED';
  keyId: Buffer;
  signature: Buffer;
  trustedComment: string;
  globalSignature: Buffer;
}

function decodeBase64(text: string): Buffer | null {
  const trimmed = text.trim();
  // Node decodes unpadded or ragged base64 that Tauri's strict decoder refuses, so refuse it here too.
  return trimmed.length % 4 === 0 && BASE64.test(trimmed) ? Buffer.from(trimmed, 'base64') : null;
}

/** Minisign's own text, or that text in base64 as Tauri writes keys and `.sig` files. */
function minisignLines(text: string): string[] {
  const own = text.trim();
  const decoded = decodeBase64(own)?.toString('utf8');
  const unwrapped = decoded?.startsWith('untrusted comment:') ? decoded : own;
  // Lines are not trimmed: the trusted comment is signed byte for byte, trailing spaces included.
  return unwrapped.split(/\r?\n/);
}

/**
 * @example
 * parseMinisignPublicKey('RWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3'); // { keyId, key }
 */
export function parseMinisignPublicKey(text: string): MinisignPublicKey | null {
  const lines = minisignLines(text);
  const line = lines[0]?.startsWith('untrusted comment:') ? lines[1] : lines[0];
  const raw = line !== undefined ? decodeBase64(line) : null;
  if (!raw || raw.length !== 42 || raw.subarray(0, 2).toString('latin1') !== 'Ed') return null;
  try {
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw.subarray(10)]), format: 'der', type: 'spki' });
    return { keyId: raw.subarray(2, 10), key };
  } catch {
    return null;
  }
}

/** The key line alone, which is what Rekey stores. */
export function minisignKeyLine(text: string): string | null {
  const lines = minisignLines(text);
  const line = lines[0]?.startsWith('untrusted comment:') ? lines[1] : lines[0];
  return line !== undefined && parseMinisignPublicKey(line) ? line.trim() : null;
}

/**
 * @example
 * parseMinisignSignature(fs.readFileSync('app.tar.gz.sig', 'utf8'))?.algorithm; // 'ED'
 */
export function parseMinisignSignature(text: string): MinisignSignature | null {
  const [untrusted, sigLine, trusted, globalLine] = minisignLines(text);
  if (!untrusted?.startsWith('untrusted comment:') || !trusted?.startsWith('trusted comment: ')) return null;
  const raw = sigLine !== undefined ? decodeBase64(sigLine) : null;
  const globalSignature = globalLine !== undefined ? decodeBase64(globalLine) : null;
  if (!raw || raw.length !== 74 || !globalSignature || globalSignature.length !== 64) return null;
  const algorithm = raw.subarray(0, 2).toString('latin1');
  if (algorithm !== 'Ed' && algorithm !== 'ED') return null;
  return {
    algorithm,
    keyId: raw.subarray(2, 10),
    signature: raw.subarray(10),
    trustedComment: trusted.slice('trusted comment: '.length),
    globalSignature,
  };
}

/** Whether the signature is by this key, with a trusted comment the key also signed. The file itself is checked apart. */
function byKey(key: MinisignPublicKey, sig: MinisignSignature): boolean {
  if (!key.keyId.equals(sig.keyId)) return false;
  return verify(null, Buffer.concat([sig.signature, Buffer.from(sig.trustedComment, 'utf8')]), key.key, sig.globalSignature);
}

/**
 * Verify a signature over the file's bytes, during the upload check. Returns
 * false for a prehashed signature, which is checked from the stored digest.
 */
export function legacySignatureVerifies(keyText: string, signatureText: string, bytes: Buffer): boolean {
  const key = parseMinisignPublicKey(keyText);
  const sig = parseMinisignSignature(signatureText);
  if (!key || !sig || sig.algorithm !== 'Ed' || !byKey(key, sig)) return false;
  return verify(null, bytes, key.key, sig.signature);
}

export type SignatureCheckStatus = 'verified' | 'invalid' | 'unsigned' | 'unverifiable';

export interface SignatureCheck {
  status: SignatureCheckStatus;
  reason: string;
}

type CheckedUpload = Pick<ReleaseUpload, 'status' | 'blake2b512' | 'checkedLegacySignature'>;

/**
 * Where one file stands against the signing key. `unverifiable` is a file
 * Rekey holds no digest of: registered by address, or not yet checked.
 *
 * @example
 * checkFileSignature(signingKey, release, upload).status; // 'verified'
 */
export function checkFileSignature(
  signingKey: Pick<ReleaseSigningKey, 'publicKey'>,
  release: Pick<Release, 'signature'>,
  upload: CheckedUpload | null | undefined,
): SignatureCheck {
  if (!release.signature) return { status: 'unsigned', reason: 'The file has no signature.' };
  const key = parseMinisignPublicKey(signingKey.publicKey);
  const sig = parseMinisignSignature(release.signature);
  if (!key || !sig) return { status: 'invalid', reason: 'The signature is not a minisign signature.' };
  if (!key.keyId.equals(sig.keyId)) return { status: 'invalid', reason: 'The signature was made with another key than the signing key.' };
  if (!byKey(key, sig)) return { status: 'invalid', reason: 'The trusted comment of the signature does not verify against the signing key.' };
  if (!upload) {
    return { status: 'unverifiable', reason: 'The file is linked by address, so Rekey has not read it. The signature was made with your signing key.' };
  }
  if (upload.status !== 'VERIFIED') return { status: 'unverifiable', reason: 'The uploaded file has not passed its check yet.' };
  if (sig.algorithm === 'Ed') {
    return upload.checkedLegacySignature === release.signature
      ? { status: 'verified', reason: 'The signature verifies.' }
      : {
          status: 'unverifiable',
          reason: `A legacy (Ed) signature is checked only while the upload is read, and this one was not attached then, failed, or the file is above ${LEGACY_SIGNATURE_MAX_BYTES} bytes.`,
        };
  }
  if (!upload.blake2b512) return { status: 'unverifiable', reason: 'The file was checked before Rekey kept the digest a prehashed signature needs.' };
  return verify(null, Buffer.from(upload.blake2b512, 'base64'), key.key, sig.signature)
    ? { status: 'verified', reason: 'The signature verifies.' }
    : { status: 'invalid', reason: 'The signature does not match the file.' };
}

/** The worst kind of failure names the refusal: a wrong signature before a missing one before one Rekey cannot read. */
const SIGNATURE_REFUSALS = {
  invalid: {
    code: 'RELEASE_SIGNATURE_INVALID',
    fix: 'Sign each file with the secret key that matches the signing key on the Releases Setup page, PATCH its `signature` with the new `.sig` while it is a draft, and publish again. If you rotated keys, set the new public key first.',
  },
  unsigned: {
    code: 'RELEASE_SIGNATURE_MISSING',
    fix: "PATCH each file's `signature` with the minisign `.sig` written for that file (for Tauri, the `.sig` next to each bundle), then publish again.",
  },
  unverifiable: {
    code: 'RELEASE_SIGNATURE_UNVERIFIABLE',
    fix: "Wait for each uploaded file's check to finish (upload.status VERIFIED) and publish again. Above 64 MiB, sign with minisign's default prehashed mode.",
  },
} as const;

interface SignedFile {
  release: Pick<Release, 'id' | 'signature' | 'platform' | 'arch' | 'format'>;
  upload: CheckedUpload | null | undefined;
}

/**
 * Refuse publishing when a signing key is set and any file's signature does
 * not verify. No key, no refusal. A file linked by address passes when its
 * signature is by the signing key: Rekey never reads hosted bytes, and Tauri
 * still checks the file itself before installing it.
 *
 * @example
 * refuseUnsignedFiles(signingKey, files.map((release) => ({ release, upload: uploads.get(release.id) })));
 */
export function refuseUnsignedFiles(signingKey: Pick<ReleaseSigningKey, 'publicKey'> | null, files: SignedFile[]): void {
  if (!signingKey) return;
  const failing = files
    .map((file) => ({ file: file.release, hosted: !file.upload, check: checkFileSignature(signingKey, file.release, file.upload) }))
    .filter(({ check, hosted }) => check.status !== 'verified' && !(hosted && check.status === 'unverifiable'));
  if (failing.length === 0) return;
  const has = (status: SignatureCheckStatus) => failing.some(({ check }) => check.status === status);
  const refusal = has('invalid') ? SIGNATURE_REFUSALS.invalid : has('unsigned') ? SIGNATURE_REFUSALS.unsigned : SIGNATURE_REFUSALS.unverifiable;
  const named = failing.map(({ file, check }) => `${file.platform} ${file.arch} ${file.format}: ${check.reason}`).join(' ');
  throw new RekeyError({
    statusCode: 409,
    code: refusal.code,
    message: `This application has a release signing key, and ${failing.length === 1 ? 'a file does' : `${failing.length} files do`} not carry a signature that verifies against it. ${named}`,
    fix: refusal.fix,
    details: { files: failing.map(({ file, check }) => ({ id: file.id, status: check.status, reason: check.reason })) },
  });
}
