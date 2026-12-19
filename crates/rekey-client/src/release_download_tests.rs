//! Asking for a download link and fetching the file checked against the manifest.

use std::fs;
use std::io::Read;
use std::path::PathBuf;

use serde_json::{Value, json};

use crate::release_fixtures::*;
use crate::storage::StoredState;
use crate::tests::{one_shot_server, storage_dir};
use crate::{
    DownloadAccess, DownloadRequest, Error, ReleaseDownload, ReleaseFile, Update, verify_download,
};

struct Counting<R> {
    inner: R,
    read: usize,
}

impl<R: Read> Read for Counting<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.read += n;
        Ok(n)
    }
}

#[test]
fn a_download_is_accepted_only_with_the_named_size_and_hash() {
    let bytes: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
    let hash = sha512_of(&bytes);
    let size = bytes.len() as u64;
    assert_eq!(verify_download(&bytes[..], size, &hash), Ok(()));
    assert_eq!(
        verify_download(&bytes[..], size, &sha512_of(b"other")),
        Err(Error::DownloadMismatch)
    );
    assert_eq!(
        verify_download(&bytes[..bytes.len() - 1], size, &hash),
        Err(Error::DownloadMismatch)
    );
    assert_eq!(
        verify_download(&bytes[..], size - 1, &hash),
        Err(Error::DownloadMismatch)
    );

    // A body longer than the release names is given up on early, not read to its end.
    let mut endless = Counting {
        inner: std::io::repeat(7).take(10_000_000),
        read: 0,
    };
    assert_eq!(
        verify_download(&mut endless, 10, &hash),
        Err(Error::DownloadMismatch)
    );
    assert!(endless.read <= 64 * 1024, "read {} bytes", endless.read);
}

const GRANT: &str = r#"{"success":true,"data":{"url":"https://storage.example.com/App.exe?sig=1","expiresAt":"2026-12-13T10:05:00.000Z","fileName":"App.exe","size":21,"sha512":"abc","version":"1.4.0"}}"#;

fn request() -> DownloadRequest {
    DownloadRequest {
        channel: "latest".into(),
        platform: "windows".into(),
        arch: "x64".into(),
        format: None,
        version: None,
        install_id: None,
    }
}

#[test]
fn a_public_download_request_sends_the_install_id_and_no_licence() {
    let (url, handle) = one_shot_server(200, GRANT);
    let rekey = client(&url, vec![], "app_1");
    let asked = DownloadRequest {
        install_id: Some("install-1".into()),
        format: Some("exe".into()),
        ..request()
    };
    let download = rekey
        .request_download(&asked, DownloadAccess::Public)
        .unwrap();
    assert_eq!(download.url, "https://storage.example.com/App.exe?sig=1");
    assert_eq!(
        download.expires_at.as_deref(),
        Some("2026-12-13T10:05:00.000Z")
    );
    assert_eq!((download.size, download.version.as_str()), (21, "1.4.0"));

    let sent = handle.join().unwrap();
    let head = sent.head.to_ascii_lowercase();
    assert!(
        sent.head
            .starts_with("POST /api/v1/releases/downloads HTTP/1.1")
    );
    assert!(head.contains("authorization: bearer pk_test_1"));
    assert!(!head.contains("x-rekey-license-key"));
    assert!(!head.contains("x-rekey-machine-fingerprint"));
    assert_eq!(
        serde_json::from_str::<Value>(&sent.body).unwrap(),
        json!({ "channel": "latest", "platform": "windows", "arch": "x64", "format": "exe", "installId": "install-1" })
    );
}

#[test]
fn a_licensed_download_request_sends_the_stored_key_and_this_machines_fingerprint() {
    let (url, handle) = one_shot_server(200, GRANT);
    let rekey = client(&url, vec![], "app_1");
    assert_eq!(
        rekey.request_download(&request(), DownloadAccess::Licensed),
        Err(Error::NotActivated)
    );
    rekey
        .storage
        .write_state(&StoredState {
            licence_key: Some("KEY-1".into()),
            last_seen_secs: 0,
        })
        .unwrap();
    let asked = DownloadRequest {
        version: Some("1.4.0".into()),
        ..request()
    };
    rekey
        .request_download(&asked, DownloadAccess::Licensed)
        .unwrap();

    let sent = handle.join().unwrap();
    let head = sent.head.to_ascii_lowercase();
    assert!(head.contains("x-rekey-license-key: key-1"));
    assert!(head.contains(&format!("x-rekey-machine-fingerprint: {FINGERPRINT}")));
    assert_eq!(
        serde_json::from_str::<Value>(&sent.body).unwrap(),
        json!({ "channel": "latest", "platform": "windows", "arch": "x64", "version": "1.4.0" })
    );
}

#[test]
fn a_refused_download_request_carries_the_servers_code() {
    let (url, handle) = one_shot_server(
        403,
        r#"{"success":false,"error":{"code":"RELEASE_DOWNLOAD_LICENSE_REQUIRED","message":"Licence needed.","fix":"Send the headers."}}"#,
    );
    assert_eq!(
        client(&url, vec![], "app_1").request_download(&request(), DownloadAccess::Public),
        Err(Error::Server {
            status: 403,
            code: "RELEASE_DOWNLOAD_LICENSE_REQUIRED".into(),
            message: "Licence needed.".into(),
        })
    );
    handle.join().unwrap();
}

fn grant_for(url: &str, bytes: &[u8]) -> ReleaseDownload {
    ReleaseDownload {
        url: format!("{url}/bucket/App.exe?X-Amz-Signature=1"),
        expires_at: None,
        file_name: "App.exe".into(),
        size: bytes.len() as u64,
        sha512: sha512_of(bytes),
        version: "1.4.0".into(),
    }
}

/// The manifest's entry for a file with these bytes.
fn listed(bytes: &[u8]) -> ReleaseFile {
    ReleaseFile {
        arch: "x64".into(),
        format: "exe".into(),
        file_name: "App.exe".into(),
        size: bytes.len() as u64,
        sha512: sha512_of(bytes),
    }
}

fn download_dir(name: &str) -> PathBuf {
    let dir = PathBuf::from(storage_dir()).join(name);
    fs::create_dir_all(&dir).unwrap();
    dir
}

const BYTES: &str = "installer bytes for 1.4.0";

#[test]
fn a_download_lands_at_its_destination_only_when_it_is_the_named_file() {
    let dir = download_dir("lands");
    let destination = dir.join("App.exe");
    let part = dir.join("App.exe.part");
    let file = listed(BYTES.as_bytes());

    let (url, handle) = one_shot_server(200, BYTES);
    let rekey = client("http://unused.invalid", vec![], "app_1");
    rekey
        .download(&grant_for(&url, BYTES.as_bytes()), &file, &destination)
        .unwrap();
    assert_eq!(fs::read_to_string(&destination).unwrap(), BYTES);
    assert!(!part.exists());
    let sent = handle.join().unwrap();
    let head = sent.head.to_ascii_lowercase();
    assert!(
        sent.head
            .starts_with("GET /bucket/App.exe?X-Amz-Signature=1 HTTP/1.1")
    );
    assert!(!head.contains("authorization"));
    assert!(!head.contains("x-rekey"));
    fs::remove_file(&destination).unwrap();

    let (url, handle) = one_shot_server(200, "another file of that size");
    assert_eq!(
        rekey.download(&grant_for(&url, BYTES.as_bytes()), &file, &destination),
        Err(Error::DownloadMismatch)
    );
    handle.join().unwrap();
    assert!(!destination.exists());
    assert!(!part.exists());

    let (url, handle) = one_shot_server(403, "<Error><Code>AccessDenied</Code></Error>");
    assert_eq!(
        rekey.download(&grant_for(&url, BYTES.as_bytes()), &file, &destination),
        Err(Error::DownloadRefused { status: 403 })
    );
    handle.join().unwrap();
    assert!(!destination.exists());
}

#[test]
fn a_download_answer_naming_another_file_than_the_manifest_is_refused_unfetched() {
    const SWAPPED: &str = "a different binary entirely";
    let dir = download_dir("swapped");
    let destination = dir.join("App.exe");
    let rekey = client("http://unused.invalid", vec![], "app_1");
    // Nothing listens: a fetch would fail with a network error, not a mismatch.
    let grant = grant_for("http://127.0.0.1:9", SWAPPED.as_bytes());
    assert_eq!(
        rekey.download(&grant, &listed(BYTES.as_bytes()), &destination),
        Err(Error::DownloadMismatch)
    );
    let same_size_other_hash = ReleaseDownload {
        size: BYTES.len() as u64,
        ..grant.clone()
    };
    assert_eq!(
        rekey.download(
            &same_size_other_hash,
            &listed(BYTES.as_bytes()),
            &destination
        ),
        Err(Error::DownloadMismatch)
    );
    assert!(!destination.exists());
    assert!(!dir.join("App.exe.part").exists());

    // Answer and manifest agree but the host serves other bytes: refused by the manifest's hash.
    let (url, handle) = one_shot_server(200, SWAPPED);
    assert_eq!(
        rekey.download(
            &grant_for(&url, BYTES.as_bytes()),
            &listed(BYTES.as_bytes()),
            &destination
        ),
        Err(Error::DownloadMismatch)
    );
    handle.join().unwrap();
    assert!(!destination.exists());
}

#[test]
fn a_download_never_writes_through_a_part_file_already_there() {
    let dir = download_dir("planted");
    let destination = dir.join("App.exe");
    let part = dir.join("App.exe.part");
    let elsewhere = dir.join("elsewhere");
    fs::write(&elsewhere, "keep me").unwrap();
    std::os::unix::fs::symlink(&elsewhere, &part).unwrap();

    let (url, handle) = one_shot_server(200, BYTES);
    let rekey = client("http://unused.invalid", vec![], "app_1");
    assert_eq!(
        rekey.download(
            &grant_for(&url, BYTES.as_bytes()),
            &listed(BYTES.as_bytes()),
            &destination
        ),
        Err(Error::DownloadPartExists {
            path: part.display().to_string()
        })
    );
    handle.join().unwrap();
    assert_eq!(fs::read_to_string(&elsewhere).unwrap(), "keep me");
    assert!(
        fs::symlink_metadata(&part)
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert!(!destination.exists());
}

#[test]
fn the_manifest_is_fetched_with_no_key_then_verified_and_absent_on_a_404() {
    let document: &'static str = Box::leak(
        read("release-manifest/rollout.json")["document"]
            .to_string()
            .into_boxed_str(),
    );
    let (url, handle) = one_shot_server(200, document);
    let rekey = client(&url, vector_keys(), VECTOR_APPLICATION);
    let manifest = rekey.release_manifest(&windows(), None).unwrap().unwrap();
    assert_eq!(manifest.rollout.unwrap().offer.version, "1.5.0");
    let sent = handle.join().unwrap();
    assert!(sent.head.starts_with(
        "GET /api/v1/releases/manifest/app_vector/latest/windows/latest.yml HTTP/1.1"
    ));
    assert!(!sent.head.to_ascii_lowercase().contains("authorization"));

    let (url, handle) = one_shot_server(
        404,
        r#"{"success":false,"error":{"code":"RELEASE_MANIFEST_NOT_FOUND","message":"Nothing."}}"#,
    );
    let rekey = client(&url, vector_keys(), VECTOR_APPLICATION);
    assert_eq!(
        rekey.check_for_update(&windows(), "1.0.0", None),
        Ok(Update::None)
    );
    handle.join().unwrap();

    // The served document is checked against the application this client is configured for.
    let (url, handle) = one_shot_server(200, document);
    assert_eq!(
        client(&url, vector_keys(), "app_other").release_manifest(&windows(), None),
        Err(Error::ReleaseDocumentMismatch {
            field: "applicationId"
        })
    );
    handle.join().unwrap();
}
