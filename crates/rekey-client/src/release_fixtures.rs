//! What the release tests share: the vector copies, a signed manifest, and a client.

use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use aws_lc_rs::digest::{SHA512, digest};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};

use crate::tests::{Signer, storage_dir};
use crate::{Config, Error, PublicKeySet, Rekey, ReleaseTarget, verify_release_manifest};

// Copies of packages/shared-types/test-vectors/release-manifest and
// release-rollout. The API's staged rollout test fails when they differ.
pub(crate) const VECTOR_APPLICATION: &str = "app_vector";
pub(crate) const FINGERPRINT: &str =
    "sha256:0000000000000000000000000000000000000000000000000000000000000001";
pub(crate) const HOUR: Duration = Duration::from_secs(3600);

pub(crate) fn read(path: &str) -> Value {
    let file = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("test-vectors")
        .join(path);
    serde_json::from_str(&fs::read_to_string(file).unwrap()).unwrap()
}

pub(crate) fn vector_keys() -> Vec<PublicKeySet> {
    serde_json::from_value(read("release-manifest/keys.json")["keys"].clone()).unwrap()
}

pub(crate) fn windows() -> ReleaseTarget {
    ReleaseTarget {
        channel: "latest".into(),
        platform: "windows".into(),
    }
}

pub(crate) fn vector_manifest(name: &str) -> Result<crate::ReleaseManifest, Error> {
    let document = read(&format!("release-manifest/{name}"))["document"].to_string();
    verify_release_manifest(
        &document,
        &vector_keys(),
        VECTOR_APPLICATION,
        &windows(),
        None,
    )
}

pub(crate) fn signed_manifest(signer: &Signer, change: impl FnOnce(&mut Value)) -> String {
    let mut document = json!({
        "type": "rekey.release-manifest",
        "v": 1,
        "kid": "2026-12",
        "applicationId": "app_1",
        "channel": "latest",
        "platform": "windows",
        "issuedAt": "2026-12-13T10:00:00.000Z",
        "version": "1.4.0",
        "releaseDate": "2026-12-10T09:00:00.000Z",
        "minimumVersion": null,
        "files": [],
    });
    change(&mut document);
    signer.sign(document).to_string()
}

pub(crate) fn client(api_url: &str, public_keys: Vec<PublicKeySet>, application_id: &str) -> Rekey {
    let rekey = Rekey::new(Config {
        api_url: api_url.into(),
        publishable_key: "pk_test_1".into(),
        application_id: application_id.into(),
        public_keys,
        storage_dir: storage_dir(),
    });
    rekey.fingerprint.set(Ok(FINGERPRINT.into())).unwrap();
    rekey
}

pub(crate) fn sha512_of(bytes: &[u8]) -> String {
    STANDARD.encode(digest(&SHA512, bytes))
}
