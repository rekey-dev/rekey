//! Which version an install is offered, in what order versions sort, and whether to update.

use std::cmp::Ordering;

use crate::release_fixtures::*;
use crate::{Error, Update, compare_versions, rollout_bucket};

#[test]
fn every_install_lands_in_the_bucket_the_shared_vectors_name() {
    let vector = read("release-rollout/buckets.json");
    let cases = vector["cases"].as_array().unwrap();
    assert!(cases.len() >= 30);
    for case in cases {
        let field = |name: &str| case[name].as_str().unwrap();
        assert_eq!(
            u64::from(rollout_bucket(
                field("applicationId"),
                field("channel"),
                field("platform"),
                field("version"),
                field("installId"),
            )),
            case["bucket"].as_u64().unwrap(),
            "{case}"
        );
    }
}

#[test]
fn versions_order_as_the_shared_vectors_do() {
    let vector = read("release-rollout/version-order.json");
    let ascending: Vec<&str> = vector["ascending"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(ascending.len() >= 10);
    for pair in ascending.windows(2) {
        assert_eq!(
            compare_versions(pair[0], pair[1]),
            Ok(Ordering::Less),
            "{pair:?}"
        );
        assert_eq!(
            compare_versions(pair[1], pair[0]),
            Ok(Ordering::Greater),
            "{pair:?}"
        );
    }
    for pair in vector["equal"].as_array().unwrap() {
        assert_eq!(
            compare_versions(pair[0].as_str().unwrap(), pair[1].as_str().unwrap()),
            Ok(Ordering::Equal)
        );
    }
    assert_eq!(
        compare_versions(
            "99999999999999999999999.0.0",
            "100000000000000000000000.0.0"
        ),
        Ok(Ordering::Less)
    );
    for bad in [
        "1.4",
        "v1.4.0",
        "1.4.0-",
        "1.4.0+",
        "1.x.0",
        "",
        "1.4.0-beta_1",
    ] {
        assert_eq!(
            compare_versions(bad, "1.0.0"),
            Err(Error::InvalidVersion {
                version: bad.into()
            }),
        );
    }
}

#[test]
fn every_install_is_offered_what_the_shared_vectors_name() {
    let vector = read("release-rollout/offers.json");
    let cases = vector["cases"].as_array().unwrap();
    assert!(cases.len() >= 10);
    for case in cases {
        let manifest = vector_manifest(case["manifest"].as_str().unwrap()).unwrap();
        let install_id = case["installId"].as_str().unwrap();
        let offered = manifest
            .offer_for(install_id)
            .map(|offer| offer.version.as_str());
        assert_eq!(offered, case["offeredVersion"].as_str(), "{case}");

        let update = manifest
            .update_for(case["installedVersion"].as_str().unwrap(), install_id)
            .unwrap();
        let named = match &update {
            Update::None => "none",
            Update::Optional(_) => "optional",
            Update::Mandatory(_) => "mandatory",
        };
        assert_eq!(named, case["update"].as_str().unwrap(), "{case}");
        if let Update::Optional(offer) | Update::Mandatory(offer) = update {
            assert_eq!(
                Some(offer.version.as_str()),
                case["offeredVersion"].as_str()
            );
        }
    }
}

#[test]
fn an_installed_version_that_is_not_semver_is_an_error_not_an_update() {
    let manifest = vector_manifest("valid.json").unwrap();
    assert_eq!(
        manifest.update_for("four", "install-0001"),
        Err(Error::InvalidVersion {
            version: "four".into()
        })
    );
}
