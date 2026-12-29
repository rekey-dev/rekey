use std::collections::HashMap;
use std::time::{Duration, SystemTime};

use aws_lc_rs::signature::{ED25519, UnparsedPublicKey};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Deserialize;
use serde_json::Value;

use crate::canonical::canonical_json;
use crate::error::Error;

// A float because the server compares the parsed number, so `1.0` is version 1 there too.
const FORMAT_VERSION: f64 = 1.0;
const REFRESH_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

/// One signing key set the server may use: an Ed25519 key and an ML-DSA-65
/// key sharing a `kid`. Keys are base64url without padding, raw or DER
/// SubjectPublicKeyInfo. Deserializes from an entry of the server's
/// `/.well-known/license-file-keys.json`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct PublicKeySet {
    pub kid: String,
    pub ed25519: String,
    #[serde(rename = "mlDsa65")]
    pub ml_dsa_65: String,
}

/// Which signatures this build checks. A build-time choice, never read from the file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignatureProfile {
    /// Only the Ed25519 signature is checked.
    Ed25519,
    /// Both the Ed25519 and the ML-DSA-65 signature are checked.
    Dual,
}

/// The profile compiled into this build: `Dual` with the `dual` cargo feature, else `Ed25519`.
pub const SIGNATURE_PROFILE: SignatureProfile = if cfg!(feature = "dual") {
    SignatureProfile::Dual
} else {
    SignatureProfile::Ed25519
};

/// One entitlement value as the server resolved it at issue time.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum EntitlementValue {
    Flag(bool),
    Number(f64),
    Text(String),
}

/// A verified licence file.
///
/// # Example
/// ```
/// use std::collections::HashMap;
/// use std::time::SystemTime;
/// use rekey_client::{EntitlementValue, Licence, SIGNATURE_PROFILE};
/// let licence = Licence {
///     licence_id: "lic_1".into(),
///     application_id: "app_1".into(),
///     subject: "user:u_1".into(),
///     policy: "standard".into(),
///     entitlements: HashMap::from([("pro_export".into(), EntitlementValue::Flag(true))]),
///     issued_at: SystemTime::UNIX_EPOCH,
///     lease_until: SystemTime::UNIX_EPOCH,
///     grace_until: SystemTime::UNIX_EPOCH,
///     updates_until: None,
///     verified_with: SIGNATURE_PROFILE,
/// };
/// assert!(licence.has("pro_export"));
/// assert!(!licence.has("team_sync"));
/// ```
#[derive(Debug, Clone, PartialEq)]
pub struct Licence {
    pub licence_id: String,
    pub application_id: String,
    pub subject: String,
    pub policy: String,
    pub entitlements: HashMap<String, EntitlementValue>,
    pub issued_at: SystemTime,
    pub lease_until: SystemTime,
    pub grace_until: SystemTime,
    pub updates_until: Option<SystemTime>,
    /// The signatures that were checked before this licence was returned.
    pub verified_with: SignatureProfile,
}

impl Licence {
    /// True when the entitlement is a true flag, a positive number or a non-empty text.
    pub fn has(&self, key: &str) -> bool {
        match self.entitlements.get(key) {
            Some(EntitlementValue::Flag(on)) => *on,
            Some(EntitlementValue::Number(n)) => *n > 0.0,
            Some(EntitlementValue::Text(t)) => !t.is_empty(),
            None => false,
        }
    }

    pub fn value(&self, key: &str) -> Option<EntitlementValue> {
        self.entitlements.get(key).cloned()
    }

    /// True when a build made at `built_at` is inside the licence's update
    /// window: on or before `updates_until`, or any build when there is none.
    /// [`Rekey::check`](crate::Rekey::check) does not test this.
    ///
    /// # Example
    /// ```
    /// use std::time::SystemTime;
    /// use rekey_client::Licence;
    ///
    /// fn notice(licence: &Licence, built_at: SystemTime) -> Option<&'static str> {
    ///     (!licence.covers_build(built_at)).then_some("Your licence covers an earlier version.")
    /// }
    /// ```
    pub fn covers_build(&self, built_at: SystemTime) -> bool {
        self.updates_until.is_none_or(|until| built_at <= until)
    }

    /// True once a day has passed since `issued_at`, which is how often an
    /// online app should call [`Rekey::refresh`](crate::Rekey::refresh).
    /// False while `now` is before `issued_at`.
    ///
    /// # Example
    /// ```no_run
    /// use std::time::SystemTime;
    /// # use rekey_client::{Error, Rekey, State};
    /// # fn example(rekey: &Rekey) -> Result<(), Error> {
    /// if let State::Licensed(licence) = rekey.check()? {
    ///     if licence.refresh_due(SystemTime::now()) {
    ///         match rekey.refresh() {
    ///             Ok(_) => {}
    ///             Err(Error::Network { .. }) => {} // Offline: the stored file still works.
    ///             Err(err) => return Err(err),
    ///         }
    ///     }
    /// }
    /// # Ok(())
    /// # }
    /// ```
    pub fn refresh_due(&self, now: SystemTime) -> bool {
        now.duration_since(self.issued_at)
            .is_ok_and(|age| age >= REFRESH_INTERVAL)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LicenceDocument {
    license_id: String,
    application_id: String,
    subject: String,
    policy: String,
    entitlements: HashMap<String, EntitlementValue>,
    issued_at: String,
    lease_until: String,
    grace_until: String,
    updates_until: Option<String>,
}

/// What every signed document shares: the format version, the key set and the
/// signatures this build checks, in that order. Returns the document without
/// its `sig` member, which is exactly what was signed.
pub(crate) fn verified_claims(text: &str, public_keys: &[PublicKeySet]) -> Result<Value, Error> {
    let mut value: Value = serde_json::from_str(text).map_err(malformed)?;
    if value.get("v").and_then(Value::as_f64) != Some(FORMAT_VERSION) {
        return Err(Error::UnknownVersion);
    }
    let kid = value.get("kid").and_then(Value::as_str).unwrap_or_default();
    let keys = public_keys
        .iter()
        .find(|k| k.kid == kid)
        .ok_or_else(|| Error::UnknownKid {
            kid: kid.to_string(),
        })?;

    let signatures = match &mut value {
        Value::Object(map) => map.remove("sig"),
        _ => None,
    };
    let signature = |name: &str| {
        signatures
            .as_ref()
            .and_then(|sig| sig.get(name))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let signed_bytes = canonical_json(&value).into_bytes();

    let ed25519_key = decode_public_key(&keys.ed25519, &keys.kid)?;
    let ed25519_sig = URL_SAFE_NO_PAD
        .decode(signature("ed25519"))
        .map_err(|_| Error::BadEd25519Signature)?;
    UnparsedPublicKey::new(&ED25519, ed25519_key)
        .verify(&signed_bytes, &ed25519_sig)
        .map_err(|_| Error::BadEd25519Signature)?;

    #[cfg(feature = "dual")]
    verify_ml_dsa_65(keys, &signature("mlDsa65"), &signed_bytes)?;

    Ok(value)
}

/// Checks the format version, the key set, the signatures, the fingerprint
/// and the application, in that order, and returns the licence. The first five
/// are the server's reference verifier's order, so a bad file gets the same
/// code from both. Time is not checked here.
pub(crate) fn verify_licence_file(
    text: &str,
    public_keys: &[PublicKeySet],
    fingerprint: &str,
    application_id: &str,
) -> Result<Licence, Error> {
    let value = verified_claims(text, public_keys)?;

    if value.get("fingerprint").and_then(Value::as_str) != Some(fingerprint) {
        return Err(Error::WrongFingerprint);
    }
    let document: LicenceDocument = serde_json::from_value(value).map_err(malformed)?;
    // The server takes any fingerprint string and every application on a
    // deployment shares one key set, so a licence for another app could carry
    // this app's fingerprint.
    if document.application_id != application_id {
        return Err(Error::WrongApplication);
    }

    Ok(Licence {
        licence_id: document.license_id,
        application_id: document.application_id,
        subject: document.subject,
        policy: document.policy,
        entitlements: document.entitlements,
        issued_at: parse_time(&document.issued_at)?,
        lease_until: parse_time(&document.lease_until)?,
        grace_until: parse_time(&document.grace_until)?,
        updates_until: document
            .updates_until
            .as_deref()
            .map(parse_time)
            .transpose()?,
        verified_with: SIGNATURE_PROFILE,
    })
}

#[cfg(feature = "dual")]
fn verify_ml_dsa_65(
    keys: &PublicKeySet,
    signature: &str,
    signed_bytes: &[u8],
) -> Result<(), Error> {
    use aws_lc_rs::signature::ML_DSA_65;
    let key = decode_public_key(&keys.ml_dsa_65, &keys.kid)?;
    let sig = URL_SAFE_NO_PAD
        .decode(signature)
        .map_err(|_| Error::BadMlDsaSignature)?;
    UnparsedPublicKey::new(&ML_DSA_65, key)
        .verify(signed_bytes, &sig)
        .map_err(|_| Error::BadMlDsaSignature)
}

fn decode_public_key(encoded: &str, kid: &str) -> Result<Vec<u8>, Error> {
    URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| Error::InvalidPublicKey {
            kid: kid.to_string(),
        })
}

pub(crate) fn parse_time(text: &str) -> Result<SystemTime, Error> {
    humantime::parse_rfc3339(text).map_err(malformed)
}

fn malformed(err: impl std::fmt::Display) -> Error {
    Error::MalformedLicence {
        detail: err.to_string(),
    }
}
