//! The public release documents: verify a manifest or changelog offline, find
//! the version this install is offered, and decide whether to update.

use std::cmp::Ordering;
use std::time::{Duration, SystemTime};

use aws_lc_rs::digest::{SHA256, digest};
use serde::Deserialize;
use serde_json::Value;

use crate::error::Error;
use crate::licence::{
    PublicKeySet, SIGNATURE_PROFILE, SignatureProfile, parse_time, verified_claims,
};

const MANIFEST_TYPE: &str = "rekey.release-manifest";
const CHANGELOG_TYPE: &str = "rekey.release-changelog";
const FULL_ROLLOUT: u8 = 100;

/// Which documents to read: a channel such as `latest` and a platform
/// (`windows`, `mac`, `linux` or `android`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseTarget {
    pub channel: String,
    pub platform: String,
}

/// One installer of a version. The manifest holds no download link; ask for
/// one with [`crate::Rekey::request_download`].
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseFile {
    pub arch: String,
    pub format: String,
    pub file_name: String,
    pub size: u64,
    /// Base64 SHA-512 of the file.
    pub sha512: String,
}

/// One version a manifest offers.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseOffer {
    pub version: String,
    pub release_date: String,
    /// An install offered this version and below this floor must update.
    pub minimum_version: Option<String>,
    pub files: Vec<ReleaseFile>,
}

/// A version offered to part of the installs: those whose
/// [`rollout_bucket`] is below `rollout_percentage`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseRollout {
    #[serde(flatten)]
    pub offer: ReleaseOffer,
    pub rollout_percentage: u8,
}

/// A verified `latest.yml`.
#[derive(Debug, Clone, PartialEq)]
pub struct ReleaseManifest {
    pub application_id: String,
    pub channel: String,
    pub platform: String,
    pub issued_at: SystemTime,
    /// The newest version every install is offered. `None` when no version
    /// is fully rolled out: installs outside a staged rollout are offered nothing.
    pub offer: Option<ReleaseOffer>,
    /// During a staged rollout, the newer version part of the installs is
    /// offered. A partly rolled out version is never in `offer`.
    pub rollout: Option<ReleaseRollout>,
    /// The signatures that were checked before this manifest was returned.
    pub verified_with: SignatureProfile,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangelogEntry {
    pub version: String,
    pub release_date: String,
    pub notes: Option<String>,
}

/// A verified `changelog.yml`: the newest published versions, newest first.
#[derive(Debug, Clone, PartialEq)]
pub struct ReleaseChangelog {
    pub application_id: String,
    pub channel: String,
    pub platform: String,
    pub issued_at: SystemTime,
    pub versions: Vec<ChangelogEntry>,
    pub verified_with: SignatureProfile,
}

/// What an install should do about the version it is offered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Update {
    /// Nothing newer is offered to this install.
    None,
    /// A newer version is offered and the installed one may keep running.
    Optional(ReleaseOffer),
    /// A newer version is offered and the installed one is below its floor.
    Mandatory(ReleaseOffer),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestBody {
    version: Option<String>,
    release_date: Option<String>,
    minimum_version: Option<String>,
    files: Vec<ReleaseFile>,
    rollout: Option<ReleaseRollout>,
}

#[derive(Deserialize)]
struct ChangelogBody {
    versions: Vec<ChangelogEntry>,
}

struct Verified {
    claims: Value,
    issued_at: SystemTime,
}

fn malformed(detail: impl std::fmt::Display) -> Error {
    Error::ReleaseDocumentMalformed {
        detail: detail.to_string(),
    }
}

/// Signatures first, then what the document is about, then its age. The keys
/// are deployment-wide, so a changelog, or a manifest for another application,
/// channel or platform, is validly signed too.
fn verify_document(
    text: &str,
    public_keys: &[PublicKeySet],
    kind: &'static str,
    application_id: &str,
    target: &ReleaseTarget,
    max_age: Option<Duration>,
    now: SystemTime,
) -> Result<Verified, Error> {
    // The shared verifier speaks of licence files; a release document gets release codes.
    let claims = verified_claims(text, public_keys).map_err(|err| match err {
        Error::BadEd25519Signature | Error::BadMlDsaSignature => Error::ReleaseDocumentBadSignature,
        Error::UnknownKid { kid } => Error::ReleaseDocumentUnknownKey { kid },
        Error::InvalidPublicKey { kid } => Error::ReleaseDocumentInvalidPublicKey { kid },
        Error::UnknownVersion => malformed("the document version is not 1"),
        Error::MalformedLicence { detail } => malformed(detail),
        other => other,
    })?;
    let expected = [
        ("type", kind),
        ("applicationId", application_id),
        ("channel", target.channel.as_str()),
        ("platform", target.platform.as_str()),
    ];
    for (field, want) in expected {
        if claims.get(field).and_then(Value::as_str) != Some(want) {
            return Err(Error::ReleaseDocumentMismatch { field });
        }
    }
    let issued_at = claims
        .get("issuedAt")
        .and_then(Value::as_str)
        .ok_or_else(|| malformed("issuedAt is missing"))
        .and_then(|text| parse_time(text).map_err(|_| malformed("issuedAt is not a time")))?;
    if let Some(max_age) = max_age
        && now.duration_since(issued_at).unwrap_or_default() > max_age
    {
        return Err(Error::ReleaseDocumentStale);
    }
    Ok(Verified { claims, issued_at })
}

/// The top level offers a version with its date, or nothing at all.
fn top_offer(body: ManifestBody) -> Result<Option<ReleaseOffer>, Error> {
    match (body.version, body.release_date) {
        (Some(version), Some(release_date)) => Ok(Some(ReleaseOffer {
            version,
            release_date,
            minimum_version: body.minimum_version,
            files: body.files,
        })),
        (None, None) if body.minimum_version.is_none() && body.files.is_empty() => Ok(None),
        _ => Err(malformed(
            "the top level names a version without its date, or files or a floor without a version",
        )),
    }
}

fn checked_rollout(rollout: ReleaseRollout) -> Result<ReleaseRollout, Error> {
    if !(1..=FULL_ROLLOUT).contains(&rollout.rollout_percentage) {
        return Err(malformed("rolloutPercentage is not between 1 and 100"));
    }
    Ok(rollout)
}

/// Checks a manifest against the embedded public keys: the signatures this
/// build verifies, that it is a manifest for `application_id` and `target`,
/// and, when `max_age` is given, that it was signed no longer ago than that.
/// A document may be cached for five minutes, and a mirrored copy is re-signed
/// every fifteen, so allow at least half an hour.
///
/// # Example
/// ```no_run
/// use std::time::Duration;
/// use rekey_client::{PublicKeySet, ReleaseTarget, Update, verify_release_manifest};
/// # let (text, keys): (String, Vec<PublicKeySet>) = (String::new(), vec![]);
/// let target = ReleaseTarget { channel: "latest".into(), platform: "windows".into() };
/// let manifest = verify_release_manifest(&text, &keys, "app_1", &target, Some(Duration::from_secs(3600)))?;
/// if let Update::Mandatory(offer) = manifest.update_for("1.3.0", "install-id")? {
///     println!("must update to {}", offer.version);
/// }
/// # Ok::<(), rekey_client::Error>(())
/// ```
pub fn verify_release_manifest(
    text: &str,
    public_keys: &[PublicKeySet],
    application_id: &str,
    target: &ReleaseTarget,
    max_age: Option<Duration>,
) -> Result<ReleaseManifest, Error> {
    verify_release_manifest_at(
        text,
        public_keys,
        application_id,
        target,
        max_age,
        SystemTime::now(),
    )
}

pub(crate) fn verify_release_manifest_at(
    text: &str,
    public_keys: &[PublicKeySet],
    application_id: &str,
    target: &ReleaseTarget,
    max_age: Option<Duration>,
    now: SystemTime,
) -> Result<ReleaseManifest, Error> {
    let verified = verify_document(
        text,
        public_keys,
        MANIFEST_TYPE,
        application_id,
        target,
        max_age,
        now,
    )?;
    let mut body: ManifestBody = serde_json::from_value(verified.claims).map_err(malformed)?;
    let rollout = body.rollout.take().map(checked_rollout).transpose()?;
    Ok(ReleaseManifest {
        application_id: application_id.to_string(),
        channel: target.channel.clone(),
        platform: target.platform.clone(),
        issued_at: verified.issued_at,
        offer: top_offer(body)?,
        rollout,
        verified_with: SIGNATURE_PROFILE,
    })
}

/// Checks a changelog the way [`verify_release_manifest`] checks a manifest.
///
/// # Example
/// ```no_run
/// use rekey_client::{PublicKeySet, ReleaseTarget, verify_release_changelog};
/// # let (text, keys): (String, Vec<PublicKeySet>) = (String::new(), vec![]);
/// let target = ReleaseTarget { channel: "latest".into(), platform: "mac".into() };
/// for entry in verify_release_changelog(&text, &keys, "app_1", &target, None)?.versions {
///     println!("{}: {}", entry.version, entry.notes.unwrap_or_default());
/// }
/// # Ok::<(), rekey_client::Error>(())
/// ```
pub fn verify_release_changelog(
    text: &str,
    public_keys: &[PublicKeySet],
    application_id: &str,
    target: &ReleaseTarget,
    max_age: Option<Duration>,
) -> Result<ReleaseChangelog, Error> {
    let verified = verify_document(
        text,
        public_keys,
        CHANGELOG_TYPE,
        application_id,
        target,
        max_age,
        SystemTime::now(),
    )?;
    let body: ChangelogBody = serde_json::from_value(verified.claims).map_err(malformed)?;
    Ok(ReleaseChangelog {
        application_id: application_id.to_string(),
        channel: target.channel.clone(),
        platform: target.platform.clone(),
        issued_at: verified.issued_at,
        versions: body.versions,
        verified_with: SIGNATURE_PROFILE,
    })
}

/// Where an install falls in a staged rollout of one version, 0 to 99: the
/// first four bytes, as a big-endian unsigned integer, of SHA-256 over the
/// application id, channel, platform, version and install id joined by a line
/// feed, modulo 100. The install is offered the version when the bucket is
/// below the version's rollout percentage. The server computes the same.
///
/// # Example
/// ```
/// let bucket = rekey_client::rollout_bucket("app", "latest", "linux", "1.0.0", "ab");
/// assert!(bucket < 100);
/// ```
pub fn rollout_bucket(
    application_id: &str,
    channel: &str,
    platform: &str,
    version: &str,
    install_id: &str,
) -> u8 {
    let input = [application_id, channel, platform, version, install_id].join("\n");
    let hash = digest(&SHA256, input.as_bytes());
    let bytes = hash.as_ref();
    let first = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    (first % 100) as u8
}

impl ReleaseManifest {
    /// The version this install is offered, if any: the staged version when
    /// the install is inside its rollout, else the one every install is
    /// offered, which is `None` when no version is fully rolled out.
    /// `install_id` is the machine fingerprint when the app has one, else any
    /// random id it stores and keeps.
    pub fn offer_for(&self, install_id: &str) -> Option<&ReleaseOffer> {
        let inside = |staged: &&ReleaseRollout| {
            rollout_bucket(
                &self.application_id,
                &self.channel,
                &self.platform,
                &staged.offer.version,
                install_id,
            ) < staged.rollout_percentage
        };
        match self.rollout.as_ref().filter(inside) {
            Some(staged) => Some(&staged.offer),
            None => self.offer.as_ref(),
        }
    }

    /// Whether an install on `installed_version` should update. Never to a
    /// version at or below the installed one, so an install that took a staged
    /// version before its rollout was lowered is not moved back. Mandatory when the installed
    /// version is below the floor of the version it is offered; a floor set by
    /// a staged version does not reach an install outside the rollout.
    pub fn update_for(&self, installed_version: &str, install_id: &str) -> Result<Update, Error> {
        let Some(offer) = self.offer_for(install_id) else {
            return Ok(Update::None);
        };
        if compare_versions(&offer.version, installed_version)? != Ordering::Greater {
            return Ok(Update::None);
        }
        let below_floor = match &offer.minimum_version {
            Some(floor) => compare_versions(installed_version, floor)? == Ordering::Less,
            None => false,
        };
        Ok(if below_floor {
            Update::Mandatory(offer.clone())
        } else {
            Update::Optional(offer.clone())
        })
    }
}

struct Version<'a> {
    core: [&'a str; 3],
    pre: Option<&'a str>,
}

fn is_numeric(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())
}

fn is_identifiers(text: &str) -> bool {
    !text.is_empty()
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
}

fn parse_version(text: &str) -> Result<Version<'_>, Error> {
    let invalid = || Error::InvalidVersion {
        version: text.to_string(),
    };
    let (rest, build) = match text.split_once('+') {
        Some((rest, build)) => (rest, Some(build)),
        None => (text, None),
    };
    let (core, pre) = match rest.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (rest, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    let well_formed = parts.len() == 3
        && parts.iter().all(|part| is_numeric(part))
        && pre.is_none_or(is_identifiers)
        && build.is_none_or(is_identifiers);
    if !well_formed {
        return Err(invalid());
    }
    Ok(Version {
        core: [parts[0], parts[1], parts[2]],
        pre,
    })
}

// Digit strings of any length, so a number too large for an integer still orders.
fn compare_numeric(a: &str, b: &str) -> Ordering {
    let (a, b) = (a.trim_start_matches('0'), b.trim_start_matches('0'));
    a.len().cmp(&b.len()).then_with(|| a.cmp(b))
}

fn compare_identifiers(a: &str, b: &str) -> Ordering {
    match (is_numeric(a), is_numeric(b)) {
        (true, true) => compare_numeric(a, b),
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        (false, false) => a.cmp(b),
    }
}

/// Semantic version precedence, the order the server uses to pick the newest
/// release. Build metadata is ignored.
///
/// # Example
/// ```
/// use std::cmp::Ordering;
/// assert_eq!(rekey_client::compare_versions("1.10.0", "1.9.0")?, Ordering::Greater);
/// assert_eq!(rekey_client::compare_versions("1.10.0-beta.2", "1.10.0")?, Ordering::Less);
/// # Ok::<(), rekey_client::Error>(())
/// ```
pub fn compare_versions(a: &str, b: &str) -> Result<Ordering, Error> {
    let (left, right) = (parse_version(a)?, parse_version(b)?);
    for (l, r) in left.core.iter().zip(right.core) {
        let order = compare_numeric(l, r);
        if order != Ordering::Equal {
            return Ok(order);
        }
    }
    Ok(match (left.pre, right.pre) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(l), Some(r)) => {
            let (l, r): (Vec<&str>, Vec<&str>) = (l.split('.').collect(), r.split('.').collect());
            l.iter()
                .zip(&r)
                .map(|(l, r)| compare_identifiers(l, r))
                .find(|order| *order != Ordering::Equal)
                .unwrap_or_else(|| l.len().cmp(&r.len()))
        }
    })
}
