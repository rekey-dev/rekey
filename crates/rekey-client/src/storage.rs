use std::fs;
use std::io::{ErrorKind, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

use crate::error::Error;

const LICENCE_FILE: &str = "licence.json";
const STATE_FILE: &str = "state.json";

static WRITE_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredState {
    pub licence_key: Option<String>,
    pub last_seen_secs: u64,
}

pub(crate) struct Storage {
    dir: PathBuf,
}

impl Storage {
    pub(crate) fn new(dir: &str) -> Self {
        Storage { dir: dir.into() }
    }

    pub(crate) fn read_licence(&self) -> Result<Option<String>, Error> {
        self.read(LICENCE_FILE)
    }

    pub(crate) fn write_licence(&self, text: &str) -> Result<(), Error> {
        self.write(LICENCE_FILE, text)
    }

    pub(crate) fn read_state(&self) -> Result<StoredState, Error> {
        match self.read(STATE_FILE)? {
            Some(text) => serde_json::from_str(&text).map_err(storage_error),
            None => Ok(StoredState::default()),
        }
    }

    pub(crate) fn write_state(&self, state: &StoredState) -> Result<(), Error> {
        let text = serde_json::to_string(state).map_err(storage_error)?;
        self.write(STATE_FILE, &text)
    }

    pub(crate) fn clear(&self) -> Result<(), Error> {
        self.remove(LICENCE_FILE)?;
        self.remove(STATE_FILE)
    }

    pub(crate) fn clear_licence(&self) -> Result<(), Error> {
        self.remove(LICENCE_FILE)
    }

    fn remove(&self, name: &str) -> Result<(), Error> {
        match fs::remove_file(self.dir.join(name)) {
            Err(err) if err.kind() != ErrorKind::NotFound => Err(storage_error(err)),
            _ => Ok(()),
        }
    }

    fn read(&self, name: &str) -> Result<Option<String>, Error> {
        match fs::read_to_string(self.dir.join(name)) {
            Ok(text) => Ok(Some(text)),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
            Err(err) => Err(storage_error(err)),
        }
    }

    // Write then rename, so a crash or a concurrent writer never leaves half a file.
    fn write(&self, name: &str, text: &str) -> Result<(), Error> {
        fs::create_dir_all(&self.dir).map_err(storage_error)?;
        let unique = WRITE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let temporary = self
            .dir
            .join(format!("{name}.{}.{unique}.tmp", std::process::id()));
        owner_only_file(&temporary)
            .and_then(|mut file| file.write_all(text.as_bytes()))
            .map_err(storage_error)?;
        fs::rename(&temporary, self.dir.join(name)).map_err(storage_error)
    }
}

// shortcut: state.json holds the licence key in plain text, readable by this
// user only on Unix and by the directory's ACL on Windows; move it to the OS
// keychain when a binding needs it kept from other processes of the same user.
#[cfg(unix)]
fn owner_only_file(path: &std::path::Path) -> std::io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)
}

#[cfg(not(unix))]
fn owner_only_file(path: &std::path::Path) -> std::io::Result<fs::File> {
    fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(path)
}

fn storage_error(err: impl std::fmt::Display) -> Error {
    Error::Storage {
        detail: err.to_string(),
    }
}
