# rekey-client

The licence client for apps that use Rekey. It binds a licence to the machine,
keeps a signed licence file on disk and verifies it with no network.

```rust
use rekey_client::{Config, Credential, PublicKeySet, Rekey, State};

let rekey = Rekey::new(Config {
    api_url: "https://api.example.com".into(),
    publishable_key: "rp_pub_...".into(),
    application_id: "app_...".into(),
    public_keys: vec![PublicKeySet {
        kid: "...".into(),
        ed25519: "<base64url>".into(),
        ml_dsa_65: "<base64url>".into(),
    }],
    storage_dir: "/path/to/app/data/licence".into(),
});

match rekey.check()? {
    State::Licensed(licence) => { licence.has("pro_export"); }
    State::Trial { days_left, .. } => {}
    State::Grace { until, .. } => {}
    State::Unlicensed => { rekey.activate(Credential::Key(key))?; }
}
rekey.refresh()?;
rekey.release()?;
```

- `check()` reads the cached file and never touches the network.
- `activate()` exchanges a licence key for a file bound to this machine. When
  the server takes the seat but sends no file (the operator blocked this
  machine, or the server could not sign one), it fails with
  `LICENSE_FILE_NOT_ISSUED` and keeps the key, so `refresh()` and `release()`
  still work.
- `refresh()` fetches a new file before the lease ends. A revoked licence loses
  its file and key here. A blocked machine (`device_blocked`) loses its file
  and keeps its key, so a refresh after the operator unblocks it succeeds.
- `release()` gives the machine's seat back and deletes the local files.

Every error has a stable `code()` and a `fix()` that says what to do. The
licence file codes are the server's own (`LICENSE_FILE_BAD_ED25519_SIGNATURE`
and so on), and a bad file fails on the same check, in the same order, on
both: version, key set, Ed25519, ML-DSA-65 under `dual`, fingerprint, lease.

## Naming the computer

```rust
rekey.activate_with_label(Credential::Key(key), "Front desk PC")?;
```

`activate_with_label()` is `activate()` with a name for this computer, which
the seller sees beside the seat in the panel. After a plain `activate()` a new
seat shows as unlabelled. The server accepts 120 characters, counted as
JavaScript does (most emoji are two); a longer label is cut to fit, never in
the middle of a character, and an empty one is not sent. The label leaves the
customer's machine, so tell them if it is a host name or a person's name.

## The app version

```rust
let rekey = Rekey::new(config).with_app_version(env!("CARGO_PKG_VERSION"));
```

`activate()` and `refresh()` then send the version, and always the operating
system (`std::env::consts::OS`), so the seller can see in the panel which
versions are in use. Without `with_app_version()`, the client sends the
`installed_version` you gave `check_for_update()`, once it has been called.

## Free trial without an account

```rust
match rekey.start_trial("pro") {
    Ok(State::Trial { days_left, .. }) => {}
    Ok(_) => {} // A key is already activated here: this is what check() says.
    Err(Error::Server { code, .. }) if code == "LICENSE_TRIAL_ENDED" => {} // Offer to buy.
    Err(err) => return Err(err),
}
```

`start_trial()` starts the trial of the plan with that slug, if the plan offers
one, and stores its file. `check()` then answers `State::Trial` with no network
until it ends, and fails with `LICENSE_FILE_LEASE_EXPIRED` after that. A machine
gets one trial per product, and asking again returns the same end date.
`refresh()` needs a key, so do not call it during a trial. `activate()` with a
bought key replaces the trial.

## Refreshing once a day

```rust
use std::time::SystemTime;
use rekey_client::{Error, State};

if let State::Licensed(licence) = rekey.check()? {
    if licence.refresh_due(SystemTime::now()) {
        match rekey.refresh() {
            Ok(_) => {}
            Err(Error::Network { .. }) => {} // Offline: the stored file still works.
            Err(err) => return Err(err),
        }
    }
}
```

`refresh_due()` is true once a day has passed since the file was issued, and
never before its issue time. It reads the file and the time you pass it, not
the network: when the app is offline `refresh()` fails with
`NETWORK_UNREACHABLE`, the stored file stays, and `refresh_due()` is still true
next time. In `State::Grace` the lease has already ended, so call `refresh()`
without asking.

## Builds after the update window

```rust
use std::time::{Duration, UNIX_EPOCH};

// BUILD_UNIX_SECS is set by your build script.
let built_at = UNIX_EPOCH + Duration::from_secs(env!("BUILD_UNIX_SECS").parse().expect("a build time"));
if !licence.covers_build(built_at) {
    // The licence is good, for a version built before licence.updates_until.
}
```

`covers_build()` is true when the licence has no `updates_until`, or the build
was made on or before it. `check()` does not test this, so an app that sells a
period of updates calls it and tells the customer which version they can run.

## Live test

`tests/live_api.rs` runs the client against a running API; see its header.

## Updates

The same client reads the signed release manifest, decides whether this
install should update, and downloads the installer with its size and SHA-512
checked. `docs/releases.md` in the Rekey repository describes the documents.

```rust
use std::path::Path;
use std::time::Duration;
use rekey_client::{DownloadAccess, DownloadRequest, ReleaseTarget, Update};

let target = ReleaseTarget { channel: "latest".into(), platform: "windows".into() };
let update = rekey.check_for_update(&target, env!("CARGO_PKG_VERSION"), Some(Duration::from_secs(3600)))?;
if let Update::Optional(offer) | Update::Mandatory(offer) = update {
    // The file entry comes from the verified manifest, so the download is checked against it.
    let file = offer.files.iter().find(|f| f.arch == "x64").expect("an x64 build");
    let download = rekey.request_download(
        &DownloadRequest {
            channel: target.channel.clone(),
            platform: target.platform.clone(),
            arch: file.arch.clone(),
            format: Some(file.format.clone()),
            version: Some(offer.version.clone()),
            install_id: None,
        },
        DownloadAccess::Licensed,
    )?;
    rekey.download(&download, file, Path::new("/path/to/updates/MyApp-Setup.exe"))?;
}
```

- `check_for_update()` fetches `latest.yml` with no key and verifies it: the
  signatures of this build's profile, that it is a manifest for this
  application, channel and platform, and, when a maximum age is given, that it
  was signed no longer ago than that. It answers `Update::None`,
  `Update::Optional` or `Update::Mandatory`. An update is never to a version
  at or below the installed one, and it is mandatory when the installed
  version is below the `minimumVersion` of the version this install is
  offered.
- During a staged rollout the manifest names two versions: the one every
  install is offered (none when no version is at 100) and the staged one under
  `rollout`. A partly rolled out version is never the top-level offer. Which
  one this install is offered comes from `rollout_bucket()`, the function the
  server uses, fed with the machine fingerprint. An app with no machine
  fingerprint verifies the document itself with `verify_release_manifest()`
  and calls `ReleaseManifest::update_for()` with an id it stores and keeps.
  After a rollout is lowered, an install already on the staged version is
  offered an older one, which `update_for()` reports as `Update::None`.
- `request_download()` asks for a link. `DownloadAccess::Licensed` sends the
  stored licence key and this machine's fingerprint;
  `DownloadAccess::Public` sends the publishable key alone and works when the
  application's download access is `PUBLIC`. Naming a `version` gets that
  version whatever its rollout; without one the server picks what this
  install is offered.
- `download()` streams the file to disk through SHA-512 without holding it in
  memory, checking it against the `ReleaseFile` from the verified manifest,
  not against the size and hash the download answer carries: a link whose
  answer names another file is refused before anything is fetched. It is
  written to `<destination>.part`, created new each time, and renamed only
  when its size and hash match; otherwise the call fails with
  `RELEASE_DOWNLOAD_MISMATCH` and nothing is left behind. A `.part` file
  already there fails the call with `RELEASE_DOWNLOAD_PART_EXISTS` and is
  left alone: remove it and try again. Each read of the body times out after
  15 seconds without data. `verify_download()` checks a file fetched some
  other way.
- `verify_release_changelog()` and `Rekey::release_changelog()` read
  `changelog.yml` the same way.

Version order is the server's: semantic version precedence with build
metadata ignored (`compare_versions()`). The tests run the vectors in
`test-vectors/release-manifest` and `test-vectors/release-rollout`, copies of
the ones the server and the Node SDK are tested with.

No dependency was added for any of this: SHA-256 and SHA-512 come from
`aws-lc-rs`, and HTTP from `ureq`.

## Signature profiles

Each licence file carries an Ed25519 and an ML-DSA-65 signature over the same
RFC 8785 bytes. Which ones this client checks is chosen when it is built,
never read from the file.

| Profile | Cargo feature | Accepts a file when |
|---|---|---|
| `ed25519` | default | the Ed25519 signature verifies |
| `dual` | `dual` | both signatures verify |

`Licence::verified_with` and `SIGNATURE_PROFILE` say which profile ran. The
default is `ed25519` because no independently audited ML-DSA-65 implementation
for Rust was found. `dual` uses the ML-DSA-65 verifier in `aws-lc-rs`.

## Lease, grace and clock

A file is valid until `leaseUntil`, then the app is in grace until
`graceUntil`, then `check()` fails with `LICENSE_FILE_LEASE_EXPIRED`. The client
stores the latest time it has seen; a clock more than 24 hours behind it, or
behind the file's issue time, fails with `LICENSE_FILE_CLOCK_ROLLED_BACK` until the
clock is fixed and `refresh()` succeeds.

## Fingerprint

`sha256:` followed by the hex SHA-256 of `<machine id>:<application id>`. The
machine id is `MachineGuid` on Windows, `IOPlatformUUID` on macOS and
`/etc/machine-id` on Linux. Other platforms return `MACHINE_ID_UNAVAILABLE`.

## Storage

`storage_dir` holds `licence.json` (the signed file, not secret) and
`state.json` (the licence key and the last time seen). Nothing is encrypted.
On Unix both are created readable by their owner only; on Windows they take
the directory's ACL, so put `storage_dir` under the user's own app data.

The last time seen lives in `state.json`, which the user can edit. The
rollback check stops a clock set back by accident; someone who rewrites that
file can still hold the clock at the file's issue time. The lease bounds how
long a revoked licence keeps working only while the clock is honest.

## Public keys

`GET /.well-known/license-file-keys.json` on the Rekey API lists the key
sets. Each entry deserializes into a `PublicKeySet`; embed them in the app
rather than fetching them at run time.

## Building and shipping

`aws-lc-rs` compiles AWS-LC from C source, so every build host needs a C
compiler for the target: Xcode command line tools on macOS, the MSVC build
tools on Windows, and a C cross compiler for cross builds. See the
`aws-lc-rs` platform requirements. Its licences (ISC, Apache-2.0, BSD-3-Clause,
MIT) allow closed-source apps but ask for their notices to ship with the app,
as do `webpki-roots` (CDLA-Permissive-2.0) and `subtle` (BSD-3-Clause).

## iOS

Apple's App Review guideline 3.1.1 does not allow a licence key or licence
file to unlock features in a consumer App Store app. On iOS a licence file is
for apps sold directly to organisations, and for access to things bought
elsewhere that the app also sells by in-app purchase.

## Licence

MIT.
