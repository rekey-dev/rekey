use std::fs;
use std::path::PathBuf;

use serde_json::Value;

use crate::canonical::canonical_json;
use crate::licence::verify_licence_file;
use crate::{Error, PublicKeySet, State, state_at};

// A copy of packages/shared-types/test-vectors/licence-file, which the
// server's signer writes. The API's vector test fails when the two differ.
const VECTOR_APPLICATION: &str = "app_vector";

fn vector_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("test-vectors/licence-file")
}

fn read(name: &str) -> Value {
    serde_json::from_str(&fs::read_to_string(vector_dir().join(name)).unwrap()).unwrap()
}

fn vector_names() -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(vector_dir())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.ends_with(".json") && name != "keys.json" && name != "canonical.json")
        .collect();
    names.sort();
    names
}

fn public_keys() -> Vec<PublicKeySet> {
    serde_json::from_value(read("keys.json")["keys"].clone()).unwrap()
}

// The server's verifier stops at an expired lease and leaves grace to the
// app; this client reports grace as a state, so both mean the lease is over.
fn server_code(result: Result<State, Error>) -> Option<String> {
    match result {
        Ok(State::Licensed(_) | State::Trial { .. }) => None,
        Ok(State::Grace { .. }) | Err(Error::LeaseExpired) => {
            Some("LICENSE_FILE_LEASE_EXPIRED".into())
        }
        Ok(State::Unlicensed) => Some("UNLICENSED".into()),
        Err(err) => Some(err.code().to_string()),
    }
}

#[test]
fn every_shared_vector_gets_the_servers_verdict_for_this_profile() {
    let profile = if cfg!(feature = "dual") {
        "dual"
    } else {
        "ed25519"
    };
    let keys = public_keys();
    let names = vector_names();
    assert!(names.len() >= 8, "found only {names:?}");
    for name in names {
        let vector = read(&name);
        let now = humantime::parse_rfc3339(vector["now"].as_str().unwrap()).unwrap();
        let fingerprint = vector["fingerprint"].as_str().unwrap();
        let result = verify_licence_file(
            &vector["file"].to_string(),
            &keys,
            fingerprint,
            VECTOR_APPLICATION,
        )
        .and_then(|licence| state_at(licence, now));

        let expected = &vector["expected"][profile];
        let want = if expected["ok"] == Value::Bool(true) {
            None
        } else {
            Some(expected["code"].as_str().unwrap().to_string())
        };
        assert_eq!(
            server_code(result),
            want,
            "vector {name} in the {profile} profile"
        );
    }
}

#[test]
fn canonical_bytes_match_the_servers() {
    let vector = read("canonical.json");
    let mut file = vector["file"].clone();
    file.as_object_mut().unwrap().remove("sig");
    assert_eq!(
        canonical_json(&file),
        vector["signedBytes"].as_str().unwrap()
    );
}
