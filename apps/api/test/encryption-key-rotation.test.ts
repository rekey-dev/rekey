/**
 * Replacing ENCRYPTION_KEY: values under the previous key stay readable, new
 * ones use the current key, and the re-encrypt command moves every stored
 * secret across.
 */

import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/lib/prisma.js';

const OLD_KEY = randomBytes(32).toString('hex');
const NEW_KEY = randomBytes(32).toString('hex');
const UNRELATED_KEY = randomBytes(32).toString('hex');

type Secrets = typeof import('../src/lib/secrets.js');

async function secretsUnder(current: string, previous?: string): Promise<Secrets> {
  vi.resetModules();
  vi.stubEnv('ENCRYPTION_KEY', current);
  vi.stubEnv('ENCRYPTION_KEY_PREVIOUS', previous ?? '');
  return import('../src/lib/secrets.js');
}

async function reencryptUnder(current: string, previous?: string) {
  await secretsUnder(current, previous);
  const script = await import('../src/scripts/reencrypt-secrets.js');
  const lines: string[] = [];
  const results = await script.reencryptSecrets({ batchSize: 2, log: (line) => lines.push(line) });
  return { results, output: lines.join('\n') };
}

const total = (results: Array<{ reencrypted: number }>) => results.reduce((n, r) => n + r.reencrypted, 0);

// The shared setup keeps these two tables between files. Rows from earlier
// files would be counted here, and rows left under this file's throwaway keys
// would break signing in later ones.
async function clearKeyTables(): Promise<void> {
  await prisma.signingKey.deleteMany();
  await prisma.licenseFileKeySet.deleteMany();
}
beforeEach(clearKeyTables);
afterEach(clearKeyTables);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('reading and writing while the key is replaced', () => {
  it('reads a value stored under the previous key', async () => {
    const stored = (await secretsUnder(OLD_KEY)).encryptJson({ apiKey: 'sk_old' });
    const { decryptJson } = await secretsUnder(NEW_KEY, OLD_KEY);
    expect(decryptJson(stored)).toEqual({ apiKey: 'sk_old' });
  });

  it('writes with the current key only', async () => {
    const stored = (await secretsUnder(NEW_KEY, OLD_KEY)).encryptJson('fresh');
    expect((await secretsUnder(NEW_KEY)).decryptJson(stored)).toBe('fresh');
    const old = await secretsUnder(OLD_KEY);
    expect(() => old.decryptJson(stored)).toThrow();
  });

  it('refuses a value neither key opens, and one that was altered', async () => {
    const foreign = (await secretsUnder(UNRELATED_KEY)).encryptJson('secret');
    const own = (await secretsUnder(OLD_KEY)).encryptJson('secret');
    const { decryptJson } = await secretsUnder(NEW_KEY, OLD_KEY);
    expect(() => decryptJson(foreign)).toThrow();
    const altered = own.slice(0, -2) + (own.endsWith('00') ? '11' : '00');
    expect(() => decryptJson(altered)).toThrow();
    const [version, iv, tag, body] = own.split('.');
    expect(() => decryptJson([version, iv, tag!.slice(0, 8), body].join('.'))).toThrow();
  });

  it('refuses a previous key that is not 64 hex characters', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(secretsUnder(NEW_KEY, 'not-a-key')).rejects.toThrow('Invalid environment variables');
    expect(JSON.stringify(logged.mock.calls)).toContain('ENCRYPTION_KEY_PREVIOUS must be exactly 64 hex');
  });
});

describe('re-encrypting stored secrets', () => {
  async function storeOneOfEach(encryptJson: Secrets['encryptJson']) {
    const suffix = randomBytes(4).toString('hex');
    const app = await prisma.application.create({
      data: {
        name: 'Rotation',
        slug: `rotation-${suffix}`,
        publicKey: `rp_pub_rotation_${suffix}`,
        authConfig: {},
        billingConfig: {},
        billingCredentialsCiphertext: encryptJson('legacy-billing'),
        oauthCredentialsCiphertext: encryptJson('oauth'),
        emailCredentialsCiphertext: encryptJson('email'),
        tenant: { create: { name: 'Rotation', ownerEmail: 'rotation@example.com' } },
        billingCredentials: { create: { provider: 'stripe', ciphertext: encryptJson('billing') } },
      },
    });
    const user = await prisma.endUser.create({ data: { applicationId: app.id, email: 'user@example.com' } });
    const operator = await prisma.tenantUser.create({ data: { email: `op-${suffix}@example.com` } });
    const license = await prisma.license.create({
      data: { applicationId: app.id, endUserId: user.id, kind: 'PERPETUAL', keyHash: `hash-${suffix}`, keyPrefix: `pre-${suffix}` },
    });
    await prisma.releaseStorage.create({
      data: { applicationId: app.id, host: 'h.example.com', region: 'auto', credentialsCiphertext: encryptJson('storage') },
    });
    await prisma.mfaCredential.create({
      data: {
        endUserId: user.id,
        secretCiphertext: encryptJson('mfa'),
        backupCodesCiphertext: encryptJson(['mfa-code']),
      },
    });
    await prisma.tenantMfaCredential.create({
      data: {
        tenantUserId: operator.id,
        secretCiphertext: encryptJson('operator-mfa'),
        backupCodesCiphertext: encryptJson(['operator-code']),
      },
    });
    await prisma.licenseKeyCopy.create({ data: { licenseId: license.id, ciphertext: encryptJson('licence-key') } });
    await prisma.signingKey.create({
      data: { kid: `sign-${suffix}`, publicPem: 'pem', privatePemCiphertext: encryptJson('signing') },
    });
    await prisma.licenseFileKeySet.create({
      data: {
        kid: `file-${suffix}`,
        ed25519PublicKey: 'a',
        mlDsa65PublicKey: 'b',
        privateKeysCiphertext: encryptJson('licence-file'),
      },
    });
    await prisma.idempotencyKey.create({
      data: {
        scopeKey: `app:${app.id}`,
        key: suffix,
        method: 'POST',
        path: '/x',
        requestHash: 'h',
        responseStatus: 200,
        responseBody: encryptJson('replayed'),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    return app;
  }

  async function storedValues(): Promise<Map<string, string>> {
    const { ENCRYPTED_COLUMNS } = await import('../src/scripts/reencrypt-secrets.js');
    const values = new Map<string, string>();
    for (const { table, column, jsonb } of ENCRYPTED_COLUMNS) {
      const text = jsonb ? `"${column}" #>> '{}'` : `"${column}"`;
      const rows = await prisma.$queryRawUnsafe<Array<{ stored: string }>>(`SELECT ${text} AS stored FROM "${table}"`);
      expect(rows, `${table}.${column}`).toHaveLength(1);
      values.set(`${table}.${column}`, rows[0]!.stored);
    }
    return values;
  }

  it('moves every kind of stored secret to the new key, once', async () => {
    const app = await storeOneOfEach((await secretsUnder(OLD_KEY)).encryptJson);
    const before = await storedValues();
    const plaintext = new Map<string, unknown>();
    const underOld = await secretsUnder(OLD_KEY);
    for (const [name, stored] of before) plaintext.set(name, underOld.decryptJson(stored));

    const first = await reencryptUnder(NEW_KEY, OLD_KEY);
    expect(first.results.map((r) => r.reencrypted)).toEqual(first.results.map(() => 1));
    expect(first.output).toContain('mfa_credentials.secret_ciphertext: 1 re-encrypted, 0 already current, 0 unreadable');
    for (const secret of ['licence-key', 'operator-mfa', OLD_KEY, NEW_KEY]) expect(first.output).not.toContain(secret);

    const after = await storedValues();
    const underNew = await secretsUnder(NEW_KEY);
    for (const [name, stored] of after) expect(underNew.decryptJson(stored), name).toEqual(plaintext.get(name));

    const second = await reencryptUnder(NEW_KEY, OLD_KEY);
    expect(total(second.results)).toBe(0);
    expect(await storedValues()).toEqual(after);

    const row = await prisma.application.findUniqueOrThrow({ where: { id: app.id } });
    expect(row.updatedAt).toEqual(app.updatedAt);
  });

  it('leaves a value that neither key opens untouched, names the row and converts the rest', async () => {
    const foreign = (await secretsUnder(UNRELATED_KEY)).encryptJson('unrelated');
    const app = await storeOneOfEach((await secretsUnder(OLD_KEY)).encryptJson);
    await prisma.application.update({ where: { id: app.id }, data: { oauthCredentialsCiphertext: foreign } });

    const { results, output } = await reencryptUnder(NEW_KEY, OLD_KEY);

    const oauth = results.find((r) => r.column === 'oauth_credentials_ciphertext');
    expect(oauth).toMatchObject({ reencrypted: 0, unreadableIds: [app.id] });
    expect(output).toContain(app.id);
    expect(total(results)).toBe(results.length - 1);
    const row = await prisma.application.findUniqueOrThrow({ where: { id: app.id } });
    expect(row.oauthCredentialsCiphertext).toBe(foreign);
  });

  it('covers every ciphertext column in the schema', async () => {
    const { ENCRYPTED_COLUMNS } = await import('../src/scripts/reencrypt-secrets.js');
    const schema = readFileSync(new URL('../../../prisma/schema.prisma', import.meta.url), 'utf8');
    const inSchema: string[] = [];
    for (const [, body] of schema.matchAll(/^model \w+ \{\n([\s\S]*?)^\}/gm)) {
      const table = /@@map\("(\w+)"\)/.exec(body!)?.[1];
      for (const [, field, rest] of body!.matchAll(/^ {2}(\w*[cC]iphertext\w*)\s+(.*)$/gm)) {
        inSchema.push(`${table}.${/@map\("(\w+)"\)/.exec(rest!)?.[1] ?? field}`);
      }
    }
    const covered = ENCRYPTED_COLUMNS.filter((c) => !c.jsonb).map((c) => `${c.table}.${c.column}`);
    expect(inSchema.length).toBeGreaterThan(10);
    expect(covered.sort()).toEqual(inSchema.sort());
  });
});
