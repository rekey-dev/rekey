//! The client against a running Rekey API, not a mock. Ignored by default.
//!
//! Needs an Application with billing on, its publishable key, and a licence
//! key with a free seat:
//!
//! ```text
//! REKEY_LIVE_API_URL=http://localhost:3030 \
//! REKEY_LIVE_PUBLISHABLE_KEY=pk_... REKEY_LIVE_APPLICATION_ID=... \
//! REKEY_LIVE_LICENCE_KEY=... \
//!   cargo test --test live_api -- --ignored --test-threads=1 activate_check_refresh_release
//! ```
//!
//! `a_blocked_machine_*` expects an operator to have blocked this machine's
//! fingerprint first; `print_fingerprint` prints it.

use std::time::{SystemTime, UNIX_EPOCH};

use rekey_client::{Config, Credential, Error, PublicKeySet, Rekey, State, machine_fingerprint};
use serde_json::Value;

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("set {name}"))
}

fn published_keys(api_url: &str) -> Vec<PublicKeySet> {
    let mut response = ureq::get(format!("{api_url}/.well-known/license-file-keys.json"))
        .call()
        .unwrap();
    let body: Value = serde_json::from_str(&response.body_mut().read_to_string().unwrap()).unwrap();
    serde_json::from_value(body["keys"].clone()).unwrap()
}

fn client() -> Rekey {
    let api_url = env("REKEY_LIVE_API_URL");
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    Rekey::new(Config {
        public_keys: published_keys(&api_url),
        api_url,
        publishable_key: env("REKEY_LIVE_PUBLISHABLE_KEY"),
        application_id: env("REKEY_LIVE_APPLICATION_ID"),
        storage_dir: std::env::temp_dir()
            .join(format!("rekey-client-live-{nonce}"))
            .to_string_lossy()
            .into_owned(),
    })
}

#[test]
#[ignore]
fn print_fingerprint() {
    println!(
        "FINGERPRINT={}",
        machine_fingerprint(&env("REKEY_LIVE_APPLICATION_ID")).unwrap()
    );
}

#[test]
#[ignore]
fn activate_check_refresh_release() {
    let rekey = client();
    let key = env("REKEY_LIVE_LICENCE_KEY");

    let State::Licensed(activated) = rekey.activate(Credential::Key(key)).unwrap() else {
        panic!("activation did not license this machine");
    };
    assert_eq!(activated.application_id, env("REKEY_LIVE_APPLICATION_ID"));

    let State::Licensed(offline) = rekey.check().unwrap() else {
        panic!("the stored file did not verify offline");
    };
    assert_eq!(offline.licence_id, activated.licence_id);

    let State::Licensed(refreshed) = rekey.refresh().unwrap() else {
        panic!("refresh did not license this machine");
    };
    assert_eq!(refreshed.licence_id, activated.licence_id);
    assert!(refreshed.issued_at >= activated.issued_at);

    rekey.release().unwrap();
    assert_eq!(rekey.check(), Ok(State::Unlicensed));
    assert_eq!(rekey.refresh(), Err(Error::NotActivated));
    println!("LICENCE_ID={}", activated.licence_id);
}

#[test]
#[ignore]
fn a_blocked_machine_gets_no_file_and_can_still_release() {
    let rekey = client();
    let key = env("REKEY_LIVE_LICENCE_KEY");

    assert_eq!(
        rekey.activate(Credential::Key(key)),
        Err(Error::LicenceFileNotIssued)
    );
    assert_eq!(rekey.check(), Ok(State::Unlicensed));
    assert_eq!(
        rekey.refresh(),
        Err(Error::Rejected {
            reason: "device_blocked".into()
        })
    );
    rekey.release().unwrap();
    assert_eq!(rekey.refresh(), Err(Error::NotActivated));
}
