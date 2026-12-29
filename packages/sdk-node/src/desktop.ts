import { generateKeyPairSync, sign } from 'node:crypto';
import type { LicenseRefreshResultDto, LicenseTrialStartDto, LicenseVerifyResultDto } from '@rekey.dev/shared-types';
import { Rekey, RekeyError } from './index.js';
import { LicenceStorage, type StorageCodec } from './licence-storage.js';
import { verifyLicenseFile, type LicenseFile, type LicenseFileCheck, type LicenseFileErrorCode } from './license-file.js';
import { machineFingerprint } from './machine-fingerprint.js';
import { signatureHolds, type ReleaseSigningKeySet } from './releases.js';

export { machineFingerprint, RekeyError };
export type { LicenseFileErrorCode, ReleaseSigningKeySet, StorageCodec };

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** The policy the server signs into the file of a machine's free trial. */
const TRIAL_POLICY = 'trial';
const CLOCK_ROLLBACK_TOLERANCE_MS = 24 * HOUR_MS;
const REFRESH_INTERVAL_MS = 24 * HOUR_MS;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_LABEL_LENGTH = 120;

type RefusalOf<T> = Extract<T, { ok: false }> extends { reason: infer R } ? R : never;

/** Why the server refused a key. See docs/licenses.md for what to tell the customer. */
export type LicenceRefusalReason = RefusalOf<LicenseVerifyResultDto> | RefusalOf<LicenseRefreshResultDto>;

/** What a verified licence file says. */
export interface DesktopLicenceDetails {
  licenceId: string;
  /** `user:<id>`, `org:<id>` or, on a free trial, `trial:<id>`. */
  subject: string;
  policy: string;
  /** The plan's features and limits when the file was issued. */
  entitlements: Record<string, boolean | number | string>;
  issuedAt: Date;
  leaseUntil: Date;
  graceUntil: Date;
  /** The last build date the licence covers, or null for every build. */
  updatesUntil: Date | null;
}

/** Why a saved file cannot be trusted. */
export type InvalidLicenceCode =
  | Exclude<LicenseFileErrorCode, 'LICENSE_FILE_LEASE_EXPIRED' | 'LICENSE_FILE_BUILD_NOT_COVERED'>
  | 'LICENSE_FILE_MALFORMED';

/** Where this machine stands. Switch on `status`; only `licensed`, `trial` and `grace` may run the paid app. */
export type DesktopLicenceState =
  | ({ status: 'licensed' } & DesktopLicenceDetails)
  /** A free trial started with `startTrial`. It ends at `leaseUntil`, with no grace. */
  | ({ status: 'trial'; daysLeft: number } & DesktopLicenceDetails)
  /** The lease has ended and `graceUntil` has not. Run, and ask to go online. */
  | ({ status: 'grace' } & DesktopLicenceDetails)
  /** The lease and the grace period have both ended. Going online and refreshing can bring a licence back. An ended trial has `policy: 'trial'`: offer to buy. */
  | ({ status: 'expired' } & DesktopLicenceDetails)
  /** This build is dated after `updatesUntil`. The licence is good, for an earlier version. */
  | ({ status: 'build-not-covered' } & DesktopLicenceDetails)
  /** The clock is more than a day behind the last time seen here, or behind the file's issue time. */
  | { status: 'clock-rolled-back' }
  /** The saved file was altered, belongs to another machine, or is signed with a key this build does not have. */
  | { status: 'invalid'; code: InvalidLicenceCode }
  /** No licence is saved. Ask for the key. */
  | { status: 'none' }
  /** The server said no. Only `activate` and `refresh` return this. */
  | { status: 'refused'; reason: LicenceRefusalReason };

export interface DesktopLicenceOptions {
  apiUrl: string;
  /** The `rp_pub_` key. Never ship a secret key. */
  publishableKey: string;
  applicationId: string;
  /** From `GET /.well-known/license-file-keys.json`, compiled into the app. */
  publicKeys: readonly ReleaseSigningKeySet[];
  /** A directory of the app's own, under the user's app data. */
  storageDir: string;
  /** `'dual'` needs a runtime where {@link supportsDualProfile} is true. */
  profile: 'dual' | 'ed25519';
  /** When this build was made. Give it to hold the app to the licence's update window. */
  buildDate?: Date;
  /** The app's version, such as `app.getVersion()`. Sent with the operating system, so you can see which versions are in use. */
  appVersion?: string;
  /** The fingerprint an app already ships, so its customers keep their seats. Default: {@link machineFingerprint}. */
  fingerprint?: string;
  /** Encrypts the saved files. Without one they are plain text only this user can read. */
  codec?: StorageCodec;
  /** Default: the global `fetch`. */
  fetch?: typeof fetch;
}

/**
 * One application's licence on this machine. A call that gets no usable
 * answer (offline, a server fault, storage that fails) throws a `RekeyError`
 * and leaves the saved licence as it was, so fall back to `check()`. The one
 * exception is `LICENSE_FILE_NOT_ISSUED` from `activate`: the server took the
 * seat and sent no file, so only the key is saved.
 */
export interface DesktopLicence {
  /** Checks the key, takes a seat and saves the licence. `label` names this computer to the customer. A refused key changes nothing saved. */
  activate(key: string, options?: { label?: string }): Promise<DesktopLicenceState>;
  /**
   * Starts the free trial a licence plan offers on this machine, with no
   * account and no key, and saves it. Asking again gives the same trial with
   * the same end. With a key already saved it asks the server for nothing and
   * returns what `check` does. Throws `LICENSE_TRIAL_ENDED` once the machine
   * has used its trial, with `details.buyUrl` when the server knows one.
   *
   * @example
   * ```ts
   * const state = await licence.startTrial('pro');
   * if (state.status === 'trial') banner(`${state.daysLeft} days left`);
   * ```
   */
  startTrial(planSlug: string, options?: { label?: string }): Promise<DesktopLicenceState>;
  /** Reads the saved licence. No network. */
  check(): Promise<DesktopLicenceState>;
  /**
   * Gets a new licence file. A refusal deletes the saved licence and key, except
   * `device_blocked`, which keeps the key so a refresh works after an unblock.
   * With no key saved, as on a trial, it returns what `check` does.
   */
  refresh(): Promise<DesktopLicenceState>;
  /** True once a day has passed since the saved file was issued, and when there is a key but no usable file. */
  refreshDue(now?: Date): boolean;
  /**
   * Gives the seat back and deletes the saved files. Offline, it throws and
   * keeps both. When the server refuses the key it deletes them and throws
   * `LICENSE_REJECTED` with `details.reason`.
   */
  release(): Promise<void>;
  /**
   * Headers for electron-updater: `check` for the update check, `download` for
   * the download, which must not carry the licence. Throws
   * `LICENSE_NOT_ACTIVATED` when no key is saved.
   */
  updateHeaders(): Promise<{ check: Record<string, string>; download: Record<string, string> }>;
}

/**
 * Whether this runtime can check ML-DSA-65, which `profile: 'dual'` needs.
 * It makes a key, signs with it and checks the signature the way a licence
 * file is checked. Node 24 with OpenSSL 3.5 can. Electron uses another
 * cryptography library, so ask on the version you ship.
 *
 * @example
 * ```ts
 * const profile = supportsDualProfile() ? 'dual' : 'ed25519';
 * ```
 */
export function supportsDualProfile(): boolean {
  try {
    // The installed type definitions do not list ML-DSA yet.
    const generate = generateKeyPairSync as unknown as (type: string) => ReturnType<typeof generateKeyPairSync>;
    const { publicKey, privateKey } = generate('ml-dsa-65') as unknown as {
      publicKey: { export(options: { format: 'jwk' }): { pub?: string } };
      privateKey: Parameters<typeof sign>[2];
    };
    const message = Buffer.from('rekey');
    const { pub = '' } = publicKey.export({ format: 'jwk' });
    return signatureHolds(message, { kty: 'AKP', alg: 'ML-DSA-65', pub }, sign(null, message, privateKey).toString('base64url'));
  } catch {
    return false;
  }
}

function detailsOf(file: LicenseFile): DesktopLicenceDetails {
  return {
    licenceId: file.licenseId,
    subject: file.subject,
    policy: file.policy,
    entitlements: file.entitlements,
    issuedAt: new Date(file.issuedAt),
    leaseUntil: new Date(file.leaseUntil),
    graceUntil: new Date(file.graceUntil),
    updatesUntil: file.updatesUntil === null ? null : new Date(file.updatesUntil),
  };
}

function statusOf(check: Extract<LicenseFileCheck, { file: LicenseFile }>): 'licensed' | 'grace' | 'expired' | 'build-not-covered' {
  if (check.ok) return 'licensed';
  if (check.code === 'LICENSE_FILE_BUILD_NOT_COVERED') return 'build-not-covered';
  return check.inGrace ? 'grace' : 'expired';
}

function parseSaved(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The server takes 120 UTF-16 units; a cut never splits a character. */
function sendableLabel(label = ''): string {
  let sendable = '';
  for (const character of label.trim()) {
    if (sendable.length + character.length > MAX_LABEL_LENGTH) break;
    sendable += character;
  }
  return sendable;
}

/** A sign-in page or a proxy can answer 200 with something else, which must never read as a refusal. */
function requireOutcome<T extends { ok: boolean; reason?: string }>(result: T | undefined): T {
  if (result?.ok === true || (result?.ok === false && typeof result.reason === 'string')) return result;
  throw new RekeyError({
    code: 'UNEXPECTED_RESPONSE',
    message: 'The answer did not come from the Rekey API.',
    fix: 'Check `apiUrl`, and that no proxy or network sign-in page answers in its place. The saved licence was not changed.',
  });
}

function notActivated(): RekeyError {
  return new RekeyError({
    code: 'LICENSE_NOT_ACTIVATED',
    message: 'No licence key is saved on this machine.',
    fix: 'Call activate() with the customer\'s key first.',
  });
}

class StoredDesktopLicence implements DesktopLicence {
  private readonly rekey: Rekey;
  private readonly storage: LicenceStorage;
  private fingerprint: string | undefined;
  private lastChange: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: DesktopLicenceOptions) {
    this.rekey = new Rekey({
      apiUrl: options.apiUrl,
      secretKey: options.publishableKey,
      timeoutMs: REQUEST_TIMEOUT_MS,
      ...(options.fetch && { fetch: options.fetch }),
    });
    this.storage = new LicenceStorage(options.storageDir, options.codec);
    this.fingerprint = options.fingerprint;
  }

  activate(key: string, options?: { label?: string }): Promise<DesktopLicenceState> {
    return this.inTurn(async () => {
      const licenceKey = key.trim();
      const label = sendableLabel(options?.label);
      const result = requireOutcome(
        await this.rekey.licenses.verify({
          key: licenceKey,
          machineFingerprint: await this.machine(),
          ...(label && { label }),
          ...this.appDetails(),
        }),
      );
      if (!result.ok) return { status: 'refused', reason: result.reason };
      if (!result.licenseFile) return this.keepKeyWithoutFile(licenceKey);
      return this.store(result.licenseFile, licenceKey);
    });
  }

  startTrial(planSlug: string, options?: { label?: string }): Promise<DesktopLicenceState> {
    return this.inTurn(async () => {
      if (this.storage.readState().licenceKey !== null) return this.check();
      const label = sendableLabel(options?.label);
      const { licenseFile } = requireOutcome(
        await this.rekey.send<LicenseTrialStartDto>('POST', '/api/v1/licenses/trial', {
          planSlug,
          fingerprint: await this.machine(),
          ...(label && { label }),
        }),
      );
      return this.store(licenseFile, null);
    });
  }

  async check(): Promise<DesktopLicenceState> {
    if (this.storage.readLicence() === null) return { status: 'none' };
    const fingerprint = await this.machine();
    // Read after the await: a release may have finished in the meantime.
    const text = this.storage.readLicence();
    if (text === null) return { status: 'none' };
    const saved = parseSaved(text);
    if (saved === undefined) return { status: 'invalid', code: 'LICENSE_FILE_MALFORMED' };

    const now = new Date();
    const check = this.verify(saved, { fingerprint, now, buildDate: this.options.buildDate });
    if (!('file' in check)) return { status: 'invalid', code: check.code };
    if (this.clockRolledBack(now, check.file)) return { status: 'clock-rolled-back' };
    const details = detailsOf(check.file);
    if (check.ok && details.policy === TRIAL_POLICY) {
      return { status: 'trial', daysLeft: Math.ceil((details.leaseUntil.getTime() - now.getTime()) / DAY_MS), ...details };
    }
    return { status: statusOf(check), ...details };
  }

  refresh(): Promise<DesktopLicenceState> {
    return this.inTurn(async () => {
      const key = this.storage.readState().licenceKey;
      if (key === null) return this.check();
      const result = requireOutcome(
        await this.rekey.licenses.refresh({ key, machineFingerprint: await this.machine(), ...this.appDetails() }),
      );
      if (result.ok) return this.store(result.licenseFile, key);
      if (result.reason === 'device_blocked') this.storage.clearLicence();
      else this.storage.clear();
      return { status: 'refused', reason: result.reason };
    });
  }

  refreshDue(now: Date = new Date()): boolean {
    if (this.storage.readState().licenceKey === null) return false;
    const saved = parseSaved(this.storage.readLicence() ?? '') as Partial<LicenseFile> | null | undefined;
    const check = this.verify(saved, { fingerprint: this.fingerprint ?? String(saved?.fingerprint), now });
    if (!check.ok) return true;
    return now.getTime() - Date.parse(check.file.issuedAt) >= REFRESH_INTERVAL_MS;
  }

  release(): Promise<void> {
    return this.inTurn(async () => {
      const result = requireOutcome(
        await this.rekey.licenses.deactivate({ key: this.storedKey(), machineFingerprint: await this.machine() }),
      );
      this.storage.clear();
      if (!result.ok) {
        throw new RekeyError({
          code: 'LICENSE_REJECTED',
          message: `The server refused to release the seat: ${result.reason}.`,
          fix: 'The saved licence is deleted. The key is no longer valid, so there is nothing more to do on this machine.',
          details: { reason: result.reason },
        });
      }
    });
  }

  async updateHeaders(): Promise<{ check: Record<string, string>; download: Record<string, string> }> {
    // Lowercase: older electron-updater versions drop only the lowercase name on a redirect.
    const authorization = `Bearer ${this.options.publishableKey}`;
    return {
      check: {
        authorization,
        'x-rekey-license-key': this.storedKey(),
        'x-rekey-machine-fingerprint': await this.machine(),
      },
      download: { authorization },
    };
  }

  /** One change at a time, so a refresh still in flight cannot save a licence that was just released. */
  private inTurn<T>(change: () => Promise<T>): Promise<T> {
    const turn = this.lastChange.then(change);
    this.lastChange = turn.catch(() => undefined);
    return turn;
  }

  private async machine(): Promise<string> {
    return (this.fingerprint ??= await machineFingerprint(this.options.applicationId));
  }

  private appDetails(): { os: string; appVersion?: string } {
    const { appVersion } = this.options;
    return { os: process.platform, ...(appVersion && { appVersion }) };
  }

  private storedKey(): string {
    const key = this.storage.readState().licenceKey;
    if (key === null) throw notActivated();
    return key;
  }

  private verify(file: unknown, at: { fingerprint: string; now: Date; buildDate?: Date | undefined }): LicenseFileCheck {
    const { publicKeys, profile, applicationId } = this.options;
    return verifyLicenseFile(file, {
      publicKeys,
      profile,
      applicationId,
      fingerprint: at.fingerprint,
      now: at.now,
      ...(at.buildDate && { buildDate: at.buildDate }),
    });
  }

  /** The seat is taken, so the key stays for a later refresh or release. */
  private keepKeyWithoutFile(licenceKey: string): never {
    this.storage.clearLicence();
    this.storage.writeState({ licenceKey, lastSeenSecs: 0 });
    throw new RekeyError({
      code: 'LICENSE_FILE_NOT_ISSUED',
      message: 'The server activated the key but issued no licence file.',
      fix: 'An operator blocked this machine, or the server could not sign. The key is saved: call refresh() later, which says which it was.',
    });
  }

  /**
   * The last time seen restarts from the server's issue time, so an online
   * refresh is what clears a clock that once ran ahead.
   */
  private async store(file: unknown, licenceKey: string | null): Promise<DesktopLicenceState> {
    const check = this.verify(file, { fingerprint: await this.machine(), now: new Date() });
    if (!('file' in check)) {
      throw new RekeyError({
        code: check.code,
        message: 'The server sent a licence file this build does not accept, so it was not saved.',
        fix: 'Compile in the current keys from /.well-known/license-file-keys.json of the server at `apiUrl`, and check `applicationId`.',
      });
    }
    this.storage.writeLicence(JSON.stringify(file));
    this.storage.writeState({ licenceKey, lastSeenSecs: Math.floor(Date.parse(check.file.issuedAt) / 1000) });
    return this.check();
  }

  private clockRolledBack(now: Date, file: LicenseFile): boolean {
    const state = this.storage.readState();
    const latestKnown = Math.max(state.lastSeenSecs * 1000, Date.parse(file.issuedAt));
    if (now.getTime() + CLOCK_ROLLBACK_TOLERANCE_MS < latestKnown) return true;
    const nowSecs = Math.floor(now.getTime() / 1000);
    if (nowSecs > state.lastSeenSecs) this.storage.writeState({ ...state, lastSeenSecs: nowSecs });
    return false;
  }
}

/**
 * The licence of a desktop app, kept on this machine: activate a key, check
 * it with no network, refresh it, and give the seat back. For Electron's main
 * process or any Node app. It behaves as the Rust client does.
 *
 * @example
 * ```ts
 * const licence = createDesktopLicence({ apiUrl, publishableKey, applicationId, publicKeys, storageDir, profile: 'ed25519' });
 * let state = await licence.check();
 * if (state.status === 'none') state = await licence.activate(enteredKey, { label: hostname() });
 * else if (licence.refreshDue()) state = await licence.refresh().catch(() => state);
 * if (state.status === 'licensed' || state.status === 'grace') start(state.entitlements);
 * ```
 *
 * @throws {RekeyError} `CONFIG_INVALID_PUBLISHABLE_KEY`, or `CONFIG_DUAL_PROFILE_UNSUPPORTED`
 * when `profile` is `'dual'` and this runtime cannot check ML-DSA-65.
 */
export function createDesktopLicence(options: DesktopLicenceOptions): DesktopLicence {
  if (!options.publishableKey.startsWith('rp_pub_')) {
    throw new RekeyError({
      code: 'CONFIG_INVALID_PUBLISHABLE_KEY',
      message: 'createDesktopLicence: publishableKey must start with `rp_pub_`.',
      fix: 'Copy the publishable key from the panel: open the product, then API keys. Never put a secret key in an app you ship.',
    });
  }
  if (options.profile === 'dual' && !supportsDualProfile()) {
    throw new RekeyError({
      code: 'CONFIG_DUAL_PROFILE_UNSUPPORTED',
      message: "This runtime cannot check ML-DSA-65, so profile 'dual' would refuse every licence file.",
      fix: "Pass profile 'ed25519', or choose with supportsDualProfile().",
    });
  }
  return new StoredDesktopLicence(options);
}
