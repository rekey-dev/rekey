//! The release calls that touch the network: read the public documents, ask
//! for a download link, and fetch the file while checking its size and hash.

use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use aws_lc_rs::digest::{Context, SHA512};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::error::Error;
use crate::release::{
    ReleaseChangelog, ReleaseFile, ReleaseManifest, ReleaseTarget, Update,
    verify_release_changelog, verify_release_manifest,
};
use crate::server::{REQUEST_TIMEOUT, agent};
use crate::{Config, Rekey};

const DOWNLOADS_PATH: &str = "/api/v1/releases/downloads";
const CHUNK_BYTES: usize = 64 * 1024;

/// The file a download request names.
///
/// # Example
/// ```
/// use rekey_client::DownloadRequest;
/// let request = DownloadRequest {
///     channel: "latest".into(),
///     platform: "windows".into(),
///     arch: "x64".into(),
///     format: None,
///     version: None,
///     install_id: None,
/// };
/// assert_eq!(request.platform, "windows");
/// ```
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadRequest {
    pub channel: String,
    pub platform: String,
    pub arch: String,
    /// Needed only when the version has several files for the architecture.
    pub format: Option<String>,
    /// A named version is served whatever its rollout. `None` asks for the
    /// version this install is offered.
    pub version: Option<String>,
    /// Places a [`DownloadAccess::Public`] request in a staged rollout.
    /// Without it the newest fully rolled out version is returned. A
    /// [`DownloadAccess::Licensed`] request is placed by the machine fingerprint.
    pub install_id: Option<String>,
}

/// How the request proves it may download.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownloadAccess {
    /// The publishable key alone. Works when the application's download
    /// access is `PUBLIC`, for releases with no entitlement key.
    Public,
    /// The licence key stored by `activate()` and this machine's fingerprint.
    Licensed,
}

/// Where to fetch one file. `size` and `sha512` are what the API reports;
/// [`Rekey::download`] checks the file against the verified manifest instead.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseDownload {
    pub url: String,
    /// When `url` stops working, RFC 3339. `None` when the link does not expire.
    pub expires_at: Option<String>,
    pub file_name: String,
    pub size: u64,
    /// Base64 SHA-512 of the file.
    pub sha512: String,
    pub version: String,
}

#[derive(Deserialize)]
struct Envelope {
    data: Option<Value>,
    error: Option<ServerError>,
}

#[derive(Deserialize)]
struct ServerError {
    code: String,
    message: String,
}

fn network(err: impl std::fmt::Display) -> Error {
    Error::Network {
        detail: err.to_string(),
    }
}

fn write_failed(err: io::Error) -> Error {
    Error::DownloadWriteFailed {
        detail: err.to_string(),
    }
}

fn server_error(status: u16, text: &str) -> Error {
    match serde_json::from_str::<Envelope>(text) {
        Ok(Envelope {
            error: Some(error), ..
        }) => Error::Server {
            status,
            code: error.code,
            message: error.message,
        },
        _ => Error::Server {
            status,
            code: "UNEXPECTED_RESPONSE".to_string(),
            message: text.chars().take(200).collect(),
        },
    }
}

fn path_segment(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// The signed document as text, or `None` where the server has none to serve.
/// Sent with no key: the documents are public.
fn fetch_document(
    config: &Config,
    target: &ReleaseTarget,
    file: &str,
) -> Result<Option<String>, Error> {
    let url = format!(
        "{}/api/v1/releases/manifest/{}/{}/{}/{file}",
        config.api_url.trim_end_matches('/'),
        path_segment(&config.application_id),
        path_segment(&target.channel),
        path_segment(&target.platform),
    );
    let mut response = agent(Some(REQUEST_TIMEOUT))
        .get(url)
        .call()
        .map_err(network)?;
    let status = response.status().as_u16();
    let text = response.body_mut().read_to_string().map_err(network)?;
    match status {
        200..300 => Ok(Some(text)),
        404 => Ok(None),
        _ => Err(server_error(status, &text)),
    }
}

/// Copies `reader` to `writer` a chunk at a time and fails unless exactly
/// `size` bytes with the SHA-512 `sha512` (base64) went through.
fn copy_verified(
    mut reader: impl Read,
    mut writer: impl Write,
    size: u64,
    sha512: &str,
) -> Result<(), Error> {
    let mut hash = Context::new(&SHA512);
    let mut chunk = vec![0u8; CHUNK_BYTES];
    let mut seen: u64 = 0;
    loop {
        let read = reader.read(&mut chunk).map_err(network)?;
        if read == 0 {
            break;
        }
        seen += read as u64;
        // A longer body is refused here, before the rest of it is read.
        if seen > size {
            return Err(Error::DownloadMismatch);
        }
        hash.update(&chunk[..read]);
        writer.write_all(&chunk[..read]).map_err(write_failed)?;
    }
    writer.flush().map_err(write_failed)?;
    if seen != size || STANDARD.encode(hash.finish()) != sha512 {
        return Err(Error::DownloadMismatch);
    }
    Ok(())
}

/// Reads a file already downloaded, a chunk at a time, and fails with
/// `RELEASE_DOWNLOAD_MISMATCH` unless it has exactly `size` bytes and the
/// base64 SHA-512 `sha512`.
///
/// # Example
/// ```
/// use rekey_client::verify_download;
/// let empty = "z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==";
/// assert!(verify_download(std::io::empty(), 0, empty).is_ok());
/// assert!(verify_download(&b"x"[..], 0, empty).is_err());
/// ```
pub fn verify_download(reader: impl Read, size: u64, sha512: &str) -> Result<(), Error> {
    copy_verified(reader, io::sink(), size, sha512)
}

fn part_path(destination: &Path) -> PathBuf {
    let mut name = destination.as_os_str().to_os_string();
    name.push(".part");
    PathBuf::from(name)
}

impl Rekey {
    /// Fetches and verifies the manifest for `target`. `None` when the server
    /// has none: no published release there, or an unknown application.
    /// `max_age` is the oldest signing time accepted; see
    /// [`verify_release_manifest`].
    pub fn release_manifest(
        &self,
        target: &ReleaseTarget,
        max_age: Option<Duration>,
    ) -> Result<Option<ReleaseManifest>, Error> {
        fetch_document(&self.config, target, "latest.yml")?
            .map(|text| {
                verify_release_manifest(
                    &text,
                    &self.config.public_keys,
                    &self.config.application_id,
                    target,
                    max_age,
                )
            })
            .transpose()
    }

    /// Fetches and verifies the changelog for `target`, as [`Rekey::release_manifest`] does.
    pub fn release_changelog(
        &self,
        target: &ReleaseTarget,
        max_age: Option<Duration>,
    ) -> Result<Option<ReleaseChangelog>, Error> {
        fetch_document(&self.config, target, "changelog.yml")?
            .map(|text| {
                verify_release_changelog(
                    &text,
                    &self.config.public_keys,
                    &self.config.application_id,
                    target,
                    max_age,
                )
            })
            .transpose()
    }

    /// Reads the manifest and says whether this machine should update from
    /// `installed_version`. The machine fingerprint places it in a staged
    /// rollout; an app without one calls [`ReleaseManifest::update_for`] with
    /// its own install id.
    ///
    /// # Example
    /// ```no_run
    /// # use rekey_client::{Config, Rekey, ReleaseTarget, Update};
    /// # fn run(rekey: &Rekey) -> Result<(), rekey_client::Error> {
    /// let target = ReleaseTarget { channel: "latest".into(), platform: "windows".into() };
    /// let max_age = std::time::Duration::from_secs(3600);
    /// match rekey.check_for_update(&target, env!("CARGO_PKG_VERSION"), Some(max_age))? {
    ///     Update::None => {}
    ///     Update::Optional(offer) => println!("{} is available", offer.version),
    ///     Update::Mandatory(offer) => println!("update to {} to continue", offer.version),
    /// }
    /// # Ok(()) }
    /// ```
    pub fn check_for_update(
        &self,
        target: &ReleaseTarget,
        installed_version: &str,
        max_age: Option<Duration>,
    ) -> Result<Update, Error> {
        self.remember_app_version(installed_version);
        match self.release_manifest(target, max_age)? {
            Some(manifest) => manifest.update_for(installed_version, &self.fingerprint()?),
            None => Ok(Update::None),
        }
    }

    /// Asks the server for a link to one file. A refusal comes back as
    /// `Error::Server` carrying the server's code, such as
    /// `RELEASE_DOWNLOAD_LICENSE_REQUIRED`, `RELEASE_LICENSE_REFUSED`,
    /// `RELEASE_NOT_FOUND` or `RELEASE_DOWNLOAD_FORMAT_REQUIRED`.
    pub fn request_download(
        &self,
        request: &DownloadRequest,
        access: DownloadAccess,
    ) -> Result<ReleaseDownload, Error> {
        let mut body = Map::new();
        body.insert("channel".into(), json!(request.channel));
        body.insert("platform".into(), json!(request.platform));
        body.insert("arch".into(), json!(request.arch));
        let optional = [
            ("format", &request.format),
            ("version", &request.version),
            ("installId", &request.install_id),
        ];
        for (name, value) in optional {
            if let Some(value) = value {
                body.insert(name.into(), json!(value));
            }
        }
        let mut call = agent(Some(REQUEST_TIMEOUT))
            .post(format!(
                "{}{DOWNLOADS_PATH}",
                self.config.api_url.trim_end_matches('/')
            ))
            .header(
                "Authorization",
                format!("Bearer {}", self.config.publishable_key),
            )
            .header("Content-Type", "application/json");
        if access == DownloadAccess::Licensed {
            call = call
                .header("X-Rekey-License-Key", self.stored_key()?)
                .header("X-Rekey-Machine-Fingerprint", self.fingerprint()?);
        }
        let mut response = call
            .send(Value::Object(body).to_string())
            .map_err(network)?;
        let status = response.status().as_u16();
        let text = response.body_mut().read_to_string().map_err(network)?;
        let granted = serde_json::from_str::<Envelope>(&text)
            .ok()
            .and_then(|envelope| envelope.data)
            .filter(|_| (200..300).contains(&status))
            .and_then(|data| serde_json::from_value::<ReleaseDownload>(data).ok());
        granted.ok_or_else(|| server_error(status, &text))
    }

    /// Fetches the file to `destination`, checking it against `file`, the
    /// entry for it in a verified manifest: never against the size and hash in
    /// `download`, which come from the same host as the link. A `download`
    /// that names another size or hash is refused before anything is fetched.
    /// The bytes are hashed as they arrive and written to `destination` plus
    /// `.part`, then moved into place only when they match; otherwise nothing
    /// is left at `destination` and the call fails with
    /// `RELEASE_DOWNLOAD_MISMATCH`. The `.part` file is always created new: when
    /// one already exists the call fails with `RELEASE_DOWNLOAD_PART_EXISTS` and
    /// leaves it alone, so a link planted there is never written through. No
    /// Rekey header is sent to the storage host.
    ///
    /// # Example
    /// ```no_run
    /// # use rekey_client::{DownloadAccess, DownloadRequest, Rekey, ReleaseTarget};
    /// # fn run(rekey: &Rekey, target: &ReleaseTarget, install_id: &str) -> Result<(), rekey_client::Error> {
    /// let Some(manifest) = rekey.release_manifest(target, None)? else { return Ok(()) };
    /// let Some(offer) = manifest.offer_for(install_id) else { return Ok(()) };
    /// let Some(file) = offer.files.iter().find(|f| f.arch == "x64") else { return Ok(()) };
    /// let request = DownloadRequest {
    ///     channel: target.channel.clone(),
    ///     platform: target.platform.clone(),
    ///     arch: file.arch.clone(),
    ///     format: Some(file.format.clone()),
    ///     version: Some(offer.version.clone()),
    ///     install_id: Some(install_id.into()),
    /// };
    /// let download = rekey.request_download(&request, DownloadAccess::Public)?;
    /// rekey.download(&download, file, std::path::Path::new("App-Setup.exe"))?;
    /// # Ok(()) }
    /// ```
    pub fn download(
        &self,
        download: &ReleaseDownload,
        file: &ReleaseFile,
        destination: &Path,
    ) -> Result<(), Error> {
        if download.size != file.size || download.sha512 != file.sha512 {
            return Err(Error::DownloadMismatch);
        }
        // No overall timeout: an installer can take longer than any fixed bound. Each read is bounded.
        let mut response = agent(None).get(&download.url).call().map_err(network)?;
        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            return Err(Error::DownloadRefused { status });
        }
        let part = part_path(destination);
        let created = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&part)
            .map_err(|err| match err.kind() {
                io::ErrorKind::AlreadyExists => Error::DownloadPartExists {
                    path: part.display().to_string(),
                },
                _ => write_failed(err),
            })?;
        let moved = copy_verified(
            response.body_mut().as_reader(),
            created,
            file.size,
            &file.sha512,
        )
        .and_then(|()| fs::rename(&part, destination).map_err(write_failed));
        if moved.is_err() {
            let _ = fs::remove_file(&part);
        }
        moved
    }
}
