//! Verifying a release manifest or changelog: signatures, subject, age and shape.

use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use serde_json::json;

use crate::canonical::canonical_json;
use crate::release::verify_release_manifest_at;
use crate::release_fixtures::*;
use crate::tests::Signer;
use crate::{Error, ReleaseTarget, verify_release_changelog, verify_release_manifest};

#[test]
fn every_shared_document_gets_the_servers_verdict_for_this_profile() {
    let profile = if cfg!(feature = "dual") {
        "dual"
    } else {
        "ed25519"
    };
    let keys = vector_keys();
    let mut checked = 0;
    for entry in fs::read_dir(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("test-vectors/release-manifest"),
    )
    .unwrap()
    {
        let name = entry.unwrap().file_name().to_string_lossy().into_owned();
        if name == "keys.json" || name == "canonical.json" {
            continue;
        }
        let vector = read(&format!("release-manifest/{name}"));
        let text = vector["document"].to_string();
        let verified = if vector["document"]["type"] == "rekey.release-changelog" {
            verify_release_changelog(&text, &keys, VECTOR_APPLICATION, &windows(), None).map(|_| ())
        } else {
            verify_release_manifest(&text, &keys, VECTOR_APPLICATION, &windows(), None).map(|_| ())
        };
        let want = vector["expected"][profile].as_bool().unwrap();
        assert_eq!(
            verified.is_ok(),
            want,
            "vector {name} in the {profile} profile: {verified:?}"
        );
        if !want {
            assert_eq!(
                verified,
                Err(Error::ReleaseDocumentBadSignature),
                "vector {name}"
            );
        }
        checked += 1;
    }
    assert!(checked >= 6, "found only {checked} vectors");
}

#[test]
fn canonical_bytes_of_a_manifest_match_the_servers() {
    let vector = read("release-manifest/canonical.json");
    let mut document = vector["document"].clone();
    document.as_object_mut().unwrap().remove("sig");
    assert_eq!(
        canonical_json(&document),
        vector["signedBytes"].as_str().unwrap()
    );
}

#[test]
fn a_partly_rolled_out_version_is_only_ever_the_rollout_never_the_top_level_offer() {
    let staged = vector_manifest("rollout.json").unwrap();
    let everyone = staged.offer.unwrap();
    assert_eq!(everyone.version, "1.4.0");
    assert_eq!(everyone.minimum_version.as_deref(), Some("1.2.0"));
    let rollout = staged.rollout.unwrap();
    assert_eq!(
        (rollout.offer.version.as_str(), rollout.rollout_percentage),
        ("1.5.0", 25)
    );
    assert_eq!(rollout.offer.minimum_version.as_deref(), Some("1.4.0"));
    assert_eq!(rollout.offer.files[0].file_name, "MyApp-Setup-1.5.0.exe");

    let only_staged = vector_manifest("staged-only.json").unwrap();
    assert_eq!(only_staged.offer, None);
    assert_eq!(only_staged.rollout.unwrap().offer.version, "1.5.0");
}

#[test]
fn a_validly_signed_document_about_something_else_is_refused() {
    let keys = vector_keys();
    let manifest = read("release-manifest/valid.json")["document"].to_string();
    let changelog = read("release-manifest/changelog.json")["document"].to_string();
    let mismatch = |field| Err(Error::ReleaseDocumentMismatch { field });
    let target = |channel: &str, platform: &str| ReleaseTarget {
        channel: channel.into(),
        platform: platform.into(),
    };
    let verify = |text: &str, application: &str, target: &ReleaseTarget| {
        verify_release_manifest(text, &keys, application, target, None).map(|_| ())
    };
    assert_eq!(verify(&manifest, VECTOR_APPLICATION, &windows()), Ok(()));
    assert_eq!(
        verify(&manifest, "app_other", &windows()),
        mismatch("applicationId")
    );
    assert_eq!(
        verify(&manifest, VECTOR_APPLICATION, &target("beta", "windows")),
        mismatch("channel")
    );
    assert_eq!(
        verify(&manifest, VECTOR_APPLICATION, &target("latest", "mac")),
        mismatch("platform")
    );
    assert_eq!(
        verify(&changelog, VECTOR_APPLICATION, &windows()),
        mismatch("type")
    );
    assert_eq!(
        verify_release_changelog(&manifest, &keys, VECTOR_APPLICATION, &windows(), None)
            .map(|_| ()),
        mismatch("type")
    );
}

#[test]
fn a_document_older_than_the_allowed_age_is_refused_and_no_age_is_checked_without_one() {
    let keys = vector_keys();
    let text = read("release-manifest/valid.json")["document"].to_string();
    let issued_at = humantime::parse_rfc3339("2026-12-13T10:00:00.000Z").unwrap();
    let at = |age: Duration, max_age: Option<Duration>| {
        verify_release_manifest_at(
            &text,
            &keys,
            VECTOR_APPLICATION,
            &windows(),
            max_age,
            issued_at + age,
        )
        .map(|_| ())
    };
    assert_eq!(at(HOUR, Some(HOUR)), Ok(()));
    assert_eq!(
        at(HOUR + Duration::from_secs(1), Some(HOUR)),
        Err(Error::ReleaseDocumentStale)
    );
    assert_eq!(at(365 * 24 * HOUR, None), Ok(()));
}

#[test]
fn a_signed_document_this_client_cannot_read_is_malformed_not_trusted() {
    let signer = Signer::new();
    let keys = signer.public_keys();
    let verify = |text: &str| {
        verify_release_manifest(text, &keys, "app_1", &windows(), None)
            .map(|m| m.offer.map(|o| o.version))
    };
    let malformed = |result: Result<Option<String>, Error>| {
        matches!(result, Err(Error::ReleaseDocumentMalformed { .. }))
    };

    assert_eq!(
        verify(&signed_manifest(&signer, |_| {})),
        Ok(Some("1.4.0".to_string()))
    );
    let nothing_offered = |d: &mut serde_json::Value| {
        d["version"] = json!(null);
        d["releaseDate"] = json!(null);
    };
    assert_eq!(
        verify_release_manifest(
            &signed_manifest(&signer, nothing_offered),
            &keys,
            "app_1",
            &windows(),
            None
        )
        .map(|m| m.offer),
        Ok(None)
    );
    assert!(malformed(verify(&signed_manifest(&signer, |d| {
        nothing_offered(d);
        d["files"] = json!([{ "arch": "x64", "format": "exe", "fileName": "a.exe", "size": 1, "sha512": "x" }]);
    }))));
    assert!(malformed(verify(&signed_manifest(&signer, |d| {
        nothing_offered(d);
        d["minimumVersion"] = json!("1.0.0");
    }))));
    assert!(malformed(verify(&signed_manifest(
        &signer,
        |d| d["releaseDate"] = json!(null)
    ))));
    assert!(malformed(verify(&signed_manifest(&signer, |d| {
        d["rollout"] = json!({ "version": "1.5.0", "releaseDate": "x", "minimumVersion": null, "rolloutPercentage": 0, "files": [] });
    }))));
    assert!(malformed(verify(
        &signed_manifest(&signer, |d| d["v"] = json!(2))
    )));
    assert!(malformed(verify(&signed_manifest(
        &signer,
        |d| d["issuedAt"] = json!("yesterday")
    ))));
    assert!(malformed(verify("not json")));
    assert_eq!(
        verify(&signed_manifest(&signer, |d| d["kid"] = json!("other"))),
        Err(Error::ReleaseDocumentUnknownKey {
            kid: "other".into()
        })
    );
    let mut damaged = keys.clone();
    damaged[0].ed25519 = "not base64url!".into();
    assert_eq!(
        verify_release_manifest(
            &signed_manifest(&signer, |_| {}),
            &damaged,
            "app_1",
            &windows(),
            None
        )
        .map(|_| ()),
        Err(Error::ReleaseDocumentInvalidPublicKey {
            kid: keys[0].kid.clone()
        })
    );
    let other_deployment = signed_manifest(&Signer::new(), |_| {});
    assert_eq!(
        verify(&other_deployment),
        Err(Error::ReleaseDocumentBadSignature)
    );
}
