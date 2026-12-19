/**
 * The key sets that sign offline licence files: one Ed25519 key and one
 * ML-DSA-65 key under a shared `kid`, held per deployment.
 *
 * The newest row with `rotatedAt = null` signs. When no such row exists one is
 * generated and stored, so rotating is stamping `rotatedAt` on the active row.
 * Rotated rows stay published: apps embed these public keys, and a file signed
 * before a rotation has to keep verifying until its lease ends.
 */

import { createPrivateKey } from 'node:crypto';
import { prisma } from './prisma.js';
import { encryptJson, decryptJson } from './secrets.js';
import {
  generateLicenseFileKeySet,
  type LicenseFileKeySetPrivateKeys,
  type LicenseFilePublicKeySet,
  type LicenseFileSigningKeySet,
} from './license-file.js';

interface KeySetSnapshot {
  active: LicenseFileSigningKeySet;
  published: LicenseFilePublicKeySet[];
  loadedAt: number;
}

const SNAPSHOT_TTL_MS = 60_000;
let snapshot: KeySetSnapshot | null = null;

/** Drop the cached key sets, so a rotation made in a test is seen at once. */
export function __resetForTests(): void {
  snapshot = null;
}

/**
 * Store a new key set unless one is active. Replicas starting together would
 * otherwise each store one, leaving several active rows, and a rotation that
 * stamps only the newest would hand signing back to an older one.
 */
async function createKeySetUnlessActive(): Promise<void> {
  const { publicKeys, privateKeys } = generateLicenseFileKeySet();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('license_file_key_sets'))`;
    if ((await tx.licenseFileKeySet.count({ where: { rotatedAt: null } })) > 0) return;
    await tx.licenseFileKeySet.create({
      data: {
        kid: publicKeys.kid,
        ed25519PublicKey: publicKeys.ed25519,
        mlDsa65PublicKey: publicKeys.mlDsa65,
        privateKeysCiphertext: encryptJson(privateKeys),
      },
    });
  });
}

async function load(): Promise<KeySetSnapshot> {
  let rows = await prisma.licenseFileKeySet.findMany({ orderBy: { createdAt: 'desc' } });
  if (!rows.some((r) => r.rotatedAt === null)) {
    await createKeySetUnlessActive();
    rows = await prisma.licenseFileKeySet.findMany({ orderBy: { createdAt: 'desc' } });
  }
  const activeRow = rows.find((r) => r.rotatedAt === null)!;
  const pems = decryptJson<LicenseFileKeySetPrivateKeys>(activeRow.privateKeysCiphertext);
  snapshot = {
    active: {
      kid: activeRow.kid,
      ed25519: createPrivateKey(pems.ed25519),
      mlDsa65: createPrivateKey(pems.mlDsa65),
    },
    published: rows.map((r) => ({ kid: r.kid, ed25519: r.ed25519PublicKey, mlDsa65: r.mlDsa65PublicKey })),
    loadedAt: Date.now(),
  };
  return snapshot;
}

async function current(): Promise<KeySetSnapshot> {
  if (snapshot && Date.now() - snapshot.loadedAt <= SNAPSHOT_TTL_MS) return snapshot;
  return load();
}

/** The key set new licence files are signed with. */
export async function getActiveLicenseFileKeySet(): Promise<LicenseFileSigningKeySet> {
  return (await current()).active;
}

/** Every key set's public halves, newest first, the active one included. */
export async function listLicenseFilePublicKeySets(): Promise<LicenseFilePublicKeySet[]> {
  return (await current()).published;
}
