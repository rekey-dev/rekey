//! Offline-first licence client for apps that use Rekey.
//!
//! [`Rekey::check`] reads the cached, signed licence file and never touches
//! the network. [`Rekey::activate`], [`Rekey::start_trial`],
//! [`Rekey::refresh`] and [`Rekey::release`] talk to the server. [`Rekey::check_for_update`] reads the signed release
//! manifest, and [`Rekey::request_download`] with [`Rekey::download`] fetch an
//! installer and check its size and SHA-512.
//!
//! # Example
//! ```no_run
//! use rekey_client::{Config, Credential, PublicKeySet, Rekey, State};
//!
//! let rekey = Rekey::new(Config {
//!     api_url: "https://api.example.com".into(),
//!     publishable_key: "rp_pub_example".into(),
//!     application_id: "app_1".into(),
//!     public_keys: vec![PublicKeySet {
//!         kid: "2026-12".into(),
//!         ed25519: "<base64url>".into(),
//!         ml_dsa_65: "<base64url>".into(),
//!     }],
//!     storage_dir: "/tmp/example-app/licence".into(),
//! });
//! if let State::Unlicensed = rekey.check()? {
//!     rekey.activate(Credential::Key("XXXX-XXXX-XXXX".into()))?;
//! }
//! match rekey.check()? {
//!     State::Licensed(licence) => println!("export: {}", licence.has("pro_export")),
//!     State::Trial { days_left, .. } => println!("{days_left} trial days left"),
//!     State::Grace { until, .. } => println!("go online before {until:?}"),
//!     State::Unlicensed => println!("no licence"),
//! }
//! # Ok::<(), rekey_client::Error>(())
//! ```

mod canonical;
mod error;
mod fingerprint;
mod licence;
mod release;
mod release_download;
mod server;
mod storage;

#[cfg(test)]
mod release_document_tests;
#[cfg(test)]
mod release_download_tests;
#[cfg(test)]
mod release_fixtures;
#[cfg(test)]
mod release_offer_tests;
#[cfg(test)]
mod shared_vectors;
#[cfg(test)]
mod tests;

use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub use error::Error;
pub use fingerprint::{fingerprint_for, machine_fingerprint};
pub use licence::{EntitlementValue, Licence, PublicKeySet, SIGNATURE_PROFILE, SignatureProfile};
pub use release::{
    ChangelogEntry, ReleaseChangelog, ReleaseFile, ReleaseManifest, ReleaseOffer, ReleaseRollout,
    ReleaseTarget, Update, compare_versions, rollout_bucket, verify_release_changelog,
    verify_release_manifest,
};
pub use release_download::{DownloadAccess, DownloadRequest, ReleaseDownload, verify_download};

use licence::verify_licence_file;
use server::{HttpLicenceServer, LicenceServer};
use storage::{Storage, StoredState};

const CLOCK_ROLLBACK_TOLERANCE: Duration = Duration::from_secs(24 * 60 * 60);
const SECONDS_PER_DAY: u64 = 24 * 60 * 60;
// The policy the server signs into the file of a machine's free trial.
const TRIAL_POLICY: &str = "trial";
const DEVICE_BLOCKED: &str = "device_blocked";
const MAX_LABEL_UTF16_UNITS: usize = 120;

pub struct Config {
    pub api_url: String,
    pub publishable_key: String,
    pub application_id: String,
    pub public_keys: Vec<PublicKeySet>,
    pub storage_dir: String,
}

pub enum Credential {
    Key(String),
}

#[derive(Debug, Clone, PartialEq)]
pub enum State {
    Licensed(Licence),
    Trial { licence: Licence, days_left: u32 },
    Grace { licence: Licence, until: SystemTime },
    Unlicensed,
}

pub struct Rekey {
    config: Config,
    server: Box<dyn LicenceServer>,
    storage: Storage,
    fingerprint: OnceLock<Result<String, Error>>,
    app_version: OnceLock<String>,
}

impl Rekey {
    pub fn new(config: Config) -> Self {
        let server = HttpLicenceServer::new(&config.api_url, &config.publishable_key);
        Self::with_server(config, Box::new(server))
    }

    pub(crate) fn with_server(config: Config, server: Box<dyn LicenceServer>) -> Self {
        let storage = Storage::new(&config.storage_dir);
        Rekey {
            config,
            server,
            storage,
            fingerprint: OnceLock::new(),
            app_version: OnceLock::new(),
        }
    }

    /// Names the version of your app, which [`Rekey::activate`] and
    /// [`Rekey::refresh`] then report with the operating system, so you can see
    /// in the panel which versions are in use. The first version given is kept;
    /// [`Rekey::check_for_update`] gives its `installed_version` when none was.
    ///
    /// # Example
    /// ```no_run
    /// # use rekey_client::{Config, Rekey};
    /// # fn example(config: Config) -> Rekey {
    /// Rekey::new(config).with_app_version(env!("CARGO_PKG_VERSION"))
    /// # }
    /// ```
    pub fn with_app_version(self, version: &str) -> Self {
        self.remember_app_version(version);
        self
    }

    pub(crate) fn remember_app_version(&self, version: &str) {
        let _ = self.app_version.set(version.to_string());
    }

    fn app_version(&self) -> Option<&str> {
        self.app_version.get().map(String::as_str)
    }

    /// This machine's fingerprint for the configured application.
    pub fn fingerprint(&self) -> Result<String, Error> {
        self.fingerprint
            .get_or_init(|| machine_fingerprint(&self.config.application_id))
            .clone()
    }

    /// Verifies the cached licence file. Never makes a network call.
    pub fn check(&self) -> Result<State, Error> {
        self.check_at(SystemTime::now())
    }

    /// Exchanges a credential for a licence file bound to this machine and stores it.
    pub fn activate(&self, credential: Credential) -> Result<State, Error> {
        self.activate_machine(credential, None)
    }

    /// Like [`Rekey::activate`], and names this computer in the seller's
    /// licence panel. The label is trimmed and cut to the 120 characters the
    /// server accepts; an empty one is not sent.
    ///
    /// # Example
    /// ```no_run
    /// # use rekey_client::{Credential, Error, Rekey};
    /// # fn example(rekey: &Rekey) -> Result<(), Error> {
    /// rekey.activate_with_label(Credential::Key("XXXX-XXXX-XXXX".into()), "Front desk PC")?;
    /// # Ok(())
    /// # }
    /// ```
    pub fn activate_with_label(&self, credential: Credential, label: &str) -> Result<State, Error> {
        self.activate_machine(credential, sendable_label(label))
    }

    fn activate_machine(
        &self,
        credential: Credential,
        label: Option<&str>,
    ) -> Result<State, Error> {
        let Credential::Key(key) = credential;
        let issued = self
            .server
            .issue(&key, &self.fingerprint()?, label, self.app_version())?;
        match issued {
            Some(file) => self.store(&file, Some(key)),
            // The seat is taken, so keep the key: refresh() and release() need it.
            None => {
                self.storage.clear_licence()?;
                self.storage.write_state(&StoredState {
                    licence_key: Some(key),
                    last_seen_secs: self.storage.read_state()?.last_seen_secs,
                })?;
                Err(Error::LicenceFileNotIssued)
            }
        }
    }

    /// Starts the free trial a licence plan offers on this machine, with no
    /// account and no key, and stores its file. From then on
    /// [`Rekey::check`] answers [`State::Trial`] offline until the trial ends,
    /// and [`Error::LeaseExpired`] after it. Calling it again gives back the
    /// same trial with the same end.
    ///
    /// With a key already stored it asks the server for nothing and returns
    /// what [`Rekey::check`] does. Once the trial is used up it fails with
    /// [`Error::Server`], whose `code` is `LICENSE_TRIAL_ENDED`.
    ///
    /// # Example
    /// ```no_run
    /// # use rekey_client::{Error, Rekey, State};
    /// # fn example(rekey: &Rekey) -> Result<(), Error> {
    /// match rekey.start_trial("pro") {
    ///     Ok(State::Trial { days_left, .. }) => println!("{days_left} days left"),
    ///     Err(Error::Server { code, .. }) if code == "LICENSE_TRIAL_ENDED" => println!("buy it"),
    ///     other => println!("{other:?}"),
    /// }
    /// # Ok(())
    /// # }
    /// ```
    pub fn start_trial(&self, plan_slug: &str) -> Result<State, Error> {
        if self.storage.read_state()?.licence_key.is_some() {
            return self.check();
        }
        let file = self.server.start_trial(plan_slug, &self.fingerprint()?)?;
        self.store(&file, None)
    }

    /// Fetches a fresh licence file. A revoked licence loses its file here.
    pub fn refresh(&self) -> Result<State, Error> {
        let key = self.stored_key()?;
        let refreshed = self
            .server
            .refresh(&key, &self.fingerprint()?, self.app_version());
        match refreshed {
            Ok(file) => self.store(&file, Some(key)),
            // The seat is still held, so the key stays for a refresh after an unblock.
            Err(Error::Rejected { reason }) if reason == DEVICE_BLOCKED => {
                self.storage.clear_licence()?;
                Err(Error::Rejected { reason })
            }
            Err(rejected @ Error::Rejected { .. }) => {
                self.storage.clear()?;
                Err(rejected)
            }
            Err(err) => Err(err),
        }
    }

    /// Gives this machine's seat back and forgets the licence locally.
    pub fn release(&self) -> Result<(), Error> {
        let key = self.stored_key()?;
        match self.server.release(&key, &self.fingerprint()?) {
            Ok(()) => self.storage.clear(),
            Err(rejected @ Error::Rejected { .. }) => {
                self.storage.clear()?;
                Err(rejected)
            }
            Err(err) => Err(err),
        }
    }

    pub(crate) fn check_at(&self, now: SystemTime) -> Result<State, Error> {
        let Some(file) = self.storage.read_licence()? else {
            return Ok(State::Unlicensed);
        };
        let licence = verify_licence_file(
            &file,
            &self.config.public_keys,
            &self.fingerprint()?,
            &self.config.application_id,
        )?;
        self.guard_clock(now, licence.issued_at)?;
        state_at(licence, now)
    }

    fn guard_clock(&self, now: SystemTime, issued_at: SystemTime) -> Result<(), Error> {
        let mut state = self.storage.read_state()?;
        let floor = (UNIX_EPOCH + Duration::from_secs(state.last_seen_secs)).max(issued_at);
        if now + CLOCK_ROLLBACK_TOLERANCE < floor {
            return Err(Error::ClockRolledBack);
        }
        let now_secs = unix_secs(now);
        if now_secs > state.last_seen_secs {
            state.last_seen_secs = now_secs;
            self.storage.write_state(&state)?;
        }
        Ok(())
    }

    // The last-seen time restarts from the server's issue time, so an online
    // check is what clears a clock that once ran ahead.
    fn store(&self, file: &str, licence_key: Option<String>) -> Result<State, Error> {
        let licence = verify_licence_file(
            file,
            &self.config.public_keys,
            &self.fingerprint()?,
            &self.config.application_id,
        )?;
        self.storage.write_licence(file)?;
        self.storage.write_state(&StoredState {
            licence_key,
            last_seen_secs: unix_secs(licence.issued_at),
        })?;
        self.check()
    }

    fn stored_key(&self) -> Result<String, Error> {
        self.storage
            .read_state()?
            .licence_key
            .ok_or(Error::NotActivated)
    }
}

fn state_at(licence: Licence, now: SystemTime) -> Result<State, Error> {
    if now < licence.lease_until {
        if licence.policy != TRIAL_POLICY {
            return Ok(State::Licensed(licence));
        }
        let remaining = licence.lease_until.duration_since(now).unwrap_or_default();
        let days_left = remaining.as_secs().div_ceil(SECONDS_PER_DAY);
        return Ok(State::Trial {
            licence,
            days_left: u32::try_from(days_left).unwrap_or(u32::MAX),
        });
    }
    if now < licence.grace_until {
        let until = licence.grace_until;
        return Ok(State::Grace { licence, until });
    }
    Err(Error::LeaseExpired)
}

// The server counts UTF-16 units, as JavaScript's `length` does, so an emoji is two.
fn sendable_label(label: &str) -> Option<&str> {
    let label = label.trim();
    let mut units = 0;
    let end = label
        .char_indices()
        .find(|(_, c)| {
            units += c.len_utf16();
            units > MAX_LABEL_UTF16_UNITS
        })
        .map_or(label.len(), |(at, _)| at);
    Some(&label[..end]).filter(|label| !label.is_empty())
}

fn unix_secs(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}
