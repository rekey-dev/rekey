use std::io::{ErrorKind, Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use aws_lc_rs::signature::{Ed25519KeyPair, KeyPair, ML_DSA_65_SIGNING, PqdsaKeyPair};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};

use crate::canonical::canonical_json;
use crate::server::{HttpLicenceServer, ISSUE_PATH, LicenceServer, RELEASE_PATH, TRIAL_PATH};
use crate::{
    Config, Credential, EntitlementValue, Error, Licence, PublicKeySet, Rekey, SignatureProfile,
    State,
};

const KID: &str = "2026-12";
const APP: &str = "app_1";
const FINGERPRINT: &str = "sha256:0000000000000000000000000000000000000000000000000000000000000001";
const DAY: Duration = Duration::from_secs(24 * 60 * 60);

pub(crate) struct Signer {
    ed25519: Ed25519KeyPair,
    ml_dsa_65: PqdsaKeyPair,
}

impl Signer {
    pub(crate) fn new() -> Self {
        Signer {
            ed25519: Ed25519KeyPair::generate().unwrap(),
            ml_dsa_65: PqdsaKeyPair::generate(&ML_DSA_65_SIGNING).unwrap(),
        }
    }

    pub(crate) fn public_keys(&self) -> Vec<PublicKeySet> {
        vec![PublicKeySet {
            kid: KID.into(),
            ed25519: URL_SAFE_NO_PAD.encode(self.ed25519.public_key().as_ref()),
            ml_dsa_65: URL_SAFE_NO_PAD.encode(self.ml_dsa_65.public_key().as_ref()),
        }]
    }

    pub(crate) fn sign(&self, mut document: Value) -> Value {
        let bytes = canonical_json(&document).into_bytes();
        let mut ml_dsa_sig = vec![0u8; 4096];
        let len = self.ml_dsa_65.sign(&bytes, &mut ml_dsa_sig).unwrap();
        ml_dsa_sig.truncate(len);
        document["sig"] = json!({
            "ed25519": URL_SAFE_NO_PAD.encode(self.ed25519.sign(&bytes).as_ref()),
            "mlDsa65": URL_SAFE_NO_PAD.encode(&ml_dsa_sig),
        });
        document
    }
}

fn rfc3339(time: SystemTime) -> String {
    humantime::format_rfc3339_millis(time).to_string()
}

fn document(issued_at: SystemTime, policy: &str) -> Value {
    json!({
        "v": 1,
        "kid": KID,
        "licenseId": "lic_1",
        "applicationId": APP,
        "subject": "user:u_1",
        "fingerprint": FINGERPRINT,
        "policy": policy,
        "entitlements": { "pro_export": true, "seats": 3, "team_sync": false },
        "issuedAt": rfc3339(issued_at),
        "leaseUntil": rfc3339(issued_at + 14 * DAY),
        "graceUntil": rfc3339(issued_at + 21 * DAY),
        "updatesUntil": null,
    })
}

#[derive(Default)]
struct FakeServer {
    calls: AtomicUsize,
    file: Mutex<Option<String>>,
    failure: Mutex<Option<Error>>,
    issues_no_file: Mutex<bool>,
}

impl FakeServer {
    fn answer(&self) -> Result<String, Error> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        if let Some(err) = self.failure.lock().unwrap().clone() {
            return Err(err);
        }
        Ok(self.file.lock().unwrap().clone().unwrap())
    }
}

impl LicenceServer for Arc<FakeServer> {
    fn issue(
        &self,
        _: &str,
        _: &str,
        _: Option<&str>,
        _: Option<&str>,
    ) -> Result<Option<String>, Error> {
        if *self.issues_no_file.lock().unwrap() {
            self.calls.fetch_add(1, Ordering::SeqCst);
            return Ok(None);
        }
        self.answer().map(Some)
    }
    fn refresh(&self, _: &str, _: &str, _: Option<&str>) -> Result<String, Error> {
        self.answer()
    }
    fn start_trial(&self, _: &str, _: &str) -> Result<String, Error> {
        self.answer()
    }
    fn release(&self, _: &str, _: &str) -> Result<(), Error> {
        self.answer().map(|_| ())
    }
}

pub(crate) fn storage_dir() -> String {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!(
        "rekey-client-test-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::SeqCst)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    dir.to_string_lossy().into_owned()
}

fn config(signer: &Signer, api_url: &str) -> Config {
    Config {
        api_url: api_url.into(),
        publishable_key: "pk_test_1".into(),
        application_id: APP.into(),
        public_keys: signer.public_keys(),
        storage_dir: storage_dir(),
    }
}

fn client(signer: &Signer, server: Arc<FakeServer>) -> Rekey {
    let rekey = Rekey::with_server(config(signer, "http://unused.invalid"), Box::new(server));
    rekey.fingerprint.set(Ok(FINGERPRINT.into())).unwrap();
    rekey
}

fn cached(signer: &Signer, file: &Value) -> Rekey {
    let rekey = client(signer, Arc::default());
    rekey.storage.write_licence(&file.to_string()).unwrap();
    rekey
}

#[test]
fn no_cached_file_is_unlicensed() {
    let signer = Signer::new();
    assert_eq!(
        client(&signer, Arc::default()).check(),
        Ok(State::Unlicensed)
    );
}

#[test]
fn an_unknown_version_is_refused_before_anything_else() {
    let signer = Signer::new();
    let mut file = signer.sign(document(SystemTime::now(), "standard"));
    file["v"] = json!(2);
    assert_eq!(cached(&signer, &file).check(), Err(Error::UnknownVersion));
}

#[test]
fn an_unknown_kid_is_refused() {
    let signer = Signer::new();
    let mut doc = document(SystemTime::now(), "standard");
    doc["kid"] = json!("retired");
    let file = signer.sign(doc);
    assert_eq!(
        cached(&signer, &file).check(),
        Err(Error::UnknownKid {
            kid: "retired".into()
        })
    );
}

#[test]
fn a_tampered_file_fails_the_ed25519_check() {
    let signer = Signer::new();
    let mut file = signer.sign(document(SystemTime::now(), "standard"));
    file["entitlements"]["seats"] = json!(300);
    assert_eq!(
        cached(&signer, &file).check(),
        Err(Error::BadEd25519Signature)
    );
}

#[test]
fn a_file_signed_by_another_server_fails_the_ed25519_check() {
    let file = Signer::new().sign(document(SystemTime::now(), "standard"));
    assert_eq!(
        cached(&Signer::new(), &file).check(),
        Err(Error::BadEd25519Signature)
    );
}

#[test]
fn a_licence_says_which_signatures_were_checked() {
    let signer = Signer::new();
    let file = signer.sign(document(SystemTime::now(), "standard"));
    let Ok(State::Licensed(licence)) = cached(&signer, &file).check() else {
        panic!("expected a licensed state");
    };
    let expected = if cfg!(feature = "dual") {
        SignatureProfile::Dual
    } else {
        SignatureProfile::Ed25519
    };
    assert_eq!(licence.verified_with, expected);
}

#[test]
fn a_broken_ml_dsa_signature_alone_is_refused_only_by_the_dual_profile() {
    let signer = Signer::new();
    let mut file = signer.sign(document(SystemTime::now(), "standard"));
    let other = Signer::new().sign(document(SystemTime::now(), "standard"));
    file["sig"]["mlDsa65"] = other["sig"]["mlDsa65"].clone();
    let result = cached(&signer, &file).check();
    if cfg!(feature = "dual") {
        assert_eq!(result, Err(Error::BadMlDsaSignature));
    } else {
        assert!(matches!(result, Ok(State::Licensed(_))));
    }
}

#[test]
fn a_file_missing_its_ml_dsa_signature_is_refused_only_by_the_dual_profile() {
    let signer = Signer::new();
    let mut file = signer.sign(document(SystemTime::now(), "standard"));
    file["sig"].as_object_mut().unwrap().remove("mlDsa65");
    let result = cached(&signer, &file).check();
    if cfg!(feature = "dual") {
        assert_eq!(result, Err(Error::BadMlDsaSignature));
    } else {
        assert!(matches!(result, Ok(State::Licensed(_))));
    }
}

#[test]
fn a_valid_file_is_licensed_with_its_entitlements() {
    let signer = Signer::new();
    let file = signer.sign(document(SystemTime::now(), "standard"));
    let Ok(State::Licensed(licence)) = cached(&signer, &file).check() else {
        panic!("expected a licensed state");
    };
    assert!(licence.has("pro_export"));
    assert!(licence.has("seats"));
    assert!(!licence.has("team_sync"));
    assert!(!licence.has("missing"));
    assert_eq!(licence.subject, "user:u_1");
}

#[test]
fn a_broken_ed25519_signature_alone_is_refused() {
    let signer = Signer::new();
    let mut file = signer.sign(document(SystemTime::now(), "standard"));
    let other = Signer::new().sign(document(SystemTime::now(), "standard"));
    file["sig"]["ed25519"] = other["sig"]["ed25519"].clone();
    assert_eq!(
        cached(&signer, &file).check(),
        Err(Error::BadEd25519Signature)
    );
}

#[test]
fn a_file_for_another_machine_is_refused() {
    let signer = Signer::new();
    let mut doc = document(SystemTime::now(), "standard");
    doc["fingerprint"] = json!("sha256:other");
    let file = signer.sign(doc);
    assert_eq!(cached(&signer, &file).check(), Err(Error::WrongFingerprint));
}

fn licence_from(document: Value) -> Licence {
    let signer = Signer::new();
    match cached(&signer, &signer.sign(document)).check() {
        Ok(State::Licensed(licence)) => licence,
        other => panic!("expected a licensed state, got {other:?}"),
    }
}

#[test]
fn a_licence_without_an_update_window_covers_every_build() {
    let now = SystemTime::now();
    assert!(licence_from(document(now, "standard")).covers_build(now + 3650 * DAY));
}

#[test]
fn a_build_is_covered_up_to_and_including_the_end_of_the_update_window() {
    let mut doc = document(SystemTime::now(), "standard");
    doc["updatesUntil"] = json!("2026-06-01T00:00:00.000Z");
    let licence = licence_from(doc);
    let until = humantime::parse_rfc3339("2026-06-01T00:00:00Z").unwrap();
    let second = Duration::from_secs(1);
    assert!(licence.covers_build(until - second));
    assert!(licence.covers_build(until));
    assert!(!licence.covers_build(until + second));
}

#[test]
fn a_refresh_is_due_once_a_day_has_passed_since_issue() {
    let licence = licence_from(document(SystemTime::now(), "standard"));
    let issued = licence.issued_at;
    let second = Duration::from_secs(1);
    assert!(!licence.refresh_due(issued - 2 * DAY));
    assert!(!licence.refresh_due(issued));
    assert!(!licence.refresh_due(issued + DAY - second));
    assert!(licence.refresh_due(issued + DAY));
    assert!(licence.refresh_due(issued + DAY + second));
}

#[test]
fn lease_then_grace_then_expiry() {
    let signer = Signer::new();
    let issued = SystemTime::now();
    let rekey = cached(&signer, &signer.sign(document(issued, "standard")));
    assert!(matches!(
        rekey.check_at(issued + 13 * DAY),
        Ok(State::Licensed(_))
    ));
    let Ok(State::Grace { until, .. }) = rekey.check_at(issued + 15 * DAY) else {
        panic!("expected grace");
    };
    assert_eq!(rfc3339(until), rfc3339(issued + 21 * DAY));
    assert_eq!(rekey.check_at(issued + 22 * DAY), Err(Error::LeaseExpired));
}

#[test]
fn a_trial_counts_its_days_left() {
    let signer = Signer::new();
    let issued = SystemTime::now();
    let rekey = cached(&signer, &signer.sign(document(issued, "trial")));
    let Ok(State::Trial { days_left, .. }) = rekey.check_at(issued + Duration::from_secs(60))
    else {
        panic!("expected a trial");
    };
    assert_eq!(days_left, 14);
}

#[test]
fn a_clock_more_than_a_day_behind_the_last_seen_time_is_refused() {
    let signer = Signer::new();
    let issued = SystemTime::now() - 10 * DAY;
    let rekey = cached(&signer, &signer.sign(document(issued, "standard")));
    let seen = issued + 5 * DAY;
    assert!(rekey.check_at(seen).is_ok());
    assert!(rekey.check_at(seen - DAY + Duration::from_secs(60)).is_ok());
    assert_eq!(rekey.check_at(seen - 2 * DAY), Err(Error::ClockRolledBack));
}

#[test]
fn a_clock_more_than_a_day_behind_the_issue_time_is_refused() {
    let signer = Signer::new();
    let issued = SystemTime::now();
    let rekey = cached(&signer, &signer.sign(document(issued, "standard")));
    assert_eq!(
        rekey.check_at(issued - 2 * DAY),
        Err(Error::ClockRolledBack)
    );
}

#[test]
fn activate_refresh_and_release_keep_storage_in_step() {
    let signer = Signer::new();
    let server = Arc::new(FakeServer::default());
    let file = signer.sign(document(SystemTime::now(), "standard"));
    *server.file.lock().unwrap() = Some(file.to_string());
    let rekey = client(&signer, server.clone());

    assert_eq!(rekey.refresh(), Err(Error::NotActivated));
    assert!(matches!(
        rekey.activate(Credential::Key("KEY-1".into())),
        Ok(State::Licensed(_))
    ));
    assert_eq!(
        rekey.storage.read_state().unwrap().licence_key.as_deref(),
        Some("KEY-1")
    );
    assert!(matches!(rekey.refresh(), Ok(State::Licensed(_))));

    *server.failure.lock().unwrap() = Some(Error::Network {
        detail: "offline".into(),
    });
    assert!(matches!(rekey.release(), Err(Error::Network { .. })));
    assert!(matches!(rekey.check(), Ok(State::Licensed(_))));

    *server.failure.lock().unwrap() = None;
    assert_eq!(rekey.release(), Ok(()));
    assert_eq!(rekey.check(), Ok(State::Unlicensed));
}

#[test]
fn a_revoked_licence_loses_its_file_at_refresh() {
    let signer = Signer::new();
    let server = Arc::new(FakeServer::default());
    *server.file.lock().unwrap() = Some(
        signer
            .sign(document(SystemTime::now(), "standard"))
            .to_string(),
    );
    let rekey = client(&signer, server.clone());
    rekey.activate(Credential::Key("KEY-1".into())).unwrap();

    *server.failure.lock().unwrap() = Some(Error::Rejected {
        reason: "revoked".into(),
    });
    assert!(matches!(rekey.refresh(), Err(Error::Rejected { .. })));
    assert_eq!(rekey.check(), Ok(State::Unlicensed));
}

#[test]
fn a_blocked_machine_loses_its_file_at_refresh_and_keeps_its_key() {
    let signer = Signer::new();
    let server = Arc::new(FakeServer::default());
    *server.file.lock().unwrap() = Some(
        signer
            .sign(document(SystemTime::now(), "standard"))
            .to_string(),
    );
    let rekey = client(&signer, server.clone());
    rekey.activate(Credential::Key("KEY-1".into())).unwrap();

    *server.failure.lock().unwrap() = Some(Error::Rejected {
        reason: "device_blocked".into(),
    });
    assert_eq!(
        rekey.refresh(),
        Err(Error::Rejected {
            reason: "device_blocked".into()
        })
    );
    assert_eq!(rekey.check(), Ok(State::Unlicensed));

    *server.failure.lock().unwrap() = None;
    assert!(matches!(rekey.refresh(), Ok(State::Licensed(_))));
}

#[test]
fn an_activation_answered_without_a_file_keeps_the_key_for_refresh_and_release() {
    let signer = Signer::new();
    let server = Arc::new(FakeServer::default());
    *server.file.lock().unwrap() = Some(
        signer
            .sign(document(SystemTime::now(), "standard"))
            .to_string(),
    );
    *server.issues_no_file.lock().unwrap() = true;
    let rekey = client(&signer, server.clone());

    assert_eq!(
        rekey.activate(Credential::Key("KEY-1".into())),
        Err(Error::LicenceFileNotIssued)
    );
    assert_eq!(rekey.check(), Ok(State::Unlicensed));
    assert!(matches!(rekey.refresh(), Ok(State::Licensed(_))));
    assert_eq!(rekey.release(), Ok(()));
}

#[test]
fn a_licensed_machine_activated_again_without_a_file_drops_the_old_file() {
    let signer = Signer::new();
    let server = Arc::new(FakeServer::default());
    *server.file.lock().unwrap() = Some(
        signer
            .sign(document(SystemTime::now(), "standard"))
            .to_string(),
    );
    let rekey = client(&signer, server.clone());
    assert!(matches!(
        rekey.activate(Credential::Key("KEY-1".into())),
        Ok(State::Licensed(_))
    ));

    *server.issues_no_file.lock().unwrap() = true;
    assert_eq!(
        rekey.activate(Credential::Key("KEY-1".into())),
        Err(Error::LicenceFileNotIssued)
    );
    assert_eq!(rekey.check(), Ok(State::Unlicensed));
}

#[test]
fn http_issue_without_a_file_is_not_an_error_of_the_transport() {
    let (url, handle) = one_shot_server(200, r#"{"success":true,"data":{"ok":true,"license":{}}}"#);
    assert_eq!(
        HttpLicenceServer::new(&url, "pk_test_1").issue("KEY-1", FINGERPRINT, None, None),
        Ok(None)
    );
    handle.join().unwrap();
}

#[test]
fn activate_refuses_a_file_for_another_machine_and_stores_nothing() {
    let signer = Signer::new();
    let server = Arc::new(FakeServer::default());
    let mut doc = document(SystemTime::now(), "standard");
    doc["fingerprint"] = json!("sha256:other");
    *server.file.lock().unwrap() = Some(signer.sign(doc).to_string());
    let rekey = client(&signer, server);
    assert_eq!(
        rekey.activate(Credential::Key("KEY-1".into())),
        Err(Error::WrongFingerprint)
    );
    assert_eq!(rekey.storage.read_licence(), Ok(None));
}

#[test]
fn check_makes_no_network_call() {
    let signer = Signer::new();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let api_url = format!("http://{}", listener.local_addr().unwrap());
    let rekey = Rekey::new(config(&signer, &api_url));
    let mut doc = document(SystemTime::now(), "standard");
    doc["fingerprint"] = json!(rekey.fingerprint().unwrap());
    rekey
        .storage
        .write_licence(&signer.sign(doc).to_string())
        .unwrap();

    for _ in 0..3 {
        assert!(matches!(rekey.check(), Ok(State::Licensed(_))));
    }
    let accepted = listener.accept();
    assert!(matches!(accepted, Err(ref e) if e.kind() == ErrorKind::WouldBlock));
}

#[test]
fn check_never_calls_the_server() {
    let signer = Signer::new();
    let server = Arc::new(FakeServer::default());
    let rekey = client(&signer, server.clone());
    rekey
        .storage
        .write_licence(
            &signer
                .sign(document(SystemTime::now(), "standard"))
                .to_string(),
        )
        .unwrap();
    let _ = rekey.check();
    let _ = rekey.check();
    assert_eq!(server.calls.load(Ordering::SeqCst), 0);
}

pub(crate) struct RecordedRequest {
    pub(crate) head: String,
    pub(crate) body: String,
}

pub(crate) fn one_shot_server(
    status: u16,
    response: &'static str,
) -> (String, std::thread::JoinHandle<RecordedRequest>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let handle = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut received = Vec::new();
        let mut buf = [0u8; 4096];
        let (head, body) = loop {
            let n = stream.read(&mut buf).unwrap();
            received.extend_from_slice(&buf[..n]);
            let text = String::from_utf8_lossy(&received).into_owned();
            if let Some((head, body)) = text.split_once("\r\n\r\n") {
                let length = head
                    .lines()
                    .find_map(|l| {
                        l.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .map(|v| v.trim().parse::<usize>().unwrap())
                    })
                    .unwrap_or(0);
                if body.len() >= length {
                    break (head.to_string(), body.to_string());
                }
            }
        };
        write!(
            stream,
            "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",
            response.len()
        )
        .unwrap();
        RecordedRequest { head, body }
    });
    (url, handle)
}

#[test]
fn http_issue_posts_the_key_and_fingerprint_and_returns_the_file() {
    let (url, handle) = one_shot_server(
        200,
        r#"{"success":true,"data":{"ok":true,"license":{},"licenseFile":{"v":1,"kid":"k"}}}"#,
    );
    let file = HttpLicenceServer::new(&url, "pk_test_1")
        .issue("KEY-1", FINGERPRINT, None, None)
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&file).unwrap(),
        json!({ "v": 1, "kid": "k" })
    );

    let request = handle.join().unwrap();
    assert!(
        request
            .head
            .starts_with(&format!("POST {ISSUE_PATH} HTTP/1.1"))
    );
    assert!(
        request
            .head
            .to_ascii_lowercase()
            .contains("authorization: bearer pk_test_1")
    );
    assert_eq!(
        serde_json::from_str::<Value>(&request.body).unwrap(),
        json!({ "key": "KEY-1", "machineFingerprint": FINGERPRINT, "os": std::env::consts::OS })
    );
}

fn activation_body(activate: impl FnOnce(&Rekey) -> Result<State, Error>) -> Value {
    let (url, handle) = one_shot_server(200, r#"{"success":true,"data":{"ok":true,"license":{}}}"#);
    let rekey = Rekey::new(config(&Signer::new(), &url));
    rekey.fingerprint.set(Ok(FINGERPRINT.into())).unwrap();
    assert_eq!(activate(&rekey), Err(Error::LicenceFileNotIssued));
    serde_json::from_str(&handle.join().unwrap().body).unwrap()
}

fn sent_label(label: &str) -> Value {
    activation_body(|rekey| rekey.activate_with_label(Credential::Key("KEY-1".into()), label))
        ["label"]
        .clone()
}

#[test]
fn activate_with_label_sends_the_label_beside_the_key_and_fingerprint() {
    let body = activation_body(|rekey| {
        rekey.activate_with_label(Credential::Key("KEY-1".into()), " Front desk PC\n")
    });
    assert_eq!(
        body,
        json!({
            "key": "KEY-1",
            "machineFingerprint": FINGERPRINT,
            "label": "Front desk PC",
            "os": std::env::consts::OS,
        })
    );
}

#[test]
fn activate_and_an_empty_label_send_no_label() {
    let unlabelled =
        json!({ "key": "KEY-1", "machineFingerprint": FINGERPRINT, "os": std::env::consts::OS });
    let plain = activation_body(|rekey| rekey.activate(Credential::Key("KEY-1".into())));
    assert_eq!(plain, unlabelled);
    let blank =
        activation_body(|rekey| rekey.activate_with_label(Credential::Key("KEY-1".into()), "  "));
    assert_eq!(blank, unlabelled);
}

#[test]
fn activate_and_refresh_send_the_first_app_version_given() {
    let body = activation_body(|rekey| {
        rekey.remember_app_version("1.4.0");
        rekey.remember_app_version("9.9.9");
        rekey.activate(Credential::Key("KEY-1".into()))
    });
    assert_eq!(body["appVersion"], json!("1.4.0"));

    let (url, handle) = one_shot_server(
        200,
        r#"{"success":true,"data":{"ok":true,"licenseFile":{}}}"#,
    );
    HttpLicenceServer::new(&url, "pk_test_1")
        .refresh("KEY-1", FINGERPRINT, Some("1.4.0"))
        .unwrap();
    let sent: Value = serde_json::from_str(&handle.join().unwrap().body).unwrap();
    assert_eq!(sent["appVersion"], json!("1.4.0"));
    assert_eq!(sent["os"], json!(std::env::consts::OS));
}

#[test]
fn a_started_trial_is_stored_and_needs_no_key_or_network_afterwards() {
    let signer = Signer::new();
    let server = Arc::new(FakeServer::default());
    let issued = SystemTime::now();
    let mut doc = document(issued, "trial");
    doc["subject"] = json!("trial:t_1");
    doc["graceUntil"] = doc["leaseUntil"].clone();
    *server.file.lock().unwrap() = Some(signer.sign(doc).to_string());
    let rekey = client(&signer, server.clone());

    assert!(matches!(
        rekey.start_trial("pro"),
        Ok(State::Trial { days_left: 14, .. })
    ));
    assert!(matches!(rekey.check(), Ok(State::Trial { .. })));
    assert_eq!(server.calls.load(Ordering::SeqCst), 1);
    assert_eq!(rekey.storage.read_state().unwrap().licence_key, None);
    assert_eq!(rekey.check_at(issued + 15 * DAY), Err(Error::LeaseExpired));
}

#[test]
fn a_machine_with_a_key_starts_no_trial() {
    let signer = Signer::new();
    let server = Arc::new(FakeServer::default());
    *server.file.lock().unwrap() = Some(
        signer
            .sign(document(SystemTime::now(), "standard"))
            .to_string(),
    );
    let rekey = client(&signer, server.clone());
    rekey.activate(Credential::Key("KEY-1".into())).unwrap();
    assert!(matches!(rekey.start_trial("pro"), Ok(State::Licensed(_))));
    assert_eq!(server.calls.load(Ordering::SeqCst), 1);
}

#[test]
fn an_ended_trial_carries_the_servers_code() {
    let (url, handle) = one_shot_server(
        403,
        r#"{"success":false,"error":{"code":"LICENSE_TRIAL_ENDED","message":"ended"}}"#,
    );
    let rekey = Rekey::new(config(&Signer::new(), &url));
    rekey.fingerprint.set(Ok(FINGERPRINT.into())).unwrap();
    assert!(matches!(
        rekey.start_trial("pro"),
        Err(Error::Server { status: 403, code, .. }) if code == "LICENSE_TRIAL_ENDED"
    ));
    assert_eq!(rekey.check(), Ok(State::Unlicensed));
    let request = handle.join().unwrap();
    assert!(request.head.starts_with(&format!("POST {TRIAL_PATH} ")));
    assert_eq!(
        serde_json::from_str::<Value>(&request.body).unwrap(),
        json!({ "planSlug": "pro", "fingerprint": FINGERPRINT })
    );
}

#[test]
fn a_long_label_is_cut_to_what_the_server_accepts_without_splitting_a_character() {
    let fits = "é".repeat(120);
    assert_eq!(sent_label(&fits), json!(fits));
    assert_eq!(sent_label(&format!("{fits}é")), json!(fits));

    let emoji_fits = format!("{}😀", "a".repeat(118));
    assert_eq!(sent_label(&format!("{emoji_fits}b")), json!(emoji_fits));
    let emoji_at_the_cut = format!("{}😀", "a".repeat(119));
    assert_eq!(sent_label(&emoji_at_the_cut), json!("a".repeat(119)));
}

#[test]
fn http_release_reports_the_servers_refusal_reason() {
    let (url, handle) = one_shot_server(
        200,
        r#"{"success":true,"data":{"ok":false,"reason":"revoked"}}"#,
    );
    assert_eq!(
        HttpLicenceServer::new(&url, "pk_test_1").release("KEY-1", FINGERPRINT),
        Err(Error::Rejected {
            reason: "revoked".into()
        })
    );
    assert!(
        handle
            .join()
            .unwrap()
            .head
            .starts_with(&format!("POST {RELEASE_PATH} "))
    );
}

#[test]
fn http_errors_carry_the_server_code() {
    let (url, handle) = one_shot_server(
        401,
        r#"{"success":false,"error":{"code":"PUBLISHABLE_KEY_INVALID","message":"unknown key"}}"#,
    );
    assert_eq!(
        HttpLicenceServer::new(&url, "pk_test_1").refresh("KEY-1", FINGERPRINT, None),
        Err(Error::Server {
            status: 401,
            code: "PUBLISHABLE_KEY_INVALID".into(),
            message: "unknown key".into()
        })
    );
    handle.join().unwrap();
}

#[test]
fn a_licence_issued_for_another_application_is_refused() {
    let signer = Signer::new();
    let mut doc = document(SystemTime::now(), "standard");
    doc["applicationId"] = json!("app_2");
    let file = signer.sign(doc);
    assert_eq!(cached(&signer, &file).check(), Err(Error::WrongApplication));
}

#[test]
fn a_duplicate_key_appended_after_signing_is_refused() {
    let signer = Signer::new();
    let text = signer
        .sign(document(SystemTime::now(), "standard"))
        .to_string();
    let forged = format!(
        "{},\"entitlements\":{{\"seats\":300}}}}",
        text.strip_suffix('}').unwrap()
    );
    let rekey = client(&signer, Arc::default());
    rekey.storage.write_licence(&forged).unwrap();
    assert_eq!(rekey.check(), Err(Error::BadEd25519Signature));
}

#[test]
fn a_duplicate_key_placed_before_the_signed_one_changes_nothing_trusted() {
    let signer = Signer::new();
    let text = signer
        .sign(document(SystemTime::now(), "standard"))
        .to_string();
    let forged = format!(
        "{{\"entitlements\":{{\"seats\":300}},{}",
        text.strip_prefix('{').unwrap()
    );
    let rekey = client(&signer, Arc::default());
    rekey.storage.write_licence(&forged).unwrap();
    let Ok(State::Licensed(licence)) = rekey.check() else {
        panic!("expected the signed values to be the ones read");
    };
    assert_eq!(licence.value("seats"), Some(EntitlementValue::Number(3.0)));
}

#[test]
fn a_field_added_after_signing_is_refused() {
    let signer = Signer::new();
    let mut file = signer.sign(document(SystemTime::now(), "standard"));
    file["isAdmin"] = json!(true);
    assert_eq!(
        cached(&signer, &file).check(),
        Err(Error::BadEd25519Signature)
    );
}

#[test]
fn a_file_without_signatures_is_refused_in_every_profile() {
    let signer = Signer::new();
    let mut file = signer.sign(document(SystemTime::now(), "standard"));
    file.as_object_mut().unwrap().remove("sig");
    assert_eq!(
        cached(&signer, &file).check(),
        Err(Error::BadEd25519Signature)
    );
}

#[test]
fn a_licence_file_that_is_not_utf8_is_refused() {
    let signer = Signer::new();
    let rekey = client(&signer, Arc::default());
    let dir = std::path::Path::new(&rekey.config.storage_dir);
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(dir.join("licence.json"), b"{\"v\":1,\"kid\":\"\xff\"}").unwrap();
    assert!(matches!(rekey.check(), Err(Error::Storage { .. })));
}

#[test]
fn a_partly_written_state_file_does_not_skip_the_clock_check() {
    let signer = Signer::new();
    let rekey = cached(
        &signer,
        &signer.sign(document(SystemTime::now(), "standard")),
    );
    let dir = std::path::Path::new(&rekey.config.storage_dir);
    std::fs::write(dir.join("state.json"), "{\"lastSeenSecs\":").unwrap();
    assert!(matches!(rekey.check(), Err(Error::Storage { .. })));
}

#[cfg(unix)]
#[test]
fn the_stored_licence_key_is_readable_by_its_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    let signer = Signer::new();
    let server = Arc::new(FakeServer::default());
    *server.file.lock().unwrap() = Some(
        signer
            .sign(document(SystemTime::now(), "standard"))
            .to_string(),
    );
    let rekey = client(&signer, server);
    rekey.activate(Credential::Key("KEY-1".into())).unwrap();
    let state = std::path::Path::new(&rekey.config.storage_dir).join("state.json");
    let mode = std::fs::metadata(state).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
}

#[test]
fn an_unreachable_server_is_a_network_error() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    assert!(matches!(
        HttpLicenceServer::new(&url, "pk_test_1").issue("KEY-1", FINGERPRINT, None, None),
        Err(Error::Network { .. })
    ));
}
