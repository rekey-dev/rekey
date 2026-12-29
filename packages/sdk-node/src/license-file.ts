import { canonicalJson, signatureHolds, type ReleaseSigningKeySet } from './releases.js';

/** The signed statement `licenses.verify` and `licenses.refresh` return for one machine. */
export interface LicenseFile {
  v: number;
  kid: string;
  licenseId: string;
  applicationId: string;
  /** `user:<id>` or `org:<id>`. */
  subject: string;
  fingerprint: string;
  policy: string;
  entitlements: Record<string, boolean | number | string>;
  issuedAt: string;
  leaseUntil: string;
  graceUntil: string;
  updatesUntil: string | null;
  sig: { ed25519: string; mlDsa65: string };
}

export type LicenseFileErrorCode =
  | 'LICENSE_FILE_UNKNOWN_VERSION'
  | 'LICENSE_FILE_UNKNOWN_KID'
  | 'LICENSE_FILE_BAD_ED25519_SIGNATURE'
  | 'LICENSE_FILE_BAD_ML_DSA_SIGNATURE'
  | 'LICENSE_FILE_WRONG_FINGERPRINT'
  | 'LICENSE_FILE_WRONG_APPLICATION'
  | 'LICENSE_FILE_BUILD_NOT_COVERED'
  | 'LICENSE_FILE_LEASE_EXPIRED';

export type LicenseFileCheck =
  | { ok: true; file: LicenseFile }
  | { ok: false; code: Exclude<LicenseFileErrorCode, 'LICENSE_FILE_LEASE_EXPIRED' | 'LICENSE_FILE_BUILD_NOT_COVERED'> }
  /** `inGrace`: the lease has ended but `graceUntil` has not, so the app may still run while it asks to go online. */
  | { ok: false; code: 'LICENSE_FILE_LEASE_EXPIRED'; inGrace: boolean; file: LicenseFile }
  /** This build is dated after the licence's `updatesUntil`: the licence is good, for an earlier version. */
  | { ok: false; code: 'LICENSE_FILE_BUILD_NOT_COVERED'; file: LicenseFile };

/**
 * Check a saved licence file with no network, against the public keys your
 * app ships (from `GET /.well-known/license-file-keys.json`). The checks run
 * in a fixed order (version, key set, signatures, machine, application,
 * update window, lease) and each failure has its own code.
 *
 * `profile: 'dual'` checks Ed25519 and ML-DSA-65 and needs Node 24 or newer;
 * `'ed25519'` checks that one alone. `applicationId` is required because the
 * keys are deployment-wide: a file signed for another product on the same
 * server carries a valid signature too.
 *
 * @example
 * ```ts
 * const check = verifyLicenseFile(saved, { publicKeys, profile: 'dual', applicationId, fingerprint });
 * if (check.ok) start(check.file.entitlements);
 * else if (check.code === 'LICENSE_FILE_LEASE_EXPIRED' && check.inGrace) startAndAskToGoOnline();
 * else askForTheKey();
 * ```
 */
export function verifyLicenseFile(
  file: unknown,
  check: {
    publicKeys: readonly ReleaseSigningKeySet[];
    profile: 'dual' | 'ed25519';
    applicationId: string;
    fingerprint: string;
    now?: Date;
    /**
     * When this build was made, compiled into the app. Give it and a licence
     * whose `updatesUntil` is earlier is refused with
     * `LICENSE_FILE_BUILD_NOT_COVERED`, so a build from after the update
     * window does not run on a licence that ended before it.
     */
    buildDate?: Date;
  },
): LicenseFileCheck {
  const document = (file !== null && typeof file === 'object' ? file : {}) as Partial<LicenseFile>;
  if (document.v !== 1) return { ok: false, code: 'LICENSE_FILE_UNKNOWN_VERSION' };
  const keySet = check.publicKeys.find((k) => k.kid === document.kid);
  if (!keySet) return { ok: false, code: 'LICENSE_FILE_UNKNOWN_KID' };

  const { sig, ...unsigned } = document;
  const bytes = Buffer.from(canonicalJson(unsigned), 'utf8');
  if (!signatureHolds(bytes, { kty: 'OKP', crv: 'Ed25519', x: keySet.ed25519 }, sig?.ed25519)) {
    return { ok: false, code: 'LICENSE_FILE_BAD_ED25519_SIGNATURE' };
  }
  if (
    check.profile === 'dual' &&
    !signatureHolds(bytes, { kty: 'AKP', alg: 'ML-DSA-65', pub: keySet.mlDsa65 }, sig?.mlDsa65)
  ) {
    return { ok: false, code: 'LICENSE_FILE_BAD_ML_DSA_SIGNATURE' };
  }
  if (document.fingerprint !== check.fingerprint) return { ok: false, code: 'LICENSE_FILE_WRONG_FINGERPRINT' };
  if (document.applicationId !== check.applicationId) return { ok: false, code: 'LICENSE_FILE_WRONG_APPLICATION' };

  const signed = document as LicenseFile;
  if (check.buildDate && signed.updatesUntil !== null && !(check.buildDate.getTime() <= Date.parse(signed.updatesUntil))) {
    return { ok: false, code: 'LICENSE_FILE_BUILD_NOT_COVERED', file: signed };
  }
  const now = (check.now ?? new Date()).getTime();
  // NaN for a malformed timestamp, which then fails both comparisons.
  if (!(now <= Date.parse(signed.leaseUntil))) {
    return { ok: false, code: 'LICENSE_FILE_LEASE_EXPIRED', inGrace: now <= Date.parse(signed.graceUntil), file: signed };
  }
  return { ok: true, file: signed };
}
