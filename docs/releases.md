# Releases

Rekey keeps a registry of your software's builds and tells installed copies
when a newer one exists. Each release records where its file lives, its size
and its SHA-512. The file can be one you host yourself, or one you upload
through Rekey into your own bucket or into storage the deployment provides
(see [Uploading an installer](#uploading-an-installer)).

There are four ways an app reads the registry:

| Surface | Who can read it | What it gives |
|---|---|---|
| Public manifest and changelog | Anyone, no key | Version numbers, dates, release notes, file names, sizes and checksums. No download link. |
| Download request | The callers you choose, see [Who gets updates](#who-gets-updates) | A short-lived link to one file. |
| electron-updater feed | The callers you choose | The update document electron-updater expects, with download links. |
| Tauri updater endpoint | The callers you choose | The answer Tauri's updater plugin expects, with signed download links. |

## What is public and what is private

Public, once a release is published with no entitlement key: its version, its
release date, its notes, its `minimumVersion`, and each file's name,
architecture, format, size and SHA-512. Anyone who knows the Application id
can read them.

Private: the installers and where they are stored. The manifest never carries
an artefact URL. A release with an entitlement key is not in the manifest or
the changelog at all, so a build you sell on one plan is not announced to
everyone. Drafts and withdrawn releases are in neither.

If your version numbers or release notes must stay secret, keep those releases
behind an entitlement key and use the electron-updater feed or a licensed
download request.

## Who gets updates

The update feed, the Tauri endpoint and the download request serve the
callers you allow for each Application. Set this in the panel under the
Application's **Downloads and updates** page, card **Who gets updates**, or
through the API. You can turn on more than one option.

| Option | The app sends | Offered | Setting |
|---|---|---|---|
| Licence key holders | `X-Rekey-License-Key` and `X-Rekey-Machine-Fingerprint` | Ungated releases, and releases whose entitlement key the licence carries | Always on |
| Signed-in customers | `X-Rekey-User-Token` | Ungated releases, and releases whose entitlement key the customer's plan grants | `releaseAccountAccess: true` |
| Anyone with your app | The Application key alone | Ungated releases only | `releaseDownloadAccess: "PUBLIC"` |

Every request also sends `Authorization: Bearer <publishable key>`. A request
that matches no option you allow is refused with
`403 RELEASE_DOWNLOAD_LICENSE_REQUIRED`, and a user token sent while account
access is off with `403 RELEASE_ACCOUNT_ACCESS_OFF`.

```bash
curl -X PATCH "$REKEY_URL/api/v1/tenant/applications/$APP_ID/release-settings" \
  -H "Authorization: Bearer $OPERATOR_TOKEN" -H 'Content-Type: application/json' \
  -d '{ "releaseAccountAccess": true, "releaseDownloadAccess": "PUBLIC" }'
```

Either field may be sent alone. `GET` on the same path returns both.

### Licence key holders

Use this when customers buy a key and enter it in your app. The machine
activates the licence with `POST /api/v1/licenses/verify` first; checking for
updates never takes a seat. Staged rollouts place the machine by its
fingerprint. A release with an entitlement key is offered to a licence that
carries the same key.

Licences come from plans of kind `LICENSE`: a purchase issues one licence per
licence entitlement on the plan, or, when the plan has none, one from the
plan's own `licenseKind`. A licence plan whose only entitlements are features
still issues its licence. To issue the licences that purchases made before a
plan issued them are missing, use **Issue missing licences** on the plans page,
or:

```bash
curl -X POST "$REKEY_URL/api/v1/tenant/applications/$APP_ID/plans/$PLAN/issue-missing-licenses" \
  -H "Authorization: Bearer $OPERATOR_TOKEN"
# -> { "success": true, "data": { "issued": 1 } }
```

It grants nothing else and is safe to repeat.

### Signed-in customers

Use this when customers sign in to your app with an account: subscriptions,
free plans, or several devices on one account. The app sends the end-user's
access token from sign-in in `X-Rekey-User-Token`, and no licence key. A
release with an entitlement key is offered when the customer's plan grants an
entitlement of the same key with a truthy value: a feature flag `pro` set to
`true` opens releases whose entitlement key is `pro`.

Send `X-Rekey-Install-Id` as well: a random id the app generates once per
install and keeps (8 to 128 letters, digits, `.`, `_` or `-`). Staged rollouts
place the install by it. Without one the account id is used, so every device
on the account falls on the same side of a rollout.

`GET /api/v1/users/me/releases` lists what the customer may download, for an
account page. Turning account access off invalidates the download links
already handed out to accounts.

### Anyone with your app

Use this for a free edition, or so that a security fix reaches every install.
The publishable key is inside every copy of your app, so this makes every
release without an entitlement key public. Releases with an entitlement key
are never offered this way. Send `X-Rekey-Install-Id` so staged rollouts place
the install; without one it gets the newest version that is fully rolled out.

### The download step

Updaters send the check's headers again when they download, and on to your
storage when they follow the redirect. The download links already carry a
token, so the download sends the Application key alone. A download that
carries `X-Rekey-License-Key` or `X-Rekey-User-Token` is refused with
`400 RELEASE_DOWNLOAD_LICENSE_HEADER`. The Tauri and electron-updater sections
below show how.

## Registering a release

Operators register releases in the panel (your product, Releases) or through
the tenant API. One release is one file:

```bash
curl -X POST "$REKEY_URL/api/v1/tenant/applications/$APP_ID/releases" \
  -H "Authorization: Bearer $OPERATOR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "version": "1.4.0",
    "platform": "windows",
    "arch": "x64",
    "artifactUrl": "https://downloads.example.com/MyApp-Setup-1.4.0.exe",
    "sha512": "<base64 SHA-512 of the file>",
    "size": 81234567,
    "notes": "Faster start.",
    "minimumVersion": "1.2.0"
  }'
```

| Field | Meaning |
|---|---|
| `version` | Semantic version. A pre-release such as `1.5.0-beta.1` needs a channel other than `latest`. Build metadata (`1.4.0+build.7`) is refused with `RELEASE_VERSION_BUILD_METADATA`: two versions that differ only in it order as equal, so neither would be the newest. |
| `channel` | Lowercase letters and digits. Default `latest`. |
| `platform` | `windows`, `mac`, `linux` or `android`. |
| `arch` | `x64`, `arm64`, `ia32`, `armv7l` or `universal`. |
| `format` | The installer kind: `exe`, `msi`, `dmg`, `zip`, `pkg`, `appimage`, `deb`, `rpm`, `apk`, `aab`, `tar.gz` or `other`. Left out, it is read from the file extension of `artifactUrl`. |
| `artifactUrl` | https URL of the file in your storage. A `+` in the path is written `%2B`. |
| `sha512`, `size` | Base64 SHA-512 and byte size of the file. |
| `status` | `DRAFT` (default) or `PUBLISHED`. A draft is offered to nobody until you publish its version. |
| `signature` | Optional. Your own detached signature of the file, such as the text of the `.sig` minisign writes for Tauri. Printable text, at most 4096 characters. See [File signatures](#file-signatures). |
| `minimumVersion` | Optional. See [Mandatory updates](#mandatory-updates). |
| `releaseDate`, `notes` | Shown to customers. The date defaults to now. |
| `entitlementKey` | Optional. Only licences issued for the plan LICENSE entitlement with this key receive the build. |

Channel, platform, architecture, version and format together identify a
release. Registering the same five again answers `RELEASE_EXISTS`. They do not
change afterwards: register a new release instead. That holds for the file
too: a `PATCH` whose new `artifactUrl` ends in the extension of another format
is refused with `RELEASE_ARTIFACT_FORMAT_CHANGED`. A new address whose
extension is the same, or is none of the known formats, is accepted and the
release keeps its format.

One version can have several files for the same platform and architecture, one
per format. A Windows build offered as both an installer and an MSI is two
releases with the same version, `exe` and `msi`.

## Versions

A version is every file that shares a version and a channel: the Windows
installer, the macOS disk image and the Linux AppImage of 1.4.0 on `latest`
are one version with three files. The panel works in versions, and so does
this API:

| Route | What it does |
|---|---|
| `GET /api/v1/tenant/applications/:id/release-versions` | Versions, highest version number first, each with its files, platforms, total size and status. `?channel=` narrows it to one channel. |
| `GET .../release-versions/:version?channel=latest` | One version. |
| `PATCH .../release-versions/:version?channel=latest` | Change every file of the version in one transaction: `status`, `rolloutPercentage`, `notes`, `releaseDate`, `minimumVersion`, `entitlementKey`. |
| `DELETE .../release-versions/:version?channel=latest` | Delete every file of the version. Signed-in operators only. |

A version's `status` is that of its files, or `MIXED` when they differ.

### Draft by default, published together

Every file starts as a `DRAFT`. Nothing reaches a customer until you publish
its version:

```bash
curl -X PATCH "$REKEY_URL/api/v1/tenant/applications/$APP_ID/release-versions/1.4.0?channel=latest" \
  -H "Authorization: Bearer $OPERATOR_TOKEN" -H "Content-Type: application/json" \
  -d '{ "status": "PUBLISHED", "rolloutPercentage": 10 }'
```

Publishing moves every draft file of the version in one transaction, so no
platform goes live before another. It is refused with
`RELEASE_UPLOAD_NOT_VERIFIED` or `RELEASE_UPLOAD_FAILED_CHECK` while any of
those files is unchecked or failed its check, and `details.releaseId` names
the file. With a [signing key](#signing-key) set, it is also refused while any
of them has no signature that verifies. A withdrawn file stays withdrawn whatever status the version moves
to: send `"includeWithdrawn": true` to move it too.

### A published file does not change

Once a file has been published, its `artifactUrl`, `sha512`, `size` and
`signature` are fixed, even after it is withdrawn: a `PATCH` that changes any
of them is refused with `RELEASE_FILE_PUBLISHED`. An install that checked a
file against a manifest never finds other bytes behind the same entry. To
ship a fix, publish a new version.

### Who may publish

A signed-in operator with billing-write access to the Application may do
everything here. A personal access token with `applications:write` may add
files and edit drafts, but changing who is offered a build needs the
`releases:publish` scope as well: any move between draft, published and
withdrawn (withdrawing offers the version before it again, which some
updaters install as a downgrade), changing `rolloutPercentage` (including
naming one on a new file, which moves the whole version), and changing
`minimumVersion` or `entitlementKey` while a file of the version is
published. Whether a file is published is decided under the same lock a
publish takes, so a change cannot slip in while its version goes live. Without it the request is refused with
`OPERATOR_SCOPE_INSUFFICIENT` and `details.needed` set to `releases:publish`.
Give the CI job that builds a token without it, and publish from the panel,
or give the scope only to the job that ships. The operator MCP tools follow
the same rule for a personal access token.

### The audit log

Each change is recorded in the workspace audit log, with the operator, and
whether it came through a token:

| Event | When |
|---|---|
| `release.created` | A file is added. |
| `release.published` | A file or version is published, by an operator or when an upload registered as `PUBLISHED` passes its check. |
| `release.withdrawn`, `release.unpublished` | A file or version is withdrawn, or moved back to draft. |
| `release.rollout_changed` | Its rollout changes, with the old and new share. |
| `release.offer_changed` | Its `minimumVersion` or `entitlementKey` changes, with the old and new value. |
| `release.deleted` | A file is deleted. |

## File signatures

Rekey signs the manifest, so an app knows the list of files came from you.
Many updaters also check a signature of each file made with a key only you
hold: Tauri's updater checks the minisign `.sig` that `tauri build` writes
next to each bundle. Store it with the file in `signature`, from the panel
(Add signature on a file, or drop the `.sig` with its file), the CLI (pass
the `.sig` with its file, as in `rekey releases upload dist/*`), or the API.

Rekey serves the text in the signed manifest entry of the file and in the
download answer. Because a published file does not change, a wrong signature
would be locked in, so Rekey can check it before it publishes.

### Signing key

Set your minisign public key on the Releases Setup page (Signing key). It is
the key Tauri's updater checks with: paste the `RW...` line of the `.pub` file,
the whole file, or the `plugins.updater.pubkey` value from `tauri.conf.json`.
The key is set and removed only from a signed-in session, so a CI token that
leaks cannot replace it with its own.

While a key is set, a version, or one file, is published only when every file
being published has a `signature` that verifies against it: the signature is
by that key, its trusted comment is signed by it, and it matches the file's
bytes. Publishing anything else is refused, and `details.files` names each
file and why:

| Code | When |
|---|---|
| `RELEASE_SIGNATURE_INVALID` | A signature is by another key, or does not match the file. |
| `RELEASE_SIGNATURE_MISSING` | A file has no signature. |
| `RELEASE_SIGNATURE_UNVERIFIABLE` | An uploaded file's check has not passed yet. |

A file linked by address is never read by Rekey, so its signature is checked
against the key only, and it publishes once that passes. Tauri's updater still
checks the file itself before it installs it.

A file registered to publish when its check passes stays a draft when its
signature does not verify. The panel shows each file as Verified, Invalid,
Unsigned or Not checked, and the version answer carries the same as
`signatureCheck` on each file. Files published before the key was set are not
touched.

Rekey reads an uploaded file once, during its check, and keeps its
BLAKE2b-512 there. That is what a prehashed minisign signature (`ED`, the
default of minisign and of `tauri signer`) signs, so it can be attached or
replaced any time before publishing. A legacy signature (`Ed`) signs the file
itself, so it is checked only during that read: attach it when you register
the upload, with the key already set, and keep the file at 64 MiB or less. A
file registered by address is never read, so it cannot be published while a
key is set: upload it through Rekey, or remove the key.

The [Tauri updater endpoint](#the-tauri-updater-endpoint) offers only files
that carry a signature.

## States

| Status | Offered and downloadable |
|---|---|
| `DRAFT` | No. Registered, waiting to be published. |
| `PUBLISHED` | Yes. |
| `WITHDRAWN` | No. Its record stays. |

`PATCH .../release-versions/:version` with `{ "status": "WITHDRAWN" }` moves
every file of a version, and `PATCH .../releases/:releaseId` moves one file.
Either goes in any direction, but a version-wide move leaves its withdrawn
files where they are unless the body has `"includeWithdrawn": true`.
Only a published release appears in the manifest, the changelog, the feed and
a customer's account downloads, and only a published release gets a new
download link. `publishedAt` is the last time the release became `PUBLISHED`.

What a withdrawal stops, and what it cannot:

- Every offer of the release, and every new download link, stops at once. A
  feed or account download link that has not been followed yet is refused
  when it is followed.
- A presigned link that was already issued keeps working until it expires,
  five minutes at most.
- A link to a file outside the configured release storage is the stored URL
  itself. Rekey cannot revoke it: whoever has it can fetch the file for as
  long as the file is there. Remove or move the file to stop that.
- A manifest or changelog fetched before the withdrawal can sit in an HTTP
  cache for up to five minutes, and a copy someone kept stays validly signed.
  See `issuedAt` under [Verifying the signature](#verifying-the-signature).

## Mandatory updates

`minimumVersion` on a release is the oldest installed version that may skip
updating. The manifest reports the highest `minimumVersion` set on any
published release with no entitlement key on that channel and platform, at or
below the version it offers, not only on that version, so a floor set on
1.5.0 still holds after 1.6.0 ships without one. An app compares it with its own version: when the installed
version is lower, the update is mandatory, and the app decides how to enforce
that. To lower or lift a floor, change or clear `minimumVersion` on the
release that sets it, or withdraw that release. It cannot be above the
release's own version.

## The public manifest and changelog

```text
GET /api/v1/releases/manifest/{applicationId}/{channel}/{platform}/latest.yml
GET /api/v1/releases/manifest/{applicationId}/{channel}/{platform}/changelog.yml
```

No key and no licence. Both answer `cache-control: public, max-age=300`, and
both are JSON, which is valid YAML, so either parser reads them. A change to a
release shows on the next read that reaches the API; an HTTP cache in between
may serve the previous document for up to five minutes. Reads are limited to
60 a minute per client address. Like every per-address limit in Rekey, it is
not applied to a request whose client address cannot be established: one that
arrives through a proxy the API cannot identify (no `API_PROXY_SECRET` set
between the proxy and the API). Counting those would put every visitor behind
that proxy in one bucket. Configure the proxy secret to have the limit apply.

`latest.yml` names, at its top level, the newest published version at 100,
by semantic version order: the version every install is offered. During a
staged rollout a `rollout` member names the newer version part of the
installs are offered, and when no version is at 100 the top level is
`version: null` with no files. See [Staged rollouts](#staged-rollouts):

```json
{
  "type": "rekey.release-manifest",
  "v": 1,
  "applicationId": "cmb1x2y3z0000abcd1234efgh",
  "channel": "latest",
  "platform": "windows",
  "issuedAt": "2026-12-13T10:00:00.000Z",
  "version": "1.4.0",
  "releaseDate": "2026-12-10T09:00:00.000Z",
  "minimumVersion": "1.2.0",
  "files": [
    {
      "arch": "x64",
      "format": "exe",
      "fileName": "MyApp-Setup-1.4.0.exe",
      "size": 81234567,
      "sha512": "<base64 SHA-512>"
    }
  ],
  "kid": "<key set id>",
  "sig": { "ed25519": "<base64url>", "mlDsa65": "<base64url>" }
}
```

`files` is ordered by architecture, then format. `releaseDate` is the earliest
date among the version's files. `issuedAt` is when the document was signed.
Documents are kept for up to five minutes after signing, so a fresh read can
carry an `issuedAt` that old.

`changelog.yml` lists the newest 100 published versions, newest version first:

```json
{
  "type": "rekey.release-changelog",
  "v": 1,
  "applicationId": "cmb1x2y3z0000abcd1234efgh",
  "channel": "latest",
  "platform": "windows",
  "issuedAt": "2026-12-13T10:00:00.000Z",
  "versions": [
    { "version": "1.4.0", "releaseDate": "2026-12-10T09:00:00.000Z", "notes": "Faster start." },
    { "version": "1.3.0", "releaseDate": "2026-11-02T09:00:00.000Z", "notes": null }
  ],
  "kid": "<key set id>",
  "sig": { "ed25519": "<base64url>", "mlDsa65": "<base64url>" }
}
```

Every address with nothing to serve answers the same
`404 RELEASE_MANIFEST_NOT_FOUND`: an unknown Application, a disabled one, one
with billing off, an unknown channel, platform or file name, and a channel and
platform with no published release open to every licence.

## Staged rollouts

A version can be offered to a share of installs before everyone gets it.
`rolloutPercentage` on a release is that share, a whole number from 1 to 100,
and 100 is everyone. A release registered without one takes the percentage its
version already has on that channel and platform, or 100 when it is the
version's first file. Set it when registering the release or with
`PATCH /api/v1/tenant/applications/:id/releases/:releaseId` and
`{ "rolloutPercentage": 25 }`, on a draft or a published release, and raise or
lower it whenever you like. It changes nothing else: `status` and
`publishedAt` stay as they were.

The percentage belongs to the version, not to one file. Setting it on one
release sets it on every release with the same version, channel and platform,
whatever their status, and a file added to that version later takes the
version's percentage unless it names another, which then applies to all of
them.

Per channel and platform there are at most two versions on offer:

- the newest published version at 100, which everyone is offered, and
- the newest published version of all, when its percentage is below 100. An
  install inside its rollout is offered this one instead.

A partial version that is not the newest is offered to nobody until it
reaches 100.

### Which installs are inside

The manifest is one public, static document, so the server cannot pick per
install. The install decides, with a function every client and the server
share:

```text
input  = applicationId + "\n" + channel + "\n" + platform + "\n" + version + "\n" + installId
bucket = (first 4 bytes of SHA-256(UTF-8 input), as a big-endian unsigned integer) mod 100
inside = bucket < rolloutPercentage
```

`installId` is any string that stays the same for one install: the machine
fingerprint for an app that uses licences, otherwise an id the app makes up
once and keeps. `version` is the staged version, so an install lands in a
different bucket for each version and the same installs are not first every
time. For one version the bucket never changes, so raising the percentage
only adds installs and lowering it only removes them.

`packages/shared-types/test-vectors/release-rollout/` holds the vectors:
`buckets.json` (inputs and their bucket), `offers.json` (a manifest, an
install and what it should do) and `version-order.json`. The API, the Node
SDK and the Rust client are all tested against them, and
`crates/rekey-client/test-vectors/` carries the same files.

### What the manifest says

The top level is the version every install is offered: the newest published
version at 100, with its files and floor. During a staged rollout the
document also carries a `rollout` member, the staged version in the same
shape plus its `rolloutPercentage`:

```json
{
  "type": "rekey.release-manifest",
  "v": 1,
  "applicationId": "cmb1x2y3z0000abcd1234efgh",
  "channel": "latest",
  "platform": "windows",
  "issuedAt": "2026-12-13T10:00:00.000Z",
  "version": "1.4.0",
  "releaseDate": "2026-12-10T09:00:00.000Z",
  "minimumVersion": "1.2.0",
  "files": [{ "arch": "x64", "format": "exe", "fileName": "MyApp-Setup-1.4.0.exe", "size": 81234567, "sha512": "<base64 SHA-512>" }],
  "rollout": {
    "version": "1.5.0",
    "releaseDate": "2026-12-12T09:00:00.000Z",
    "minimumVersion": "1.4.0",
    "rolloutPercentage": 25,
    "files": [{ "arch": "x64", "format": "exe", "fileName": "MyApp-Setup-1.5.0.exe", "size": 81300000, "sha512": "<base64 SHA-512>" }]
  },
  "kid": "<key set id>",
  "sig": { "ed25519": "<base64url>", "mlDsa65": "<base64url>" }
}
```

A partly rolled out version is never at the top level, so a reader that
knows nothing of `rollout` only ever sees what every install is offered. When
no published version is at 100 (a first release that starts staged, or the
version at 100 withdrawn, lowered or given an entitlement key) the top level
offers nothing:

```json
{ "version": null, "releaseDate": null, "minimumVersion": null, "files": [], "rollout": { "version": "1.5.0", "rolloutPercentage": 25 } }
```

(shortened). A reader must treat `version: null` as no update, never as an
error to fall back from.

How an install reads it:

1. If `rollout` is present and the install is inside it, the offer is
   `rollout`.
2. Otherwise the offer is the top level, unless its `version` is null.
3. Otherwise there is no offer and the install stays as it is.

Then update only when the offer's version is above the installed one, by
semantic version order. Lowering a rollout offers installs that already took
the staged version an older one, and that is not an update.

`test-vectors/release-manifest/` carries `rollout.json` (a staged version
beside one at 100) and `staged-only.json` (nothing at 100).

### Mandatory updates during a rollout

Each offer carries its own `minimumVersion`: the highest floor set by a
published release, with no entitlement key, at or below that offer's version.
A floor set on the staged version is therefore in `rollout.minimumVersion`
only. An install outside the rollout reads the top level and is not forced
towards a version it is not offered; an install inside it is. When the staged
version reaches 100 its floor becomes the top-level one.

A floor on a version that is overtaken while still partial follows the newer
rollout. Say 1.4.0 is at 100, 1.5.0 is at 50 with `minimumVersion: "1.3.0"`,
and you then publish 1.6.0 at 10. 1.5.0 is now offered to nobody, the top
level is 1.4.0 with its own floor, and the 1.3.0 floor appears only in
`rollout.minimumVersion`. Before, it bound the half of installs inside the
1.5.0 rollout; now it binds only the 10% inside the 1.6.0 one, so an install
below 1.3.0 that was inside the first and is outside the second is no longer
forced to update. If that floor must hold, raise 1.5.0 to 100 before staging
1.6.0, or set the floor on a version at 100.

### What the server enforces, and what is the client's job

| Surface | Which version it serves |
|---|---|
| Public manifest | Both, as above. The install decides. |
| electron-updater feed | Decided by the server with the same function and the machine fingerprint from the licence headers. A machine outside the rollout with no version at 100 gets `404 RELEASE_NOT_FOUND`. |
| Tauri updater endpoint | As the electron-updater feed. A machine outside the rollout with no version at 100 gets `204 No Content`. |
| `POST /api/v1/releases/downloads` with no `version` | With licence headers, decided with the machine fingerprint. Without them, with `installId` from the body when sent, else the newest version at 100. `404 RELEASE_NOT_FOUND` when that leaves no version. |
| `POST /api/v1/releases/downloads` with a `version` | That version, whatever its percentage, as long as it is published and the caller may have it. |
| A customer's account downloads | The newest version at 100 only, and nothing for a platform with none. |

The feed and the download request decide the version over every
architecture first, as the manifest does, and only then pick the file. An
architecture the offered version has no file for gets `404 RELEASE_NOT_FOUND`,
never an older or a staged build the manifest does not offer it.

A rollout is a way to limit how far a mistake travels. It is not access
control: anyone who can request downloads can name the staged version, and
the manifest lists its files. Use an entitlement key to keep a build from
people.

### Halting a bad rollout

- **Lower the percentage.** Installs now outside it are offered the version
  at 100 again. The lowest value is 1.
- **Withdraw the release** to offer it to nobody. A version with several
  files stays on offer through the others until each is withdrawn.

Some installs outside a lowered rollout already have the staged version, and
are now offered a lower one. Whether they go back depends on the app:

- An app reading the manifest goes back only if it installs a version that
  is not above its own. Compare with "greater than", as `offeredRelease`
  callers do with `compareVersions` and the Rust client's `update_for` does,
  never with "not equal".
- electron-updater refuses a lower version unless `allowDowngrade` is true.
  It is false by default, but setting `autoUpdater.channel` sets it to true,
  and its own documentation says to set `allowDowngrade = false` after the
  channel to refuse downgrades. An app that sets a channel and wants a
  lowered rollout to leave installs alone must do that:

```js
autoUpdater.channel = 'beta';
autoUpdater.allowDowngrade = false;
```

To repair installs that took a bad build, publish a higher version that
fixes the problem. A manifest already fetched can be served from an HTTP
cache for up to five minutes.

From the CLI and the panel:

```bash
rekey releases upload dist/MyApp-Setup-1.5.0.exe \
  --app "$APP_ID" --release-version 1.5.0 --publish --rollout-percentage 5
rekey releases rollout "$RELEASE_ID" --app "$APP_ID" --percentage 25
rekey releases rollout "$RELEASE_ID" --app "$APP_ID" --percentage 100
```

In the panel, Your product, Releases, Rollout on a release's row sets the
share, with one-click steps and Release to everyone. The Releases overview
marks a product whose newest version is staged.

With the Node SDK, after the document is verified:

```ts
import { compareVersions, offeredRelease, verifyReleaseDocument, type ReleaseSigningKeySet } from '@rekey.dev/node';

declare const publicKeys: ReleaseSigningKeySet[];
declare const applicationId: string;
declare const installId: string;
declare const installedVersion: string;

const staged = await rekey.releases.manifest(applicationId, { platform: 'windows' });
const verified =
  staged !== null &&
  verifyReleaseDocument(staged, {
    publicKeys,
    profile: 'dual',
    expected: { type: 'rekey.release-manifest', applicationId, channel: 'latest', platform: 'windows' },
    maxAgeSeconds: 3600,
  });
const offer = verified ? offeredRelease(staged, installId) : null;
if (offer !== null && compareVersions(offer.version, installedVersion) > 0) show(`Version ${offer.version} is available.`);
```

`rolloutBucket(target, version, installId)` and `compareVersions(a, b)` are
exported too, for an app that reads the document itself.

## Verifying the signature

Both documents are signed the way an offline licence file is, with the same
key sets. An app that already embeds those public keys can check a manifest
with no further request.

- **Keys.** `GET /.well-known/license-file-keys.json` lists the deployment's
  key sets, newest first. A key set is one Ed25519 key and one ML-DSA-65 key
  sharing a `kid`, each a raw public key in base64url. Compile them into your
  app and pick the set whose `kid` equals the document's.
- **Signed bytes.** Remove the `sig` member. Encode what remains with the JSON
  Canonicalization Scheme (RFC 8785): object keys sorted, no whitespace,
  numbers and strings as ECMAScript writes them. `kid` is inside the signed
  bytes. The UTF-8 bytes of that encoding are what both signatures cover.
- **Signatures.** `sig.ed25519` is an Ed25519 signature and `sig.mlDsa65` an
  ML-DSA-65 signature over those bytes, base64url. Both are always present.
  Check both when your platform has an ML-DSA-65 implementation you trust, and
  Ed25519 alone otherwise. Decide that when you build the app, never from the
  document.
- **What the document is about.** The keys belong to the deployment, not to
  your Application, so a document signed for another Application, channel or
  platform carries valid signatures too. After the signatures hold, check that
  `type`, `applicationId`, `channel` and `platform` are the ones you asked
  for.

The signatures say the document came from this deployment and was not
changed. They do not say it is the current one: someone who controls the
network can replay a signed manifest they captured earlier, including one
that offers a build you have since withdrawn. Two defences, both the app's to
apply:

- Never install a version lower than the one already installed.
- Refuse a document whose `issuedAt` is older than a bound you choose.
  `issuedAt` is inside the signed bytes, so it cannot be moved forward. The
  bound has to allow for the five minutes a document may be kept and for a
  wrong device clock, so an hour or a day is realistic, and a replay inside
  that window still passes. An app that sets no bound gets no protection from
  `issuedAt`.

`packages/shared-types/test-vectors/release-manifest/` holds signed documents,
their public keys and the exact signed bytes of one, for testing a verifier
in any language.

With the Node SDK:

```ts
import { compareVersions, offeredRelease, verifyReleaseDocument, type ReleaseSigningKeySet } from '@rekey.dev/node';

declare const publicKeys: ReleaseSigningKeySet[];
declare const applicationId: string;
declare const installId: string;
declare const installedVersion: string;

const manifest = await rekey.releases.manifest(applicationId, { platform: 'windows' });
const trusted =
  manifest !== null &&
  verifyReleaseDocument(manifest, {
    publicKeys,
    profile: 'dual',
    expected: { type: 'rekey.release-manifest', applicationId, channel: 'latest', platform: 'windows' },
    maxAgeSeconds: 3600,
  });
const offer = trusted ? offeredRelease(manifest, installId) : null;
if (offer !== null && compareVersions(offer.version, installedVersion) > 0) show(`Version ${offer.version} is available.`);
```

`expected.type` is required: a changelog is signed by the same keys, and
without it one would pass where a manifest was asked for. `maxAgeSeconds`
refuses a document signed longer ago than that; leave it out and the age is
not checked. `profile: 'dual'` needs Node 24 or newer for ML-DSA-65.
`'ed25519'` works on Node 22.

## Requesting a download

```text
POST /api/v1/releases/downloads
Authorization: Bearer <publishable or secret key>
```

```json
{ "channel": "latest", "platform": "windows", "arch": "x64", "format": "exe", "version": "1.4.0" }
```

`channel` defaults to `latest`, and `version` to the newest published version
this caller is offered for that channel, platform and architecture: during a
[staged rollout](#staged-rollouts) that depends on the licence headers or on
an optional `installId` in the body, and a `version` you name is served
whatever its percentage. `format` is needed only when the
version has several files for the architecture; without it the answer is
`409 RELEASE_DOWNLOAD_FORMAT_REQUIRED` and `details.formats` lists them.

```json
{
  "success": true,
  "data": {
    "url": "https://my-bucket.s3.eu-west-1.amazonaws.com/MyApp-Setup-1.4.0.exe?X-Amz-...",
    "expiresAt": "2026-12-13T10:05:00.000Z",
    "fileName": "MyApp-Setup-1.4.0.exe",
    "size": 81234567,
    "sha512": "<base64 SHA-512>",
    "version": "1.4.0"
  }
}
```

Fetch `url` with no Rekey header, then compare the file's size and SHA-512
with the `size` and `sha512` of that file in a verified manifest. The `size`
and `sha512` in this answer come from the same host as the link, so they
protect against a damaged download but not against a compromised API host. When the artefact is on the host you configured as release storage,
`url` is a presigned link that works for five minutes and `expiresAt` says
when it ends. Otherwise `url` is the stored artefact URL and `expiresAt` is
`null`.

Who may ask depends on the Application's download access:

| `releaseDownloadAccess` | Without licence headers | With licence headers |
|---|---|---|
| `LICENSE` (default) | `403 RELEASE_DOWNLOAD_LICENSE_REQUIRED` | The licence is checked, then the file is served. |
| `PUBLIC` | Any release with no entitlement key. | The licence is checked, then the file is served. |

The licence headers are the two the feed takes: `X-Rekey-License-Key` and
`X-Rekey-Machine-Fingerprint`, the fingerprint the machine activated with
through `POST /api/v1/licenses/verify`. The checks are the feed's: a revoked,
expired or suspended licence, a machine that has not activated it, and a
blocked device are all refused with `RELEASE_LICENSE_REFUSED`. Asking never
takes a seat. Send both headers or neither.

A release with an entitlement key is served only to a licence that holds that
key, in both modes. A draft or withdrawn release is never served. Requests are
limited to 60 a minute per Application and address.

Set the mode in the panel (Releases, Who can download) or with
`PATCH /api/v1/tenant/applications/:id/release-settings` and
`{ "releaseDownloadAccess": "PUBLIC" }`.

**`PUBLIC` means public.** A publishable key ships inside every copy of your
app and can be read out of it, so a download that needs only that key is open
to anyone. Choose it for free software, or when the installer is useless
without a licence the app checks at start.

From your own server, with the Node SDK:

```ts
declare const licenseKey: string;
declare const machineFingerprint: string;

const download = await rekey.releases.requestDownload(
  { platform: 'windows', arch: 'x64' },
  { licenseKey, machineFingerprint },
);
show(`Download ${download.fileName} before ${download.expiresAt ?? 'any time'}.`);
```

## The electron-updater feed

In an Electron app that checks a licence with `@rekey.dev/node/desktop`, `updateHeaders()` gives the headers this feed and the download need; [electron.md](electron.md) has the wiring.

Point electron-updater's generic provider at `/api/v1/releases/feed`. It asks
for `{channel}.yml` on Windows, `{channel}-mac.yml` on macOS and
`{channel}-linux.yml` or `{channel}-linux-{arch}.yml` on Linux, and gets the
version this machine is offered, every architecture and format of it: the
newest version the licence may install, or during a staged rollout the
newest one at 100 unless the machine is inside the rollout.
electron-updater picks its file by extension. Unlike the manifest, the feed
includes releases behind an entitlement key the licence holds, and its file
URLs lead to a download.

```js
import { autoUpdater } from 'electron-updater';

autoUpdater.setFeedURL({ provider: 'generic', url: `${REKEY_URL}/api/v1/releases/feed` });
autoUpdater.autoDownload = false;

autoUpdater.requestHeaders = {
  authorization: `Bearer ${publishableKey}`,
  'x-rekey-license-key': licenseKey,
  'x-rekey-machine-fingerprint': fingerprint,
};
const result = await autoUpdater.checkForUpdates();

autoUpdater.requestHeaders = { authorization: `Bearer ${publishableKey}` };
if (result?.isUpdateAvailable) await autoUpdater.downloadUpdate();
```

Send the licence headers when checking and take them off before downloading.
electron-updater sends its request headers on when it follows the download
redirect to your storage, so a download that still carries
`X-Rekey-License-Key` is refused with `RELEASE_DOWNLOAD_LICENSE_HEADER`. The
download link carries its own token, valid for 15 minutes, and the licence is
checked again when it is used. Write `authorization` in lowercase: older
electron-updater versions drop only the lowercase name on a redirect.

Give `setFeedURL` the `https` address: over `http` the first request carries
the licence key unencrypted. The feed's file links are relative, so downloads
use the same address.

The machine must have activated the licence first. Reading the feed never
takes a seat. The feed has no file for Android.

## The Tauri updater endpoint

Tauri's updater plugin checks a URL you list in `tauri.conf.json`. Point it
at `/api/v1/releases/tauri/{channel}/{{target}}/{{arch}}/{{current_version}}`,
with your channel in place of `{channel}`:

```json
{
  "bundle": { "createUpdaterArtifacts": true },
  "plugins": {
    "updater": {
      "pubkey": "<the content of your minisign public key>",
      "endpoints": ["https://rekey.example.com/api/v1/releases/tauri/latest/{{target}}/{{arch}}/{{current_version}}"]
    }
  }
}
```

The plugin fills in the rest. `tauri.conf.json` has no place for headers, so
send them from the app when it checks, and send only the Application key when
it downloads. With a licence key:

```js
import { check } from '@tauri-apps/plugin-updater';

const update = await check({
  headers: {
    authorization: `Bearer ${publishableKey}`,
    'x-rekey-license-key': licenseKey,
    'x-rekey-machine-fingerprint': fingerprint,
  },
});
if (update) {
  await update.downloadAndInstall(undefined, { headers: { authorization: `Bearer ${publishableKey}` } });
}
```

For a signed-in customer, with [account access](#signed-in-customers) on,
send the user token and an install id in place of the licence headers:

```js
const update = await check({
  headers: {
    authorization: `Bearer ${publishableKey}`,
    'x-rekey-user-token': accessToken,
    'x-rekey-install-id': installId,
  },
});
```

With [public downloads](#anyone-with-your-app) on, send the Application key
and the install id alone. The download is the same in every case.

The plugin sends the check's headers again on the download, and on to your
storage when it follows the redirect, so a download that still carries
`X-Rekey-License-Key` is refused with `RELEASE_DOWNLOAD_LICENSE_HEADER`. The
`headers` given to `downloadAndInstall` replace the check's. In Rust, set
`update.headers` before `download_and_install`.

The endpoint offers the version the electron-updater feed offers the same
machine: the newest the licence may install, behind an entitlement key it
holds or none, or during a staged rollout the newest one at 100 unless the
machine is inside the rollout. Drafts and withdrawn files are never offered.
It answers `204 No Content`, which Tauri reads as no update, when:

- that version is not above `{{current_version}}`;
- nothing on the channel is offered to this machine;
- the version has no file for this OS and architecture that Tauri can
  install and that carries a `signature`.

Tauri refuses an update it cannot verify, so register each bundle with the
`.sig` `tauri build` wrote next to it (see [File signatures](#file-signatures)).
A file with no signature is left out rather than offered. An older signed
version is not offered in its place either: publish the signature, or a new
version. From CI, pass each bundle with its `.sig` to the CLI, which
pairs them by name:

```bash
rekey releases upload src-tauri/target/release/bundle/nsis/* --app "$APP_ID" --release-version 1.4.0
```

| `{{target}}` | Rekey platform | Files offered, by name | Platform keys |
|---|---|---|---|
| `windows` | `windows` | `.exe` or `.nsis.zip` (NSIS), `.msi` or `.msi.zip` | `windows-{arch}-nsis`, `windows-{arch}-msi`, and `windows-{arch}` for NSIS when there is one |
| `darwin` | `mac` | `.app.tar.gz` | `darwin-{arch}-app`, `darwin-{arch}` |
| `linux` | `linux` | `.AppImage` or `.AppImage.tar.gz`, `.deb`, `.rpm` | `linux-{arch}-appimage`, `-deb`, `-rpm`, and `linux-{arch}` for the AppImage when there is one |

`{{arch}}` maps `x86_64` to `x64`, `aarch64` to `arm64`, `i686` to `ia32` and
`armv7` to `armv7l`. A macOS `universal` build is offered to both Intel and
Apple silicon, and a build for the exact architecture wins over it. A disk
image is not an updater bundle and is never offered. The plugin looks for the
key of the bundle the app was installed from first, then the plain one.

The answer is the platforms form of Tauri's JSON, plus `minimumVersion`, the
floor an install offered this version must meet, as in
[Mandatory updates](#mandatory-updates). Tauri ignores it; read it from
`update.rawJson.minimumVersion`. The download links are absolute, on the
deployment's public `https` address, and carry a token valid for 15 minutes; a licence is
checked again when one is used. With a licence the machine must have
activated it first, and checking never takes a seat. A lowered rollout never moves an
install back: Tauri installs only a version above its own.

## Android

Register an APK with `platform: "android"`. Architectures map to Android ABIs:
`arm64` is arm64-v8a, `armv7l` is armeabi-v7a, `x64` is x86_64, `ia32` is x86,
and `universal` is a build for every ABI.

A customer's account downloads list an Android build beside the desktop ones.

An app can update itself this way only when it was sideloaded, installed from
an APK outside a store. It reads the manifest, requests the download, checks
the SHA-512 and hands the file to the system installer, which asks the user to
confirm and needs the "install unknown apps" permission. An app installed from
Google Play or another store cannot replace itself: the store owns its
updates. For a store build, use the manifest only to tell the user a newer
version exists, or that theirs is below `minimumVersion`, and send them to the
store. An `aab` is a store upload format that no device installs; register one
only to keep a record.

## Private storage

If your installers are in a private S3-compatible bucket, give Rekey a
read-only key for it in the panel (Releases, Where installers are stored) or
with `PUT /api/v1/tenant/applications/:id/release-storage`. Downloads of
artefacts on that host then go to a presigned URL valid for five minutes. The
key is stored encrypted and never returned.

A read-only key is enough for downloads. To upload installers to that bucket
through Rekey (next section), the key must also be allowed to write and
delete objects. The panel does not offer the upload first for such a bucket
until one upload has gone through with the current key
(`storage.uploadProven` on the overview), so a read-only key never leads an
operator into an upload that the bucket will refuse.

Rekey calls the host itself when a file is uploaded there: to look at the
file, read it once and delete it with its release. A host that resolves to a
loopback, private or link-local address is refused with `SSRF_BLOCKED` at
that point, a redirect is never followed, and an error reports the bucket's
HTTP status, never what it answered. A self-hosted deployment whose buckets
sit on its own private network sets `WEBHOOK_ALLOW_PRIVATE_TARGETS=true`,
the same switch its webhooks use.

## Uploading an installer

Instead of hosting the file and typing its address, you can upload it through
Rekey. The bytes go from your browser or your CI straight to the bucket; they
never pass through the Rekey API or the panel.

Where an upload goes:

| The Application has | An upload goes to |
|---|---|
| Its own bucket (above), with a key that may write and delete | That bucket, under `{applicationId}/{uploadId}/{fileName}` |
| No bucket, on a deployment with managed storage | The deployment's bucket |
| No bucket, on a deployment without managed storage | Nowhere: `RELEASE_STORAGE_NOT_CONFIGURED`. Register the release with an `artifactUrl`. |

`GET /api/v1/tenant/applications/:id/release-overview` says which applies
(`storage.uploads` is `OWN`, `MANAGED` or `null`), with the bytes used and
the limits. For your own bucket, `host` must be the bucket's own address
(`my-bucket.s3.eu-west-1.amazonaws.com`, or
`my-bucket.<account>.r2.cloudflarestorage.com`), and the bucket needs a CORS
rule that lets the panel `PUT` to it if you upload from the panel. Saving the
bucket adds that rule with the key you give, keeps the rules already there,
and says in the answer's `uploadCors` whether it worked. When the key may not
change the bucket, the panel shows the rule to paste under **Where installers
are stored**.

**Check uploads** in the same place asks the bucket whether it accepts uploads
from the panel and adds the rule when it is missing, with the stored key, so a
bucket saved earlier is fixed without entering its keys again. The API call is
`POST /api/v1/tenant/applications/:id/release-storage/check-uploads`. It
answers `allowed`, `set`, `refused` (with the bucket's HTTP status),
`unreachable` or `skipped`.

### From the panel

Your product, Releases, New release, then drop the installers on the
version. The page guesses each file's platform, architecture and kind from
its name (change any of them before it uploads), reads the file a slice at a
time to work out its SHA-512, and uploads it with a progress bar. A `.sig`
dropped with its file is attached as its signature. Each file is added as a
draft; Review and publish shows what each platform gets and publishes the
version.

### From CI, with the CLI

```bash
export REKEY_URL=https://rekey.example.com
export REKEY_OPERATOR_TOKEN=...   # a personal access token with read and applications:write

rekey releases upload dist/MyApp-Setup-1.4.0.exe dist/MyApp-1.4.0-mac.zip dist/MyApp-1.4.0.dmg \
  --app "$APP_ID" --release-version 1.4.0 \
  --notes-file CHANGES.md --minimum-version 1.2.0 --json
rekey releases publish 1.4.0 --app "$APP_ID" --rollout-percentage 10   # needs releases:publish
rekey releases list --app "$APP_ID"
rekey releases withdraw "$RELEASE_ID" --app "$APP_ID"
```

`upload` hashes each file, uploads it, adds it to the version as a draft and
waits for Rekey to check the stored file (ten minutes by default,
`--wait-seconds`). The platform and architecture are read from each file
name; `--platform` and `--arch` say them when the name does not. A `.sig`
named after a file becomes that file's signature. It exits non-zero if the
bucket refuses a file, a check fails, or a check is not finished in time.
`--publish` publishes the version once every file has passed, which needs a
token with `releases:publish`; without it the version waits for you in the
panel. The flag is `--release-version` because `--version` prints the CLI's
own version.

A personal access token reaches the routes this needs and no others: listing,
reading, registering and updating releases, starting an upload, and the
overview. Download access, bucket credentials and deleting a release need a
signed-in operator.

Know what a token can do on those routes before you put one in CI. With
`applications:write` alone it can register a draft whose `artifactUrl` points
anywhere, with any SHA-512, and change the address, SHA-512 and size of a
draft that was not uploaded through Rekey. It cannot
publish, withdraw, change a rollout, or change `minimumVersion` or
`entitlementKey` on a published version: that takes `releases:publish` (see
[Who may publish](#who-may-publish)). Neither can read or set the bucket
credentials, switch download access to public, or delete a release. A token
with `releases:publish` can ship an update to your customers: keep it in the
CI secret store, give it to the release job only, and revoke it from the
panel when in doubt.

### With the API

```bash
# 1. Ask for an address. size and sha512 are those of the file you will send; the rest names the
#    release it is for, so one that already exists is refused here, before you send anything.
curl -X POST "$REKEY_URL/api/v1/tenant/applications/$APP_ID/release-uploads" \
  -H "Authorization: Bearer $OPERATOR_TOKEN" -H "Content-Type: application/json" \
  -d '{ "fileName": "MyApp-Setup-1.4.0.exe", "size": 81234567, "sha512": "<base64 SHA-512>",
        "version": "1.4.0", "platform": "windows", "arch": "x64" }'
# -> { "uploadId": "...", "method": "PUT", "url": "https://...", "headers": { "content-type": "application/octet-stream" }, "expiresAt": "..." }

# 2. PUT the file to that address, with those headers. No Rekey header goes to the bucket.
curl -X PUT "$UPLOAD_URL" -H "Content-Type: application/octet-stream" --data-binary @MyApp-Setup-1.4.0.exe

# 3. Register the release with the upload in place of artifactUrl, sha512 and size.
curl -X POST "$REKEY_URL/api/v1/tenant/applications/$APP_ID/releases" \
  -H "Authorization: Bearer $OPERATOR_TOKEN" -H "Content-Type: application/json" \
  -d '{ "version": "1.4.0", "platform": "windows", "arch": "x64", "uploadId": "..." }'
```

The address accepts a PUT of exactly `size` bytes for fifteen minutes: the
length is part of the signature, so the bucket refuses a body of another
size. It is not single-use. Until it expires it takes the file again, which
is what lets a failed upload be retried. The upload itself is used once: one
release can be registered with its `uploadId`, within a day. In managed
storage a file sent to the address after that changes nothing a customer
downloads, because the release serves a copy the address cannot write (see
below). In your own bucket the address writes the very object the release
serves, so a file sent after the check replaces it; whoever holds the
address for those fifteen minutes already holds a token that could register
any release.

Send only the headers the upload returned. A file stored with
`Cache-Control`, `Content-Disposition` or `Content-Encoding` fails its check
in your own bucket, and in managed storage those headers are dropped.

The file name is reduced to letters, digits, `.`, `-` and `_`. One operator
can start at most 30 uploads a minute for one Application.

### The file check

A release registered from an upload starts as a `DRAFT` whatever `status`
you sent, with `upload.status` `PENDING`. Rekey then reads the stored file
once, as a stream, and compares its size and SHA-512 with what you declared:

| `upload.status` | Meaning |
|---|---|
| `PENDING` | The check has not finished. Publishing is refused with `RELEASE_UPLOAD_NOT_VERIFIED`. |
| `VERIFIED` | The stored file is the one declared. A file registered with `"status": "PUBLISHED"` is published at that moment, on its own, unless a `PATCH` has set its `status` since (`upload.publishWhenVerified` is then `false`). Otherwise it stays a draft until you publish its version. |
| `FAILED` | The stored file is not the one declared, is gone from the bucket, carries headers that change how it is served, or could not be read in five attempts. The release can never be published (`RELEASE_UPLOAD_FAILED_CHECK`); delete it and upload again. `upload.failure` says which. |

The check usually starts as soon as the release is registered and takes
seconds; a multi-gigabyte file takes as long as reading it does. One API
process reads at most two files at a time for the requests it serves; a
release registered while it is busy is checked by a pass that runs every
minute. If the bucket cannot be reached or refuses, the release stays
`PENDING` and the check is tried again on the next pass, five times in all,
after which the upload is `FAILED`. A bucket that does not answer within 30
seconds, or stops sending for 30 seconds, counts as not reached.

In managed storage the file is first copied to a key no upload address can
write, with none of the headers it was uploaded with, and the original is
deleted once the copy has passed. The address you were given therefore cannot
be used to swap the file after it has been checked. In your own bucket there
is no such copy: anyone holding a key to that bucket can change the file, as
they always could.

The `artifactUrl`, `sha512` and `size` of an uploaded release cannot be
changed (`RELEASE_UPLOAD_FILE_FIXED`). For a new file, register a new
release.

### Withdrawing and deleting

Withdrawing a release, or moving it back to draft, keeps its file. Nobody is
offered it and no new download link is issued.

Deleting a release deletes the file Rekey uploaded for it, in managed storage
and in your own bucket alike. A file you registered by `artifactUrl` is never
touched. If the bucket refuses the deletion, it is tried again on each of the
next five passes, a minute apart, and once a day after that; until it
succeeds the file still counts towards the Application's managed storage.
In your own bucket that needs the stored key to be allowed to delete, and the
credentials to still be set: remove them first and Rekey forgets the upload
without deleting the file.

An upload that no release names within 24 hours can no longer be registered
and is deleted, on the same schedule. Until its file is gone it counts
towards the Application's managed storage, so an Application that starts
uploads and never registers them gets that space back a day later. Disabling
an Application keeps its files: nothing is served while it is disabled, and
enabling it brings everything back.

## From an agent, with MCP

The operator MCP endpoint (`/api/v1/tenant/mcp`) and the `@rekey.dev/mcp`
package carry the same seven release tools. See [mcp.md](mcp.md) for how to
connect.

| Tool | What it does |
|---|---|
| `list_releases` | The releases of an Application in every status, newest release date first. |
| `get_release` | One release by id. |
| `get_release_overview` | The newest published version per channel and platform with its rollout, the draft count, and the public manifest copies. |
| `create_release` | Register a release for a file that is already hosted, by its https address. A draft unless `status` is `PUBLISHED`. |
| `publish_release` | Publish a release. |
| `withdraw_release` | Stop offering a release. Its record and file are kept. |
| `set_release_rollout` | Set the share of installs offered a version, 1 to 100. |

The first three are read tools. The last four are write tools. On the
operator MCP endpoint a read needs `billing:read`, and a write needs write
access on the token, `billing:write` and at least the ADMIN workspace role.
Through `@rekey.dev/mcp` they use `REKEY_OPERATOR_TOKEN`, with the `read`
scope for reads and `applications:write` for writes. An Application outside
the caller's workspace reads as not found. A personal access token also needs
`releases:publish` for `publish_release`, `withdraw_release`,
`set_release_rollout`, and `create_release` with `status: PUBLISHED` or a
rollout. There is no tool for the bucket credentials,
the download access setting, an upload or deleting a release, and the
overview a tool returns leaves storage usage out. What a write token can do
with these is what a personal access token can do over REST, described under
[From CI, with the CLI](#from-ci-with-the-cli): publishing puts a file behind
auto-update for every install, so grant these only to a token you would trust
with your release pipeline.

## The Rust client

`crates/rekey-client` reads the same documents from a Rust app, with no new
dependency over what it needs for licences:

- `Rekey::check_for_update(&target, installed_version, max_age)` fetches
  `latest.yml`, checks both signatures (Ed25519 alone in the default build),
  the type, Application, channel, platform and, when given, the age, then
  answers `Update::None`, `Update::Optional(offer)` or
  `Update::Mandatory(offer)`. The install id is the machine fingerprint.
- `verify_release_manifest()` and `verify_release_changelog()` check a
  document you fetched yourself, and `ReleaseManifest::update_for()` takes
  your own install id.
- `rollout_bucket()` is the function above.
- `Rekey::request_download()` asks for a link, with the stored licence
  (`DownloadAccess::Licensed`) or the publishable key alone
  (`DownloadAccess::Public`), and `Rekey::download()` streams the file to
  disk and keeps it only when its size and SHA-512 match the file in the
  verified manifest. It refuses before fetching when the download answer
  names another size or SHA-512.

The crate's README has a worked example.

## Managed storage, for whoever runs the deployment

Managed storage is one S3-compatible bucket for the whole deployment, set in
the API's environment. It is off unless configured. Rekey Cloud offers it:
every Application there can upload without a bucket of its own, up to the
per-Application limit below, and can still use its own bucket instead. The
local `docker-compose.yml` runs MinIO for it, and `docker-compose.prod.yml`
can too ([Running MinIO with Docker](#running-minio-with-docker)).

```bash
RELEASE_STORAGE_S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
RELEASE_STORAGE_S3_BUCKET=rekey-installers        # private
RELEASE_STORAGE_S3_REGION=auto
RELEASE_STORAGE_S3_ACCESS_KEY_ID=...
RELEASE_STORAGE_S3_SECRET_ACCESS_KEY=...
# Optional: public copies of the signed manifests.
RELEASE_STORAGE_MANIFEST_BUCKET=rekey-manifests   # public, a different bucket
RELEASE_STORAGE_MANIFEST_PUBLIC_URL=https://updates.example.com
# Optional limits, in bytes.
RELEASE_STORAGE_MAX_FILE_BYTES=2147483648         # 2 GiB, at most 5 GiB
RELEASE_STORAGE_MAX_APPLICATION_BYTES=10737418240 # 10 GiB per Application
```

The endpoint, the bucket and both keys are set together or not at all, and
the two manifest settings are set together or not at all. A partial set stops
the API at boot with a message naming what is missing.

Behind a TLS proxy, set `PUBLIC_WEBHOOK_BASE_URL` to the API's public `https`
address. The Tauri endpoint builds its download links from it, and with only an
internal `http` address configured they use the address the request arrived
with, which is `http` behind a proxy and makes updates fail.
`docker-compose.prod.yml` sets it for you.

The API also adds the CORS rule that lets the panel upload to the installer
bucket, at boot, when the bucket does not have it. That needs a key that may
change bucket settings (on R2, an Admin Read & Write token). With a narrower
key the API logs a warning at boot, and you add the rule yourself: allow `PUT`
with any header from the panel's address. MinIO takes the rule from
`MINIO_API_CORS_ALLOW_ORIGIN`, which the compose files set.

### Two buckets, and why

Installers are private: they are only ever reached through a five-minute
presigned link that Rekey issues after checking the licence. Manifests are
public. On R2 public access is switched on for a whole bucket, not for a
prefix, so one bucket cannot hold both: making it public for the manifests
would publish every installer. Rekey refuses to start when both settings
name the same bucket.

Every object sits under its Application's id:

```text
rekey-installers/incoming/{applicationId}/{uploadId}/{fileName}   an upload, until its copy has been checked
rekey-installers/{applicationId}/files/{uploadId}/{fileName}      the checked file a release serves
rekey-manifests/{applicationId}/{channel}/{platform}/latest.yml
rekey-manifests/{applicationId}/{channel}/{platform}/changelog.yml
```

### Setting it up on R2

1. Create two buckets. Leave the installer bucket private. Give the manifest
   bucket a custom domain (or switch on its `r2.dev` address) and put that
   address in `RELEASE_STORAGE_MANIFEST_PUBLIC_URL`.
2. Create an API token with Object Read and Write on both buckets, and use
   its access key id and secret.
3. Add a CORS rule to the installer bucket, so the panel can upload to it
   from a browser. Name your panel's address:

   ```json
   [
     {
       "AllowedOrigins": ["https://panel.example.com"],
       "AllowedMethods": ["PUT"],
       "AllowedHeaders": ["content-type"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```

   The CLI and other servers do not need it. A bring-your-own bucket that is
   uploaded to from the panel needs the same rule.
4. Add two lifecycle rules to the installer bucket: one that aborts
   incomplete multipart uploads after a day, and one that expires objects
   under the prefix `incoming/` after two days. Rekey deletes the uploads it
   knows about itself (unregistered after 24 hours, and the files of deleted
   releases). The second rule removes what it cannot know about: a file sent
   to an upload address again after its release was registered. Without the
   rule such a file stays, uncounted, until its release is deleted. Never put
   an expiry on the rest of the bucket: the files releases serve live there.

Any S3-compatible store works the same way. The endpoint is addressed
path-style (`{endpoint}/{bucket}/{key}`).

### Running MinIO with Docker

**Locally**, `docker compose up -d` starts a `minio` service on port 9000
next to Postgres and Redis, and a one-shot `minio-init` that creates
`rekey-installers` (private) and `rekey-manifests` (public-read). The
`RELEASE_STORAGE_*` values in `.env.example` point at it with throwaway test
keys, so uploading from the panel or with `rekey releases upload` works on a
fresh clone. MinIO accepts browser uploads from `PANEL_URL`.

The API signs every link for the address it calls, so the browser and the
API must reach MinIO by the same name. An API run from your shell uses
`http://localhost:9000`. Under `--profile full` the API runs in a container,
where `localhost` is the container itself, so compose hands it
`http://minio.localhost:9000` instead: a network alias inside Docker, and this
machine in a browser.

**Self-hosted**, `docker-compose.prod.yml` carries the same MinIO behind the
`storage` profile, routed by Traefik at `STORAGE_HOST`. Its init container
also gives the API a key of its own and adds the `incoming/` expiry rule.
[DEPLOY.md](../DEPLOY.md#installer-storage-optional) has the values to set.
Skip the profile if you bring R2 or S3.

### Limits

An upload to managed storage has to fit three limits. All three are checked
when the upload is started and again when its release is registered.

| Limit | Where it is set | Refusal |
|---|---|---|
| One file | `RELEASE_STORAGE_MAX_FILE_BYTES`, for the deployment. It also bounds uploads to an Application's own bucket. | `RELEASE_UPLOAD_TOO_LARGE` |
| One Application | The lower of `RELEASE_STORAGE_MAX_APPLICATION_BYTES`, for the deployment, and the Application's own limit when a workspace owner set one. | `RELEASE_STORAGE_QUOTA_EXCEEDED` |
| The whole workspace | `maxReleaseStorageBytes` in the workspace's limits ([concepts.md](concepts.md#workspace-limits)). Absent means the workspace has no limit of its own. | `RELEASE_STORAGE_WORKSPACE_QUOTA_EXCEEDED` |

The two environment values are ceilings: no workspace limit and no
Application limit raises them. A deployment that sets no workspace limits,
which is every self-hosted deployment until it chooses to, is bound by those
two values alone, exactly as before workspace limits existed.

**What counts.** Every upload to managed storage counts from the moment its
address is issued until its file is deleted: a file whose release is
published, a file still being checked, an upload no release names yet (it
frees itself a day after it was issued), and a file whose delete the bucket
refused and that is waiting for the next try. The workspace total is the sum
over all its Applications. Files in an Application's own bucket count
nowhere.

**Parallel uploads.** Starting an upload counts and reserves under one lock
on the workspace. Requests that arrive together, in one Application or
several, are counted one after another, so the limits hold exactly.

**One Application's share.** A workspace owner or admin can keep one
Application from using the storage the others share:

```bash
curl -X PUT "$REKEY_URL/api/v1/tenant/applications/$APP_ID/release-storage-limit" \
  -H "Authorization: Bearer $OPERATOR_SESSION" -H "Content-Type: application/json" \
  -d '{ "maxBytes": 5368709120 }'
```

`null` removes it. A value above the deployment's ceiling is stored and has
no effect while the ceiling is lower. In the panel it is "This product's
limit" on the product's Releases page.

**Lowering a limit deletes nothing.** A workspace or Application that holds
more than a new, lower limit keeps every file and every release. New uploads,
and registering a release from an upload already issued, are refused until
enough releases are deleted to bring it under.

**Reading usage.** `GET /api/v1/tenant/applications/:id/release-overview`
returns, under `storage`: `usedBytes`, `applicationLimitBytes` and where it
comes from (`applicationLimitSource`: `DEPLOYMENT` or `APPLICATION`),
`ownLimitBytes`, `workspaceLimitBytes`, `workspaceRemainingBytes`,
`remainingBytes` (what one more upload may add) and `binding`, the limit that
runs out first (`APPLICATION` or `WORKSPACE`). `workspaceLimitBytes` and
`workspaceRemainingBytes` are workspace-wide, so only an owner or admin gets
them; a member gets `remainingBytes` and `binding`, which say how much their
Application may still add and which limit is in the way.
`GET /api/v1/tenant/applications/release-overviews?ids=a,b` answers up to 25
overviews in one request and counts the workspace once. The workspace total is
`usage.releaseStorageBytes` next to `limits.maxReleaseStorageBytes` on
`GET /api/v1/tenant/workspace/limits`, for owners and admins. The panel shows
both on the workspace's Releases page and on each product's storage card.

**Each refusal names its remedy.** `error.details.binding` says which limit
refused, and it is the same limit the overview's `binding` names: the limit
with less room is checked first. At the Application's limit: delete that
Application's releases, or, when the limit is the owner's own
(`details.limitSource` is `APPLICATION`), raise it with the request above. At
the workspace's limit: delete releases in any Application of the workspace,
or raise the workspace's limit. A file whose delete the bucket refused keeps
counting until a retry removes it, so usage that stays up after its releases
are gone is for the deployment owner to check in the bucket. Deleting is not
offered when the limit is 0 or nothing is held, and a refused registration
says to register again, since its file is already uploaded.

#### Raising a workspace's limit, and selling storage

The workspace limit is a number in `Tenant.limits`, written by a super-admin:

```bash
curl -X PUT "$REKEY_URL/api/v1/admin/tenants/$TENANT_ID/limits" \
  -H "Authorization: Bearer $SUPER_ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{ "maxReleaseStorageBytes": 107374182400 }'
```

The PUT replaces the whole limits object, so send the other keys the
workspace has with it. `DEFAULT_TENANT_LIMITS` gives every new workspace a
starting value. Rekey attaches no price to the number.

**Deploy the API before anything that writes the key.** An API older than
`maxReleaseStorageBytes` refuses a limits body that carries it with
`400 INVALID_TENANT_LIMITS`, and the PUT then writes none of the workspace's
limits. Provisioning code that sends the key, such as a billing service, goes
out after the API.

A deployment that sells plans to its workspaces maps a plan onto these limits
in its own provisioning code. The usual shape is a number feature on the
plan, here `max_release_storage_bytes`, that the provisioning code copies to
`maxReleaseStorageBytes` whenever a subscription changes. Number features
resolve to the **highest value a buyer holds, never the sum**, so the value
is always the total, never an amount added.

What that allows depends on how the provisioning code reads a buyer's
subscriptions:

- **One subscription at a time**, as Rekey Cloud's provisioning does: it
  sees the rows of the subscription whose event it is handling, and nothing
  else. More storage is then the base plan's own row carrying a higher total,
  or an entitlement override on one buyer's subscription that sets the key to
  their total. A second plan bought next to the base plan does not raise the
  limit, and on Rekey Cloud a storage add-on bought on its own is not wired
  yet.
- **Across all of a buyer's subscriptions.** Where the deployment's own
  integration resolves limits over every live subscription, more storage can
  be a laddered plan: a second plan carrying the new total, with
  `requiresPlan` set to the base plan so only its holders can buy it, and a
  third carrying a higher total that requires the second. Each step carries
  the total, since a step carrying only the amount added would resolve to
  less than the base plus the step.

Limits that add up are a
proposal, not built, that would let an entitlement add instead of compete and
a plan be bought more than once. Until then there is no add-on that adds.

There is no screen for the deployment owner to remove an Application's
files. To take a file down, delete the object in the bucket: downloads of
that release then fail at the bucket.

### How the hash is confirmed

A release records a SHA-512, the checksum electron-builder writes. S3 can
check a SHA-512 itself when the uploader declares one, but R2's S3 API does
not list SHA-512 among the checksums it supports, so a presigned upload
cannot make every store do the comparison. Rekey therefore reads the object
back once and hashes it, off the request path, holding only one chunk in
memory at a time. The size is checked three times: the upload's signature
binds the length of the PUT, registering the release compares the stored
object's size, and the read counts the bytes it hashes. The hash is taken
over the bytes as stored.

## The manifest mirror

When the manifest bucket is configured, Rekey writes each Application's
signed `latest.yml` and `changelog.yml` to it, at
`{RELEASE_STORAGE_MANIFEST_PUBLIC_URL}/{applicationId}/{channel}/{platform}/`.
They are the bytes the API route would serve at that moment, so an app
verifies them the same way, and reading them does not depend on the API being
up. The panel and the overview route show these addresses. The API route
keeps working as before.

A copy is rewritten whenever a release on that channel and platform is
published, withdrawn, edited or deleted, and removed when nothing public is
left there: when the last such release is withdrawn or deleted, when the
Application is disabled, and when its billing is switched off. A draft, a
withdrawn release and a release with an entitlement key are never written.

Because each document carries the time it was signed, a copy older than
**15 minutes** is signed again by a pass that runs every minute and handles
up to fifty Applications at a time. On a healthy deployment a copy is
therefore at most 16 to 17 minutes old, and older only when the pass is
behind or the bucket is refusing writes. Set a verifier's `maxAgeSeconds` to
at least 30 minutes, which leaves room for the five minutes a copy may be
cached and for what your CDN adds: an hour, as in the example above, is a
comfortable bound, and anything under 25 minutes will refuse good copies now
and then.

A write that fails does not fail the operator's request. The copy is marked
out of date (`manifestMirror.targets[].outOfDate` on the overview, with the
bucket's HTTP status in `error`, and a badge in the panel) and written again
within a minute or two, and on every pass after that until it succeeds.
Until then the copy is the previous one, so a release withdrawn in that
window is still listed there; the API route is already correct.

Rekey asks whether the Application still serves releases around each write,
and a pass removes any copy that belongs to an Application that does not.
With several API replicas, one that stalls in the middle of a write can
still leave a copy for an Application disabled in that instant; the next
pass removes it, a minute or two later.

## Errors

The codes are in [errors.md](errors.md#releases-and-the-update-feed-apiv1releases-and-apiv1tenantapplicationsidreleases).
