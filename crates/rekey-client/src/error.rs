use std::fmt;

/// Every way a call can fail. Each variant has a stable [`Error::code`] and a
/// concrete [`Error::fix`], so an app can branch on the code and show the fix.
///
/// # Example
/// ```
/// use rekey_client::Error;
/// let err = Error::LeaseExpired;
/// assert_eq!(err.code(), "LICENSE_FILE_LEASE_EXPIRED");
/// assert!(err.fix().contains("refresh"));
/// ```
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    BadEd25519Signature,
    BadMlDsaSignature,
    WrongFingerprint,
    WrongApplication,
    LeaseExpired,
    UnknownKid {
        kid: String,
    },
    UnknownVersion,
    MalformedLicence {
        detail: String,
    },
    InvalidPublicKey {
        kid: String,
    },
    ClockRolledBack,
    NotActivated,
    LicenceFileNotIssued,
    MachineIdUnavailable {
        detail: String,
    },
    Storage {
        detail: String,
    },
    Network {
        detail: String,
    },
    Server {
        status: u16,
        code: String,
        message: String,
    },
    Rejected {
        reason: String,
    },
    ReleaseDocumentBadSignature,
    ReleaseDocumentUnknownKey {
        kid: String,
    },
    ReleaseDocumentInvalidPublicKey {
        kid: String,
    },
    ReleaseDocumentMismatch {
        field: &'static str,
    },
    ReleaseDocumentStale,
    ReleaseDocumentMalformed {
        detail: String,
    },
    InvalidVersion {
        version: String,
    },
    DownloadRefused {
        status: u16,
    },
    DownloadMismatch,
    DownloadPartExists {
        path: String,
    },
    DownloadWriteFailed {
        detail: String,
    },
}

impl Error {
    pub fn code(&self) -> &'static str {
        match self {
            Error::BadEd25519Signature => "LICENSE_FILE_BAD_ED25519_SIGNATURE",
            Error::BadMlDsaSignature => "LICENSE_FILE_BAD_ML_DSA_SIGNATURE",
            Error::WrongFingerprint => "LICENSE_FILE_WRONG_FINGERPRINT",
            Error::WrongApplication => "LICENSE_FILE_WRONG_APPLICATION",
            Error::LeaseExpired => "LICENSE_FILE_LEASE_EXPIRED",
            Error::UnknownKid { .. } => "LICENSE_FILE_UNKNOWN_KID",
            Error::UnknownVersion => "LICENSE_FILE_UNKNOWN_VERSION",
            Error::MalformedLicence { .. } => "LICENSE_FILE_MALFORMED",
            Error::InvalidPublicKey { .. } => "LICENSE_FILE_INVALID_PUBLIC_KEY",
            Error::ClockRolledBack => "LICENSE_FILE_CLOCK_ROLLED_BACK",
            Error::NotActivated => "LICENSE_NOT_ACTIVATED",
            Error::LicenceFileNotIssued => "LICENSE_FILE_NOT_ISSUED",
            Error::MachineIdUnavailable { .. } => "MACHINE_ID_UNAVAILABLE",
            Error::Storage { .. } => "LICENSE_STORAGE_FAILED",
            Error::Network { .. } => "NETWORK_UNREACHABLE",
            Error::Server { .. } => "SERVER_ERROR",
            Error::Rejected { .. } => "LICENSE_REJECTED",
            Error::ReleaseDocumentBadSignature => "RELEASE_DOCUMENT_BAD_SIGNATURE",
            Error::ReleaseDocumentUnknownKey { .. } => "RELEASE_DOCUMENT_UNKNOWN_KEY",
            Error::ReleaseDocumentInvalidPublicKey { .. } => "RELEASE_DOCUMENT_INVALID_PUBLIC_KEY",
            Error::ReleaseDocumentMismatch { .. } => "RELEASE_DOCUMENT_MISMATCH",
            Error::ReleaseDocumentStale => "RELEASE_DOCUMENT_STALE",
            Error::ReleaseDocumentMalformed { .. } => "RELEASE_DOCUMENT_MALFORMED",
            Error::InvalidVersion { .. } => "RELEASE_VERSION_INVALID",
            Error::DownloadRefused { .. } => "RELEASE_DOWNLOAD_REFUSED",
            Error::DownloadMismatch => "RELEASE_DOWNLOAD_MISMATCH",
            Error::DownloadPartExists { .. } => "RELEASE_DOWNLOAD_PART_EXISTS",
            Error::DownloadWriteFailed { .. } => "RELEASE_DOWNLOAD_WRITE_FAILED",
        }
    }

    pub fn fix(&self) -> &'static str {
        match self {
            Error::BadEd25519Signature | Error::BadMlDsaSignature => {
                "The licence file was altered or signed by another server. Call refresh() to fetch a fresh one."
            }
            Error::WrongFingerprint => {
                "The licence file belongs to another machine or application. Call activate() on this machine."
            }
            Error::WrongApplication => {
                "The licence file was issued for another application. Call activate() with a key for this one, and check Config.application_id."
            }
            Error::LeaseExpired => {
                "The lease and grace period have both passed. Call refresh() while online."
            }
            Error::UnknownKid { .. } => {
                "The file was signed with a key this build does not embed. Ship the server's current public keys in Config.public_keys."
            }
            Error::UnknownVersion => {
                "The licence file format is newer than this client. Update rekey-client."
            }
            Error::MalformedLicence { .. } => {
                "The stored licence file is not valid. Call refresh() or activate() to replace it."
            }
            Error::InvalidPublicKey { .. } => {
                "Config.public_keys holds a key that is not valid base64url of the expected key type. Copy the keys again from the server."
            }
            Error::ClockRolledBack => {
                "The system clock is more than 24 hours behind the last time this app saw. Fix the clock, then call refresh() while online."
            }
            Error::NotActivated => {
                "No licence key is stored on this machine. Call activate() first."
            }
            Error::LicenceFileNotIssued => {
                "The server accepted the key and kept this machine's seat but sent no licence file: the operator blocked this machine, or the server could not sign one. The key is stored, so call refresh() later, or release() to give the seat back."
            }
            Error::MachineIdUnavailable { .. } => {
                "This platform exposes no machine id the client can read. Run on Windows, macOS or Linux."
            }
            Error::Storage { .. } => {
                "Config.storage_dir must be a directory this process can create, read and write."
            }
            Error::Network { .. } => {
                "Check Config.api_url and the network connection, then try again. check() keeps working offline meanwhile."
            }
            Error::Server { .. } => {
                "The server refused the request. The message names the cause; check Config.publishable_key and the application's licence settings."
            }
            Error::Rejected { .. } => {
                "The server refused this licence. The reason names why: unknown, wrong_application, revoked, expired, suspended, seats_exhausted, not_activated or device_blocked. After device_blocked the key stays stored, so refresh() works again once the operator unblocks this machine."
            }
            Error::ReleaseDocumentBadSignature => {
                "The release document was altered or signed by another deployment. Do not act on it. Fetch it again, and check that Config.public_keys holds this server's keys."
            }
            Error::ReleaseDocumentUnknownKey { .. } => {
                "The release document was signed with a key set this build does not embed, most often because the server rotated its keys. Ship the server's current public keys, from GET /.well-known/license-file-keys.json, in Config.public_keys."
            }
            Error::ReleaseDocumentInvalidPublicKey { .. } => {
                "A key set in Config.public_keys is not valid base64url. Copy the keys again, unchanged, from GET /.well-known/license-file-keys.json."
            }
            Error::ReleaseDocumentMismatch { .. } => {
                "The document is validly signed but is not the one asked for: another kind of document, application, channel or platform. Fetch the manifest or changelog for the application, channel and platform you passed."
            }
            Error::ReleaseDocumentStale => {
                "The document was signed longer ago than the max_age you passed. Fetch it again. If a fresh copy still fails, check the system clock, or pass a longer max_age: at least 30 minutes for a mirrored copy."
            }
            Error::ReleaseDocumentMalformed { .. } => {
                "The text is not a release document this client reads. Fetch it again. If a fresh copy still fails, its format is newer than this client: update rekey-client."
            }
            Error::InvalidVersion { .. } => {
                "Pass versions as semantic versions such as 1.4.0 or 1.5.0-beta.1."
            }
            Error::DownloadRefused { .. } => {
                "The storage host refused the link, most often because it expired: a link lasts five minutes. Call request_download() again and download() straight away."
            }
            Error::DownloadMismatch => {
                "The file is not the one the verified manifest names, by size or SHA-512, so nothing was kept. Call release_manifest(), request_download() and download() again, and do not run a file that fails this check."
            }
            Error::DownloadPartExists { .. } => {
                "A file named like the destination plus .part is in the way: an earlier download that was interrupted, or something placed there. download() never writes through it. Remove it, then call download() again."
            }
            Error::DownloadWriteFailed { .. } => {
                "The destination passed to download() must be a file path in a directory this process can write to, with room for the file."
            }
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::BadEd25519Signature => write!(f, "the Ed25519 signature does not verify"),
            Error::BadMlDsaSignature => write!(f, "the ML-DSA-65 signature does not verify"),
            Error::WrongFingerprint => {
                write!(f, "the licence file is bound to a different fingerprint")
            }
            Error::WrongApplication => {
                write!(f, "the licence file was issued for a different application")
            }
            Error::LeaseExpired => write!(f, "the licence lease and grace period have passed"),
            Error::UnknownKid { kid } => write!(f, "no embedded public key has kid {kid:?}"),
            Error::UnknownVersion => write!(f, "the licence file version is not 1"),
            Error::MalformedLicence { detail } => write!(f, "malformed licence file: {detail}"),
            Error::InvalidPublicKey { kid } => write!(f, "public key set {kid:?} is invalid"),
            Error::ClockRolledBack => write!(f, "the system clock moved backwards"),
            Error::NotActivated => write!(f, "this machine has no activated licence"),
            Error::LicenceFileNotIssued => {
                write!(f, "the server activated the key but issued no licence file")
            }
            Error::MachineIdUnavailable { detail } => {
                write!(f, "could not read the machine id: {detail}")
            }
            Error::Storage { detail } => write!(f, "licence storage failed: {detail}"),
            Error::Network { detail } => write!(f, "could not reach the server: {detail}"),
            Error::Server {
                status,
                code,
                message,
            } => write!(f, "server answered {status} {code}: {message}"),
            Error::Rejected { reason } => write!(f, "the server refused the licence: {reason}"),
            Error::ReleaseDocumentBadSignature => {
                write!(f, "a signature on the release document does not verify")
            }
            Error::ReleaseDocumentUnknownKey { kid } => {
                write!(
                    f,
                    "the release document is signed with key set {kid:?}, which is not embedded"
                )
            }
            Error::ReleaseDocumentInvalidPublicKey { kid } => {
                write!(f, "embedded public key set {kid:?} is invalid")
            }
            Error::ReleaseDocumentMismatch { field } => {
                write!(f, "the release document's {field} is not the one asked for")
            }
            Error::ReleaseDocumentStale => {
                write!(f, "the release document is older than the allowed age")
            }
            Error::ReleaseDocumentMalformed { detail } => {
                write!(f, "malformed release document: {detail}")
            }
            Error::InvalidVersion { version } => {
                write!(f, "{version:?} is not a semantic version")
            }
            Error::DownloadRefused { status } => {
                write!(f, "the storage host answered {status} to the download")
            }
            Error::DownloadMismatch => {
                write!(
                    f,
                    "the file does not match the size and SHA-512 the verified manifest names"
                )
            }
            Error::DownloadPartExists { path } => write!(f, "{path} already exists"),
            Error::DownloadWriteFailed { detail } => {
                write!(f, "could not write the download: {detail}")
            }
        }
    }
}

impl std::error::Error for Error {}
