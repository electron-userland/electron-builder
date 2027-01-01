---
title: "Auto Update"
---

Auto updates are enabled by the `electron-updater` package. Ideally, auto updates are configured to run in a CI pipeline to automatically provision new releases. See [publish configuration](../publish.md) for information on how to configure your local or CI environment for automated deployments.

Auto updates work as follows:

- You configure the package to build release metadata (`latest.yml`)
- With a publish policy (`--publish`), electron-builder uploads the release targets and metadata files to the configured provider (except for a generic server, where you upload them yourself)
- You configure the Electron application to use auto-updates, which queries the publish server for possible new releases

Read the remainder of this guide to configure everything.

:::info[Code signing is required on macOS]
macOS application must be [signed](./code-signing/code-signing.md) in order for auto updating to work.
:::

## Auto-updatable Targets

* macOS: `zip`. The updater never downloads the `dmg`.
* Linux: `AppImage`, `deb`, `rpm` and `pacman`, and `tar.gz` with [`linux.tarGzAutoUpdate`](#linux-targz).
* Windows: `nsis` and `nsis-web`.

`zip`, `AppImage` and `nsis` are built by default, the others have to be [added as a target](../targets.md). Except for `tar.gz`, no other configuration is required. (Though it is possible to [pass in additional configuration, e.g. request headers](#custom-options-instantiating-updater-directly).)

:::info
1. **Squirrel.Windows is not supported.** Simplified auto-update is supported on Windows if you use the default NSIS target, but is not supported for Squirrel.Windows.
You can [easily migrate to NSIS](https://github.com/electron-userland/electron-builder/issues/837#issuecomment-355698368).
2. `zip` target for macOS is **required** for Squirrel.Mac, otherwise the update fails with `ERR_UPDATER_ZIP_FILE_NOT_FOUND`. Default [target](../mac.md#macos-target-overview) for macOS is `dmg`+`zip`, so there is no need to explicitly specify target.
:::

## Differences between electron-updater and built-in autoUpdater

The `electron-updater` package offers a different functionality compared to Electron's built-in auto-updater. Here are the differences:

* Linux is supported (not only macOS and Windows).
* Code signature validation not only on macOS, but also on Windows.
* All required metadata files are produced by the build and uploaded with the artifacts when it publishes.
* Download progress and [staged rollouts](#staged-rollouts) supported on all platforms.
* Different providers supported out of the box: ([GitHub Releases](https://help.github.com/articles/about-releases/), [Amazon S3](https://aws.amazon.com/s3/), [DigitalOcean Spaces](https://www.digitalocean.com/community/tutorials/an-introduction-to-digitalocean-spaces), [Cloudflare R2](https://developers.cloudflare.com/r2/), [Keygen](https://keygen.sh/docs/api/#auto-updates-electron) and generic HTTP(s) server).
* You need only 2 lines of code to make it work.

## Quick Setup Guide

1. Install [electron-updater](https://yarn.pm/electron-updater) as an app dependency.

2. Configure the [`publish`](../publish.md) options depending on where you want to host your release files.

3. Create the update signing key once with `npx electron-builder create-update-key --out "$HOME/my-app-update-key.pem"` (a path outside the project: with the default `files` patterns, a key file left in the app directory is packaged into the app) and keep the private key secret. Give it to every build that publishes: base64-encoded on one line in `ELECTRON_BUILDER_UPDATE_SIGN_KEY`, for example as a CI secret, or as the path of the PEM file in `ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE` (see [Signed Update Manifests](./signed-update-manifests.md#quick-setup)). Then build with a publish policy, e.g. `electron-builder --publish always`: the build writes the metadata `.yml` files next to the built application and uploads them with the artifacts. With the generic server option, upload the releases and metadata yourself.

4. Use `autoUpdater` from `electron-updater` instead of `electron`:

    CommonJS
    ```js
    const { autoUpdater } = require("electron-updater")
    ```
    ESM
    ```js
    import { autoUpdater } from "electron-updater"
    ```
    TypeScript
    ```typescript
    import { autoUpdater, type AppUpdater } from "electron-updater"

    export function getAutoUpdater(): AppUpdater {
      return autoUpdater
    }
    ```

5. Set [`autoUpdater.crossOriginHeaders`](#crossoriginheaders), which is required and chooses the request headers sent to another origin (`() => []` sends none of yours), then call `autoUpdater.checkForUpdatesAndNotify()`. Or, if you need custom behaviour, implement `electron-updater` events, check examples below.

:::note
Do not call `setFeedURL`. electron-builder automatically creates `app-update.yml` file for you on build in the `resources` (this file is internal, you don't need to be aware of it). Its feed is the first provider that receives the update manifest (`publishAutoUpdate` not `false`) in the `publish` settings of the targets that write update info — a target-level `publish` such as `nsis.publish` counts — see [which settings become the auto-update feed](../publish.md#app-update-yml-feed).
:::

## Examples

:::note[Example in TypeScript using system notifications]
```typescript
import { autoUpdater } from "electron-updater"

export default class AppUpdater {
  constructor() {
    const log = require("electron-log")
    log.transports.file.level = "debug"
    autoUpdater.logger = log
    // none of the app's request headers go to another origin than the update feed
    autoUpdater.crossOriginHeaders = () => []
    autoUpdater.checkForUpdatesAndNotify()
  }
}
```
:::

* A [complete example](https://github.com/iffy/electron-updater-example) showing how to use.
* An [encapsulated manual update via menu](https://github.com/electron-userland/electron-builder/blob/7f6c3fea6fea8cffa00a43413f5335097aca94b0/pages/encapsulated%20manual%20update%20via%20menu.js).

### Custom Options instantiating updater Directly

If you want more control over the updater configuration (e.g. request header for authorization purposes), you can instantiate the updater directly.

```typescript
import { NsisUpdater } from "electron-updater"
// Or MacUpdater, AppImageUpdater

export default class AppUpdater {
    constructor() {
        const options = {
            requestHeaders: {
                // Any request headers to include here
            },
            provider: 'generic',
            url: 'https://example.com/auto-updates'
        }

        const autoUpdater = new NsisUpdater(options)
        autoUpdater.addAuthHeader(`Bearer ${token}`)
        // which request headers may go to another origin: here none, so Authorization stays on the feed's origin
        autoUpdater.crossOriginHeaders = () => []
        autoUpdater.checkForUpdatesAndNotify()
    }
}
```

:::note[Credentials are only sent to the update feed's origin]
The headers in `requestHeaders` / `addAuthHeader` other than the ones [`autoUpdater.crossOriginHeaders`](#crossoriginheaders) keeps for a request (the same rule as on a cross-origin redirect) and the query string of the feed `url` are only sent to the feed's origin (scheme, host and port; as on redirects, an `http` → `https` upgrade of the feed host on the default ports keeps the headers and the feed query). With the generic, s3, spaces, r2, keygen, bitbucket, github and gitlab providers, an update file whose URL in `latest*.yml` is on another origin, and the blockmaps and differential range requests derived from it, are downloaded without them; such a URL keeps its own query string. A channel file on another origin (a GitLab release link to another host, or a `channel` that is a URL) is requested without them too. A blockmap is downloaded from `${url}.blockmap` with the file URL's query string, so a pre-signed installer URL's signature does not fit it: set `files[].blockMapUrl` in `latest*.yml` to the blockmap's own (pre-signed) URL. A relative value resolves like `url` (against the feed URL); an absolute URL is used as-is, with its own host and query string. Either follows the same origin rule. With a `blockMapUrl`, the old version's blockmap comes from the local cache or from `previousBlockmapBaseUrlOverride`; when neither has it, that one update is downloaded in full, which fills the cache for the next one (the private GitHub and GitLab providers, which resolve files from the release assets, ignore `blockMapUrl`). An optional `files[].blockMapSha512` (the base64 SHA-512 of the published `.blockmap`; unlike `sha512`, a hex value is not accepted) makes electron-updater check the new blockmap against it, whether downloaded whole or assembled from range requests, before using or caching it; on a mismatch the update is downloaded in full. electron-builder does not write it. With every provider, including custom ones, a URL that electron-updater resolves against the feed URL (such as `files[].url` or a blockmap) gets the feed query only on the feed's origin. Serve the update files from the feed origin (relative `files[].url`, the default) or use pre-signed URLs. [Signed update manifests](./signed-update-manifests.md) cover `files[].url` and `packages.<arch>.path`, so a pre-signed URL has to be in `latest*.yml` before it is signed (see [Key storage](./key-rotation.md#key-storage)). A custom provider (one that does not extend an exported built-in provider such as `GitHubProvider`) returns its feed URL from `Provider.feedBaseUrl`, which is required: that origin gets every header, and every other origin only the headers `crossOriginHeaders` keeps, with the feed URL as the hop's `from`. The same rule applies to the provider's own `httpRequest` calls (for example an API request in `getLatestVersion`), the headers passed in `httpRequest`'s `headers` argument included; their `Accept` is sent whatever `crossOriginHeaders` returns. A provider whose `feedBaseUrl` is not a URL (for example one written in plain JavaScript that leaves it out, or one that returns `null`) fails the update check with `ERR_UPDATER_FEED_BASE_URL_NOT_DECLARED` before any request:

```typescript
class MyProvider extends Provider<UpdateInfo> {
  get feedBaseUrl(): URL {
    return new URL("https://updates.example.com/")
  }
  // getLatestVersion(), resolveFiles(), …
}
```
:::

### Custom downloaded-file verification

All updater classes inherit `AppUpdater.verifyUpdateFile`, which lets you run your own verification step on an update file before it is allowed to become installable.
If the verification fails, the update is aborted, the file is deleted and an `ERR_UPDATER_INVALID_UPDATE_FILE` error is emitted.

The hook runs on **every** path that can lead to an install, so a rejected file can never reach the installer:

| When | `updateFilePath` points to |
| --- | --- |
| Right after a fresh download | the file under a **temporary** name — it is renamed to `originalUpdateFileName` only after your verification succeeds, so an unverified file is never executable under its real name |
| An update reused from the cache in the same or a later session | the cached file, under its real name |
| Before an install-on-next-launch spawns the cached installer | the pending installer, under its real name |

Only a fresh download can be quarantined under a temporary name. For cached and pending updates, the hook rechecks a file already on disk under its real name. `cancellationToken` is set only when the verification belongs to a download.

Use `updateInfo.version` for the expected version advertised by the feed. Treat `updateInfo` and its nested fields as read-only because the updater continues to use them after verification.

On next launch, the updater fetches the latest manifest and matches the pending installer against it before calling the hook. The metadata can therefore differ from what the feed returned at download time.

For NSIS web installers, `packageFilePath` is also provided and points to the downloaded companion `.7z` package. It is omitted when no such package was downloaded.

This hook is generic and works across updater implementations. On Windows NSIS updates, the built-in Authenticode verification remains available separately as `NsisUpdater.verifyUpdateFileAuthenticodeSignature`, and both run — Authenticode first, then your hook.

```ts
import { NsisUpdater } from "electron-updater"

const updater = new NsisUpdater()

updater.verifyUpdateFile = async ({ updateFilePath, originalUpdateFileName, updateInfo, packageFilePath, cancellationToken }) => {
  try {
    // Example for your custom code, which can inspect the update file at `updateFilePath`,
    // can use the expected filename `originalUpdateFileName`, and for NSIS web installers can also inspect
    // the downloaded companion package at `packageFilePath`.
    const signatureFile = getCorrespondingSignatureFile(originalUpdateFileName, updateInfo.version)
    checkSignature(updateFilePath, signatureFile)
    return { response: "success" }
  }
  catch (err) {
    return { response: "failure", message: `${err}` }
  }
}

// assigning null restores the default (a stub that always succeeds)
updater.verifyUpdateFile = null
```

A `failure` must carry a `message`; it is what the emitted error reports as the reason.

## Install on Next Launch (Windows/Linux)

When a downloaded update is automatically installed is controlled by `autoUpdater.autoInstallEvent` (`"manual" | "onQuit" | "onNextLaunch"`, default `"onQuit"`). With the default `"onQuit"`, the update is installed when the app quits: the updater spawns the installer as a detached process while the app is exiting. If the quit happens because the OS session is ending (shutdown, reboot or log off on Windows), the OS can kill that installer mid-install and leave the app in a broken, partially-uninstalled state ([#7807](https://github.com/electron-userland/electron-builder/issues/7807)).

electron-updater mitigates this in two ways:

1. **Session-end guard (always on).** When the OS signals that the session is ending, the on-quit install is skipped and a warning is logged. The downloaded update stays cached and is installed on the next regular quit. Detection is best-effort: `powerMonitor` `shutdown` on macOS/Linux, and the `BrowserWindow` `session-end` event on Windows (windowless, e.g. tray-only, apps cannot be covered on Windows).

2. **Install on next launch (opt-in).** Instead of installing while quitting, persist the downloaded update and install it at the start of the *next* launch, when no session teardown can interrupt it:

    ```js
    autoUpdater.autoInstallEvent = "onNextLaunch"
    ```

    With this set, any app quit records the downloaded update as pending instead of spawning the installer. On the next launch the updater fetches fresh update info from your update server, re-validates the cached installer against it (checksum, and code signature on Windows), verifies the pending version is still an installable change (newer than the running app — or a downgrade when `allowDowngrade` is enabled), then runs the installer silently and restarts the app. If validation fails or the version is no longer an installable change, the pending state is cleared and the app starts normally.

    Set `autoInstallEvent = "manual"` to disable automatic installation entirely (the downloaded update stays cached until you call `quitAndInstall()` yourself).

    A single quit can also be deferred without setting the property:

    ```js
    autoUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true, waitUntilNextLaunch: true })
    ```

    The next launch installs that update automatically, as with `"onNextLaunch"`, whatever `autoInstallEvent` is set to, except `"manual"`: then install it with `installPendingUpdateIfAvailable()`.

    You can also trigger the pending install explicitly (e.g. before opening your first window):

    ```js
    await autoUpdater.installPendingUpdateIfAvailable()
    ```

    The automatic install starts right after the app is `ready`, once your own `ready` handlers have run. Configure the updater (`autoInstallEvent`, `setFeedURL`, `addAuthHeader`, `requestHeaders`, `crossOriginHeaders`) before the app is `ready` or synchronously in a `ready` handler, not after an `await` in it. Its requests and redirects to another origin carry the headers that [`autoUpdater.crossOriginHeaders`](#crossoriginheaders) keeps, and fail without it. An explicit `installPendingUpdateIfAvailable()` call never runs at the same time as the automatic install: one waits for the other, and the update is installed once.

### Per-target behavior

The *automatic* install at startup only runs for targets that can install the pending update without an elevation/authentication prompt. Targets that always elevate to install (deb/rpm/pacman via pkexec/sudo, per-machine NSIS via UAC) skip the automatic path with a log message and keep the pending update — call `installPendingUpdateIfAvailable()` explicitly at a moment your app controls to install those.

| Target | Automatic install at next launch | Explicit `installPendingUpdateIfAvailable()` |
| --- | --- | --- |
| NSIS (per-user) | ✓ | ✓ |
| NSIS (per-machine, `isAdminRightsRequired`) | skipped — would show a UAC prompt at startup | ✓ (UAC prompt) |
| AppImage | ✓ | ✓ |
| tar.gz (`linux.tarGzAutoUpdate`) | ✓ | ✓ |
| deb / rpm / pacman | skipped — package managers always elevate (pkexec/sudo) | ✓ (auth prompt) |
| macOS | n/a — Squirrel.Mac stages updates natively and applies them on relaunch | resolves `false` |

electron-builder sets `isAdminRightsRequired` in the update info of every per-machine `nsis` and `nsis-web` build (`perMachine: true`), including assisted installers (`oneClick: false`) and builds with `differentialPackage: false`, so their updates are started with `elevate.exe` and skipped by the automatic install at launch.

A pending update is checked against the update info fetched on that launch: electron-updater picks the installer from it as a download would, installs the cached file only if it has that installer's checksum, and starts it with the `isAdminRightsRequired` of that update info. The pending cache can only make the automatic install at launch skip an update that it marks as per-machine, without fetching the update info; `installPendingUpdateIfAvailable()` installs it with the flag of the latest update info. An update check that reuses a downloaded update from the cache also takes `isAdminRightsRequired` from the update info it fetched. See [the migration notes](../migration/v27-runtime-changes.md#downloaded-updates-are-checked-again-before-they-are-installed).

When Windows refuses to start an NSIS update installer with `EACCES` (the installer asks for administrator rights) or `UNKNOWN` (a Windows error without a Node.js name, such as an AppLocker or WDAC rule that lets only administrators run the installer), electron-updater retries it through `elevate.exe` under the rule below; where that rule refuses `elevate.exe`, the install emits an `error` with the code `ERR_UPDATER_INSTALLER_ELEVATION_REFUSED`. An `ENOENT` start error (a missing installer) makes the install emit an `error` with the code `ERR_UPDATER_INSTALLER_START_FAILED`: a missing installer is neither started elevated nor opened with the shell. Any other start error is emitted unchanged. `quitAndInstall()` and the install on launch wait for the installer to start and quit only once it started, so the app keeps running when the start fails.

electron-updater runs `elevate.exe` (for `isAdminRightsRequired` and for the `EACCES` and `UNKNOWN` retry) only when the current user cannot modify it, its `resources` folder or the install folder of the app; it finds out by opening `elevate.exe` for writing without changing it and by creating and removing a file in each folder. Otherwise an update with `isAdminRightsRequired` is started directly and gets the rights of the app, never more. An app that runs with administrator rights (started with **Run as administrator**, an administrator's app on a machine with UAC turned off, or an app of the built-in Administrator account without Admin Approval Mode) installs it that way, without a UAC prompt. In an app that does not, Windows refuses to start the per-machine installer and the install fails with `ERR_UPDATER_INSTALLER_ELEVATION_REFUSED`. So an update cannot switch an app installed per user to a per-machine installation unless the app runs with administrator rights: users install a per-machine build with its installer. Install per-machine apps into a folder only administrators can write, e.g. under Program Files with `nsis.perMachine: true`. See [the migration notes](../migration/v27-runtime-changes.md#nsis-update-installer-start-and-elevate-exe).

:::note[Planned default change in electron-updater 8]
`autoInstallEvent` defaults to `"onQuit"`; `"onNextLaunch"` is planned to become the **default** in electron-updater 8 to resolve this class of session-end corruption once and for all. macOS is unaffected: Squirrel.Mac natively stages downloaded updates and applies them on relaunch, without a killable installer process (there `"onQuit"` and `"onNextLaunch"` behave identically).
:::

:::caution[Launching during an OS shutdown is a residual, best-effort-only race]
Deferring the install to the next launch moves the installer out of the session-end quit — the common [#7807](https://github.com/electron-userland/electron-builder/issues/7807) trigger — but it does not make the install itself atomic. If the user *launches* the app while the OS is already shutting down or rebooting (for example, right before a scheduled restart fires), the automatic startup install spawns the same detached NSIS/AppImage installer, and the OS can still terminate it mid-write.

The session-end guard does **not** cover this launch window: it is wired into the on-quit path only, and on a fresh launch the `shutdown` / `session-end` signal generally arrives *after* the startup install has already been spawned, so it cannot reliably win the race. The probability is very low — it requires a deferred update, a launch inside the shutdown window, *and* the OS killing the installer mid-write — and macOS is immune (Squirrel.Mac swaps the app bundle atomically). The only complete fix for NSIS/AppImage is an atomic install, which is out of scope for this feature.
:::

## macOS: apps the current user cannot replace {#macos-install-access}

On macOS, electron-updater downloads the update and hands it to Squirrel.Mac (Electron's native `autoUpdater`), which replaces the app bundle. What Squirrel.Mac does depends on whether the current user can write to the bundle and to the folder that holds it:

| The app bundle | What happens today | `installAccess().status` |
| --- | --- | --- |
| The user can write to the bundle and its folder (an app the user copied to `/Applications` as an administrator, or to `~/Applications`) | The update installs without a prompt | `writable` |
| The user cannot write to the bundle or its folder: an app that an MDM tool (Jamf, Intune) or an administrator installed, an app installed from a `pkg` (owned by `root`), or any app in `/Applications` for a standard user | When it gets the downloaded update (right after the download, or at `quitAndInstall()` with `autoInstallEvent: "manual"`), Squirrel.Mac shows the macOS authorization dialog ("An update is ready to install.") and asks for an administrator's name and password, then installs with administrator rights. A user who is an administrator can go on. A user who cannot enter an administrator's name and password can only cancel: nothing is installed, and the `error` event carries the authorization error (an `OSStatus` code), which does not say why it was asked | `administrator-required` |
| The bundle is on a read-only volume: started from the mounted disk image, or run by macOS from a read-only copy (App Translocation) because it was started from the Downloads folder | Squirrel.Mac installs nothing there. electron-updater does not download the update: `downloadUpdate` rejects with `ERR_UPDATER_MAC_READ_ONLY_VOLUME` (see [the migration note](../migration/v27-runtime-changes.md#macos-read-only-volume)) | `read-only-volume` |

The prompt is how administrators update a `pkg`-installed app, so electron-updater keeps it by default and logs a warning before the download. It cannot tell whether the current user is able to answer the prompt. The app decides:

```js
import { autoUpdater, MacUpdater } from "electron-updater"
// with CommonJS: const { autoUpdater, MacUpdater } = require("electron-updater")

if (autoUpdater instanceof MacUpdater) {
  // a build that an MDM tool or an administrator installs and updates: never show the administrator prompt
  autoUpdater.allowAdministratorPrompt = false

  // or ask first, for example to hide the update UI
  const { status, reason } = autoUpdater.installAccess()
  if (status !== "writable") {
    hideUpdateUi(reason)
  }
}
```

- **`autoUpdater.allowAdministratorPrompt = false`** (defaults to `true`): when the install would need an administrator, `downloadUpdate` (and the download that `checkForUpdates` starts with `autoDownload`) rejects with `ERR_UPDATER_MAC_INSTALL_NEEDS_ADMINISTRATOR` and emits `error`, before anything is downloaded or handed to Squirrel.Mac, so no prompt is shown. `update-available` is still emitted, so the app can tell the user that a new version exists and that updates for this install come from whoever installed it. It changes nothing for an install the user can replace.
- **`autoUpdater.installAccess()`** returns `{ bundlePath, status, reason }` for the running app without downloading or changing anything; it only asks the file system whether the user may write (`access(2)`), after Squirrel.Mac's rule: the user needs write access to the bundle and to its folder. With Squirrel.Mac's `SquirrelMacEnableDirectContentsWrite` user default the folder does not count, in Electron 44 and later only: the Squirrel.Mac of Electron 43 and earlier asks for an administrator for such a folder with the default as well. An answer it cannot get counts as `writable`, as in Squirrel.Mac. An access control list (ACL) that denies `delete_child` on the bundle or its folder is not detected: `installAccess()` reports `writable` there, and Squirrel.Mac can still ask for an administrator.

For such an install, the options are to deliver updates with the tool that installed the app (and set `allowAdministratorPrompt = false`, or not call `checkForUpdates` there), or to reinstall the app where the user can replace it: copied by that user from the disk image, for example to `~/Applications`.

## Debugging

You don't need to listen to all events to understand what's wrong. Just set `logger`.
[electron-log](https://github.com/megahertz/electron-log) is recommended (it is an additional dependency that you can install if needed).

```js
autoUpdater.logger = require("electron-log")
autoUpdater.logger.transports.file.level = "info"
```

Note that in order to develop/test UI/UX of updating without packaging the application you need to have a file named `dev-app-update.yml` in the root of your project, which matches your `publish` setting from electron-builder config (but in [yaml](https://www.json2yaml.com) format).
In latest version you need [force the updater](https://github.com/electron-userland/electron-builder/issues/6863) to work in "dev" mode:
```js
autoUpdater.forceDevUpdateConfig = true
autoUpdater.crossOriginHeaders = () => [] // required in dev runs too
```
:::note
If you see this in logs:
```
APPIMAGE env is not defined, current application is not an AppImage
```
you need to apply [this workaround](https://github.com/electron-userland/electron-builder/issues/3167#issuecomment-627696277) otherwise update won't continue:
```js
process.env.APPIMAGE = path.join(__dirname, 'dist', `app_name-${app.getVersion()}.AppImage`)
```
:::

But it is not recommended, better to test auto-update for installed application (especially on Windows). [Minio](https://github.com/electron-userland/electron-builder/issues/3053#issuecomment-401001573) is recommended as a local server for testing updates.

### Testing against a local update server {#local-update-server}

- **Loopback `http` works as is.** A feed on `localhost`, `127.0.0.0/8` or `::1` may use plain `http` with no opt-in, e.g. `url: http://localhost:8080` in `dev-app-update.yml` or the publish configuration.
- **Another machine (LAN host or VM)** is not loopback, so plain `http` to it fails with `ERR_UPDATER_INSECURE_FEED`. Either serve it over `https` with a certificate the test machine trusts (e.g. made with [mkcert](https://github.com/FiloSottile/mkcert), its root CA installed on that machine), or set [`autoUpdater.allowInsecureFeed = !app.isPackaged`](#allowinsecurefeed) for a dev run. An installed test build is packaged, so it needs `https`, or a loopback feed: keep `url: http://127.0.0.1:8080` in its publish configuration and forward that port on the test machine to the server (for example `netsh interface portproxy` on Windows, `socat` on Linux, or `ssh -L`).
- **A redirect from `https` to `http`** (other than to loopback) is rejected with `ERR_UPDATER_INSECURE_FEED`, and a redirect from another machine to a loopback host with `ERR_UPDATER_LOOPBACK_REDIRECT`: point the feed straight at the URL that serves the files.
- **Set [`autoUpdater.crossOriginHeaders`](#crossoriginheaders) in dev runs too.** `checkForUpdates()` rejects with `ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED` without it, unpackaged or not.

```ts
import { app } from "electron"
import { autoUpdater } from "electron-updater"

autoUpdater.crossOriginHeaders = () => []
autoUpdater.allowInsecureFeed = !app.isPackaged // only for an http feed on another machine
autoUpdater.forceDevUpdateConfig = !app.isPackaged // reads dev-app-update.yml
await autoUpdater.checkForUpdates()
```

For a local S3 server, see [Testing Auto-Update Locally with Minio](../tutorials/test-update-on-s3-locally.md).

## Compatibility

The generated `latest*.yml` uses the `files[]` metadata format. The legacy top-level `path`/`sha512` fields, which only electron-updater 1.x – 2.15.0 needs, are written only for an `electronUpdaterCompatibility` range that includes those versions.

The `electronUpdaterCompatibility` option sets the electron-updater compatibility semver range: the electron-updater versions your installed apps ship, which have to read the update files a build publishes (e.g. `>=7`, `>=6`, `>=1.0.0`). Can be specified per platform (e.g. `win.electronUpdaterCompatibility`). Defaults to `>=7`. The range decides:

* the [`.blockmap` format](#differential-updates-blockmap): the binary map for a range that includes only electron-updater 7 and later, the JSON map (with a build warning) for a range that includes earlier versions;
* the feed of an `r2` publish configuration in `app-update.yml`: `provider: r2` for a range that includes only electron-updater 7 and later, a `generic` feed on its `publicUrl` for a range that includes earlier versions, which read no `r2` feed (and for an app whose own electron-updater is 7.0.0-alpha.0 to 7.0.0-alpha.4, which read none either);
* the legacy fields emitted in addition to `files[]`: the top-level `path`/`sha512` and the Windows `sha2` checksum for ranges intersecting `<2.16.0`, and the old `latest-mac.json` for ranges intersecting `<2.0.0`.

The build fails when the app's own electron-updater is outside the range of a platform it builds (for example electron-updater 6 with the default `>=7`): upgrade it, or declare a range that includes it. The app's electron-updater is the one in `dependencies`, else in `devDependencies` (bundled by webpack, vite and the like), else, with two package.json files, in the development package.json.

Metadata format history:

* `1.0.0` latest-mac.json
* `2.15.0` path
* `2.16.0` files

:::warning[sha2-only metadata is deprecated]
Update metadata validated only by the legacy SHA-256 `sha2` checksum is deprecated: a build that writes it and an update validated with it log a warning, and **electron-updater 8 is planned to reject it (fail-closed)**. Avoid pinning `electronUpdaterCompatibility` to a legacy range unless you actually ship 1.x–2.15 clients.
:::

### electron-updater 7 needs an app built with electron-builder 27 {#electron-updater-7-needs-electron-builder-27}

Ship electron-updater 7 only in a release built with electron-builder 27. electron-builder 27 also builds apps that keep electron-updater 6 (`"electronUpdaterCompatibility": ">=6"`, see above), so upgrade electron-builder first, or both in the same release, never electron-updater alone.

On Windows, an app built with electron-builder 26 that ships electron-updater 7 rejects every NSIS and `nsis-web` update (`ERR_UPDATER_INVALID_SIGNATURE`) in two cases:

- A signed build without a `publisherName` setting: its `app-update.yml` holds the bare common name of the certificate. electron-updater 7 matches only a distinguished name, and takes the `publisherName` of `app-update.yml` over `autoUpdater.publisherName`.
- An unsigned build: its `app-update.yml` has no `publisherName`, and electron-builder 26 never writes `verifyUpdateCodeSignature: false`.

Installed copies of such a release cannot receive the release that would fix it: their users install it by hand. electron-builder 26.18.2 and later fail such a build when the app's package.json lists electron-updater in `dependencies`.

## Update security options

The `AppUpdater` settings below protect the update path. See the [Security & Hardening](./security.md#update-security-electron-updater) page for the full rationale.

The update manifest (`latest*.yml`) itself **is** cryptographically signed and verified before any download. Publishing a build that emits update metadata fails unless an Ed25519 signing key resolves; `updateManifest: false` is the only opt-out — see [Signed Update Manifests](./signed-update-manifests.md).

A channel file (`latest*.yml`) larger than 10 MiB fails the update check with `ERR_UPDATER_RESPONSE_TOO_LARGE`. Release feeds and provider API responses (such as the GitHub releases feed or a list of releases) are not limited, since their size grows with the release history. To allow larger channel files, set `maxUpdateInfoSize` (in bytes) in the `publish` configuration, which electron-builder writes into `app-update.yml` so installed apps use it, or `autoUpdater.maxUpdateInfoSize` in the app, which overrides it. Both take a positive integer, or `0` for no limit.

On Windows, an update whose manifest signature is not verified against an `updateManifestPublicKey` is installed only when the ProductVersion of its NSIS installer equals the `version` of `latest.yml` (electron-builder writes both from the app version); otherwise it fails with `ERR_UPDATER_INSTALLER_VERSION_MISMATCH`. The comparison is an exact string match: a hand-written `version: v1.2.3` does not match the ProductVersion `1.2.3`. This applies when the installer's signature is verified against a `publisherName` (of `app-update.yml`, else `autoUpdater.publisherName`), also to an update marked for install on next launch before it is installed — see [the v27 migration guide](../migration/v27-runtime-changes.md#nsis-update-installers-must-carry-the-updates-version).

A full download of an update file (installer, zip, Linux package or web package) stops with `ERR_UPDATER_DOWNLOAD_SIZE_EXCEEDED` as soon as it receives more bytes than the `size` the manifest declares for that file. A file without a numeric `size` in the manifest is not limited. electron-builder writes the `size` of the files it generates, except for an NSIS installer built with `nsis.differentialPackage: false` and the `nsis-web` installer itself (its package has a `size`). A differential download stops once it would write more than the declared `size`, and the update is then downloaded in full.

Changing a signing key or certificate that installs in the field already trust requires a transition release — see [Key Rotation](./key-rotation.md).

The downloaded update waits in the updater's `pending` cache directory until it is installed. Right before the installer or package is started (on quit, by `quitAndInstall()`, `install()` / `installAsync()`, or the install on next launch), NSIS, AppImage, deb, rpm and pacman updaters hash it again and compare it with the SHA-512 of the update info it was verified against, which is kept in memory and never read back from that directory. For an NSIS web installer, the web package is checked as well. NSIS also verifies the installer's signature again before `quitAndInstall()`, `installAsync()` or the install on next launch start it. The install on quit and the synchronous `install()` cannot wait for that check, so they rely on the hash, which ties the installer to the file whose signature was verified in this session. An installer cached by an earlier launch therefore has its signature, and then its ProductVersion, verified again before it is reused. If a check fails, the update is not installed. The updater removes it, so the next update check downloads it again, and emits an `error`: `ERR_UPDATER_UPDATE_FILE_CHANGED` when the file changed, `ERR_UPDATER_INVALID_SIGNATURE` when the signature is rejected. An update file whose update info has no `sha512` (or legacy `sha2`) checksum is not downloaded (`ERR_UPDATER_NO_CHECKSUM`). See [the migration notes](../migration/v27-runtime-changes.md#downloaded-updates-are-checked-again-before-they-are-installed).

With every built-in provider, electron-updater counts the values, mapping keys and string characters a `latest*.yml` reaches, a value shared through a YAML alias (`&name` / `*name`) each time it is referenced, and rejects the manifest with `ERR_UPDATER_INVALID_UPDATE_INFO` once the total exceeds 100000 (or the file's length, if that is larger). A manifest as electron-builder writes it (no aliases, only string keys) stays within the limit. See [the v27 migration notes](../migration/v27-runtime-changes.md#update-manifest-yaml-aliases-are-limited) for manifests that a tool of your own writes or rewrites.

### `disableWebInstaller` (defaults to `true`) {#disablewebinstaller}

NSIS **web** installers download the app package at install time. `AppUpdater.disableWebInstaller` defaults to **`true`**, so a web-installer update is loaded only when the app opts in.

Unless the flag is `false`, a web-installer update is rejected with `ERR_UPDATER_WEB_INSTALLER_DISABLED` — at download time (including an update already cached by a previous launch), before an [install on next launch](#install-on-next-launch-windowslinux), and at install time.

Installs made by an `nsis-web` installer carry a `resources/package-type` marker, and `NsisUpdater` then defaults the flag to `false` automatically. Set it yourself only for web-installer installs without that marker (installed by an installer from electron-builder 26 or earlier, or with a custom script) or when switching an app from `nsis` to `nsis-web`:

```ts
import { NsisUpdater } from "electron-updater"
const updater = new NsisUpdater()
updater.disableWebInstaller = false // only if you intentionally ship a web installer
```

Set it before the app is `ready`, e.g. right after creating the updater, or synchronously in a `ready` handler: a web-installer update marked for [install on next launch](#install-on-next-launch-windowslinux) is checked against the flag right after the app is ready, once your own `ready` handlers have run, and rejected (its pending-install marker cleared) while the flag is `true`.

A web update cached by a previous launch, or pending an install on next launch, is used only if its web package still matches the freshly fetched manifest; otherwise it is discarded. The `nsis-web` installer itself verifies the package electron-updater passes to it and installs its own copy — see [Web Installer](../nsis.md#web-installer). Once the app runs the version of that update, `NsisUpdater` removes the package from its `pending` cache directory at startup (app `ready`); the package of an update that is not installed yet, or whose install failed, is kept for the install or a retry. Because the manifest vouches for the web package, don't set `updateManifest: false` for `nsis-web` apps: [signed update manifests](./signed-update-manifests.md) cover its path, SHA-512 and size.

### `allowInsecureFeed` (defaults to `false`) {#allowinsecurefeed}

Every request electron-updater sends — the update feed (`app-update.yml` or `setFeedURL`), the update files, blockmaps, differential range requests and every redirect they follow — must use `https`. A request over plain `http`, including an `https` request redirected to `http`, fails with `ERR_UPDATER_INSECURE_FEED` before anything is sent to that URL. Requests to a loopback host (`localhost`, `127.0.0.0/8`, `::1`) are allowed over `http`, so a local test server can serve updates over `http`. A redirect to a loopback host, over `http` or `https`, from a URL that is not on one fails with `ERR_UPDATER_LOOPBACK_REDIRECT`, whatever `allowInsecureFeed` is: a loopback URL is followed only when every URL before it is on a loopback host. The same goes for the unspecified address (`0.0.0.0`, `[::]`), IPv4-mapped loopback (`[::ffff:127.0.0.1]`), `localhost.` and `*.localhost` names; another host name that resolves to a loopback address is not detected. electron-builder warns during the build when the feed written to `app-update.yml` (a `generic` or `custom` publish `url`, a `github` `protocol: "http"` or an `s3` `endpoint`) uses `http` to a host that is not loopback.

Serve your updates over `https`. `allowInsecureFeed` is meant for development, such as a [local test server](#local-update-server) on another machine: tie it to `app.isPackaged` so it cannot ship enabled.

```ts
import { app } from "electron"
import { autoUpdater } from "electron-updater"
autoUpdater.allowInsecureFeed = !app.isPackaged // plain http in dev runs only
```

A packaged app with `allowInsecureFeed` set logs a warning once, the first time it loads update info (an update check, or the validation of an update pending install at launch), linking [Update requests require https](../migration/v27-runtime-changes.md#update-requests-require-https). Over `http`, the update information and files are checked only by a [signed update manifest](./signed-update-manifests.md) and the code signature of the update. Set it to `true` in a packaged app only for a feed that cannot be served over `https`.

With `allowInsecureFeed`, a server's authentication challenge on a request that is neither `https` nor to a loopback host is cancelled without emitting [`login`](#event-login), as its authenticity cannot be determined, and electron-updater logs a warning the first time. A proxy's challenge, and a server's on a loopback request, reach `login` as on `https`. For your `login` handler to answer a server, serve the feed and the update files over `https`.

### `allowUnverifiedLinuxPackages` (defaults to `true`) {#allowunverifiedlinuxpackages}

`AppUpdater.allowUnverifiedLinuxPackages` (default **`true`**) controls GPG signature enforcement when installing `.rpm` auto-updates. Because electron-builder does not sign Linux packages itself, the default is permissive; if you sign your rpm packages, set it to **`false`** to have `dnf`/`yum` and `zypper` verify their signature (a bare `rpm` install cannot enforce it and logs a warning):

```ts
import { autoUpdater } from "electron-updater"
autoUpdater.allowUnverifiedLinuxPackages = false
```

It does not verify a `.deb`: `apt` checks no signature on a local `.deb` file (with `false` it only refuses dependencies from unauthenticated repositories), and `dpkg` checks none at all. The updater logs a warning when the flag is `false` for a deb update.

electron-builder does not sign rpm packages, so with `false` sign them yourself after the build (for example with `rpm --addsign`). Signing changes the files, so the `sha512` and `size` that the build wrote for them into the Linux update manifest (`latest-linux*.yml`) no longer match: update both for each signed file, then sign the manifest again with the key(s) the build signed it with. `electron-builder sign-update-manifest --rehash` does both (see [Re-signing after a file changed](./signed-update-manifests.md#re-signing-after-a-file-changed); where electron-builder cannot run, use the script in [Re-signing without electron-builder](./signed-update-manifests.md#re-signing-without-electron-builder)). Run [`electron-builder verify`](../cli.md#verify) before you upload. A build with an rpm target that writes update info warns when a file of the app (in `app.asar` or the app directory, not in `node_modules`) contains `allowUnverifiedLinuxPackages = false` (or its minified form `allowUnverifiedLinuxPackages=!1`) and the app ships an `electron-updater` that has the property.

### Linux update authenticity

electron-updater installs what `latest-linux.yml` describes once the download matches its `sha512`, and checks the package against it again right before the install; with `pkexec` or `sudo`, root checks the copy of the package it installs once more, after the authentication prompt, and an app that runs as root checks its copy the same way ([details](../migration/v27-runtime-changes.md#linux-update-checked-copy)). When the app embeds an update manifest public key (`updateManifestPublicKey` in `app-update.yml`, or set at runtime), that key is the trust anchor: a manifest it does not verify is rejected. Without a key (an app built with `updateManifest: false`, or by a build that needed no signing key and had none, such as one without a publish policy or one whose publish providers all set `publishAutoUpdate: false`; see [What a signed manifest does not cover](./signed-update-manifests.md#what-a-signed-manifest-does-not-cover)), verification is skipped with a warning and the feed — the first provider in `app-update.yml`, or the URL passed to `setFeedURL` — is the trust anchor: the `sha512` an update is checked against comes from that feed. Signed update manifests are required by default at build time, and electron-updater enforces them whenever the app embeds a key. What makes a Linux update authentic is a [signed update manifest](./signed-update-manifests.md), not a package-manager flag:

- **AppImage** has no package signature check at all.
- **deb** gets no package-level signature check, whatever `allowUnverifiedLinuxPackages` is set to (see above).
- **rpm** is verified by `dnf`/`yum` and `zypper` only if you sign your packages and set `allowUnverifiedLinuxPackages = false`. Your signing key must then be imported into the rpm keyring on the target system (`rpm --import`), or the update fails to install.
- **pacman** gets no package-level signature check: `pacman -U` is given no `.sig` file, so under the default `LocalFileSigLevel` nothing is checked. `allowUnverifiedLinuxPackages` has no effect on it.

To add a package-level check of your own for AppImage, deb or pacman updates, verify the downloaded file in [`verifyUpdateFile`](#custom-downloaded-file-verification).

Keep signed update manifests on for Linux apps (don't set `updateManifest: false`), and serve the feed over `https`: electron-updater rejects plain `http` update requests unless [`allowInsecureFeed`](#allowinsecurefeed) is set, and over `http` only a signed manifest protects the update.

Don't pre-authorize the update install. deb, rpm and pacman updates are installed as root through an elevation helper such as `pkexec` or `sudo`, which asks the user to authenticate. A polkit rule or a sudoers `NOPASSWD` entry that skips that prompt for the package manager lets any process running as the user install any package as root, not only electron-updater with your update. With `pkexec` and `sudo`, electron-updater runs `/bin/sh` as root to install the package, so such a rule does not apply to it; a rule for `/bin/sh` would let any process running as the user run any command as root. Where `sudo` elevates the install (no `pkexec`), it asks for the password on the app's terminal, which an app started from the desktop does not have: install `pkexec`, with a polkit authentication agent running in the session, for a graphical prompt.

### `autoUpdater.crossOriginHeaders` {#crossoriginheaders}

`autoUpdater.crossOriginHeaders` decides the request headers sent on each request and redirect to another origin than the update feed: a redirect to another origin (such as a feed that redirects to a CDN), a download or channel file (`latest*.yml`) on another origin, the blockmaps and differential range requests of such a download and their redirects, and a private GitHub release asset or GitLab release link on another origin. It is required: set it before the first check, and before the app is `ready` when an update can be installed at [the next launch](#install-on-next-launch-windowslinux).

A build that writes `app-update.yml` for an app that ships `electron-updater` warns when no file of the app (in `app.asar` or the app directory, not in `node_modules`, and not a source map) contains the string `crossOriginHeaders`. In a file that bundles `electron-updater` or `builder-util-runtime` into the app's own JavaScript (also when the bundler writes each package to its own chunk), their own code contains that string, so there only an assignment such as `autoUpdater.crossOriginHeaders = () => []` counts. If a dependency sets it for the app, or the app sets it another way (such as with `Object.assign`), check for updates once from a packaged build to confirm.

```typescript
crossOriginHeaders: CrossOriginHeadersCallback | null // null by default

type CrossOriginHeadersCallback = (headerNames: string[], hop: CrossOriginHop) => string[]
interface CrossOriginHop {
  readonly from: URL // the URL the headers are meant for: the update feed, or the URL that redirected
  readonly to: URL // the URL on the other origin
}
```

It gets the lowercase names of the request headers about to be sent, never their values, and returns the names of the ones to send (case-insensitive). The feed's own origin (`Provider.feedBaseUrl`) gets every header without asking it. Private GitHub's feed is the GitHub API (`api.github.com`, or the Enterprise `host`), whose asset URLs its release lookup, channel file and downloads use: they get every header, the token too, and the storage the API redirects a download to gets only what your callback keeps. `electron-updater` exports both types.

```typescript
import { autoUpdater } from "electron-updater"

// none of the app's headers go to another origin
autoUpdater.crossOriginHeaders = () => []
// a tenant header for your CDN, nothing for any other origin
autoUpdater.crossOriginHeaders = (headerNames, hop) => (hop.to.origin === "https://cdn.example.com" ? headerNames.filter(it => it === "x-tenant") : [])
```

- **Headers the updater builds.** The headers electron-updater sets for each request itself are sent whatever the callback returns: its default `User-Agent`, `Cache-Control`, the `Accept` it or the provider sets and, for differential downloads, `Range`. A `User-Agent` of your own from `requestHeaders` goes to another origin only when the callback keeps `user-agent`.
- **Headers it leaves out stay on the original origin**: `Authorization` from `addAuthHeader`, your `requestHeaders`, a provider's token (private GitHub, GitLab) and `x-user-staging-id`, which electron-updater sends with update info requests for [staged rollouts](#staged-rollouts).
- **Required, packaged or not.** Without a function, `checkForUpdates()`, `checkForUpdatesAndNotify()` and `downloadUpdate()` emit `error` and reject with `ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED` before any request, and so does each request or redirect to another origin, such as one of the install at launch of an update marked for the next launch, which keeps the update pending. An unpackaged app without `forceDevUpdateConfig`, whose `checkForUpdates()` otherwise skips the check and resolves `null`, gets the same error, so a missing callback shows up in development: set it in dev runs too.
- **Fails closed.** A callback that throws, or returns anything but an array of strings, fails that request, unsent, with `ERR_UPDATER_INVALID_CROSS_ORIGIN_HEADERS`. Its message holds no header value.
- **Read at each hop**, so a new function serves the next request.
- **Announces what it leaves out.** The first time a request to an origin goes without some of your headers or a provider's (never the updater's own), electron-updater logs a warning, once per origin, naming those headers and both origins (never a value), with a link to the migration guide.
- **Compare the whole origin** (`hop.to.origin`, scheme and port included), not `hop.to.hostname`, so an `http` URL or another port on the same host does not get your headers.

See [The app chooses the headers sent to another origin](../migration/v27-runtime-changes.md#cross-origin-headers).

#### When the update host changes its redirects {#cross-origin-host-changes}

Production updates can start failing with a 401 or 403, or a failed download, when the update host or its CDN starts redirecting to a new origin (a new CDN hostname or storage bucket): that origin gets only the headers your callback keeps for it.

- **Look at the warning.** electron-updater logs one, once per origin, naming the headers your callback left out for that origin and both origins.
- **Look at the hops.** The callback receives each hop: log `hop.from.origin` and `hop.to.origin` while testing (origins, not full URLs, whose query can hold a signed token). With `DEBUG=electron-builder`, the updater also logs a debug line for each cross-origin request naming the two hosts and the header names it sends, never their values.
- **Allow specific headers only for origins you trust**, keyed on `hop.to.origin`. Never return all of `headerNames`: that sends your credentials to whatever origin the host redirects to.

  ```typescript
  const allowed = new Map([["https://cdn.example.com", ["x-tenant"]]])
  autoUpdater.crossOriginHeaders = (headerNames, hop) => headerNames.filter(it => allowed.get(hop.to.origin)?.includes(it) ?? false)
  ```

- **Test against a staging feed** that redirects the way production will, before you roll out a new host, CDN or app release. Installed apps keep the callback they shipped with: until they update to a release that allows the new origin, keep serving them from an origin they allow, or from URLs that need none of your headers (such as pre-signed URLs).

### Linux elevation helpers

deb, rpm and pacman updates are installed as root by the system's package manager (`dpkg`, `apt`, `apt-get`, `dnf`, `yum`, `zypper`, `rpm` or `pacman`). electron-updater gets root in the first of these ways that applies. AppImage updates replace the AppImage file and are not elevated.

| Method | Used when | What the user sees | What the machine needs |
| --- | --- | --- | --- |
| None | the app runs as root | no prompt | nothing more |
| [`pkexec`](#linux-elevation-pkexec) (polkit) | `pkexec` is installed in `/usr/sbin`, `/usr/bin`, `/sbin` or `/bin` | polkit's authentication dialog, for each command of the install | a polkit authentication agent running in the user's session |
| [`sudo`](#linux-elevation-sudo) (classic sudo or sudo-rs) | `pkexec` is not installed there, and `sudo` is | sudo's password prompt where sudoers requires a password, for each command of the install: on the terminal the app was started from, or through an askpass helper (classic sudo only) | a sudoers rule that lets the user run any command as root, as an administrator's does, and a terminal or an askpass helper |

No other helper is used. `gksudo`, `kdesudo` and `beesu` take the install command as a single string and are not used (see [the migration note](../migration/v27-runtime-changes.md#linux-gksudo-kdesudo-and-beesu-are-not-used)), and helpers such as `doas` or `run0` are not looked for. The helper and the package manager are run by their absolute path in `/usr/sbin`, `/usr/bin`, `/sbin` or `/bin`; a copy in another directory, such as `/usr/local/bin` or `/opt`, is not used (see [the migration note](../migration/v27-runtime-changes.md#linux-update-elevation)). With `pkexec` and `sudo`, and in an app that runs as root, root installs a copy of the package that it checks first ([details](../migration/v27-runtime-changes.md#linux-update-checked-copy)). `pkexec` and `sudo` run the package manager without the app's environment (`pkexec` sets a minimal one, and sudo's default `env_reset` keeps only a few variables), so set a proxy that the package manager needs in its own configuration, such as `Acquire::http::Proxy` in `/etc/apt/apt.conf.d/` or `proxy=` in `/etc/dnf/dnf.conf`.

#### pkexec (polkit) {#linux-elevation-pkexec}

electron-updater runs each command of the install with `pkexec --disable-internal-agent`: `/bin/sh -c …` for the install of the checked copy, and the package manager itself for a repair that takes no package (`apt-get install -f -y`, `pacman -Sy`). To use it:

1. **Install `pkexec`:** the `pkexec` package on Debian and Ubuntu, the `polkit` package on Fedora, RHEL and Arch Linux.
2. **Run a polkit authentication agent in the session.** The agent shows the authentication dialog. Desktop environments such as GNOME and KDE Plasma start one; with a plain window manager, start one with the session, such as polkit-gnome, lxpolkit or mate-polkit. Without an agent, `pkexec` exits with `127` ("No authentication agent found"), and the update fails with an `ElevationDeniedError`.

With polkit's default policy, the dialog asks for authentication for each command of the install, and asks a user who is not an administrator for an administrator's password. For the install of the package, the dialog names `/bin/sh` (see [what users see](../migration/v27-runtime-changes.md#linux-update-checked-copy)).

#### sudo {#linux-elevation-sudo}

electron-updater runs each command of the install with `sudo -k`, in the same way, with classic sudo and with sudo-rs (the default `sudo` on Ubuntu since 25.10). `-k` makes sudo ignore the credentials it has cached and cache none, so where sudoers requires a password, sudo asks for it every time: a `dpkg -i` that `apt-get install -f` repairs asks twice, and a `pacman -U` retried after `pacman -Sy` asks three times. To use it:

1. **The user is an administrator in sudoers.** sudo runs `/bin/sh` for the install of the package and the package manager itself for a repair, so the user needs a rule that allows every command, such as the default `%sudo ALL=(ALL:ALL) ALL` on Debian and Ubuntu or `%wheel ALL=(ALL) ALL` on Fedora. sudoers entries that name only the package manager do not allow the install, and a rule for `/bin/sh` must not take their place (see [Linux update authenticity](#linux-update-authenticity)).
2. **Give sudo a way to ask for the password.** In an app started from a terminal, sudo asks on that terminal. An app started from the desktop has no terminal: classic sudo then asks through an askpass helper, a program that shows a password dialog and prints the password, named by `SUDO_ASKPASS` in the app's environment or by a `Path askpass /path/to/program` line in `/etc/sudo.conf`, while `DISPLAY` is set. sudo-rs uses an askpass helper only with `-A`, which electron-updater does not pass.

Where sudo cannot ask for the password, the password is wrong, or sudoers does not let the user run `/bin/sh`, sudo exits with `1`. For the install of the package, the update is not installed and fails with an error that names these requirements; a repair (`apt-get install -f -y`, `pacman -Sy`), for which sudo asks again, fails with sudo's own message. For a graphical prompt, install `pkexec` and run a polkit authentication agent.

#### Without pkexec or sudo {#linux-elevation-missing}

Where neither `pkexec` nor `sudo` is installed in `/usr/sbin`, `/usr/bin`, `/sbin` or `/bin`, the update is not installed: it fails with `ERR_UPDATER_ELEVATION_COMMAND_NOT_FOUND` (`sudo not found in /usr/sbin:/usr/bin:/sbin:/bin`). Install the distribution's `pkexec`, with a polkit authentication agent, for a graphical prompt, or its `sudo`. A `pkexec` or `sudo` in another directory, such as `/usr/local/bin`, is not used (electron-updater logs a warning for such a `pkexec`). A package manager that is in none of these directories fails the update with the same error; install it from the distribution's packages.

#### When the prompt appears {#linux-elevation-on-quit}

By default (`autoInstallEvent = "onQuit"`), a downloaded deb, rpm or pacman update is installed when the user quits, so the prompt appears after the windows have closed. If the user dismisses it, the app exits without the update. To ask at a better moment, install only when the user chooses to:

```js
autoUpdater.autoInstallEvent = "manual"

// from a "Restart to update" button: the prompt appears while the app runs, and the app quits only if the install succeeds
autoUpdater.quitAndInstall()
```

Or keep the install on quit and set `autoUpdater.cancelQuitOnInstallFailure = true`: a failed install then emits `error` and cancels the quit. The windows are already closed, so open one again in the `error` handler, or quit from there with `setImmediate(() => app.quit())`.

#### Which package manager installs the update {#linux-package-manager}

| Package | Installed with | If that fails |
| --- | --- | --- |
| deb | `dpkg -i`, or `apt install` where there is no `dpkg` | `dpkg`: `apt-get install -f -y` adds missing dependencies |
| rpm | the first found of `zypper`, `dnf`, `yum` and `rpm`; `rpm` ignores dependencies | the update fails |
| pacman | `pacman -U` | `pacman -Sy`, then `pacman -U` again |

To test another deb or rpm path, start the app with `ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER` set to `dpkg`, `apt`, `zypper`, `dnf`, `yum` or `rpm`.

#### What to check on your users' machines {#linux-elevation-checklist}

Updates of deb, rpm and pacman packages are elevated as described above. Machines with `pkexec`, `sha512sum` and the package manager in the system directories, room for one copy of the package in `/var/tmp`, and a polkit authentication agent in the session need nothing more. Before you ship an update, check your users' machines for the following:

- **`gksudo`, `kdesudo` or `beesu`, and no `pkexec`:** these helpers are not used, so `sudo` elevates the update. In an app started from the desktop, classic sudo can ask for the password only through an askpass helper, and sudo-rs cannot ask at all. Have your users install `pkexec` and run a polkit authentication agent (see [the migration note](../migration/v27-runtime-changes.md#linux-gksudo-kdesudo-and-beesu-are-not-used)).
- **`gksudo` or `kdesudo`, and `pkexec`:** `pkexec` elevates the update, and polkit's authentication dialog needs a polkit authentication agent running in the session.
- **A helper or package manager outside the system directories**, such as in `/usr/local/bin`, `/opt` or the home directory: it is not used. Install the distribution's package (see [the migration note](../migration/v27-runtime-changes.md#linux-update-elevation)).
- **No `sha512sum`, or no room for one copy of the package in `/var/tmp`:** root cannot check its copy, and the update is not installed (see [the migration note](../migration/v27-runtime-changes.md#linux-update-checked-copy)).
- **Users who update with `sudo`** enter their password for each command of the install where sudoers requires one, as described [above](#linux-elevation-sudo).

### Linux tar.gz {#linux-targz}

An app that users extract from a `tar.gz` archive into a folder of their own (such as `~/Applications` or `~/.local/opt`), without root, can be updated by electron-updater's `TarGzUpdater`. It is opt-in:

```yaml
linux:
  target: [AppImage, tar.gz]
  tarGzAutoUpdate: true
publish:
  provider: github
```

With `linux.tarGzAutoUpdate` and `publish` configured, the `tar.gz` archive contains `resources/app-update.yml`, `resources/package-type` (`tar.gz`) and `resources/package-files.json` (the list of everything in the archive), and it is added to `latest-linux.yml` (`latest-linux-arm64.yml`, ...) next to the AppImage, deb, rpm or pacman file of the same build. The archive is always listed last. Each install picks its own file: an AppImage keeps updating from the AppImage, a tar.gz install from the archive. Keep publishing every format that your users have installed: when a release has no AppImage, the electron-updater 6 of an installed AppImage downloads the archive instead. The other targets of the build do not ship this package type. Without the option the archive is built as before.

The `TarGzUpdater` is in electron-updater 7.0.0-alpha.18 and later. An older one picks the `AppImageUpdater` for such an install and fails, so the build fails when the app's own electron-updater is older: upgrade it, or remove the option. The option takes effect only when [`electronUpdaterCompatibility`](#compatibility) includes no version before 7, as the default `">=7"` does. With a range that includes electron-updater 6, such as `">=6"`, or that names an older 7.0.0 prerelease, such as `">=7.0.0-alpha.17"`, the build warns and builds the archive without the update files. The archive's file name has to end with `.tar.gz` (an `artifactName` that ends with `.tgz` fails the build).

How an update is installed:

1. The archive is downloaded and verified as any update: its `sha512`, a [signed update manifest](./signed-update-manifests.md) where configured, and `verifyUpdateFile`. The install is the whole folder that contains the running executable, resolved through symbolic links: everything in that folder is replaced by the update. So the folder must hold the app and nothing else: when it holds a file or folder that `resources/package-files.json` does not list (the archive was extracted straight into `~/Downloads`, a user or the app put a file next to the executable), nothing is downloaded or installed, and the update fails with `ERR_UPDATER_TAR_GZ_INSTALL_HAS_OTHER_FILES`, which names some of those files. An app that writes into its own folder can therefore not be updated this way: keep its data outside, for example in `app.getPath("userData")`, which is outside it by default. Changes to the app's own files are not kept. Before the download, electron-updater checks that the user can write to the folder that contains the install. When they cannot (an administrator's folder under `/opt`, a read-only mount), the download fails at once with `ERR_UPDATER_TAR_GZ_INSTALL_NOT_WRITABLE`. Use the deb, rpm or pacman target for those installs. These installs are refused before the download too:
   - an install that belongs to another user, such as one extracted or updated with `sudo`, or that is a mount point such as a container volume (`ERR_UPDATER_TAR_GZ_INSTALL_NOT_WRITABLE`);
   - an install directly in a folder that every user can write to, such as `/tmp`, where another user could replace the app during the update (`ERR_UPDATER_TAR_GZ_INSTALL_SHARED_FOLDER`);
   - an install whose `chrome-sandbox` was given to root with the setuid bit by hand, which Chromium needs where the system does not let users create namespaces (as Ubuntu 24.04 does by default): the update could not have it, and the updated app would not start (`ERR_UPDATER_TAR_GZ_SETUID_SANDBOX`). Use a deb package, which sets it up, for these systems.
2. When the update is installed, the archive is checked again and extracted by electron-updater itself (no `tar` command) into a hidden staging folder next to the install, `.<install folder>.update-XXXXXX`. An entry with an absolute path or a `..` segment, a hard link to a file outside the staging folder, a symbolic link that leads outside the app folder that becomes the install at any step of its resolution (checked by real path once all entries are written, so a later entry cannot redirect it, and also for a link whose target does not exist), a device file or FIFO, and an archive that is larger than 4 GiB once decompressed or has more than 1,000,000 entries fail the install with `ERR_UPDATER_INVALID_UPDATE_FILE`, as does an archive without the app's executable as an executable file for the machine's architecture (or a script). Setuid, setgid and sticky bits are dropped from files and directories, and so is write access for the group and others. Everything is written to the disk before the app is replaced. The install on quit (`autoInstallEvent: "onQuit"`) decompresses the archive in memory, because the app exits right after it (so on a 32-bit system, where a buffer holds about 1 GiB, that is its limit); `quitAndInstall()` and the install at launch stream it.
3. A small `/bin/sh` script, started detached, waits for the app to exit (up to 2 minutes, without killing it), renames the install folder to `<install folder>.old` and the extracted app to the install folder. When the second rename fails, the first one is undone and the installed version stays. The folder keeps its name: an install in `~/Applications/MyApp-1.0.0` contains 1.0.1 after the update. The script removes nothing of the user's: when a `<install folder>.old` that electron-updater did not create exists, the update is not downloaded or installed and fails with `ERR_UPDATER_TAR_GZ_PREVIOUS_VERSION_KEPT`.
4. Unless `isForceRunAfter` is `false`, the script starts the new version with the arguments the app was started with (as Electron's `app.relaunch()` does) and `--updated` (once, also after several updates), and with the app's `PATH` (the script's own commands run with `PATH=/usr/bin:/bin`). When the update could not be put into place, it starts the installed version.
5. The next start of the app (once the updater is created) removes `<install folder>.old`, when it was made by this update and still holds nothing but the app, and staging folders older than 10 minutes, which updates that did not complete left.

The swap runs as a shell script rather than as Node with `ELECTRON_RUN_AS_NODE`, which an app built with the `runAsNode` [fuse](../configuration.md) disabled would ignore and start itself instead. When the script fails, it writes why to `tar-gz-swap.log` in the updater cache directory. Differential downloads are not supported for `tar.gz` (a gzipped archive changes throughout after a small change): every update downloads the whole archive.

## Staged Rollouts

Staged rollouts allow you to distribute the latest version of your app to a subset of users that you can increase over time, similar to rollouts on platforms like Google Play.

Staged rollouts are controlled by the `stagingPercentage` field of your `latest.yml` / `latest-mac.yml` (channel update info file), which electron-builder does not write itself.

```yml
version: 1.1.0
files:
  - url: TestApp Setup 1.1.0.exe
    sha512: Dj51I0q8aPQ3ioaz9LMqGYujAYRbDNblAQbodDRXAMxmY6hsHqEl3F6SvhfJj5oPhcqdX1ldsgEvfMNXGUXBIw==
    size: 62021782
stagingPercentage: 10
```

Update will be shipped to 10% of userbase.

:::warning[Sign `latest.yml` again after changing `stagingPercentage`]
electron-builder [signs update manifests](./signed-update-manifests.md) by default, and `stagingPercentage` is [covered by the signature](./signed-update-manifests.md#what-is-signed). Adding or changing it in a signed `latest.yml` by hand, without signing the file again, makes every install that embeds the public key reject the manifest with `ERR_UPDATER_MANIFEST_SIGNATURE_INVALID`: the release then reaches none of your users instead of 10% of them. The same applies to every later change, such as raising the percentage or setting it to `0` to pause the rollout. Only an unsigned manifest (`updateManifest: false`) can be edited by hand.
:::

To set or change the percentage of a signed release, sign `latest.yml` again with the key(s) the release was signed with before you upload it. Edit `stagingPercentage`, then run [`electron-builder sign-update-manifest`](./signed-update-manifests.md#re-signing-a-published-manifest) from the project directory; it takes the key(s) from the same configuration and environment variables as the build:

```sh
npx electron-builder sign-update-manifest dist/latest.yml
```

Where electron-builder cannot run, the script in [Re-signing without electron-builder](./signed-update-manifests.md#re-signing-without-electron-builder) signs it with the same key(s); it takes the `sha512` and `size` of every listed file from the release's files, so run it where they are next to `latest.yml`.

Then upload the signed `latest.yml`. While the build output is still at hand, [`electron-builder verify`](../cli.md#verify) checks it against the key the packaged app embeds, and the files it lists against the artifacts.

Pausing a rollout this way does not withdraw the earlier signed `latest.yml`: it has no expiry and cannot be revoked, so every install still below that version accepts it again, with its earlier percentage, when the feed serves it (see [What a signed manifest does not cover](./signed-update-manifests.md#what-a-signed-manifest-does-not-cover)).

If you want to pull a staged release because it hasn't gone well, you **must** increment the version number higher than your broken release.
Because some of your users will be on the broken 1.0.1, releasing a new 1.0.1 would result in them staying on a broken version. A higher version supersedes the broken release but does not revoke its signed `latest.yml`, which installs still below 1.0.1 accept if it is served again.

## File Generated and Uploaded in Addition

### Update metadata files {#update-metadata-files}

The build writes a metadata file next to the artifacts, and the updater reads the one of its platform (on Linux, also of its architecture):

| Platform | Architecture | File |
|---|---|---|
| Windows | all | `latest.yml` |
| macOS | all | `latest-mac.yml` |
| Linux | `x64` | `latest-linux.yml` |
| Linux | `arm64` | `latest-linux-arm64.yml` |
| Linux | `armv7l` | `latest-linux-arm.yml` |
| Linux | `ia32` | `latest-linux-ia32.yml` |

`latest` is the channel: a beta can have a `beta.yml` or `beta-mac.yml` instead (see [Release Using Channels](../tutorials/release-using-channels.md)). With `publishAutoUpdate: false` in the `publish` configuration, no metadata file is written.

### Several architectures {#several-architectures}

Windows and macOS have one metadata file for all architectures, and electron-builder fills it only with the artifacts of the current run. If you build x64 and arm64 in separate runs or CI jobs, the second upload of `latest.yml` or `latest-mac.yml` replaces the first, and the other architecture gets the wrong file or no update. The same happens on Linux when you build two targets of one architecture, such as `AppImage` and `deb`, in separate runs.

**Build all architectures of a platform in one run.** Their files are then listed together, and the updater picks the one for its architecture. On Windows, NSIS makes one installer for all architectures by default. On macOS, a `universal` build works too.

```sh
electron-builder --mac --x64 --arm64 --publish always
electron-builder --win --x64 --arm64 --publish always
```

If they have to be built separately, use one of these:

- **Merge the metadata.** Build each architecture with `--publish never` and collect the artifacts in one directory. Copy the `files` entries of one `latest-mac.yml` (or `latest.yml`) into the other, and [sign it again](./signed-update-manifests.md#re-signing-a-published-manifest). Do this for every channel file the builds wrote, such as `beta-mac.yml`. The merged file looks like this:

  ```yaml
  version: 1.1.0
  files:
    - url: MyApp-1.1.0-mac.zip
      sha512: ...
      size: 98123456
    - url: MyApp-1.1.0-arm64-mac.zip
      sha512: ...
      size: 94123456
  ```

  The updater tells the files apart by the architecture in their name, so keep `arm64` in it. Then upload everything once, with the merged file of each channel (with a `generic` server, upload the files yourself):

  ```sh
  electron-builder publish -p always -f dist/*.dmg dist/*.zip dist/*.blockmap dist/latest-mac.yml
  ```

  Without `-p always`, nothing is uploaded to GitHub if the release does not exist yet and the build is not on a tag.

- **Use a channel per architecture**, with `"channel": "${channel}-${arch}"` in the `publish` configuration. The builds then write `latest-x64.yml` and `latest-arm64.yml` (macOS: `latest-x64-mac.yml` and `latest-arm64-mac.yml`), and each app reads its own. Installed apps built without it still read `latest.yml`. If the app sets `autoUpdater.channel`, the value needs the architecture too (`beta-arm64`). With GitHub this works for stable releases only.

On Windows, set `nsis.buildUniversalInstaller: false` for both: otherwise the installers of separate runs have the same file name.

### Differential updates: `.blockmap`

For targets that support differential (delta) updates (NSIS on Windows and the macOS update zip; AppImage embeds its map in the binary), electron-builder publishes a **block map** next to the artifact: a list of content-defined blocks and their hashes. electron-updater compares the new map with the one of the installed version and downloads only the byte ranges that changed, using HTTP `Range` requests.

One `<artifact>.blockmap` is published per artifact. Its format follows [`electronUpdaterCompatibility`](#compatibility), since the map is read by the updater already installed in your users' apps:

* `"v3"` (the default when `electronUpdaterCompatibility` includes only electron-updater 7 and later, as the default `>=7` does): an uncompressed binary map that electron-updater fetches in parts with `Range` requests. It carries the blocks in a three-level layout (a small table of *super-groups*, a table of *groups* of blocks, then one 10-byte record per block), so the updater reads the super-group table, compares it with its cached previous map, fetches only the group entries of the super-groups that changed, compares those, and finally fetches only the records of the groups that changed. The map cost of an update therefore grows with the change, not with the installer size, which is what makes 512 B blocks inside `app.asar` affordable. The one part that grows with the installer is the first request: to save a round trip it also fetches the group table (16 bytes per group) while the two tables fit in 32 KiB, a map of up to about 2,000 groups.
* `"v2"` (the default when the range includes electron-updater 6 or earlier): the gzipped JSON map (~16 KiB blocks) every electron-updater release reads. It is downloaded in full on every update, a fixed cost of roughly 20 bytes per block of the installer. The build warns that it writes this format and why.

![Block map file layout: header, super-group and group tables and 10-byte block records, with content-defined groups](/img/blockmap-v3-format.svg)

The `blockmap` option overrides the choice: `"v2"` always writes the JSON map, `"v3"` the binary map (the build fails when `electronUpdaterCompatibility` includes electron-updater versions before 7), and `"latest"` the newest format the range allows, so that a future format is picked up without a config change.

Compatibility: electron-updater tells the two formats apart by the file's first bytes, so `latest.yml` is the same for both. electron-updater before 7.0 cannot read `"v3"`: an app still on electron-updater 6 that receives a release with a binary map falls back to a full download once ("Cannot download differentially, fallback to full download"), and the update it installs brings an updater that can. From electron-updater 6.8.10 the next update is differential again when the artifact name includes `${version}`, as the default names do; 6.8.9 and earlier leave the old block map in their cache, which can make the next update a full download too. With an artifact name without the version (e.g. `"${productName} Setup.${ext}"`) the transition costs two full downloads: electron-updater 6 caches no map for the release it could not read, and the URL electron-updater 7 derives for the installed version's map (the new map's URL with the version replaced) is then the new map's own, so the next update is downloaded in full as well and caches its map ("…because the artifact name has no version: downloading the full update"); the update after it is differential. Block maps embedded in an artifact (AppImage, the NSIS web installer's app package) are always `"v2"`.

Switching formats between two releases (for example raising `electronUpdaterCompatibility` to `>=7` in an app that wrote `"v2"` maps, or going back to `"blockmap": "v2"`) does not cost a full download with electron-updater 7. Both formats come from the same content-defined chunker and the same blake2b block digest: a `"v2"` map stores the whole digest and a `"v3"` map its first 8 bytes, so electron-updater compares a cached map of one format with the new map of the other by those 8 bytes, without reading or re-hashing the installed file ("Block map format changed (old: v2, new: v3): comparing the blocks by the v3 block hashes both maps carry", at `info`). The new map is downloaded whole that once, and the next update fetches it in parts. Blocks are cut the same way in both formats except inside a stored member: with `nsis.differentialPackage: "store-asar"`, `"v3"` cuts the stored `app.asar` into 512 B to 2 KiB blocks where `"v2"` used 4 to 16 KiB ones, so that first update downloads the stored asar whole and copies everything else. A `"v2"` map whose checksums are not the digests electron-builder writes is not compared, and that update is downloaded in full ("…cannot be compared with a v3 map…: downloading this update in full"). A future format under `"latest"` may cost one full download as well.

Compressed artifacts: a differential NSIS package (7z, non-solid, 1 MB dictionary) and a macOS zip (each file deflated on its own) are cut into the same 8/16/32 KiB blocks in both formats; only stored bytes get finer `"v3"` blocks. Compressed bytes change from the edit to the end of the compressed stream they belong to (one file of a zip, one 4 MB LZMA2 block of the package, or the whole deflated `app.asar` of a macOS zip), whatever the block size, so `"v3"` downloads the same data for them as `"v2"`. What it changes is the map: about 10 bytes per block instead of about 22 for incompressible content, and only its changed parts are fetched. That is why `"latest"` and the default write `"v3"` for compressed artifacts too. To make app-code updates small, store the asar (below) rather than changing the block map format.

```json
{
  "electronUpdaterCompatibility": ">=7",
  "blockmap": "v3"
}
```

The `"v3"` format pays off most for app-code changes when the asar is stored uncompressed and laid out so that a small edit does not shift the rest of the archive:

```json
{
  "nsis": { "differentialPackage": "store-asar" },
  "asar": { "contentAlignment": 512 }
}
```

`nsis.differentialPackage: "store-asar"` stores `resources/app.asar` uncompressed in the differential package (so a one-line change maps to a few changed blocks instead of a re-compressed archive), and `asar.contentAlignment` pads file contents inside the asar so that a file growing by a few bytes does not move the offsets of every later file. The `"v3"` format additionally starts a new block at every packed file of the stored asar, so an edit inside one file never touches a block of its neighbour, and in a build that writes it the 7z header of every differential package is stored as is and chunked on its own, so the CRCs that change with each build cost a few hundred bytes instead of the package's last block (a `"v2"` build packages exactly as electron-builder 26 did). With all of that, the `"v3"` rows of the repository benchmark (`test/src/differentialOneLineBenchTest.ts`) bring a one-line change in a 32 MB asar down to about twenty kilobytes on the wire, most of it the first request of the map.

![What electron-updater fetches for a "v3" block map: header and super-group table, the entries and records of what changed, then the changed data ranges; any failure falls back to a full download](/img/blockmap-v3-update-flow.svg)

How this compares with per-version delta packages (Squirrel, Velopack): those frameworks compute a binary patch between two specific releases on the build machine and publish one delta file per consecutive version pair, which a client applies in sequence from the exact release it has installed. The patch itself is small (a zstd `--patch-from` diff of a one-line change is a few kilobytes), but every release pair needs its own artifact, a client that skipped releases applies several of them, and the old release must still be present in full. A block map describes a single artifact independently of any previous version: one `.blockmap` per installer serves updates from any older version, the server only needs HTTP `Range` support, and the cost of an update is a handful of kilobytes of map plus the changed blocks. The repository benchmark reports both side by side for the same synthetic app.

![Per-version delta packages versus block maps: what is published, what a client downloads, measured bytes for the same edits](/img/blockmap-v3-vs-delta.svg)

electron-updater also downloads through small gaps between changed ranges (copy gaps below 8 KiB are fetched rather than copied, saving one request per gap on hosts such as GitHub or S3 that serve a single range per request) and never puts more than 200 ranges into one `multipart/byteranges` request (Apache's default `MaxRanges`).

A block map may be at most 1/16 of the update's size, no less than 8 MiB and no more than 64 MiB (64 MiB when the update's size is not known); a `"v2"` map, or one embedded in an artifact, is measured unzipped, and a block map's download stops as soon as it passes the limit. With a larger map, or a `"v3"` map that describes a file of another size than the update, the update is downloaded in full.

#### Which electron-updater updates differentially from which format {#blockmap-compatibility}

The rows are the electron-updater of the installed app, the one that downloads the update. The columns are the format of the installed release's `.blockmap` and of the update's. *Differential* means only the changed blocks are downloaded; *full download* means the differential attempt is abandoned and the whole update file is downloaded and installed. No combination fails the update. The numbers refer to the notes below the table.

| Installed electron-updater | `"v2"` → `"v2"` | `"v3"` → `"v3"` | `"v2"` → `"v3"` | `"v3"` → `"v2"` |
| --- | --- | --- | --- | --- |
| 6.x and earlier, and 7.0.0-alpha.0 to 7.0.0-alpha.12 | Differential (5) | Not built (1) | Full download, once (2) | Not built (1) |
| 7.0.0-alpha.13 | Differential | Differential, the map fetched in parts | Full download, once (3) | Full download, once (3) |
| 7.0.0-alpha.14 and later | Differential | Differential, the map fetched in parts | Differential (4) | Differential (4) |

1. These versions read only the JSON map, and a build that writes binary `.blockmap` files fails when the app's own electron-updater is older than 7.0.0-alpha.13 (see [Compatibility](#compatibility)), so a release with a `"v3"` map does not ship one of them. The build does not check an electron-updater it cannot find: one that neither the app's package.json nor the development package.json declares (a dependency of a workspace or wrapper package), or one declared as `catalog:` or `workspace:` that cannot be resolved from the project directory (not installed, or its `exports` map hides its package.json). Such an app would download every update in full.
2. The binary map is not gzipped JSON, so reading it fails and the update is downloaded in full ("Cannot download differentially, fallback to full download"). The release it installs ships an electron-updater that reads the binary map; the paragraph on compatibility above says when the update after it is differential.
3. 7.0.0-alpha.13 reads both formats but compares only maps of one format: `ERR_UPDATER_BLOCKMAP_FORMAT_CHANGED`, logged once at `info`, then a full download. The new map is cached, so the next update is differential.
4. The blocks are compared by the 8-byte hash both formats carry, and the new map is downloaded whole that once. A `"v2"` map whose checksums are not the blake2b digests electron-builder writes cannot be compared: that update is downloaded in full (`ERR_UPDATER_BLOCKMAP_FORMAT_CHANGED`, at `info`), and the next one is differential. With `nsis.differentialPackage: "store-asar"` the two formats cut the stored asar into different blocks, so that one update downloads the stored asar whole and copies the rest (see above).
5. On macOS, electron-updater before 6.3.0 (6.2.0 excepted) has no differential download for the update zip and downloads it in full, whatever the format.

The table is about the format only. A *differential* cell still needs what every differential update needs: the previous installer or zip in the updater's cache, a server that answers `Range` requests, and a block map within the size limit above. Two format-specific cases:

* With a cached `"v3"` map, a failed `Range` fetch of the new map (a host or CDN that mishandles `Range`) makes electron-updater download the new map whole, and the update stays differential.
* Without a cached map (for example the first update after an NSIS install, or the second one on macOS, whose first update is downloaded in full because no `update.zip` is cached yet), both maps are downloaded whole, the new one first, whatever their formats.

The formats above are those of the separate `.blockmap` file of an NSIS installer and of a macOS update zip. A block map embedded in an artifact (AppImage, the NSIS web installer's app package) is always `"v2"`, which every version in the table reads.

Where the boundaries come from: 7.0.0-alpha.13 is `BINARY_BLOCK_MAP_MIN_UPDATER_RELEASE` in `packages/app-builder-lib/src/util/electronUpdaterCompatibility.ts`, the release the build check and `test/src/packageMetadataTest.ts` hold the app's electron-updater to; the cross-format comparison is in the 7.0.0-alpha.14 entry of the electron-updater changelog. The cells of the electron-updater 7 rows are the cases of `test/src/updater/blockmapFormatTest.ts` (run against the current electron-updater; the 7.0.0-alpha.13 behavior is read from that release's source). The first row is read from the sources of electron-updater 4.6.5, 5.3.0, 6.0.0, 6.6.5, 6.8.12 and 7.0.0-alpha.12, which parse every block map as gzipped JSON; it was not run against those releases. Before 6.2.0 only the NSIS updater reads block maps; the macOS boundary of note 5 is read from `MacUpdater.ts` in 6.1.9, 6.2.0, 6.2.1 and 6.3.0.

#### Measured download sizes {#blockmap-measurements}

What a client downloads for one small change in `app.asar`, per `blockmap` format, package layout and asar layout. Bytes are the changed data ranges plus the block map bytes the updater fetches (the whole map for `"v2"`, the changed parts for `"v3"`), without HTTP headers.

| `blockmap` | `nsis.differentialPackage` | asar layout | One line edited, same length | One line, +7 bytes | One line, +600 bytes | New 2 KB file |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| `"v2"` | `true` (compressed) | default | 1,106,667 | 2,866,631 | 2,952,059 | 6,706,425 |
| `"v3"` | `true` (compressed) | default | 1,099,559 | 2,860,801 | 2,946,273 | 6,701,595 |
| `"v2"` | `"store-asar"` | default | 100,563 | 413,961 | 450,074 | 444,549 |
| `"v3"` | `"store-asar"` | default | 21,273 | 342,137 | 342,686 | 367,355 |
| `"v2"` | `"store-asar"` | `contentAlignment: 512` | 101,304 | 138,585 | 452,450 | 447,004 |
| `"v3"` | `"store-asar"` | `contentAlignment: 512` | 19,911 | 20,835 | 344,309 | 367,367 |
| `"v2"` | `"store-asar"` | `stableLayout` + `contentAlignment: 512` | 101,304 | 138,585 | 170,888 | 108,452 |
| `"v3"` | `"store-asar"` | `stableLayout` + `contentAlignment: 512` | 19,911 | 20,835 | 38,547 | 25,140 |

The block map itself, for the same packages:

| `nsis.differentialPackage` | Package (full download) | `"v2"` map: blocks, file size | `"v3"` map: blocks, file size | `"v3"` map bytes fetched, over the four edits |
| --- | ---: | ---: | ---: | ---: |
| `true` (compressed) | 8,328,153 | 395, 9,141 | 396, 4,242 | 3,188 to 4,246 |
| `"store-asar"` | 36,103,374 | 3,367, 74,103 | 28,148, 294,078 | 18,108 to 19,924 |
| `"store-asar"`, `contentAlignment: 512` | 36,874,225 | 3,410, 74,714 | 28,363, 296,196 | 17,556 to 20,668 |

The package and the map sizes are those of the first edit's release (one line edited, same length); the last column is the span over all four edits, each fetched from the map of its own release, so its upper end is not a share of the file size shown. Of the bytes fetched from the stored package's `"v3"` map, about 16 KB are the first request: the header, the 41 super-groups and the table of its 740 groups.

Reading the numbers:

* Storing the asar is what makes an app-code update small; the format then decides how small. Compressed, a one-line edit re-downloads 1.1 to 3.0 MB of this 8.3 MB package in either format (6.7 MB when a 2 KB file is added), and the binary format saves 5 to 7 KB.
* A `"v2"` map is downloaded whole on every update, so the 74 KB map of the stored package is most of the 100 KB a same-length edit costs. The `"v3"` map of the same package is four times larger as a file (294 KB, for 512 B to 2 KiB blocks in the asar), but an update fetches 18 to 21 KB of it.
* Without `contentAlignment` or `stableLayout`, an edit that changes a file's length moves every later file, and more than 320 KB of the 789 KB asar header is downloaded again in both formats. `contentAlignment: 512` absorbs growth inside a file's padding (+7 bytes); `stableLayout` also keeps the other files in place when a file outgrows its slot or a file is added.
* The price of `"store-asar"` is the full download: 36.1 MB instead of 8.3 MB here, paid by a new install and by every update that falls back to a full download. `contentAlignment: 512` adds 2.2 % to this asar.
* An update without a cached map downloads the old and the new map whole: 2 × 294 KB for the stored package with `"v3"`, 2 × 74 KB with `"v2"`.

A second benchmark changes several files at once and measures the stored asar alone with the `"v3"` map (a 25 MB asar with 1,962 files; ten consecutive releases that each grow 5 files, add 4, remove 2 and edit 3, every release laid out against the previous one). Bytes include 120 B per `Range` request:

| asar layout | Mean download per update | Largest update | asar size after 10 releases |
| --- | ---: | ---: | ---: |
| default | 572.1 KB | 577.1 KB | +0.09 % |
| `contentAlignment: 512` | 559.3 KB | 580.4 KB | +2.03 % |
| `stableLayout` | 98.9 KB | 110.9 KB | +0.87 % |
| `stableLayout` + `contentAlignment: 512` | 90.2 KB | 99.8 KB | +2.32 % |

Method and input, so the numbers are not read as more than they are:

* Measured on Linux with Node.js 22 at commit `c173e170b` of the repository: electron-updater 7.0.0-alpha.16 plus the change that makes the first `"v3"` request also fetch the group table. An electron-updater up to 7.0.0-alpha.16 fetches about 13 KB less of the stored package's `"v3"` map per update, in more requests (2 to 7 map ranges where this one takes 2 to 4). The benchmarks are deterministic (seeded input), so a rerun gives the same bytes.
* The input is synthetic: 3,001 generated JavaScript-like text files packed with `@electron/asar` into a 34,433,411 B asar (789,216 B of it the header), plus about 2 MB of other files (a 1.5 MB incompressible stand-in for the executable, a 400 KB and a 64 KB text file). A real installer also carries Electron itself, which this input leaves out: its block map is larger in proportion, which adds to every `"v2"` update; with `"v3"` it adds only to the group table the first request fetches (up to 32 KiB; with a larger group table the first request leaves it out), and its full download is larger.
* The four edits are made to one mid-sized file in the middle of the asar (`node_modules/ui-kit/entryCallback1255.js`, file 1,781 of 3,001); the new file is added next to it. The benchmark packs the directory with `@electron/asar`, whereas a build packs the dependencies first and the app's own files last, so the default-layout rows describe a length-changing edit to a dependency: the same edit to the app's own code moves fewer files. Nothing else changes between the two releases: a real build also changes the executable's version resource and whatever else the release touches.
* What is measured is the 7z app package as the NSIS target builds it for a differential installer, which the installer embeds as is, not a finished installer. The package sizes are those of the `"v3"` build; the `"v2"` one is about 150 B smaller. A `"v2"` build compresses the 7z header and cuts the stored asar into 4/8/16 KiB blocks; a `"v3"` build stores the header and cuts the stored asar into 512 B/1 KiB/2 KiB blocks with a boundary at every packed file.
* Nothing is sent over a network. The download plan is electron-updater's own (`computeOperations` and its gap coalescing), and the `"v3"` map bytes are what its fetcher plans to request (`planSuperStage`, `planRecordStage`) against the cached map of the previous release. The data ranges are planned for a host that answers multi-range requests (the `generic` provider, unless `useMultipleRangeRequest` is `false` or the URL is one known not to support them): gaps under 256 B between changed ranges are downloaded through. With the GitHub, GitLab, Bitbucket and Keygen providers and with S3, Spaces and R2, electron-updater sends every range as its own request and downloads through gaps up to 8 KiB, so there it downloads more, in more requests. The benchmark prints that plan as well: of the first table only the `+7 bytes` and `+600 bytes` cells of the two `"v3"` rows with `contentAlignment: 512` change, to 26,391 and 349,865 without `stableLayout` and to 26,391 and 49,748 with it, and a `"v3"` `"store-asar"` update takes 7 to 9 requests there (a `"v2"` one 5 or 6). Request and response headers are not counted in the first two tables; on a multi-range host the edits take 2 to 7 data ranges and, for `"v3"`, 2 to 4 map ranges.
* Every row of the first two tables is printed by `BENCH=1 TEST_FILES=differentialOneLineBenchTest pnpm ci:test` (`test/src/differentialOneLineBenchTest.ts`, the test "measures every block map format, package and asar layout a build can produce"; `BENCH_OUT=<dir>` also writes them to `matrix.md`, with the table for a host that serves one range per request). The last table is the release chain of `BENCH=1 TEST_FILES=asarLayoutBenchTest pnpm ci:test` (`test/src/asarLayoutBenchTest.ts`). The other test of the first file sweeps block sizes for the stored asar: it adds 120 B per range and stores the 7z header for both formats, so its `"v2"` rows differ from the `"v2"` rows here, as do the `"v2"` values in the figure above, which also take the best of several block sizes for each edit. The `"v3"` values of the two figures with measured bytes were taken before the first request fetched the group table (a first request of 2,048 B, where this map now takes 16,246 B), so they are about 14 KB below what this benchmark prints now.

## Private GitHub Update Repo

You can use a private repository for updates with electron-updater by setting the `GH_TOKEN` environment variable (on user machine) and `private` option.
If `GH_TOKEN` is set, electron-updater will use the GitHub API for updates allowing private repositories to work.

Don't put the token in the `publish` configuration. Every option of the provider that becomes the feed is written in plain text to `app-update.yml` inside the packaged app (see [which settings become the auto-update feed](../publish.md#app-update-yml-feed)), where anyone with a copy of the app can read it. Set `private: true` and provide `GH_TOKEN` (or `GITHUB_TOKEN`) on the user's machine, or pass the token with `setFeedURL({ provider: "github", owner, repo, token })`. A token hard-coded in the app's code and passed to `setFeedURL` is as easy to extract as one in `app-update.yml`: a token provided at runtime has to be a per-user secret, such as one your server issues to a signed-in user.


:::warning
Private GitHub provider only for [very special](https://github.com/electron-userland/electron-builder/issues/1393#issuecomment-288191885) cases — not intended and not suitable for all users.
:::

:::note
The GitHub API currently has a rate limit of 5000 requests per user per hour. An update check uses up to 3 requests per check.
:::

## Events

The `autoUpdater` object emits the following events:

#### Event: `error`

* `error` Error

Emitted when there is an error while updating.

#### Event: `login`

* `authInfo` [AuthInfo](https://www.electronjs.org/docs/latest/api/client-request#event-login)
* `callback` Function — `callback(username, password)`; called without arguments, it cancels the authentication
* `url` String — the URL of the update request that got the challenge (after a redirect, the redirect's target)

Emitted when an update request gets an authentication challenge, from a proxy (`authInfo.isProxy`) or from a server. Call `callback(username, password)` to answer it, or `callback()` to cancel it; the request then fails with the challenge's status. Without a `login` listener, electron-updater cancels the challenge and logs a warning once, naming the challenger's host and port; a listener that throws cancels it too.

Every `login` handler gets a challenge from any origin the updater requests: the feed, a download URL on another origin and the target of a redirect. Take the `url` argument, `(authInfo, callback, url)`, and answer only the proxy or the server your credentials are meant for: give a proxy its own credentials after checking `authInfo.host`, answer a server only when the request's origin, `new URL(url).origin`, is your feed's (`authInfo` has no scheme), and call `callback()` for any other.

A handler without the `url` argument, such as `(authInfo, callback) => …`, gets every challenge too, but cannot tell the feed from another server. When no `login` handler takes `url`, electron-updater logs a warning the first time it passes such a handler a server's challenge from another origin than the update feed, or any server's challenge before the first update check. The update feed's origins are the origin of `Provider.feedBaseUrl` (the origin that gets every request header, see [`crossOriginHeaders`](#crossoriginheaders)) of the last update check and of the update being downloaded, and the origin of `previousBlockmapBaseUrlOverride` when it is set, compared like for the request headers. electron-updater 8, the next major version, will cancel those challenges instead of emitting `login` when no handler takes `url`. electron-updater tells by the parameters the handler declares (`Function.length`), so declare `url` as a plain third parameter, not a rest parameter or one with a default value.

```typescript
const FEED_ORIGIN = "https://updates.example.com"
const PROXY_HOST = "proxy.corp.example"

autoUpdater.on("login", (authInfo, callback, url) => {
  if (authInfo.isProxy) {
    // the proxy's own credentials, never the feed's
    authInfo.host === PROXY_HOST ? callback(proxyUsername, proxyPassword) : callback()
  } else if (new URL(url).origin === FEED_ORIGIN) {
    callback(feedUsername, feedPassword)
  } else {
    callback()
  }
})
```

With [`allowInsecureFeed`](#allowinsecurefeed), a server's challenge on a request that is not `https` and not to a loopback host is cancelled without emitting `login`, as its authenticity cannot be determined; electron-updater logs a warning the first time. Serve the feed and the update files over `https` to answer it.

#### Event: `checking-for-update`

Emitted when checking if an update has started.

#### Event: `update-available`

* `info` [UpdateInfo](#updateinfo)
Emitted when there is an available update. The update is downloaded automatically if `autoDownload` is `true`.

#### Event: `update-not-available`

Emitted when there is no available update.

* `info` [UpdateInfo](#updateinfo)
#### Event: `download-progress`
* `progress` ProgressInfo
  * `bytesPerSecond`
  * `percent`
  * `total`
  * `transferred`

Emitted on progress.

#### Event: `update-downloaded`

* `event` UpdateDownloadedEvent — the [UpdateInfo](#updateinfo) of the update, plus `downloadedFile` (the path of the downloaded update file) and, for an NSIS web installer, `packageFile`.

#### Event: `update-cancelled`

* `info` [UpdateInfo](#updateinfo)

Emitted when an update is cancelled by the user or the download is otherwise aborted.

#### Event: `appimage-filename-updated`

* `path` string

Emitted after a successful AppImage update when the file is moved to its final location.
Only fires on Linux AppImage builds.

## UpdateInfo

  {!./electron-updater.Interface.UpdateInfo.md!}
