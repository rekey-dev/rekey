/**
 * AES-256-GCM JSON encryption used to store provider credentials at rest.
 *
 * Key comes from `ENCRYPTION_KEY`: 64 hex characters (32 bytes), which env.ts
 * requires at boot outside the test suite. Each ciphertext carries its own
 * random IV, we never reuse IVs across writes, even for the same plaintext.
 *
 * Format on disk: `v1.<iv-hex>.<authTag-hex>.<ciphertext-hex>`. The version
 * prefix lets us rotate the algorithm later without breaking old rows.
 *
 * `ENCRYPTION_KEY_PREVIOUS`, set only while the key is being replaced, is tried
 * after the current key. GCM authenticates every value, so the wrong key always
 * fails and never yields garbage. Writes use the current key only.
 *
 * Without a key, which only the test suite can reach, values are written as
 * `plain.<json-hex>`. Such rows written by older releases still decrypt.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { env } from '../config/env.js';

const ALGO = 'aes-256-gcm';
const IV_LENGTH = 12; // 96 bits, recommended for GCM
const AUTH_TAG_LENGTH = 16;

function key(): Buffer | null {
  return env.ENCRYPTION_KEY ? Buffer.from(env.ENCRYPTION_KEY, 'hex') : null;
}

function previousKey(): Buffer | null {
  return env.ENCRYPTION_KEY_PREVIOUS ? Buffer.from(env.ENCRYPTION_KEY_PREVIOUS, 'hex') : null;
}

/**
 * Encrypt an arbitrary JSON-serialisable value. Returns the on-disk string.
 */
export function encryptJson(value: unknown): string {
  const k = key();
  const json = JSON.stringify(value);
  if (!k) {
    return `plain.${Buffer.from(json, 'utf8').toString('hex')}`;
  }
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGO, k, iv);
  const ciphertext = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1.${iv.toString('hex')}.${authTag.toString('hex')}.${ciphertext.toString('hex')}`;
}

/**
 * Decrypt a string produced by `encryptJson`. Returns the parsed JSON or
 * throws if the ciphertext is tampered with / wrong key / wrong format.
 */
export function decryptJson<T = unknown>(stored: string): T {
  if (stored.startsWith('plain.')) {
    return JSON.parse(Buffer.from(stored.slice('plain.'.length), 'hex').toString('utf8')) as T;
  }
  if (!stored.startsWith('v1.')) {
    throw new Error('Unsupported ciphertext format');
  }
  const k = key();
  if (!k) {
    throw new Error('ENCRYPTION_KEY is not set, so Rekey cannot decrypt v1 ciphertext.');
  }
  const previous = previousKey();
  if (!previous) return openV1<T>(stored, k);
  try {
    return openV1<T>(stored, k);
  } catch {
    return openV1<T>(stored, previous);
  }
}

function openV1<T>(stored: string, k: Buffer): T {
  const [, ivHex, tagHex, ctHex] = stored.split('.');
  if (!ivHex || !tagHex || !ctHex) throw new Error('Malformed v1 ciphertext');
  const decipher = createDecipheriv(ALGO, k, Buffer.from(ivHex, 'hex'), { authTagLength: AUTH_TAG_LENGTH });
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const plain = Buffer.concat([decipher.update(Buffer.from(ctHex, 'hex')), decipher.final()]);
  return JSON.parse(plain.toString('utf8')) as T;
}

/**
 * The same value encrypted under the current key, or null when it already is.
 * Throws when neither key opens it.
 *
 * @example
 *   const next = reencryptUnderCurrentKey(row.ciphertext);
 *   if (next) await save(next);
 */
export function reencryptUnderCurrentKey(stored: string): string | null {
  const k = key();
  if (!k) throw new Error('ENCRYPTION_KEY is not set, so there is no key to encrypt under.');
  if (stored.startsWith('v1.')) {
    try {
      openV1(stored, k);
      return null;
    } catch {
      return encryptJson(decryptJson(stored));
    }
  }
  return encryptJson(decryptJson(stored));
}
