# Licence keys and updates in an Electron app

`@rekey.dev/node/desktop` does the licence work of an Electron app's main process: it names the machine, checks the customer's key, saves the signed licence file, checks it with no network, refreshes it, and gives the headers for a licensed update check. It uses Node's own modules only and does not depend on Electron, so it works in any Node desktop app.

Tauri apps use the Rust client in `crates/rekey-client`, which behaves the same way. The calls underneath are described in [licenses.md](licenses.md).

> This package is tested on Node. It has not been run inside Electron. Try activation, a restart with no network and an update on each system you ship before you release.

## Before you start

You need three values from Rekey, all safe to ship in the app:

- the application id and the **publishable key** (`rp_pub_…`), from the panel. Never ship a secret key;
- the public keys that sign licence files. Fetch them when you build, not when the app runs:

```bash
curl -fsS https://rekey.example.com/.well-known/license-file-keys.json -o src/license-file-keys.json
```

```bash
pnpm add @rekey.dev/node electron-updater
```

`@rekey.dev/node` needs Node 22 or newer, so use an Electron version built on it. It is an ES module: write the main process as one too.

## The licence module

This file has nothing from Electron in it, so you can test it with plain Node.

```ts
// src/licence.ts
import { createDesktopLicence, type DesktopLicence, type DesktopLicenceState, type ReleaseSigningKeySet, type StorageCodec } from '@rekey.dev/node/desktop';

export function openLicence(options: {
  storageDir: string;
  publicKeys: ReleaseSigningKeySet[];
  buildDate: Date;
  appVersion?: string;
  codec?: StorageCodec;
}): DesktopLicence {
  return createDesktopLicence({
    apiUrl: 'https://rekey.example.com',
    publishableKey: 'rp_pub_your_key',
    applicationId: 'your-application-id',
    profile: 'ed25519',
    ...options,
  });
}

/** What the saved licence says, with no network. Files that cannot be read back count as none. */
export async function savedState(licence: DesktopLicence): Promise<DesktopLicenceState> {
  return licence.check().catch(() => ({ status: 'none' as const }));
}

/** A newer answer from the server when one is worth asking for, else `state` as it was. */
export async function refreshedState(licence: DesktopLicence, state: DesktopLicenceState): Promise<DesktopLicenceState> {
  try {
    const askNow = state.status === 'build-not-covered' || state.status === 'clock-rolled-back';
    return askNow || licence.refreshDue() ? await licence.refresh() : state;
  } catch {
    return state; // Offline or a server fault: the saved licence still decides.
  }
}

export function mayRun(state: DesktopLicenceState): boolean {
  return state.status === 'licensed' || state.status === 'trial' || state.status === 'grace';
}

export function messageFor(state: DesktopLicenceState): string {
  switch (state.status) {
    case 'licensed':
      return 'Licensed.';
    case 'trial':
      return `Free trial: ${state.daysLeft} ${state.daysLeft === 1 ? 'day' : 'days'} left.`;
    case 'grace':
      return `Connect to the internet before ${state.graceUntil.toLocaleDateString()} to keep using this app.`;
    case 'expired':
      return state.policy === 'trial'
        ? 'Your free trial has ended. Buy a licence, then enter your key.'
        : 'Connect to the internet to renew your licence on this computer.';
    case 'build-not-covered':
      return `Your licence covers versions made up to ${state.updatesUntil?.toLocaleDateString()}. Renew it, or install an earlier version.`;
    case 'clock-rolled-back':
      return 'The date on this computer is wrong. Correct it, then connect to the internet.';
    case 'invalid':
    case 'none':
      return 'Enter your licence key.';
    case 'refused':
      return refusalMessage(state.reason);
  }
}

function refusalMessage(reason: Extract<DesktopLicenceState, { status: 'refused' }>['reason']): string {
  switch (reason) {
    case 'expired':
      return 'This licence has expired.';
    case 'revoked':
    case 'suspended':
      return 'This licence is no longer active. Contact support.';
    case 'seats_exhausted':
      return 'This licence is in use on the most computers it allows. Free one from your account page.';
    case 'device_blocked':
      return 'This computer has been blocked. Contact support.';
    case 'not_activated':
      return 'This computer was signed out of the licence. Enter your key again.';
    default:
      return 'That key is not valid for this product.';
  }
}
```

## The main process

`__BUILD_DATE__` stands for a date your bundler writes in, for example esbuild's or Vite's `define`. Do not use the current time: it would make every build look new.

<!-- snippet: no-check it imports electron, electron-updater and the app's own files -->
```ts
// src/main.ts
import { hostname } from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, ipcMain, safeStorage } from 'electron';
import electronUpdater from 'electron-updater';
import type { DesktopLicence, DesktopLicenceState, StorageCodec } from '@rekey.dev/node/desktop';
import { mayRun, messageFor, openLicence, refreshedState, savedState } from './licence.js';
import signingKeys from './license-file-keys.json' with { type: 'json' };

declare const __BUILD_DATE__: string;
const HOUR_MS = 60 * 60 * 1000;
const { autoUpdater } = electronUpdater;

const keychain: StorageCodec = {
  encrypt: (text) => safeStorage.encryptString(text),
  decrypt: (data) => safeStorage.decryptString(data),
};

const view = (state: DesktopLicenceState) => ({
  mayRun: mayRun(state),
  message: messageFor(state),
  entitlements: 'entitlements' in state ? state.entitlements : {},
});

async function checkForUpdates(licence: DesktopLicence): Promise<void> {
  const headers = await licence.updateHeaders();
  autoUpdater.setFeedURL({ provider: 'generic', url: 'https://rekey.example.com/api/v1/releases/feed' });
  autoUpdater.autoDownload = false;
  autoUpdater.requestHeaders = headers.check;
  const result = await autoUpdater.checkForUpdates();
  autoUpdater.requestHeaders = headers.download;
  if (result?.isUpdateAvailable) await autoUpdater.downloadUpdate();
}

await app.whenReady();

const licence = openLicence({
  storageDir: path.join(app.getPath('userData'), 'licence'),
  publicKeys: signingKeys.keys,
  buildDate: new Date(__BUILD_DATE__),
  appVersion: app.getVersion(),
  ...(safeStorage.isEncryptionAvailable() && { codec: keychain }),
});
let state = await savedState(licence);

ipcMain.handle('licence:state', () => view(state));
ipcMain.handle('licence:activate', async (_event, key: string) => {
  try {
    const answer = await licence.activate(key, { label: hostname() });
    if (answer.status !== 'refused') state = answer;
    return view(answer);
  } catch {
    return { ...view(state), message: 'The key could not be checked. Connect to the internet and try again.' };
  }
});
ipcMain.handle('licence:release', async () => {
  await licence.release().catch((error: unknown) => console.error('Release failed', error));
  state = await savedState(licence);
  // Offline, the seat is still held and the licence is still saved.
  return mayRun(state) ? { ...view(state), message: 'Connect to the internet to sign out of this computer.' } : view(state);
});

const window = new BrowserWindow({
  webPreferences: { preload: path.join(import.meta.dirname, 'preload.cjs') },
});
await window.loadFile('index.html');

async function refreshLicence(): Promise<void> {
  state = await refreshedState(licence, await savedState(licence));
  if (!window.isDestroyed()) window.webContents.send('licence:changed', view(state));
}
await refreshLicence();
setInterval(() => void refreshLicence(), HOUR_MS);

// A trial has no key, so it has no licensed update check.
if (mayRun(state) && state.status !== 'trial') await checkForUpdates(licence).catch((error: unknown) => console.error('Update check failed', error));
```

The app starts from the saved licence and asks the server afterwards, so a slow network never delays the window. The hourly timer makes at most one successful request a day, because `refreshDue()` is false until a day has passed since the last file.

After a refusal the saved licence is gone, so the next check answers `none`. Show the refusal's message when you get it.

`hostname()` leaves the customer's computer and can hold a person's name. It is what the customer and you see beside the seat. Leave `label` out if you do not want it.

`appVersion` and the operating system go to the server with each activation and refresh. The panel shows them beside the computer, so you can see which versions are in use.

## A free trial without an account

When a licence plan has **Free trial without an account (days)** set, the app can start it on first run, with no key and no sign-up:

<!-- snippet: no-check a fragment of the main process above -->
```ts
if (state.status === 'none') {
  try {
    state = await licence.startTrial('pro');
  } catch (error) {
    // LICENSE_TRIAL_ENDED: this computer has used its trial. Any other error: offline or a server fault.
    if (error instanceof RekeyError && error.code === 'LICENSE_TRIAL_ENDED') offerToBuy(error.details?.buyUrl);
  }
}
```

The trial is saved like a licence and needs no network after that. `check()` answers `trial` with `daysLeft`, then `expired` with `policy: 'trial'`. A computer gets one trial per product, so deleting the saved files brings back the same end date. `activate()` with a bought key replaces it. `updateHeaders()` needs a key and throws during a trial. The rules and limits are in [licenses.md](licenses.md#free-trial-without-an-account).

## The renderer

```js
// src/preload.cjs
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('licence', {
  state: () => ipcRenderer.invoke('licence:state'),
  activate: (key) => ipcRenderer.invoke('licence:activate', key),
  release: () => ipcRenderer.invoke('licence:release'),
  onChange: (listener) => ipcRenderer.on('licence:changed', (_event, state) => listener(state)),
});
```

```js
// In the page
const render = ({ mayRun, message }) => {
  document.querySelector('#licence-message').textContent = message;
  document.querySelector('#licence-form').hidden = mayRun;
};
render(await window.licence.state());
window.licence.onChange(render);
document.querySelector('#licence-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  render(await window.licence.activate(event.target.elements.key.value));
});
```

Decide what a customer may do in the main process, from `state.entitlements`. The page only shows the result.

## The states

| `status` | Meaning | What to do |
| --- | --- | --- |
| `licensed` | The saved file is good. | Run. Read features and limits from `entitlements`. |
| `grace` | The lease ended and `graceUntil` has not. | Run, and ask the customer to go online. |
| `expired` | The grace period ended too. | Stop. Ask to go online, and call `refresh()`. |
| `build-not-covered` | This build is dated after the licence's `updatesUntil`. Only with `buildDate`. | Offer the renewal, or the last version the licence covers. After a renewal, `refresh()` picks it up. |
| `clock-rolled-back` | The clock is more than a day behind the last time seen here, or behind the file's issue time. | Ask to correct the date. If the clock once ran ahead, a `refresh()` clears it. |
| `invalid` | The saved file was altered, is for another machine, or is signed with a key this build does not have. `code` says which. | Call `refresh()`, then ask for the key. |
| `none` | Nothing is saved. | Ask for the key. |
| `refused` | The server said no. `reason` says why. Only from `activate()` and `refresh()`. | Show the message for the reason. |

What a refusal deletes:

- `activate()`: nothing. A licence saved earlier stays.
- `refresh()`: the licence and the key, for every reason but one. `device_blocked` deletes the licence and keeps the key, so a refresh works again after you unblock the machine.

A call that gets no usable answer throws a `RekeyError` with a `code` and a `fix`, and changes nothing saved:

| `code` | Meaning |
| --- | --- |
| `NETWORK_ERROR`, `REQUEST_TIMEOUT` | The server was not reached. Keep using the saved licence. |
| `UNEXPECTED_RESPONSE` | Something else answered, such as a Wi-Fi sign-in page. |
| `LICENSE_FILE_…` | The server sent a file this build does not accept. Most often the app has old public keys. |
| `LICENSE_FILE_NOT_ISSUED` | From `activate()`. The seat is taken and no file came: the machine is blocked, or the server could not sign. The key is saved and any earlier licence file is deleted. Call `refresh()` later. |
| `LICENSE_NOT_ACTIVATED` | `release()` or `updateHeaders()` with no key saved. |
| `LICENSE_REJECTED` | From `release()`. The server refused the key, with the reason in `details.reason`. The saved files are deleted. |
| `LICENSE_STORAGE_FAILED` | The saved files cannot be read or written. |
| `MACHINE_ID_UNAVAILABLE` | The system has no machine id to read. Pass your own `fingerprint`. |

An error from the API keeps the API's own code. See [errors.md](errors.md).

## Updates

Set up the feed as [releases.md](releases.md#the-electron-updater-feed) describes. `updateHeaders()` returns two sets of headers because electron-updater sends its headers on to your storage when it follows the download link. Use `check` for the check and switch to `download` before the download, as the example does. A download that still carries the licence is refused with `RELEASE_DOWNLOAD_LICENSE_HEADER`.

## The machine fingerprint

`machineFingerprint(applicationId)` is `sha256:` and the hex SHA-256 of `<machine id>:<application id>`. The machine id is `MachineGuid` from the registry on Windows, `IOPlatformUUID` on macOS and `/etc/machine-id` on Linux.

The Rust client makes the same string, so an app that moves from Electron to Tauri, or back, keeps its seat.

**If your app already ships a fingerprint of its own, pass it as `fingerprint`.** Changing how an app names its machines takes a second seat on every computer that updates, and a licence with one seat stops working there.

## Where it is saved

`storageDir` holds `licence.json`, the signed file, and `state.json`, the key and the last time seen. Both are written to a temporary file and renamed, and on macOS and Linux only the current user can read them. On Windows they take the directory's permissions, so keep them under `userData`.

Without a `codec` they are plain text, in the same form the Rust client uses, so either client can open what the other saved. With one, as in the example, they are encrypted, and an app that moves to Tauri asks for the key once more. That takes no second seat.

If the codec changes or stops working, `check()` throws `LICENSE_STORAGE_FAILED`. The example then asks for the key again, which takes no second seat either. This also happens when you add a codec to an app that already saved plain files.

The `safeStorage` calls in the example are the synchronous ones, because `codec` is synchronous. Recent Electron versions mark them deprecated in favour of asynchronous ones, so check that the version you ship still has them.

Someone who controls the computer can change the app itself. These checks keep honest customers honest; they are not copy protection.

## Which signatures are checked

Every licence file carries an Ed25519 and an ML-DSA-65 signature. `profile: 'ed25519'` checks the first. `profile: 'dual'` checks both.

**`'dual'` is not verified in Electron.** Electron ships BoringSSL in place of Node's OpenSSL, and no Electron version has been tested here for ML-DSA-65. Use `'ed25519'`, or ask the runtime when the app starts:

```ts
import { supportsDualProfile } from '@rekey.dev/node/desktop';

const profile = supportsDualProfile() ? 'dual' : 'ed25519';
```

`supportsDualProfile()` makes a key, signs with it and checks the signature. Where it is false, `createDesktopLicence` with `'dual'` throws `CONFIG_DUAL_PROFILE_UNSUPPORTED` at once. `verifyLicenseFile` has no such check: with `'dual'` on such a runtime it reports every good file as `LICENSE_FILE_BAD_ML_DSA_SIGNATURE`.

## Behind a proxy

Node's `fetch` does not use the system's proxy settings. Electron's does, so pass it if your customers work behind one:

<!-- snippet: no-check it imports electron -->
```ts
import { net } from 'electron';

const licence = createDesktopLicence({ ...options, fetch: (url, init) => net.fetch(String(url), init) });
```
