---
title: "v27 Runtime Changes (Shipped App)"
sidebar_label: "Runtime (Shipped App)"
---

# v27 Runtime Changes (Shipped App)

What the installed app, its installer or its auto-updater does differently on your users' machines, including the electron-updater API your app code calls. Part of the [v27 Breaking Changes](./v27-breaking-changes.md) reference.

**How you'll find out:** many of these changes **warn during the build** or print a **migrate-schema advisory**, but the effect only shows on users' machines once they install the update. Each entry starts with a **How you'll find out** line; check the ones marked **Silent** before you ship.

## At a glance {#at-a-glance}

| Change | Announced | Action required |
|--------|---|----------------|
| [`disableWebInstaller` defaults to `true` (electron-updater)](#disablewebinstaller-defaults-to-true) | Advisory, runtime error | Web-installer updates are rejected (`ERR_UPDATER_WEB_INSTALLER_DISABLED`) unless `disableWebInstaller` is `false`; v27+ `nsis-web` installs opt in automatically; older installs, and apps switching from `nsis` to `nsis-web`, need `disableWebInstaller: false` |
| [`nsis-web` installer verifies and installs its own copy of the app package](#disablewebinstaller-defaults-to-true) | Silent until install | A `--package-file` package or a publish-URL download that does not match, or a `--package-file` package that does not exist or cannot be copied, aborts the install (exit code `2`); the local package file is left in place. Only if you run one web installer with a `--package-file` from another build: set `nsisWeb.allowUnverifiedAppPackage: true` |
| [NSIS: per-machine builds set `isAdminRightsRequired` in the update info](#nsis-per-machine-builds-set-isadminrightsrequired) | Advisory | None for most apps. Their updates are started with `elevate.exe`; with `autoInstallEvent: "onNextLaunch"`, per-machine apps call `installPendingUpdateIfAvailable()` to install a pending update |
| [Update credentials are only sent to the feed's origin (electron-updater)](#update-credentials-stay-on-the-feeds-origin) | Warns, advisory, runtime error, runtime log | Only if `latest*.yml` points downloads at another origin (another host, or another port or scheme) that needs your `requestHeaders` / `addAuthHeader` credentials or a token in the feed URL's query: serve the files from the feed origin or use pre-signed URLs. A custom provider returns its feed URL from `Provider.feedBaseUrl` (else `ERR_UPDATER_FEED_BASE_URL_NOT_DECLARED`) |
| [The app chooses the headers sent to another origin (electron-updater, builder-util-runtime)](#cross-origin-headers) | Warns (no app file mentions `crossOriginHeaders`; in a file that bundles electron-updater, only an assignment counts), runtime error | Every app sets `autoUpdater.crossOriginHeaders` before its first check, and before `ready` for an install at launch (else `ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED`): `autoUpdater.crossOriginHeaders = () => []` sends none of the app's headers to another origin; return the names of the ones an origin may receive to send them there |
| [Update requests require https (electron-updater)](#update-requests-require-https) | Warns (generic/custom/github/s3 feed), advisory, runtime error | An `http` feed, download or redirect to a host that is not loopback fails with `ERR_UPDATER_INSECURE_FEED`: serve updates over `https`; for a test server on another machine, set `autoUpdater.allowInsecureFeed = !app.isPackaged` |
| [Windows update signature verification fails closed (electron-updater)](#windows-update-signature-verification-fails-closed) | Runtime error | An NSIS update is installed only when PowerShell verifies it: one that PowerShell cannot verify is rejected (`ERR_UPDATER_SIGNATURE_UNVERIFIABLE`), and a catalog signature is rejected as an invalid signature (`ERR_UPDATER_INVALID_SIGNATURE`) unless the app opts in with `allowCatalogSignature = true` (or the release with `win.allowCatalogSignature` in a signed manifest). If PowerShell may be blocked on your users' machines, assign a native `verifyUpdateFileAuthenticodeSignature` no later than the release that moves the app to electron-updater 7 |
| [NSIS update installers must carry the update's version (electron-updater)](#nsis-update-installers-must-carry-the-updates-version) | Runtime error | None if you publish the installers electron-builder builds with their `latest*.yml`. An update whose manifest signature is not verified is rejected (`ERR_UPDATER_INSTALLER_VERSION_MISMATCH`) when the ProductVersion of its installer is not exactly the version string in `latest.yml`, or cannot be read. Keep the two equal, or sign update manifests |
| [An `nsis-web` installer started as an update needs a package file](#an-nsis-web-installer-started-as-an-update-needs-a-package-file) | Silent until install | None with the `latest.yml` electron-builder writes for `nsis-web`. A web installer run with `--updated` but without `--package-file` aborts (exit code `2`): list the `packages` of a hand-written `latest.yml`. An update without a package for the app's arch is rejected (`ERR_UPDATER_NO_WEB_PACKAGE_FOR_ARCH`) |
| [NSIS update installer start and `elevate.exe` (electron-updater)](#nsis-update-installer-start-and-elevate-exe) | Runtime error | None for most apps. A missing update installer (`ENOENT`) is neither started elevated nor opened with the shell (`ERR_UPDATER_INSTALLER_START_FAILED`). `elevate.exe` (for `isAdminRightsRequired` and the retry of an installer Windows refuses to start with `EACCES` or `UNKNOWN`, e.g. AppLocker or WDAC) runs only when the current user cannot modify it, its folder or the install folder of the app. Elsewhere a per-machine update is started directly: it installs in an app that runs with administrator rights (Run as administrator, UAC turned off, the built-in Administrator) and fails with `ERR_UPDATER_INSTALLER_ELEVATION_REFUSED` in an app that does not, which includes a per-user install whose update is a per-machine build. Install per-machine apps into a folder only administrators can write, e.g. with `nsis.perMachine: true` |
| [Downloaded updates are checked again right before they are installed (electron-updater)](#downloaded-updates-are-checked-again-before-they-are-installed) | Runtime error | None. An update whose file changed in the updater's cache after it was downloaded is not installed (`ERR_UPDATER_UPDATE_FILE_CHANGED`). On Windows, an NSIS installer cached by an earlier launch has its signature and ProductVersion verified when it is reused, and its signature is verified again before `quitAndInstall()`, `installAsync()` or the install on next launch (`ERR_UPDATER_INVALID_SIGNATURE`). An update file whose update info has no `sha512` (or legacy `sha2`) checksum is not downloaded (`ERR_UPDATER_NO_CHECKSUM`) |
| [Each updater takes only an update file of its own type (electron-updater)](#update-file-type) | Runtime error | None if you publish the files electron-builder builds with their `latest*.yml`. An update without a file of the updater's type (`.exe`, `.zip` on macOS, `.AppImage`, `.deb`, `.rpm` or `.pacman`, by its URL path or its `url` in `latest*.yml`) fails with `ERR_UPDATER_UPDATE_FILE_NOT_FOUND` or `ERR_UPDATER_ZIP_FILE_NOT_FOUND`, and an AppImage update must be an AppImage for the arch of the app (`ERR_UPDATER_INVALID_UPDATE_FILE`). Keep `${ext}` in a custom `artifactName` |
| [Full downloads stop at the declared size (electron-updater)](#full-downloads-stop-at-the-declared-size) | Runtime error | None if `latest*.yml` is published together with the files it describes. A download that receives more bytes than the file's `size` in the manifest fails with `ERR_UPDATER_DOWNLOAD_SIZE_EXCEEDED` |
| [Channel files are limited to 10 MiB (electron-updater)](#channel-files-are-limited-to-10-mib) | Runtime error | None for manifests electron-builder writes. A `latest*.yml` larger than 10 MiB fails the update check with `ERR_UPDATER_RESPONSE_TOO_LARGE`; to allow larger ones, set `maxUpdateInfoSize` in the publish configuration or `autoUpdater.maxUpdateInfoSize` (`0` for no limit) |
| [Linux: gksudo, kdesudo and beesu are not used (electron-updater)](#linux-gksudo-kdesudo-and-beesu-are-not-used) | Runtime log, runtime warning | None on most systems, which have polkit (`pkexec`). A deb/rpm/pacman update is elevated with `pkexec`, else `sudo`. Where `gksudo`, `kdesudo` or `beesu` is installed and `pkexec` is not, `sudo` asks for the password on the app's terminal or through an askpass helper: install `pkexec` and run a polkit authentication agent for a graphical prompt |
| [Linux: updates are elevated only with programs from the system directories (electron-updater)](#linux-update-elevation) | Runtime warning, runtime error | None on most systems. The elevation helper (`pkexec`, else `sudo`) and the package manager of a deb/rpm/pacman update are run only from `/usr/sbin`, `/usr/bin`, `/sbin` and `/bin`, by absolute path |
| [Linux: pkexec and sudo install a copy of the package that root checks (electron-updater)](#linux-update-checked-copy) | Runtime warning, runtime error | None for most apps. With `pkexec` or `sudo`, root copies the deb/rpm/pacman package into a new directory under `/var/tmp`, checks the copy's checksum and installs the copy; users' machines need `sha512sum` and room for the copy. The polkit (pkexec) dialog names `/bin/sh`, and `sudo` asks for the password for each command of the install where sudoers requires one |
| [Update manifests whose YAML aliases expand too far are rejected (electron-updater)](#update-manifest-yaml-aliases-are-limited) | Runtime error | None for the `latest*.yml` electron-builder writes. If a tool other than electron-builder writes or rewrites it with YAML aliases (`&name` / `*name`), e.g. a CI script that merges manifests with js-yaml `dump` without `noRefs`: write it without aliases (`noRefs: true`) or repeat the shared values inline. Bitbucket and Keygen report a manifest they cannot parse with `ERR_UPDATER_INVALID_UPDATE_INFO` (was `ERR_UPDATER_LATEST_VERSION_NOT_FOUND`) |
| [An update manifest key that cannot be read fails the update check (electron-updater)](#unreadable-update-manifest-key) | Runtime error | None for the `app-update.yml` electron-builder writes. An `updateManifestPublicKey` in `app-update.yml` that is empty or not a string or list of strings, an `autoUpdater.updateManifestPublicKey` that is not a string or list of strings (a `Buffer`, a `KeyObject`), or an entry in either that is not an Ed25519 public key (a private key, a malformed key), even next to one that verifies the manifest, fails the update check with `ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY`; an `app-update.yml` that cannot be read for a reason other than `ENOENT`, or that does not parse to a mapping, fails the check of an app whose feed comes from `setFeedURL` with `ERR_UPDATER_UPDATE_CONFIG_UNREADABLE`, which is also what a test suite that runs the updater outside Electron gets. An empty `autoUpdater.updateManifestPublicKey` counts as not set |
| [macOS: no update is downloaded for an app on a read-only volume (electron-updater)](#macos-read-only-volume) | Runtime error | None. An app started from its disk image or from the Downloads folder never could install an update; `downloadUpdate` now rejects with `ERR_UPDATER_MAC_READ_ONLY_VOLUME` before the download instead of failing in Squirrel.Mac after it |
| [`stagingPercentage` keeps fractions and is read with `Number()` (electron-updater)](#staging-percentage-strings) | Runtime warning (strings only) | Only for a `stagingPercentage` that is not a whole number: `12.5` is 12.5% (electron-updater 6: 12%), `""` and `false` reach no user and `true` 1% (electron-updater 6: every user), `"10%"` is 10% with a warning, and a list or a mapping offers the update to every user with a warning. Write it as a plain number |
| [electron-updater 7 is an ES module](#electron-updater-esm) | Startup error, TS error | Only for an unbundled CommonJS main process on Electron 34.4 or earlier (`ERR_REQUIRE_ESM`): load it with `await import("electron-updater")`, bundle the main process, upgrade Electron to 34.5 or later, or keep electron-updater 6 with `"electronUpdaterCompatibility": ">=6"`. A CommonJS TypeScript main process compiles with `"module": "nodenext"` (TypeScript 5.8 or later) or `"commonjs"`, not `"node16"` |
| [electron-updater has named exports only](#electron-updater-named-exports-only) | Fails at import, TS error | Replace `import electronUpdater from "electron-updater"` and `electronUpdater.autoUpdater` with `import { autoUpdater } from "electron-updater"` |
| [`quitAndInstall` takes an options object (electron-updater)](#quitandinstall-takes-an-options-object) | TS error, runtime log | Replace positional args: `quitAndInstall(true, false)` → `quitAndInstall({ isSilent: true, isForceRunAfter: false })` |
| [`autoInstallOnAppQuit` replaced by `autoInstallEvent` enum (electron-updater)](#autoinstallevent-replaces-autoinstallonappquit) | Runtime log; deprecated in TypeScript | `autoInstallOnAppQuit = false` → `autoInstallEvent = "manual"`; with the default `"onQuit"`, a quit caused by the OS session ending does not install the update (it stays downloaded for the next quit) |
| [`downloadUpdate()` resolves with an object, not an array (electron-updater)](#downloadupdate-resolves-with-a-downloadexecutorresult-object) | TS error, runtime log | `const [installer] = await downloadUpdate()` → `const { updateFile } = await downloadUpdate()`; same for `checkForUpdates()` → `downloadPromise` |
| [`UpdateCheckResult.versionInfo` removed (electron-updater)](#updatecheckresultversioninfo-is-removed) | TS error, runtime log | `result.versionInfo` → `result.updateInfo` |
| [`autoUpdater.channel` takes a channel name or `null` (electron-updater)](#autoupdater-channel-validated) | Runtime error | Assign a non-empty channel name, or `null` for the channel of the update configuration; `""` and `false` throw `ERR_UPDATER_INVALID_CHANNEL` |
| [`BaseUpdater.quitAndInstallCalled` removed (electron-updater)](#baseupdaterquitandinstallcalled-is-removed) | TS error, runtime log | Custom updater subclasses only: remove the code that reads or sets it; a failed install can be retried as is |
| [Custom updater subclasses: changed protected members (electron-updater)](#updater-subclass-protected-members) | TS error; silent for a `doInstall` or `runCommandWithSudoIfNeeded` override | Subclasses only: log with `this.log`; pass `this.resolveElevation()` to `runCommandWithSudoIfNeeded`; an NSIS, deb, rpm or pacman subclass that overrides `doInstall` overrides `doInstallAsync` too (deb, rpm, pacman: or `resolveInstallPlan`), and a deb, rpm or pacman subclass that overrides `runCommandWithSudoIfNeeded` overrides `runCommandWithSudoIfNeededAsync` too |
| [`verifyUpdateCodeSignature` renamed and returns a result object (electron-updater)](#verifyupdatecodesignature-renamed-to-verifyupdatefileauthenticodesignature) | Silent (shim); runtime log when `_verifyUpdateCodeSignature` is read; TS error or runtime log for a `_verifyUpdateCodeSignature` class field | `NsisUpdater.verifyUpdateCodeSignature` → `verifyUpdateFileAuthenticodeSignature`; return `{ response: "success" }` / `{ response: "failure", message }` (electron-updater 6: `null` / `string`) |
| [macOS default entitlements tightened](#macos-default-entitlements-tightened) | Advisory, build log (info), partial warning | The bundled default grants only `allow-jit`; add `allow-unsigned-executable-memory` / `disable-library-validation` back in `build/entitlements.mac.plist` (and `.inherit.plist`) only if your app needs them |
| [macOS: the ASAR integrity digest is embedded](#macos-asar-integrity-digest) | Warns (with `afterPack`) | With Electron 41+, the Electron Framework is patched and signed again ad hoc after `afterPack`; set `mac.asarIntegrityDigest: false` if you sign the app yourself in `afterPack`, change `app.asar` / `Info.plist` after it, or merge separately built x64 and arm64 apps with `@electron/universal` yourself |
| [Mac App Store apps take `extendInfo`, `minimumSystemVersion`, `category` and `darkModeSupport` from `mas`](#mas-info-plist-options) | Warns | Only if you set these options in `mas` or `masDev`: the `mas` and `mas-dev` apps use them over the `mac` values (electron-builder 26 took the `mac` values, and `mas.extendInfo` only next to a `mac.extendInfo`). Remove them from `mas` / `masDev` to keep the `mac` values |
| [Mac App Store apps: a custom signer and a `sign` object replace each other](#mas-custom-sign) | Warns | Only if `mac`, `mas` or `masDev` set a custom signer and another of them a `sign` object: the later one replaces the earlier one, and a custom signer gets no options from a `sign` object. Set a custom signer in each later `sign` (`mas.sign`, `masDev.sign`) whose apps it should sign, in place of the object, and apply the options of a `sign` object it relies on in the signer |
| [DMG `filesystem` defaults to APFS](#dmg-filesystem-defaults-to-apfs) | Silent | Set `dmg.filesystem: "HFS+"` only if you need pre-10.13 macOS compatibility |
| [NSIS: a silent assisted install in the per-machine mode asks for elevation](#nsis-silent-per-machine-install-elevates) | Warns (with `selectPerMachineByDefault`) | A silent install (`/S`) that selects the per-machine mode without an installation to update and is not run with administrator rights shows a UAC prompt, and exits with code `1223` when it is declined. Run it with administrator rights, or pass `/currentuser` to install per-user |
| [macOS: file names inside a signed app are in NFD form](#macos-nfd-file-names) | Silent | Only if the app compares `fs.readdir` results inside its bundle with NFC strings: normalize both sides |
| [NSIS file-association ProgID format changed](#nsis-file-association-progid-format-changed) | Warns (custom script only) | Update custom NSIS scripts that hard-code the old ProgID |
| [NSIS: the running-app check gives each PowerShell and `tasklist` command 120 seconds, and `KILL_PROCESS` keeps the stack](#nsis-running-app-check) | Warns (custom script only) | None for most apps: each PowerShell and `tasklist` command of the check has 120 seconds (`APP_PROCESS_QUERY_TIMEOUT`, in milliseconds: `120000`), and no failure of either ends the installer. In a custom NSIS script, remove a `Pop` after `!insertmacro KILL_PROCESS`: the macro leaves the stack as it found it; run `taskkill` yourself only where `$IsPowerShellAvailable` is `1` |
| [MSI: `INSTALLDIR` sets the install directory](#msi-installdir) | Silent | Only for deployments that pass `INSTALLDIR`: point detection rules at that directory; remove an `msiProjectCreated` hook that sets `APPLICATIONFOLDER` |
| [deb, rpm and the other fpm targets: the `.desktop` `Exec` runs a generated `*-launcher` script](#linux-launcher-entrypoint) | Silent | Update custom `.desktop`/AppArmor/MIME tooling that hard-codes the `Exec` command. AppImage passes `executableArgs` through `AppRun` (`Exec=AppRun %U`), snap through `command.sh` and flatpak through `electron-wrapper` |
| [Linux `executableArgs` field codes are literal](#linux-launcher-entrypoint) | Warns (`linux.executableArgs` only) | Remove `%F`/`%U` from `executableArgs`: the `.desktop` `Exec` key passes the opened files as `%U` |
| [AppImage: `--no-sandbox` by default only with the legacy FUSE2 runtime](#linux-launcher-entrypoint) | Silent | With the default runtime, `AppRun` adds `--no-sandbox` only where user namespaces are unavailable; set `appImage.executableArgs: ["--no-sandbox"]` to pass it on every launch |
| [`http-parser` dropped from default pacman `depends`](#pacman-default-dependencies-changed) | Silent | Add it back with `"depends": ["default", "http-parser"]` only if your app really needs it |
| [Flatpak default permissions leave out the home directory](#flatpak-default-permissions) | Warns | Only without `flatpak.finishArgs`: the app gets the Downloads folder (`--filesystem=xdg-download`), not read/write access to the whole home directory; its data under `~/.var/app` is unaffected. If it opens other paths on its own (recent files, `~/Documents`, dotfiles, `~/.pki/nssdb` certificates), set `finishArgs` to the v26 list or add narrower grants such as `--filesystem=xdg-documents` |
| [Flatpak default permissions leave out the notifications talk-name](#flatpak-default-permissions) | Warns | Only without `flatpak.finishArgs`, and unless the base is `org.electronjs.Electron2.BaseApp` before `23.08` (the default is `26.08`; any other `base` gets no talk-name either): notifications go through the notification portal. Where the desktop has no portal backend for notifications (e.g. sway with only `xdg-desktop-portal-wlr`) they do not appear — add `--talk-name=org.freedesktop.Notifications` to `finishArgs`, or users run `flatpak override --user --talk-name=org.freedesktop.Notifications <id>` |
| [Flatpak: file association MIME types are declared](#flatpak-mime-types) | Silent | Set `mimeType` in `fileAssociations` only for a type of your own; list standard types such as `text/markdown` in `linux.mimeTypes` |
| [Flatpak: `useWaylandFlags` follows the Electron version](#flatpak-wayland-flags) | Warns | Only with `flatpak.useWaylandFlags`: Electron 16 to 37 get `--ozone-platform=wayland` alone; add `--enable-features=UseOzonePlatform` to `flatpak.executableArgs` if the app needs it |
| [Snap core24: no `allow-sandbox` by default](#snap-core24-no-allow-sandbox-by-default) | Build log (info), unless `confinement` is `classic` | None for most apps, and none when upgrading from 26.18: default core24 snaps launch with `--no-sandbox` and pass Snap Store review; vetted publishers request `allow-sandbox` explicitly |
| [Snap core24: `"default"` in `plugs` merges the full default set](#snap-core24-default-in-plugs-merges-the-full-default-set) | Warns | `["default", …]` adds `browser-support` too (and, without the `gnome` extension, the content-snap plugs); list plugs without `"default"` to replace the defaults |

---

## Auto-update (electron-updater)

### `disableWebInstaller` defaults to `true` {#disablewebinstaller-defaults-to-true}

**How you'll find out:** **migrate-schema advisory** for an `nsis-web` target. At runtime the update fails with `ERR_UPDATER_WEB_INSTALLER_DISABLED`. The installer's package check is **silent** until an install fails.

`AppUpdater.disableWebInstaller` defaults to **`true`** (electron-updater 6: `false`). An NSIS web installer (the small installer that downloads the app package at install time) is loaded only when the app opts in.

Unless `disableWebInstaller` is `false`, a web-installer update is rejected with `ERR_UPDATER_WEB_INSTALLER_DISABLED` — at download time (including an update already cached by a previous launch), before an install on next launch, and at install time.

- **You do not use a web installer** (the common case): no action.
- **Your installs were made by an `nsis-web` installer built with v27+**: no action — they opt in automatically. NSIS installers write a `resources/package-type` marker, and `NsisUpdater` reads it to default `disableWebInstaller` to `false` for web-installer installs.
- **Your web-installer installs lack that marker** (installed by an installer built before v27, or with a custom script), **or you are switching an app from `nsis` to `nsis-web`**: opt in manually (below), or those installs will not update.

A web update cached by a previous launch, or pending an install on next launch, is used only if its web package matches the freshly fetched manifest. A web-installer update whose update info has no `sha512` for the web package is rejected with `ERR_UPDATER_NO_CHECKSUM`. The `nsis-web` installer also verifies the package it installs: an explicit `--package-file` must match the SHA-512 of one of the packages built with it (any arch), and a package downloaded from the default publish-derived (versioned) URL must match the package for the detected arch; a package downloaded from an explicit `appPackageUrl` (e.g. a version-independent `latest` URL) is not verified. A mismatch aborts the installation (exit code `2`) before the installed version is removed, so that version stays installed. The new `nsisWeb.allowUnverifiedAppPackage` option (default `false`) opts out, for one web installer used with packages of other builds. See [Web Installer](../nsis.md#web-installer).

A local package — passed via `--package-file` (electron-updater does this for updates) or found next to the installer — is first copied into the installer's own temporary directory, and the installer verifies and installs that copy. The local package file is left in place (the installer's copy is moved into the app's update cache instead; electron-updater removes the package it passed from its `pending` directory once the updated app starts), and a `--package-file` package that does not exist or cannot be copied aborts the installation (exit code `2`), also before the installed version is removed; a package next to the installer that cannot be copied is ignored and downloaded instead, as when its checksum doesn't match.

Because the manifest vouches for the web package, don't set `updateManifest: false` for `nsis-web` apps: [signed update manifests](../features/signed-update-manifests.md) cover its path, SHA-512 and size.

**Action:** if you publish and rely on an NSIS web installer and your installs lack the marker, or you are switching from `nsis` to `nsis-web`, opt in by setting `disableWebInstaller: false` in your main process:

```ts
import { NsisUpdater } from "electron-updater"
const updater = new NsisUpdater()
updater.disableWebInstaller = false // only if you intentionally ship a web installer
```

> **Tip:** running `electron-builder migrate-schema` on a project that builds an `nsis-web` target prints an advisory: web-installer updates are rejected unless the app opts in, when to set `autoUpdater.disableWebInstaller = false` at runtime, and when to set `nsisWeb.allowUnverifiedAppPackage`. The advisory is informational only — it never rewrites your config (`disableWebInstaller` is an electron-updater runtime setting, not a build-config key).

### NSIS: per-machine builds set `isAdminRightsRequired` in the update info {#nsis-per-machine-builds-set-isadminrightsrequired}

**How you'll find out:** **migrate-schema advisory** when `perMachine` is `true`. The build itself is silent.

electron-builder sets `isAdminRightsRequired: true` in the update info of every per-machine `nsis` and `nsis-web` build (`perMachine: true`), including assisted installers (`oneClick: false`) that don't set `packElevateHelper` and builds with `differentialPackage: false`. For `nsis-web` builds it is written into the file entry of the installer, where electron-updater reads it. electron-updater starts these updates with `elevate.exe` right away ([where the current user cannot modify it](#nsis-update-installer-start-and-elevate-exe); an app that runs with administrator rights starts them directly) and, like other per-machine updates, does not install them automatically at launch with `autoInstallEvent: "onNextLaunch"`.

**Action:** none for most apps. With `autoInstallEvent: "onNextLaunch"`, per-machine apps call `installPendingUpdateIfAvailable()` to install a pending update.

> **Tip:** `electron-builder migrate-schema` prints an advisory when `nsis.perMachine` or `nsisWeb.perMachine` is `true`.

### Update credentials stay on the feed's origin {#update-credentials-stay-on-the-feeds-origin}

**How you'll find out:** **Warns during the build** for a `generic` feed URL with a query string, plus a **migrate-schema advisory**. An update check without [`autoUpdater.crossOriginHeaders`](#cross-origin-headers) gets a **runtime error**, one with a custom provider whose `feedBaseUrl` is not a URL a **TS error** and a **runtime error**, and electron-updater **logs a warning at runtime** the first time a download does not get the feed query.

electron-updater sends the headers from `requestHeaders` / `addAuthHeader` other than the ones [`autoUpdater.crossOriginHeaders`](#cross-origin-headers) keeps for a request (the same rule as on a cross-origin redirect) and the query string of the feed `url` only to the feed's origin. This applies to the generic, s3, spaces, r2, keygen, bitbucket, github and gitlab providers.

<details>
<summary>How the origin rule applies to each kind of download</summary>

- An installer, web package, blockmap or differential range request on another origin is requested without those headers and without the feed query. Another origin is another host, or the same host with another port or scheme (`https://updates.example.com` → `https://updates.example.com:8443` or `http://updates.example.com`); as on redirects, an `http` → `https` upgrade of the same host on the default ports keeps the headers and the feed query. Such a URL keeps its own query string, so pre-signed URLs work. With every provider, including custom ones, a URL that electron-updater resolves against the feed URL (such as `files[].url` or a blockmap) gets the feed query only on the feed's origin.
- Downloads on the feed origin (relative `files[].url`, the default) get every request header and the feed query. For GitLab the feed origin is `https://<host>`, where electron-builder publishes the release assets.
- The channel file (`latest*.yml`) follows the same rule: one on another origin, such as a GitLab release link to another host or a `channel` value that is a URL, is requested without those headers and without the feed query.
- When the app sets `previousBlockmapBaseUrlOverride`, the old blockmap is downloaded with the credentials if it is on that origin.
- A blockmap is downloaded from `${url}.blockmap` with the file URL's query string, which does not fit a pre-signed installer URL. The new, optional `files[].blockMapUrl` in `latest*.yml` names the blockmap's own URL; a relative value resolves like `url`, an absolute one is used as-is; it follows the same origin rule and is covered by the [manifest signature](../features/signed-update-manifests.md#what-is-signed) when present. With it, the old blockmap comes from the local cache or `previousBlockmapBaseUrlOverride`, else that update is downloaded in full. electron-builder does not write it.
- A custom provider that extends an exported built-in provider (`GitHubProvider`, `PrivateGitHubProvider`, `GitLabProvider`, `BitbucketProvider` or `KeygenProvider`) inherits its `feedBaseUrl`. Any other custom provider returns its feed URL from `Provider.feedBaseUrl`, which is required: that origin gets every header, and any other origin only the headers [`crossOriginHeaders`](#cross-origin-headers) keeps. Anything but a URL, `null` included, fails the update check with `ERR_UPDATER_FEED_BASE_URL_NOT_DECLARED` before any request. The feed URL also scopes the provider's own update info requests through `Provider.httpRequest`, not only the channel file: a request in `getLatestVersion` to another origin, such as an API host, gets only the headers `crossOriginHeaders` keeps, those passed in `httpRequest`'s `headers` argument included; their `Accept` is sent whatever it returns.
- Private GitHub's feed is the GitHub API (`api.github.com`, or the Enterprise `host`), whose asset URLs its requests use: they get every header, the token too, and any other origin, such as the storage the API redirects a download to or a release asset URL on another host, gets the token only when `crossOriginHeaders` keeps `authorization` there.

</details>

electron-builder warns once per feed when a `generic` publish `url` (the feed written to `app-update.yml`) has a query string, naming its parameters, and electron-updater logs a warning at run time, once per updater, the first time a download does not get the feed query, naming the query parameters. Neither names a value: a part of the query without a name, or with nothing but `=` after its first `=` (such as `?token`, `?=token`, a token with base64 padding such as `?YWI=` or `?dGVzdA==`, or a name with an empty value such as `?token=`), is only counted. The first time a request to an origin goes without some of the app's or a provider's headers, because your [`crossOriginHeaders`](#cross-origin-headers) leaves them out, electron-updater logs a warning, once per origin, naming those headers and both origins (never a value). A signature failure on a manifest with a `blockMapUrl` says that it is covered by the signature.

**Action:** set [`autoUpdater.crossOriginHeaders`](#cross-origin-headers). A custom provider that does not extend a built-in one returns its feed URL from `Provider.feedBaseUrl` (see [the developer changes](./v27-developer-changes.md#custom-provider-feed-base-url)). If its update checks call an API on another origin and the API needs those headers, keep them for that origin in `crossOriginHeaders`; otherwise the update check fails (for example with 401 or 403). Otherwise none if your update files are served from the feed origin. If `latest*.yml` uses absolute URLs on another origin that authenticate with your `requestHeaders` / `addAuthHeader`, or with a token in the feed URL's query (e.g. `url: https://updates.example.com/?key=…`), those downloads fail (for example with 401 or 403). Serve the files from the feed origin, or use pre-signed URLs. The manifest signature, [required by default](./v27-build-changes.md#signed-update-manifests-are-required), covers `files[].url` and `packages.<arch>.path`, so pre-signed URLs have to be in `latest*.yml` before it is signed (see [Key storage](../features/key-rotation.md#key-storage)); installs with a public key refuse a manifest whose URLs changed after signing.

> **Tip:** `electron-builder migrate-schema` prints an advisory for a `generic` publish configuration whose `url` has a query string.

An authentication challenge on an update request, a proxy's or a server's, reaches the [`login` event](../features/auto-update.md#event-login) with the URL of that request as its third argument. Without a `login` listener it is cancelled, and electron-updater logs a warning once naming the challenger's host and port and whether it is a proxy or a server; so is one whose listener throws. A server's challenge from another origin than the feed logs a warning once when no `login` handler takes the `url` argument, as such a handler cannot tell which origin it is answering; electron-updater 8, the next major version, will cancel that challenge. Take `(authInfo, callback, url)` and answer a server only when `new URL(url).origin` is the origin your credentials are meant for.

### The app chooses the headers sent to another origin {#cross-origin-headers}

**How you'll find out:** **Warns during the build** when it writes `app-update.yml` for an app whose electron-updater requires `crossOriginHeaders` and no file of the app (in `app.asar` or the app directory, not in `node_modules`, and not a source map) mentions `crossOriginHeaders`, with a link here. In a file that bundles electron-updater or builder-util-runtime (a webpack, Vite or esbuild main-process bundle, also one that writes each package to its own chunk), their own code mentions the property, so only an assignment such as `autoUpdater.crossOriginHeaders = () => []` counts; an app that sets it another way, such as with `Object.assign`, gets the warning and confirms by checking for updates once from a packaged build. On users' machines it is a **runtime error**: without `autoUpdater.crossOriginHeaders`, `checkForUpdates()`, `checkForUpdatesAndNotify()` and `downloadUpdate()` emit `error` and reject with `ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED` before any request, with a link here, and so does each request or redirect to another origin, such as one of the install at launch of an update marked for the next launch. An unpackaged app without `forceDevUpdateConfig`, which skips the check, gets the same error, so a missing callback shows up in development.

electron-updater asks the app which request headers to send on each request and redirect to another origin than the update feed: a redirect to another origin (another scheme, host or port; an `http` → `https` upgrade of the same host on the default ports is the same origin), and a download, channel file (`latest*.yml`), blockmap, differential range request or other update info request on another origin (see [Update credentials stay on the feed's origin](#update-credentials-stay-on-the-feeds-origin)). `autoUpdater.crossOriginHeaders` is a function that gets the lowercase names of the request headers about to be sent (never their values) and the hop (`{ from, to }`: the feed URL or the URL that redirected, and the URL on the other origin), and returns the names of the ones to send. The feed's own origin, `Provider.feedBaseUrl` (for private GitHub, the GitHub API), gets every header without asking it.

- Every header it leaves out stays on the original origin: `Authorization` from `addAuthHeader`, your `requestHeaders`, a provider's token (private GitHub, GitLab) and `x-user-staging-id`, the per-install ID electron-updater adds to update info requests itself. A request's `auth` option (Basic credentials) never follows a redirect to another origin.
- The headers electron-updater builds for each request itself are sent whatever it returns: its default `User-Agent`, `Cache-Control`, the `Accept` it or the provider sets, and `Range`, so differential downloads redirected to a CDN keep working with `() => []`. A `User-Agent` of your own from `requestHeaders` goes to another origin only when it keeps `user-agent`.
- A callback that throws, or returns anything but an array of strings, fails that request, unsent, with `ERR_UPDATER_INVALID_CROSS_ORIGIN_HEADERS`; the message names the property and the origins, never the result or a header value.
- The first time a request to an origin goes without some of the app's or a provider's headers, electron-updater logs a warning, once per origin, naming those headers and both origins, never a value, with a link here.
- builder-util-runtime's default cross-origin header policy, which electron-builder's publishers use, does not apply to electron-updater: its callback decides every header sent to another origin.
- A `Host` header is never sent to another origin, whatever the callback returns.
- It is read at each hop, before the first check and for the install at launch alike. See [`autoUpdater.crossOriginHeaders`](../features/auto-update.md#crossoriginheaders) for the full API.

In builder-util-runtime, an `HttpExecutor` takes a cross-origin header policy as its constructor argument for its own redirects; see [the developer changes](./v27-developer-changes.md#builder-util-runtime-cross-origin-headers).

**Action:** set `autoUpdater.crossOriginHeaders` before the first check, and before the app is `ready` when an update can be installed at launch:

```ts
import { autoUpdater } from "electron-updater"

autoUpdater.addAuthHeader(`Bearer ${token}`)
// none of your headers go to another origin: Authorization and your custom headers stay on the feed's origin
autoUpdater.crossOriginHeaders = () => []
// or send a header to one other origin only (here a tenant header and the staging ID to your CDN)
autoUpdater.crossOriginHeaders = (headerNames, hop) => (hop.to.origin === "https://cdn.example.com" ? headerNames.filter(it => it === "x-tenant" || it === "x-user-staging-id") : [])

await autoUpdater.checkForUpdatesAndNotify()
```

Keep a header only for the origins that may receive it (`hop.to`); otherwise serve the update files from the feed origin, or use pre-signed URLs that carry their own authorization. A custom provider that does not extend a built-in provider returns its feed URL from `Provider.feedBaseUrl` (see [the developer changes](./v27-developer-changes.md#custom-provider-feed-base-url)).

### Update requests require https {#update-requests-require-https}

**How you'll find out:** **Warns during the build** when the feed written to `app-update.yml` (a `generic` or `custom` publish `url`, a `github` `protocol: "http"` or an `s3` `endpoint`) uses `http` to a host that is not loopback, and `migrate-schema` prints an **advisory** for such a feed. On users' machines the update check or download fails with `ERR_UPDATER_INSECURE_FEED`, whose message links here.

electron-updater rejects every update request over plain `http` before it is sent: the feed (`app-update.yml` or `setFeedURL`), the update files, blockmaps, differential range requests and every redirect they follow, so an `https` request redirected to `http` fails too. Requests to a loopback host (`localhost`, `127.0.0.0/8`, `::1`) are allowed over `http`, so a local test server can serve updates over `http`; a redirect to a loopback host (over `http` or `https`, the unspecified address `0.0.0.0` / `[::]` and IPv4-mapped loopback included) from a URL that is not on one fails with `ERR_UPDATER_LOOPBACK_REDIRECT`, with or without `allowInsecureFeed`. This applies to every provider, including a GitHub Enterprise `protocol: "http"` feed and an `s3` `endpoint` that uses `http`. electron-builder's own publishing is not affected.

**Action:** serve the feed and the update files over `https`. For a test server on another machine, opt out in dev runs only, so it cannot ship enabled (see [Testing against a local update server](../features/auto-update.md#local-update-server)):

```ts
import { app } from "electron"
import { autoUpdater } from "electron-updater"
autoUpdater.allowInsecureFeed = !app.isPackaged
```

A packaged app with `allowInsecureFeed` set logs a warning once, the first time it loads update info (an update check, or the validation of an update pending install at launch). Set it to `true` there only for a feed that cannot be served over `https`: anyone on the network path can then tamper with the update information and files, and a [signed update manifest](../features/signed-update-manifests.md) and the code signature of the update are all that protect it.

With `allowInsecureFeed` set, a server's authentication challenge on a request that is neither `https` nor to a loopback host is cancelled, and `login` is not emitted for it, as its authenticity cannot be determined; a proxy's challenge reaches `login` as on `https` (see [Event: `login`](../features/auto-update.md#event-login)).

Set the publish `url` to `https`, and keep the `http` URL redirecting to the `https` feed: installs that have not updated yet poll the `http` URL from their `app-update.yml` and follow that redirect.

> **Tip:** `electron-builder migrate-schema` prints an advisory for a publish feed that uses `http` to a host that is not loopback (a `generic` or `custom` `url`, a `github` `protocol: "http"` or an `s3` `endpoint`).

### Windows update signature verification fails closed {#windows-update-signature-verification-fails-closed}

**How you'll find out:** **Silent** at build time. On users' machines the update fails with `ERR_UPDATER_SIGNATURE_UNVERIFIABLE` (with a link here) or `ERR_UPDATER_INVALID_SIGNATURE`.

The NSIS updater installs an update only when `Get-AuthenticodeSignature` positively verifies it. An update that PowerShell cannot verify is rejected with the error code `ERR_UPDATER_SIGNATURE_UNVERIFIABLE`: PowerShell cannot be started or run, times out, prints output that cannot be parsed, reports a valid signature without a signer certificate subject, or does not report the path of the verified file. An update whose signature Windows reports from a security catalog, not one embedded in the installer, is rejected as an invalid signature (`ERR_UPDATER_INVALID_SIGNATURE`). If your update installers are catalog-signed on purpose (for example, an enterprise deployment adds their hashes to a catalog), opt in with `autoUpdater.allowCatalogSignature = true` (an `NsisUpdater` property, `false` by default): a catalog signature is then accepted, with a warning, when it is valid, its signer matches `publisherName` and the verified file is the update file. A release can allow it instead: build with `win.allowCatalogSignature: true` (electron-builder, `false` by default), which writes `allowCatalogSignature: true` into the `latest.yml` of the `nsis` and `nsis-web` targets. electron-updater honors it only when the [signature of that manifest](../features/signed-update-manifests.md) was verified against a trusted key (`updateManifestPublicKey`); in a manifest that was not verified it is ignored with a warning naming `autoUpdater.allowCatalogSignature`. The field is covered by the manifest signature, so changing it for a published release means re-signing or republishing `latest.yml`. Both apply to the default verify function only.

electron-updater and the build-time installer check run PowerShell as follows:

- electron-updater runs Windows PowerShell from `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`. A process without an absolute `SystemRoot` (or `windir`) environment variable cannot verify updates.
- Non-ASCII characters of paths, certificate subjects and error messages are escaped in PowerShell's output. The script assigns no output encoding, an assignment that PowerShell's Constrained Language Mode (AppLocker / WDAC script enforcement) forbids.
- PowerShell gets up to 60 s (was 20 s) before the verification fails.

This applies only where electron-updater verifies an update against a `publisherName`. Without one, an `app-update.yml` without `publisherName` fails closed (see [A missing `publisherName` fails update verification](./v27-build-changes.md#missing-publishername-fails-update-verification)), `verifyUpdateCodeSignature: false` opts out, and an app that is not packaged and has no update config file is not verified.

**Action:** none if your users' machines can run Windows PowerShell. If some may not — for example where AppLocker or WDAC blocks `powershell.exe` — verify updates natively by assigning [`verifyUpdateFileAuthenticodeSignature`](../win.md#how-do-you-use-a-custom-verify-function-to-enable-nsis-signature-verification-alternatives-instead-of-powershell) no later than the release that moves the app to electron-updater 7: an electron-updater 7 install without it, on a machine where PowerShell cannot run, rejects every update, including one that adds the native verifier, and only reinstalling recovers it.

### NSIS update installers must carry the update's version {#nsis-update-installers-must-carry-the-updates-version}

**How you'll find out:** **Silent** at build time. On users' machines the update fails with `ERR_UPDATER_INSTALLER_VERSION_MISMATCH` (with a link here).

The NSIS updater reads the ProductVersion of a downloaded `nsis` or `nsis-web` installer, or of one reused from the update cache (from the version resource of the `.exe`, what Windows shows as its product version), and installs the update only when it equals the `version` of `latest.yml`. electron-builder writes both values from the app version, so the installers and `latest.yml` it builds pass the check.

The comparison is an exact string match against the `version` of `latest.yml`: a hand-written `version: v1.2.3` does not match the ProductVersion `1.2.3`, although the rest of the updater reads both as the same version.

The check applies when electron-updater verifies the installer's signature against a `publisherName` (the one of `app-update.yml`, else `autoUpdater.publisherName`), with the default or a custom `verifyUpdateFileAuthenticodeSignature`, and the update manifest's signature was not verified against an `updateManifestPublicKey`. A [signed update manifest](../features/signed-update-manifests.md) binds the installer by its SHA-512, so the check is skipped then. It is also skipped where no `publisherName` resolves and any installer is accepted anyway: with `verifyUpdateCodeSignature: false` (unless the app sets `autoUpdater.publisherName`), and for an app that is not packaged without an update config file. An update marked for install on next launch is checked again before it is installed, against the `latest.yml` fetched then; a mismatch there fails with `ERR_UPDATER_INSTALLER_VERSION_MISMATCH` too (its message names the ProductVersion) and the pending update is discarded. An installer without a readable ProductVersion is rejected. With `allowDowngrade` (which setting `autoUpdater.channel` also turns on), the installer of an older release carries its own version, which matches its `latest.yml`, so this check does not stop a downgrade. A signed manifest does not stop one either: the signed `latest.yml` of an older release verifies too, and installs with `allowDowngrade` on go back to that release when the feed serves it (see [What a signed manifest does not cover](../features/signed-update-manifests.md#what-a-signed-manifest-does-not-cover)).

**Action:** none if you publish the installers electron-builder builds together with their `latest.yml`. If you change an installer's version resource after the build, or write `latest.yml` yourself, keep its `version` equal to the installer's ProductVersion, or sign update manifests. Leave `allowDowngrade` off unless the app needs to go back to an older release: after setting `autoUpdater.channel`, set `autoUpdater.allowDowngrade = false` again if it does not.

### An `nsis-web` installer started as an update needs a package file {#an-nsis-web-installer-started-as-an-update-needs-a-package-file}

**How you'll find out:** **Silent** until an update is installed. The web installer then exits with code `2`; an interactive run first shows `This web installer was started as an update without a package file (--package-file). Installation aborted.` An update whose `packages` have none for the app's arch fails to download with `ERR_UPDATER_NO_WEB_PACKAGE_FOR_ARCH` (with a link here).

electron-updater starts a web installer for an update with `--updated` and passes the package it downloaded and verified against the update manifest with `--package-file`. A web installer built by electron-builder that is started with `--updated` but without `--package-file` aborts before it changes anything. electron-updater starts it that way only when `latest.yml` names the web installer without its `packages`. When `latest.yml` lists `packages` but none for the app's arch (neither its own nor `ia32`), electron-updater rejects the update before downloading it, with `ERR_UPDATER_NO_WEB_PACKAGE_FOR_ARCH`.

**Action:** none if you publish the `latest.yml` electron-builder writes for `nsis-web`, which lists the `packages`. If you write it yourself, list them. Build the `nsis-web` target for every arch your app is installed on.

### NSIS update installer start and elevate.exe {#nsis-update-installer-start-and-elevate-exe}

**How you'll find out:** **Silent** at build time. On users' machines the install fails with `ERR_UPDATER_INSTALLER_START_FAILED` or `ERR_UPDATER_INSTALLER_ELEVATION_REFUSED` (with a link here).

When Windows refuses to start a downloaded NSIS update installer, the error code decides what electron-updater does:

- `EACCES` (the installer asks for administrator rights, which the app does not run with) and `UNKNOWN` (the code of Windows errors that have no Node.js name, such as `ERROR_ACCESS_DISABLED_BY_POLICY`: default AppLocker or WDAC rules let only administrators run files outside Program Files and Windows) are retried through `elevate.exe`, under the rule below. Where the rule refuses `elevate.exe`, the install emits an `error` event with the code `ERR_UPDATER_INSTALLER_ELEVATION_REFUSED`.
- `ENOENT` (the installer file or its folder is missing) emits an `error` event with the code `ERR_UPDATER_INSTALLER_START_FAILED`. electron-updater neither starts a missing installer elevated nor opens it with the shell.
- Any other error is emitted unchanged.

`quitAndInstall()` and the install on launch wait for the installer to start: when the start is refused or fails, the install returns `false` and the app keeps running. The install on quit cannot wait for it, so the app quits either way.

`elevate.exe` starts the installer with administrator rights. electron-updater runs it — for an update whose update info sets `isAdminRightsRequired` (every [per-machine build](#nsis-per-machine-builds-set-isadminrightsrequired)) and for the `EACCES` and `UNKNOWN` retry — only when the current user can modify none of these: `elevate.exe` itself, the `resources` folder that holds it, and the install folder of the app (the folder of its executable). Windows folder permissions decide this, so electron-updater tries: it opens `elevate.exe` for writing without changing it, and creates and removes a file in each folder. When the user can write to any of them, or electron-updater cannot tell, `elevate.exe` is not run. A missing `elevate.exe` in folders the user cannot write is run like a present one and fails with the error of its start.

Where `elevate.exe` is not run, an update with `isAdminRightsRequired` is started directly, like any other update, and gets the rights of the app, never more:

- **An app that runs with administrator rights** can write to its own folders, so `elevate.exe` is not run for it, and it starts the installer directly, with those rights and without a UAC prompt. That is an app started with **Run as administrator**, any app of an administrator on a machine with UAC turned off (`EnableLUA` set to `0`), and any app of the built-in Administrator account unless Admin Approval Mode is turned on for that account.
- **An app that does not run with administrator rights** gets no elevated installer there: Windows refuses to start the per-machine installer for it (`EACCES`), and the update fails with `ERR_UPDATER_INSTALLER_ELEVATION_REFUSED`. That is the case for a per-machine install in a folder users can write to, and for an **app installed per user whose update is a per-machine build**: an update cannot switch a per-user installation to a per-machine one unless the app runs with administrator rights.

A per-machine install under Program Files meets the `elevate.exe` rule, so an app there that runs without administrator rights starts its updates through `elevate.exe` and its UAC prompt.

**Action:** none for most apps. Install per-machine apps into a folder only administrators can write: build them with `nsis.perMachine: true` (installed under Program Files), and if your assisted installer (`oneClick: false`) lets users choose the installation folder for all users, have them choose such a folder. To move a per-user app to a per-machine build, keep the per-machine build off the update feed of the per-user installs and have users install it with its installer. Where AppLocker or WDAC lets only administrators run files outside Program Files and Windows, install the app under Program Files with `nsis.perMachine: true`, so that its updates start through `elevate.exe`, or allow the update installer in the policy. If other security software on your users' machines blocks the update installer, allow it there.

### Downloaded updates are checked again right before they are installed {#downloaded-updates-are-checked-again-before-they-are-installed}

**How you'll find out:** **Silent** at build time. On users' machines an update whose file changed after it was downloaded is not installed, and fails with `ERR_UPDATER_UPDATE_FILE_CHANGED` (with a link here); on Windows, an installer whose signature is rejected at one of the new checks fails with `ERR_UPDATER_INVALID_SIGNATURE` (with a link here); an update whose update info has no checksum for its file is not downloaded, and fails with `ERR_UPDATER_NO_CHECKSUM` (with a link here).

A downloaded update waits in the updater's `pending` cache directory until it is installed. Right before the installer or package is started (on quit, by `quitAndInstall()`, `install()` / `installAsync()`, or the install on next launch), the NSIS, AppImage, deb, rpm and pacman updaters hash it again, and the web package of an NSIS web installer too, and compare it with the SHA-512 of the update info it was verified against in this session, which is kept in memory and never read back from that directory. On Windows, an NSIS installer cached by an earlier launch that an update check reuses, without downloading it again, is verified like a downloaded one, its signature and then its ProductVersion, and the signature is verified again before `quitAndInstall()`, `installAsync()` or the install on next launch start the installer. The install on quit cannot wait for a signature check and relies on the hash, which ties the installer to the file verified in this session. When a check fails, the update is not installed: it is removed, so that the next update check downloads it again, and an `error` is emitted.

The hash is checked against the checksum of the update info, so an update file is downloaded only when its update info has a `sha512` (or legacy `sha2`) checksum for it, whatever the provider: the GitLab and private GitHub providers and a custom `updateProvider` reject such update info before the download starts with `ERR_UPDATER_NO_CHECKSUM`, as the other built-in providers do.

The `pending` cache directory also records whether an NSIS update needs administrator rights (`isAdminRightsRequired`, which decides whether its installer is started through `elevate.exe`). An update check that reuses a cached update starts it with the `isAdminRightsRequired` of the update info it fetched, and so does the install on next launch. The install on next launch also installs the cached file only when it is the file the updater's `findUpdateFile` picks from that update info for a download. An updater subclass whose `doDownloadUpdate` downloads another file, whether it extends `BaseUpdater` (whose `findUpdateFile` picks the first file) or a built-in updater such as `NsisUpdater`, overrides `findUpdateFile` to return that file; otherwise its pending update is not installed, its install-on-next-launch marker is cleared, and a warning with a link here is logged. A record that marks the update as per-machine can make the automatic install at launch skip it; `installPendingUpdateIfAvailable()` then installs it with the flag of the update info.

**Action:** none for an update that nothing changes after it is downloaded. A hand-written `latest*.yml` needs a `sha512` for each file, which electron-builder writes. Don't modify a downloaded update file in the updater's cache (for example from `verifyUpdateFile`): a file that does not match its SHA-512 is not installed. If your app uses an updater subclass whose `doDownloadUpdate` downloads another file than its `findUpdateFile` picks, override `findUpdateFile` to return that file.

### Each updater takes only an update file of its own type {#update-file-type}

**How you'll find out:** **Silent** at build time. On users' machines the update fails with `ERR_UPDATER_UPDATE_FILE_NOT_FOUND`, `ERR_UPDATER_ZIP_FILE_NOT_FOUND`, `ERR_UPDATER_INVALID_FILE_NAME` or `ERR_UPDATER_INVALID_UPDATE_FILE` (with a link here).

Each updater downloads a file of its own type from the update info: the NSIS updater an `.exe`, the macOS updater a `.zip`, the AppImage updater an `.AppImage`, and the deb, rpm and pacman updaters a `.deb`, `.rpm` or `.pacman` file. A file has the type when its URL path, or its `url` in `latest*.yml`, ends with the extension, in any case. The `url` names the file where the download URL does not, as with a private GitHub repository, whose files are downloaded from API URLs. An update without a file of the type fails with `ERR_UPDATER_UPDATE_FILE_NOT_FOUND`, or `ERR_UPDATER_ZIP_FILE_NOT_FOUND` on macOS, before anything is downloaded: a file of another type, or one named without an extension, is never downloaded in its place. The updater saves the file in its cache under a name with the extension, and an updater subclass whose `findUpdateFile` returns a file of another type fails with `ERR_UPDATER_INVALID_FILE_NAME`.

An AppImage update is also an AppImage that the machine runs: an ELF executable built for the arch of the running app. The AppImage updater checks this after the download, before it reuses an update that an earlier launch downloaded, and before it replaces the installed AppImage. A file that fails the check is removed, the installed AppImage is kept, and the update fails with `ERR_UPDATER_INVALID_UPDATE_FILE`.

**Action:** none if you publish the files electron-builder builds together with their `latest*.yml`. If you set an `artifactName` without `${ext}`, add it, so that each file name ends with the extension of its type. A `latest*.yml` you write yourself names each file with its extension, and an updater subclass returns a file of its own type from `findUpdateFile`.

### Full downloads stop at the declared size {#full-downloads-stop-at-the-declared-size}

**How you'll find out:** **Silent** at build time. On users' machines the download fails with `ERR_UPDATER_DOWNLOAD_SIZE_EXCEEDED` (with a link here).

A full download (an installer, a macOS zip, a Linux package or an `nsis-web` package) stops, and its connection is closed, as soon as it has received more bytes than the `size` that `latest*.yml` declares for the file. A file without a numeric `size` in the manifest is not limited (electron-builder writes none for an NSIS installer built with `nsis.differentialPackage: false` or for the `nsis-web` installer itself).

**Action:** none for manifests electron-builder generated with the files they describe. If a release process changes a file after `latest*.yml` is written (for example, signs the installer again), it must regenerate the `sha512` and the `size` together, as the SHA-512 check already required.

### Channel files are limited to 10 MiB {#channel-files-are-limited-to-10-mib}

**How you'll find out:** **Silent** at build time. On users' machines the update check fails with `ERR_UPDATER_RESPONSE_TOO_LARGE` (with a link here).

electron-updater stops reading a channel file (`latest*.yml`) larger than 10 MiB (10485760 bytes) and fails the update check with `ERR_UPDATER_RESPONSE_TOO_LARGE`, with every built-in provider. Release feeds and provider API responses (such as the GitHub releases feed or a list of releases) are not limited, since their size grows with the release history.

**Action:** none for manifests electron-builder writes: they are a few KB. If a channel file of yours can be larger (for example, one that embeds very large `releaseNotes`), set `maxUpdateInfoSize` (in bytes) in the `publish` configuration, which electron-builder writes into `app-update.yml` so installed apps use it, or set `autoUpdater.maxUpdateInfoSize` in the app, which overrides it. Both take a positive integer, or `0` for no limit. See [Update security options](../features/auto-update.md#update-security-options).

### Linux: gksudo, kdesudo and beesu are not used {#linux-gksudo-kdesudo-and-beesu-are-not-used}

**How you'll find out:** **Silent** at build time. On a user's machine that has `gksudo`, `kdesudo` or `beesu` in the system directories, electron-updater logs once per updater, with a link here, that it does not use them: an info message where `pkexec` elevates the install, a warning where `sudo` does. An install that `sudo` does not run fails with an error that links to [Linux: pkexec and sudo install a copy of the package that root checks](#linux-update-checked-copy).

To install a deb, rpm or pacman update, electron-updater elevates the package manager with `pkexec` when it is installed in `/usr/sbin`, `/usr/bin`, `/sbin` or `/bin`, else with `sudo` (see [Linux: updates are elevated only with programs from the system directories](#linux-update-elevation)). Both get the package on stdin for the checked install (see [Linux: pkexec and sudo install a copy of the package that root checks](#linux-update-checked-copy)). `gksudo`, `kdesudo` and `beesu` take the install command as a single string, and electron-updater does not use them. Where one of them is installed and `pkexec` is not, `sudo` elevates the install: it asks for the password on the app's terminal, which an app started from the desktop does not have, or, with classic sudo, through an askpass helper where one is configured (sudo-rs uses one only with `-A`, which electron-updater does not pass). See [Linux elevation helpers](../features/auto-update.md#linux-elevation-helpers).

**Action:** none on most systems: desktop installs of the distributions that package `gksudo`, `kdesudo` or `beesu` include polkit, which provides `pkexec`. Where your users' machines have one of these helpers but no `pkexec`, have them install polkit (`pkexec`) and run a polkit authentication agent in the session, such as polkit-gnome, lxpolkit or mate-polkit, for a graphical authentication prompt.

### Linux: updates are elevated only with programs from the system directories {#linux-update-elevation}

**How you'll find out:** **Silent** at build time. On users' machines electron-updater logs a warning (with a link here) when it skips a `pkexec` found elsewhere in `PATH`. An update whose package manager is in none of the system directories, or that finds neither `pkexec` nor `sudo` there, fails with an error that links here.

To install a deb, rpm or pacman update, electron-updater runs the package manager as root through an elevation helper. Both are found and run as follows:

- **Only from the system directories.** The elevation helper (`pkexec`, else `sudo`) and the package manager (`dpkg`, `apt`, `apt-get`, `dnf`, `yum`, `zypper`, `rpm` or `pacman`) are looked up only in `/usr/sbin`, `/usr/bin`, `/sbin` and `/bin`, and run by their absolute path there. A symlink in these directories is followed wherever it leads, since only root can create or change an entry in them (such as `/bin` → `/usr/bin` on merged-`/usr` systems, `/usr/bin/dnf` → `dnf5`, or `/usr/bin/sudo` → `/etc/alternatives/sudo` → `/usr/lib/cargo/bin/sudo` where sudo-rs is the system `sudo`); it has to lead to an executable regular file. A copy found elsewhere in the app's `PATH` is never used. A `pkexec` found only elsewhere in `PATH` is skipped with a warning, and `sudo` is used. A package manager found only elsewhere, or no helper at all in these directories, fails the update with `ERR_UPDATER_ELEVATION_COMMAND_NOT_FOUND` (`<name> not found in /usr/sbin:/usr/bin:/sbin:/bin`).
- **`pkexec`, else `sudo`.** electron-updater elevates with `pkexec` (polkit) whenever it is installed, else with `sudo`. `pkexec` runs the command in a minimal environment of its own. `gksudo`, `kdesudo` and `beesu` are not used (see [Linux: gksudo, kdesudo and beesu are not used](#linux-gksudo-kdesudo-and-beesu-are-not-used)).

**Action:** none on most systems, where the distribution installs these programs in `/usr/bin` or `/usr/sbin`. A helper or package manager installed elsewhere (such as `/usr/local/bin`, `/opt` or the user's home directory) is not used: install the distribution's package instead. If the package manager needs a proxy to fetch dependencies (for example for the `apt-get install -f` that repairs a failed `dpkg -i`), set it in the package manager's own configuration (such as `Acquire::http::Proxy` in `/etc/apt/apt.conf.d/` or `proxy=` in `/etc/dnf/dnf.conf`), not in the app's environment. See [Linux elevation helpers](../features/auto-update.md#linux-elevation-helpers).

### Linux: pkexec and sudo install a copy of the package that root checks {#linux-update-checked-copy}

**How you'll find out:** **Silent** at build time. On users' machines electron-updater logs a warning (with a link here) the first time an updater installs a deb, rpm or pacman update with `pkexec` or `sudo`. An install that root cannot check, or that `sudo` does not run, fails with an error that links here.

With `pkexec` or `sudo`, electron-updater runs `/bin/sh` as root with a short script and gives it the downloaded package on stdin, opened before the authentication prompt; an app that runs as root runs the same script itself. The script, as root:

1. copies the package, up to its verified size, into a new directory under `/var/tmp` that only root can use;
2. hashes the copy with `sha512sum` (or `sha256sum`, for update info that only has the legacy `sha2` checksum) and compares it with the checksum the update was verified with;
3. runs the package manager on the copy, with umask `022` and no input, and removes the directory once the package manager has returned. A script that is stopped while the package manager runs leaves the directory to the system's cleanup of `/var/tmp`.

The update is also checked before the prompt (see [Downloaded updates are checked again before they are installed](#downloaded-updates-are-checked-again-before-they-are-installed)).

- **A copy with another checksum** is not installed: the update fails with `ERR_UPDATER_UPDATE_FILE_CHANGED`, and the downloaded update is removed and downloaded again on the next update check.
- **No `sha512sum` / `sha256sum`** in `/usr/sbin`, `/usr/bin`, `/sbin` or `/bin` fails the update with `ERR_UPDATER_ELEVATION_COMMAND_NOT_FOUND`; no room for the copy in `/var/tmp` fails it as well.
- **Rules for the package manager do not apply to `/bin/sh`.** A polkit rule or a sudoers entry that lets the package manager run as root without a password does not apply to the install. polkit shows its authentication prompt, which asks a user who is not an administrator for an administrator's password. `sudo` asks an administrator for the password, and refuses `/bin/sh` to a user whose sudoers entries name only the package manager (sudo-rs without asking for a password, classic sudo after asking).
- **`sudo` asks for the password on the app's terminal.** `sudo` elevates the install only where `pkexec` is missing. electron-updater runs it with `-k`: it ignores the credentials it has cached and caches none, so where sudoers requires a password, it asks for it for each command of the install (twice for a `dpkg -i` that `apt-get install -f` repairs, three times for a `pacman -U` retried after `pacman -Sy`), like `pkexec` under polkit's default policy. An app started from the desktop has no terminal: classic sudo then asks only through an askpass helper, named by `SUDO_ASKPASS` in the app's environment or by `Path askpass` in `/etc/sudo.conf`, while `DISPLAY` is set, and sudo-rs (the default `sudo` on Ubuntu since 25.10) does not ask, as electron-updater does not pass `-A`. A `sudo` that does not run the install of the package fails the update with an error that links here (sudo's exit code `1`); one that does not run a repair (`apt-get install -f -y`, `pacman -Sy`) fails it with sudo's own message.
- **`pkexec` needs a polkit authentication agent.** electron-updater runs `pkexec` with `--disable-internal-agent`, so the prompt comes from the polkit authentication agent of the desktop session, which desktop environments such as GNOME and KDE Plasma start. Without an agent, `pkexec` exits with `127` ("No authentication agent found") and the update fails with an `ElevationDeniedError`.
- **The repair runs only after the package manager failed.** The `apt-get install -f -y` that repairs a failed `dpkg -i`, and the `pacman -Sy` and second `pacman -U` after a failed `pacman -U`, run only when the package manager ran and failed. A refused authentication (a dismissed polkit dialog, a wrong `sudo` password, sudoers rules that do not allow `/bin/sh`) ends the install without them.

`gksudo`, `kdesudo` and `beesu` are not used (see [Linux: gksudo, kdesudo and beesu are not used](#linux-gksudo-kdesudo-and-beesu-are-not-used)).

**What users see:** with polkit 122 and older (such as Ubuntu 22.04 and Debian 12), the polkit dialog says ``Authentication is needed to run `/bin/sh' as the super user``. polkit 123 and newer (such as Ubuntu 24.04, Fedora 43 and Ubuntu 26.04) show the start and the end of the command line instead, such as `/bin/sh -c # electron-updater: install ... 104857600 update.deb /usr/bin/dpkg -i` for a dpkg install.

**Action:** none for most apps. Users' machines need `sha512sum` (part of coreutils, installed on every common distribution) and room for one copy of the package in `/var/tmp`. Where an app started from the desktop updates with `sudo`, install `pkexec` (the `pkexec` package on Debian and Ubuntu) and make sure a polkit authentication agent runs in the session; with a plain window manager, start one with the session, such as polkit-gnome, lxpolkit or mate-polkit. electron-updater's docs [advise against rules that let the package manager run as root without a password](../features/auto-update.md#linux-update-authenticity); don't replace one with a rule for `/bin/sh`, which would let any process running as the user run any command as root.

---

### Update manifests whose YAML aliases expand too far are rejected {#update-manifest-yaml-aliases-are-limited}

**How you'll find out:** **Silent** at build time. On users' machines the update check fails with `ERR_UPDATER_INVALID_UPDATE_INFO` (with a link here).

YAML aliases (`&name` / `*name`) let a manifest reuse a value. electron-updater counts the values, mapping keys and string characters a `latest*.yml` reaches, an aliased value each time it is referenced, and rejects the manifest with `ERR_UPDATER_INVALID_UPDATE_INFO` once the total exceeds 100000 (or the file's length, if that is larger). This applies to every built-in provider, including private GitHub repositories, whose manifest is parsed the same way as the others.

A `latest*.yml` as electron-builder writes it, with no aliases and only string keys, stays within the limit, so its own manifests are unaffected. A manifest that a script or another tool writes or rewrites can be affected: for example, one that merges the `latest-mac.yml` files of several builds with js-yaml's `dump` without `noRefs: true`, and so shares a large value such as the release notes three or more times through aliases.

The Bitbucket and Keygen providers report a manifest they cannot parse (invalid YAML, or aliases past the limit) with `ERR_UPDATER_INVALID_UPDATE_INFO`, like the other providers; electron-updater 6 reported it as `ERR_UPDATER_LATEST_VERSION_NOT_FOUND`. A failed request for the manifest fails with `ERR_UPDATER_LATEST_VERSION_NOT_FOUND`, except a manifest over the channel-file size limit, which fails with `ERR_UPDATER_RESPONSE_TOO_LARGE` like with the other providers.

**Action:** none if electron-builder writes your `latest*.yml` and nothing rewrites it. If a tool of your own writes or edits it, write it without aliases (js-yaml: `dump(info, { noRefs: true })`, as electron-builder does) or repeat the shared values inline, and check that its output contains no `&` / `*` anchors. App code that checks for `ERR_UPDATER_LATEST_VERSION_NOT_FOUND` with the Bitbucket or Keygen provider should also handle `ERR_UPDATER_INVALID_UPDATE_INFO`.

### An update manifest key that cannot be read fails the update check {#unreadable-update-manifest-key}

**How you'll find out:** **Silent** at build time, except for an entry of `updateManifest.publicKey` that is not an Ed25519 public key, such as a private key, which fails the build with an `InvalidConfigurationError`. On users' machines the update check fails with `ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY` or `ERR_UPDATER_UPDATE_CONFIG_UNREADABLE`; every one of these errors links here.

electron-updater verifies the [update manifest signature](../features/signed-update-manifests.md) with the keys of `autoUpdater.updateManifestPublicKey` when it holds a key, otherwise with the `updateManifestPublicKey` of `app-update.yml`, which electron-builder writes from the signing keys. `null` or `undefined`, an empty or blank string, and a list of such strings in `autoUpdater.updateManifestPublicKey` count as not set. Without a key in either, the signature is not verified and a warning is logged.

- **No `app-update.yml`** (reading it fails with `ENOENT`), or one without `updateManifestPublicKey` (or with `null`), means no key.
- **An `autoUpdater.updateManifestPublicKey` that is not a string or a list of strings**, such as the `Buffer` that `fs.readFileSync` returns for a key file, a `KeyObject`, a number or a list with a number in it, fails the update check with `ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY`, whatever `app-update.yml` holds.
- **An `updateManifestPublicKey` in `app-update.yml` that holds no key** (an empty string or list, blank entries only, or a value that is not a string or a list of strings, such as a number or a list with a number in it) fails the update check with `ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY`. The message names what the value is, never the value.
- **An `app-update.yml` that cannot be read for any reason other than not existing (`ENOENT`), or that does not parse to a mapping** (no read permission, a directory, a YAML error, an empty file, a scalar, a list) fails the update check of an app whose feed comes from `setFeedURL` or the updater's constructor options with `ERR_UPDATER_UPDATE_CONFIG_UNREADABLE`. Any other app reads its feed from that file, so its update check fails before, with the read error or because the file names no provider. A download reads the file as well, for the name of the updater's cache directory, and fails when the file cannot be read.
- **A test suite that runs the updater outside Electron**, with a feed from `setFeedURL`, gets `ERR_UPDATER_UPDATE_CONFIG_UNREADABLE` as well, because the path of `app-update.yml` cannot be resolved there (`process.resourcesPath` is undefined): point `updateConfigPath` at a config file, or at a path that does not exist for no key.
- **Every entry of the trust list must be an Ed25519 public key** (PEM or base64 SPKI), in `autoUpdater.updateManifestPublicKey` and in `app-update.yml`; blank strings are skipped. An entry that is not one, such as a malformed key or a key of another type, fails the update check with `ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY`, whether or not the manifest is signed, and even when another entry would verify the manifest: `[publicKey, "not a key"]` fails the check for a manifest that `publicKey` verifies. The message names the entry by its position (`entry #2 of 2`, counted with blank strings skipped and each PEM block of a string as one key), never its value. electron-builder refuses such an entry in `updateManifest.publicKey`, so the build fails before it writes `app-update.yml`.
- **A private key** where a public key belongs, in `autoUpdater.updateManifestPublicKey` or in `app-update.yml`, is such an entry: it fails the update check with `ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY` and a message of its own, whatever its PEM label (`PRIVATE KEY`, `ENCRYPTED PRIVATE KEY`, ...). electron-builder refuses one in `updateManifest.publicKey` as well.

**Action:** none for the `app-update.yml` electron-builder writes: it writes `updateManifestPublicKey` only with public keys. If you write or edit `app-update.yml` yourself, set `updateManifestPublicKey` to the public key (PEM or base64 SPKI) or a list of public keys and nothing else, and keep the file a readable mapping. If your app sets `autoUpdater.updateManifestPublicKey`, set it to the text of the public key, which `electron-builder create-update-key` prints (`fs.readFileSync(file, "utf8")` for a key file), or a list of public keys and nothing else. If your tests run the updater outside Electron, set `updateConfigPath` as above.

### macOS: no update is downloaded for an app on a read-only volume {#macos-read-only-volume}

**How you'll find out:** **Runtime error** on users' machines: `downloadUpdate` (and the download that `checkForUpdates` starts with `autoDownload`) rejects with `ERR_UPDATER_MAC_READ_ONLY_VOLUME` and emits `error`; the message links here.

Squirrel.Mac installs no update for an app that runs from a read-only volume: the mounted disk image, or the read-only copy macOS runs an app from (App Translocation) when it is started from the Downloads folder. In v26, electron-updater downloaded the whole update first, emitted `update-downloaded`, and Squirrel.Mac then failed with "Cannot update while running on a read-only volume". In v27, electron-updater asks the file system before the download and fails there, with the path of the app bundle in the message. `update-available` is still emitted.

With `autoInstallEvent: "manual"`, `downloadUpdate()` and the `downloadPromise` of `checkForUpdates()` resolved in v26, because Squirrel.Mac got the update, and failed, only at `quitAndInstall()`. In v27 they reject, so an app that ignores `downloadPromise` now gets an unhandled rejection there. With the default `autoInstallEvent` they already rejected, after the download.

**Action:** none; such an install could not update before either. If your app shows update errors to the user, tell them to move the app out of the disk image or the Downloads folder (to `/Applications`, or to `~/Applications` for a user who is not an administrator) and start it from there. `autoUpdater.installAccess()` reports this state (`read-only-volume`) before an update check; see [apps the current user cannot replace](../features/auto-update.md#macos-install-access), which also covers apps installed by an MDM tool or an administrator.

### `stagingPercentage` keeps fractions and is read with `Number()` {#staging-percentage-strings}

**How you'll find out:** **Silent** at build time. On users' machines electron-updater logs a warning once per updater, with a link here, when it reads a string such as `"10%"` with `parseFloat`, and a warning when the value holds no percentage.

electron-updater 6 read `stagingPercentage` from `latest*.yml` with `parseInt`: it dropped fractions (`12.5` was 12%), read `"10%"` as 10%, `"1e2"` as 1%, `"0x32"` as 0% and `[5]` as 5%, and offered the update to every user for `""`, `" "`, `true` and `false`. electron-updater 7 reads a number, boolean or string with `Number()`, and a string that `Number()` cannot read with `parseFloat`, as the percentage it starts with: `12.5` is 12.5%, `""`, `" "` and `false` are 0 (no user), `true` is 1%, `"1e2"` is 100%, `"0x32"` is 50%, and `"10%"` is 10%, with a warning. A string with no number in it, such as `"abc"`, a list or a mapping offers the update to every user, with a warning. electron-updater 7.0.0-alpha.8 to alpha.17 read the value with `Number()` alone, so a string such as `"10%"` offered the update to every user. A [signed manifest](../features/signed-update-manifests.md) cannot hold a string here.

**Action:** write `stagingPercentage` as a plain number, such as `stagingPercentage: 10` or `stagingPercentage: 12.5`.

## electron-updater API {#electron-updater-api}

### electron-updater 7 is an ES module {#electron-updater-esm}

**How you'll find out:** **`ERR_REQUIRE_ESM` when the app starts**, in an unbundled CommonJS main process on Electron 34.4 or earlier. A CommonJS TypeScript main process compiled with `"module": "node16"` gets a TypeScript error (TS1479).

electron-updater 7 and builder-util-runtime ship only as ES modules. An ES-module main process (`"type": "module"` or `.mjs`, which Electron runs from version 28) imports them, and so does a bundled one. An unbundled CommonJS main process can `require()` them on Electron 34.5 and later (Node.js 20.19 and later). On Electron 33 and earlier and on 34.0 to 34.4, `require("electron-updater")` throws `ERR_REQUIRE_ESM`.

In a CommonJS TypeScript main process, TypeScript rejects `import { autoUpdater } from "electron-updater"` with `"module": "node16"` (TS1479; TS1541 for `import type`), and with `"nodenext"` on TypeScript older than 5.8: use `"module": "nodenext"` with TypeScript 5.8 or later, `"module": "commonjs"` (`"node"` resolution), `"bundler"` where a bundler compiles the main process, or make the file an ES module.

**Action is required only if** your app has an unbundled CommonJS main process on Electron 34.4 or earlier: load electron-updater with `await import("electron-updater")`, bundle the main process, upgrade Electron, or keep electron-updater 6 with `"electronUpdaterCompatibility": ">=6"` (see [Block map format follows `electronUpdaterCompatibility`](./v27-build-changes.md#block-map-format-follows-electronupdatercompatibility)). A CommonJS TypeScript main process compiled with `"module": "node16"` also needs one of the TypeScript settings above.

### electron-updater has named exports only {#electron-updater-named-exports-only}

**How you'll find out:** **Fails at import.** A main process that runs or is bundled as an ES module fails to load with `SyntaxError: The requested module 'electron-updater' does not provide an export named 'default'` (or the bundler's missing-export error), and TypeScript with `module: "node16"`/`"nodenext"` reports that the module has no default export.

electron-updater 7 is a native ES module with named exports and no default export, so the default import that ES modules used with the CommonJS electron-updater 6 does not resolve:

```diff
- import electronUpdater from "electron-updater"
- const { autoUpdater } = electronUpdater
+ import { autoUpdater } from "electron-updater"
```

CommonJS code keeps `const { autoUpdater } = require("electron-updater")`, on the Electron versions that [load electron-updater 7 with `require()`](#electron-updater-esm).

### `quitAndInstall` takes an options object {#quitandinstall-takes-an-options-object}

**How you'll find out:** **TypeScript error** on `autoUpdater` (typed `AppUpdater`). Plain JavaScript callers, and TypeScript code that calls it on an `NsisUpdater`, `MacUpdater` or Linux updater instance, get a **runtime warning** when they pass booleans.

`AppUpdater.quitAndInstall` takes a single options object, `quitAndInstall({ isSilent, isForceRunAfter, waitUntilNextLaunch })`; electron-updater 6 took the positional booleans `quitAndInstall(isSilent?, isForceRunAfter?)`. TypeScript reports positional booleans on `autoUpdater` as a compile error. In plain JavaScript, and on an `NsisUpdater`, `MacUpdater` or Linux updater instance (whose signatures accept them until electron-updater 8), `quitAndInstall(isSilent, isForceRunAfter)` is read as `{ isSilent, isForceRunAfter }` and logs a warning:

```ts
// Before (v26)
autoUpdater.quitAndInstall(true, false)

// After (v27)
autoUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: false })
```

Defaults are unchanged (`isSilent: false`, `isForceRunAfter: false`). On Windows, `quitAndInstall()` returns before the installer starts: electron-updater verifies the installer's signature again (the default verification gives PowerShell up to 60 s), starts the installer and then quits the app. When the check or the start fails, it emits `error` and the app keeps running. deb, rpm and pacman updates quit the app once the package manager has finished. `app.exit()` does not wait for the install: do not call it right after `quitAndInstall()`, or the update stays downloaded for a later quit. electron-updater 6 started the installer before `quitAndInstall()` returned. The object form also takes `waitUntilNextLaunch`, which defers the install to the next launch of the app — see [Install on Next Launch](../features/auto-update.md#install-on-next-launch-windowslinux).

The next launch installs an update deferred with `waitUntilNextLaunch` by itself, right after the app's own `ready` handlers have run, with any `autoInstallEvent` but `"manual"`. The install quits the app, so a call made after an `await` or a dialog does not run first. To install the update at a moment your app controls on Windows and Linux, set `autoUpdater.autoInstallEvent = "manual"` before the app is `ready` or synchronously in a `ready` handler (the install at launch reads it right after your `ready` handlers have run, so a value set after an `await` comes too late), then call `installPendingUpdateIfAvailable()`. Targets that always elevate (deb, rpm, pacman, per-machine NSIS) keep the update pending for that call. Leave macOS on the default: there `waitUntilNextLaunch` only quits the app and Squirrel.Mac applies the update it staged on relaunch, while `"manual"` leaves the update unstaged and `installPendingUpdateIfAvailable()` resolves `false`, so the update is never applied. See [Install on Next Launch](../features/auto-update.md#install-on-next-launch-windowslinux) for the timing.

### `autoInstallEvent` replaces `autoInstallOnAppQuit` {#autoinstallevent-replaces-autoinstallonappquit}

**How you'll find out:** assigning `autoInstallOnAppQuit` **logs a runtime warning**; TypeScript marks it deprecated (no compile error). With the default `"onQuit"`, a quit caused by the OS session ending **logs a runtime warning** that the update is not installed.

The `autoInstallOnAppQuit` boolean on `AppUpdater` is replaced by an enum, **`autoInstallEvent: "manual" | "onQuit" | "onNextLaunch"`** (default `"onQuit"`), as a boolean cannot represent the three states. Until electron-updater 8, a deprecated `autoInstallOnAppQuit` accessor maps the boolean: assigning `true` sets `autoInstallEvent = "onQuit"` and `false` sets `"manual"`, with a warning, and reading it returns whether `autoInstallEvent` is `"onQuit"`.

| Before | After |
|---|---|
| `autoInstallOnAppQuit = true` (default) | `autoInstallEvent = "onQuit"` (default) |
| `autoInstallOnAppQuit = false` | `autoInstallEvent = "manual"` |
| — *(new in v27)* | `autoInstallEvent = "onNextLaunch"` |

```ts
// Before
autoUpdater.autoInstallOnAppQuit = false

// After
autoUpdater.autoInstallEvent = "manual"
```

With the default `"onQuit"`, the update is installed when the app quits, except on a quit caused by the OS session ending. On Windows that is a shutdown, restart or log off that an app window receives as `session-end` (an app without windows is not covered); on Linux, a shutdown or restart that `powerMonitor` reports as `shutdown`. That quit logs a warning, and the update stays downloaded for the next quit; electron-updater 6 started the install on that quit too. If your users usually end the app by shutting down or logging off, set `autoInstallEvent = "onNextLaunch"`: per-user NSIS and AppImage install the update at the next launch, and deb, rpm, pacman and per-machine NSIS keep it pending until the app calls `installPendingUpdateIfAvailable()`. macOS is not affected: Squirrel.Mac applies the update it staged. `"onNextLaunch"` defers the install to the next launch, so the OS cannot end the installer during session end, and is planned to become the default in electron-updater 8 — see [Install on Next Launch](../features/auto-update.md#install-on-next-launch-windowslinux).

### `downloadUpdate()` resolves with a `DownloadExecutorResult` object {#downloadupdate-resolves-with-a-downloadexecutorresult-object}

**How you'll find out:** **TypeScript error.** Plain JavaScript code that indexes (`files[0]`) or destructures the result as an array gets the files and a **runtime warning**, once per updater instance, until electron-updater 8.

`AppUpdater.downloadUpdate()` — and `UpdateCheckResult.downloadPromise`, the same promise handed back by `checkForUpdates()` when `autoDownload` is enabled — resolves with a **`DownloadExecutorResult`** object (exported from `electron-updater`) that names both files; electron-updater 6 resolved with a positional `Array<string>`: `[updateFile]`, or `[updateFile, packageFile]` for NSIS *web* installers:

```ts
interface DownloadExecutorResult {
  readonly updateFile: string // the downloaded installer / AppImage / zip
  readonly packageFile?: string // the NSIS web-installer package, only set for web installers
}
```

This is a **hard compile break in TypeScript**. In plain JavaScript, indexing (`files[0]`, `files[1]`) and array destructuring return the files in the order of the electron-updater 6 array until electron-updater 8 and log a warning; other array use does not work: `files.length` reads `undefined`, and array methods such as `files.forEach(...)` throw a `TypeError`. Update the call sites:

```ts
// Before (v26 / electron-updater 6)
const files = await autoUpdater.downloadUpdate()
const installer = files[0]

const result = await autoUpdater.checkForUpdates()
const [downloaded] = (await result?.downloadPromise) ?? []

// After (v27 / electron-updater 7)
const { updateFile, packageFile } = await autoUpdater.downloadUpdate()

const result = await autoUpdater.checkForUpdates()
const downloaded = (await result?.downloadPromise)?.updateFile
```

Code that only awaits the promise for its side effects, or that relies on the `update-downloaded` event, needs no change. Additively, the `update-downloaded` event payload (`UpdateDownloadedEvent`) carries `packageFile` for web installers, next to `downloadedFile`.

### `UpdateCheckResult.versionInfo` is removed {#updatecheckresultversioninfo-is-removed}

**How you'll find out:** **TypeScript error.** Plain JavaScript callers that read it get `undefined` and a **runtime warning**, once per updater instance.

The `versionInfo` member of the `UpdateCheckResult` that `checkForUpdates()` and `checkForUpdatesAndNotify()` resolve with is removed. Read `updateInfo`, which holds the same object:

```ts
// result?.versionInfo.version → result?.updateInfo.version
const result = await autoUpdater.checkForUpdates()
const version = result?.updateInfo.version
```

Reading `versionInfo` returns `undefined`, so code such as `result.versionInfo.version` throws a `TypeError`; the warning logged right before it names `updateInfo` and links here. `versionInfo` is not an enumerable property of the result, which serializes as `{ isUpdateAvailable, updateInfo, ... }`.

**Action:** replace `versionInfo` with `updateInfo`.

### `autoUpdater.channel` takes a channel name or `null` {#autoupdater-channel-validated}

**How you'll find out:** **Runtime error** (`ERR_UPDATER_INVALID_CHANNEL`) at the assignment.

Assigning `autoUpdater.channel` anything but a non-empty string, `null` or `undefined`, such as `""` or the `false` of `isBeta && "beta"`, throws `ERR_UPDATER_INVALID_CHANNEL`, on the first assignment too. electron-updater 6 checked an assignment only once a value other than `null` or `undefined` had been assigned; it used the channel of the update configuration for a falsy value, such as `""` or `false`, and any other value, such as a number, as the channel name. `null` resets the channel to the one of the update configuration.

**Action:** assign a channel name only when the app uses one, e.g. `if (isBeta) autoUpdater.channel = "beta"`.

### `BaseUpdater.quitAndInstallCalled` is removed {#baseupdaterquitandinstallcalled-is-removed}

**How you'll find out:** **TypeScript error** in a subclass. A plain JavaScript subclass that reads or sets it gets a **runtime warning**, once per updater instance.

The protected `quitAndInstallCalled` flag of `BaseUpdater` is removed. The updater tracks the install in its own private state: a failed install can be retried as is, and an install started while another one runs, or after one installed the update, started its installer or marked it for the next launch, is ignored with a warning. Reading `this.quitAndInstallCalled` returns `undefined`, and setting it does nothing: it neither stops later installs nor lets a second install start.

**Action:** remove the code that reads or sets `quitAndInstallCalled` in a custom updater subclass. To stop the update from being installed when the app quits, set `autoInstallEvent = "manual"`.

### Custom updater subclasses: changed protected members {#updater-subclass-protected-members}

**How you'll find out:** **TypeScript error** in a subclass; **silent** for a `doInstall` override in an NSIS, deb, rpm or pacman updater subclass and a `runCommandWithSudoIfNeeded` override in a deb, rpm or pacman one, neither of which `quitAndInstall()` calls.

- `AppUpdater._logger` is private in TypeScript: log with `this.log`, which never throws, and set the logger through `this.logger`.
- `BaseUpdater.spawnSyncLog()` returns nothing and does not capture the command's output (electron-updater 6 returned it): run a command whose output you need with `child_process.execFileSync`.
- The deb, rpm and pacman updaters' `runCommandWithSudoIfNeeded(commandWithArgs, elevation)` takes the elevation that `this.resolveElevation()` returns and returns nothing, and `sudoWithArgs()` takes no argument.
- `quitAndInstall()`, `installAsync()` and the install at launch call `doInstallAsync`; the install on quit and `install()` call `doInstall` (electron-updater 6 called `doInstall` for every install). The NSIS updater and the deb, rpm and pacman updaters implement `doInstallAsync` without calling `doInstall`, so in their subclasses a `doInstall` override runs only for the install on quit and for `install()`, with no TypeScript error: override `doInstallAsync` as well. The deb, rpm and pacman updaters run the install commands that `resolveInstallPlan(installerPath)` returns, in both methods: override it to change the commands. Their `doInstallAsync` runs those commands through the protected `runCommandWithSudoIfNeededAsync(commandWithArgs, elevation)`, and their `doInstall` through `runCommandWithSudoIfNeeded`, so a `runCommandWithSudoIfNeeded` override also runs only for the install on quit and for `install()`, and one with the electron-updater 6 signature, `runCommandWithSudoIfNeeded(commandWithArgs)`, gives no TypeScript error: override `runCommandWithSudoIfNeededAsync` as well.

In plain JavaScript, `this._logger` reads the logger, `spawnSyncLog()` returns `undefined`, and a `runCommandWithSudoIfNeeded` call without an elevation throws a `TypeError`, which fails the install.

**Action:** only for an updater subclass that uses these members: update it as above.

### `verifyUpdateCodeSignature` renamed to `verifyUpdateFileAuthenticodeSignature`

**How you'll find out:** **Silent** for code that assigns the old names: they keep working through deprecated shims until electron-updater 8. Reading the protected `_verifyUpdateCodeSignature` logs a **runtime warning**, once per updater instance. A TypeScript subclass that redeclares `_verifyUpdateCodeSignature` as a class field gets a compile error (TS2610); a plain JavaScript one gets a **runtime warning**, once per updater instance.

`NsisUpdater.verifyUpdateCodeSignature` is renamed to `verifyUpdateFileAuthenticodeSignature` and returns a result object; electron-updater 6 resolved `null` for success and a `string` for an error:

```ts
type VerifyUpdateFileResult = { response: "success" } | { response: "failure"; message: string }
```

```ts
import { autoUpdater, NsisUpdater } from "electron-updater"
const updater = autoUpdater as NsisUpdater

// Before (v6)
updater.verifyUpdateCodeSignature = async (publisherNames, path) => (isValid ? null : "why it failed")

// After (v7)
updater.verifyUpdateFileAuthenticodeSignature = async (publisherNames, path) =>
  isValid ? { response: "success" } : { response: "failure", message: "why it failed" }
```

The old name is kept as a compatibility shim that translates in both directions, so code that uses it keeps working; it is deprecated and **will be removed in electron-updater 8**. The same applies to the protected `_verifyUpdateCodeSignature` member, renamed to `_verifyUpdateFileAuthenticodeSignature`: code that assigns it or reads it (for example to wrap the default verify function) keeps the electron-updater 6 contract (`null` when the file is verified, else the failure message) until electron-updater 8 (a read logs a warning once per updater instance), and a function assigned to it may also resolve the new result object. A subclass that *redeclares* it as a class field shadows that accessor, so the field is not called and a warning is logged once per updater instance. Migrate such a subclass: assign the function to `this._verifyUpdateCodeSignature` in its constructor in place of the field, or rename the field to `_verifyUpdateFileAuthenticodeSignature` and return the new result object.

Additively, all updaters gain `AppUpdater.verifyUpdateFile` for app-defined verification of the downloaded file on every path that can lead to an install. See [Custom downloaded-file verification](../features/auto-update.md#custom-downloaded-file-verification).

---

## macOS {#macos}

### macOS default entitlements tightened {#macos-default-entitlements-tightened}

**How you'll find out:** **migrate-schema advisory** for a `mac`, `mas` or `masDev` build whose `sign` (merged `mac` → `mas` → `masDev`; a custom signer names none) names no `entitlements` or no `entitlementsInherit` file, unless that `sign` sets `identity: null` (skip signing); for a `mas` or `masDev` build, the advisory names `build/entitlements.mas.plist` and `@electron/osx-sign`'s sandboxed `default.mas.plist`. A build that signs with the bundled default entitlements logs it once at info level, naming `allow-unsigned-executable-memory` and `disable-library-validation`, with a link here; a MAS build without a `sign.entitlements` (in `mas` or `mac`, or in `masDev` for `mas-dev`) or `build/entitlements.mas.plist` logs that it signs with `@electron/osx-sign`'s `default.mas.plist`. After signing, the build **warns** about libraries that would fail library validation.

The bundled default entitlements file (used when neither `mac.sign.entitlements` nor `build/entitlements.mac.plist` is present) grants **only** `com.apple.security.cs.allow-jit`. `com.apple.security.cs.allow-unsigned-executable-memory` and `com.apple.security.cs.disable-library-validation` are **not granted by default** — modern Electron needs neither in the main process.

- **Nested binaries** (helpers, frameworks, `.node` modules, executables in `app.asar.unpacked`) receive [`@electron/osx-sign`](https://github.com/electron/osx-sign)'s per-file defaults — renderer/GPU helpers: `allow-jit`; plugin helper: Chromium's looser set; everything else: `default.darwin.plist` — unless you supply `build/entitlements.mac.inherit.plist` / `mac.sign.entitlementsInherit` (electron-builder 26 signed them all with one plist).
- **MAS builds** without a `sign.entitlements` (in `mas` or `mac`, or in `masDev` for `mas-dev`) or a `build/entitlements.mas.plist` fall back to `@electron/osx-sign`'s sandboxed `default.mas.plist` (electron-builder 26: the non-sandboxed `mac` template).
- **Ad-hoc builds** (`mac.sign.identity: "-"`) keep working: a built-in ad-hoc entitlements file that includes `disable-library-validation` is applied to the app and its nested binaries.
- **New post-sign warning:** after signing, electron-builder lists Mach-O libraries and bundles under `Contents/Resources/app.asar.unpacked` and `Contents/PlugIns` (which electron-builder never re-signs) whose signature carries a different Team ID (or none) while `disable-library-validation` is not granted — these would fail library validation when loaded. Executables are spawned, not loaded, so they are not subject to library validation and are not flagged.

**Action is required only if** your app loads frameworks, plugins, or native modules signed by another Team ID (or unsigned), or relies on `allow-unsigned-executable-memory`: add the keys back in `build/entitlements.mac.plist` (and in `build/entitlements.mac.inherit.plist` when a helper process or a sidecar executable does the loading — library validation is enforced by the loading process based on its own entitlements, not by what the nested file was signed with). See [Loading third-party or unsigned binaries](../mac.md#loading-third-party-or-unsigned-binaries).

This is a runtime default, not a config-key rename, so `migrate-schema` does not change it.

### macOS: the ASAR integrity digest is embedded {#macos-asar-integrity-digest}

**How you'll find out:** **Warns during the build** when the project has an `afterPack` hook. Otherwise silent.

With Electron 41 and later, electron-builder writes a digest of the `ElectronAsarIntegrity` hashes in `Info.plist` into the Electron Framework binary and signs the framework again ad hoc; signing the app afterwards replaces that signature. With the `enableEmbeddedAsarIntegrityValidation` fuse, Electron then refuses to start an app whose `Info.plist` hashes do not match the digest. The digest is computed from `Info.plist` as `afterPack` left it, right before the fuses are flipped and the app is signed. It is skipped on non-macOS hosts (with a warning), with `asar: false` or `asar.disableIntegrity: true`, and for `--prepackaged` apps.

```json5
{ "build": { "mac": { "asarIntegrityDigest": false } } }  // leave the Electron Framework as Electron ships it
```

**Action is required only if** you sign the app yourself in `afterPack` (the framework is signed again after your hook), change `app.asar` or `Info.plist` after `afterPack`, or build `x64` and `arm64` separately and merge them with `@electron/universal` yourself (each framework has its own `_CodeSignature`, which the merge rejects; build the `universal` arch instead). In those cases set `mac.asarIntegrityDigest: false`.

### Mac App Store apps take `extendInfo`, `minimumSystemVersion`, `category` and `darkModeSupport` from `mas` {#mas-info-plist-options}

**How you'll find out:** **Warns during the build** once when these options give a `mas` or `mas-dev` app an `Info.plist` that differs from the one electron-builder 26 wrote.

The `mas` options inherit and override the [macOS options](../mas.md), these four included: the `mas` app takes them from `mac` → `mas`, and the `mas-dev` app from `mac` → `mas` → `masDev`. The macOS app takes the `mac` values.

- `extendInfo`: the `mas` (and `masDev`) keys are merged over `mac.extendInfo`, and an array in `mas` is added to the `mac` array.
- `minimumSystemVersion` (`LSMinimumSystemVersion`), `category` (`LSApplicationCategoryType`) and `darkModeSupport` (`NSRequiresAquaSystemAppearance`): a `mas` or `masDev` value replaces the `mac` one.

electron-builder 26 took these options from `mac` alone, except that a `mas.extendInfo` (or `masDev.extendInfo`) next to a `mac.extendInfo` was merged into it when a Mac App Store app was built: that app, and the apps built after it in the same run, the macOS app included, got its keys.

**Action is required only if** you set one of these options in `mas` or `masDev` and the Mac App Store apps should keep the `mac` values: remove it from `mas` / `masDev`.

### Mac App Store apps: a custom signer and a `sign` object replace each other {#mas-custom-sign}

**How you'll find out:** **Warns during the build** once when a custom signer (a function or a module path such as `"./customSign.js"`) and a `sign` object meet in the `mac` → `mas` (→ `masDev`) cascade, in either order.

The `mas` app is signed with the `sign` of `mac` → `mas`, and the `mas-dev` app with the one of `mac` → `mas` → `masDev`: `sign` objects are deep-merged, and a custom signer (a function or a module path) replaces the `sign` before it and is replaced by a `sign` after it. So a `mas.sign` object after a custom `mac.sign` signer has the Mac App Store apps signed with the built-in signer (`@electron/osx-sign`) and the options of that object, and a `masDev.sign` object covers only the `mas-dev` app. The macOS app is signed with `mac.sign`.

A custom signer gets no options from a `sign` object, also not from one it replaces: it is passed the default signing options of the Mac App Store app it signs, with the identity electron-builder finds in the keychain for that app (the one `CSC_NAME` names, if set), the entitlements of `entitlements.mas.plist` and `entitlements.mas.inherit.plist` in the build resources directory (`build` by default) if the project has them, no provisioning profile and no additional binaries.

electron-builder 26 had no `sign` object: the signing options were keys of `mac`, `mas` and `masDev`, merged along the same cascade, and `sign` held only a custom signer. A custom `mac.sign` signer signed the Mac App Store apps too, and every custom signer was passed the signing options of the app it signed (a `mas.sign` signer, for the `mas` app, those of `mac` and `mas`). In electron-builder 27 the signing options of `mas` and `masDev` go in a `mas.sign` or `masDev.sign` object, which replaces the custom signer of an earlier section for the apps it covers. electron-builder 27.0.0-alpha.3 to alpha.18 merged a custom signing function and a `sign` object: they signed the Mac App Store apps with a `mac.sign` function next to a `mas.sign` or `masDev.sign` object, and ignored a `mas.sign` or `masDev.sign` function after a `sign` object.

**Action is required only if** a custom signer should sign Mac App Store apps that a later `sign` object covers (the `mas` and `mas-dev` apps for a `mac.sign` signer, the `mas-dev` app for a `mas.sign` signer): set it in that later `sign` (`mas.sign`, `masDev.sign`) as well, in place of the object. If a custom signer relies on the options of a `sign` object, the one it takes the place of or one of an earlier section, apply them in the signer.

### DMG `filesystem` defaults to APFS {#dmg-filesystem-defaults-to-apfs}

**How you'll find out:** **Silent.**

The default DMG volume filesystem changed from **`HFS+`** to **`APFS`**. APFS is the modern macOS filesystem and produces smaller, faster-to-mount images on current macOS.

- **No action** for most projects.
- **If you must support pre-10.13 (High Sierra) macOS**, which cannot mount APFS volumes, set the filesystem back to `HFS+` explicitly:

```json5
{ "dmg": { "filesystem": "HFS+" } }
```

This is a runtime default, not a config-key rename, so `migrate-schema` does not change it.

### macOS: file names inside a signed app are in NFD form {#macos-nfd-file-names}

**How you'll find out:** **Silent.**

Before signing, a signed build renames every file and directory name inside the `.app` bundle that is not in decomposed (NFD) form to its NFD form, so that the signature stays valid on an HFS+ volume: non-ASCII names from `fileOptions.extraResources`, `fileOptions.extraFiles`, `asar.unpack` or an `afterPack` hook, and the helper bundles and executables of a non-ASCII `productName` or `executableName`. The `.app` bundle's own name keeps the configured form. Opening a file by its precomposed (NFC) name works on macOS, and `fs.readdir` returns the NFD names.

**Action:** only if the app compares `fs.readdir` results with NFC strings: normalize both sides, e.g. `name.normalize("NFC")`.

---

## Windows (NSIS) {#windows-nsis}

### NSIS file-association ProgID format changed {#nsis-file-association-progid-format-changed}

**How you'll find out:** **Warns during the build** when the build has file associations and a custom NSIS script: `nsis.include` or `build/installer.nsh`, or `nsis.script` or `build/installer.nsi`. Otherwise silent.

NSIS installers that declare `fileAssociations` register each association under a unique, Microsoft-recommendation-compliant **ProgID**. electron-builder 26 used the association `name` (or extension) verbatim, which could collide with unrelated applications — most easily when forking a project without changing `fileAssociations[].name`.

The generated ProgID has the form `<program>.<component>`: `<program>` is derived from your `productName` (so it stays readable in the registry) and `<component>` mixes a short readable prefix with a value derived from the app GUID. It is at most 39 characters, contains only letters, digits, and a single period, and never starts with a digit.

**No config change is required, and there is nothing to auto-migrate.** `fileAssociations` and its `name` / `ext` / `description` fields are unchanged; the new ProgID is produced automatically. The installer and uninstaller derive the same ProgID, so registration and removal stay in sync.

**Action is required only if** you ship a custom NSIS script (`nsis.include` or `build/installer.nsh`, `nsis.script` or `build/installer.nsi`) or external tooling that hard-codes the old ProgID — the association `name` or extension — for example to add extra shell verbs or registry entries under that key. Update those references to the new generated value.

> On upgrade, one-click and assisted installers alike run the uninstaller of the installed version, which removes the old-format entry, and register the new ProgID. An old-format entry stays with an installation that the upgrade does not uninstall, such as a per-machine installation when the new version installs per user, until that installation is removed.

### NSIS: a silent assisted install in the per-machine mode asks for elevation {#nsis-silent-per-machine-install-elevates}

**How you'll find out:** **Warns during the build** of an assisted `nsis` or `nsis-web` installer (`oneClick: false`, without `perMachine`) with `selectPerMachineByDefault: true`. On users' machines a silent install (`/S`) that is not run with administrator rights shows a UAC prompt, and exits with code `1223` when the prompt is declined.

A silent assisted installer shows no install mode page. With `selectPerMachineByDefault: true`, one that gets neither `/allusers` nor `/currentuser` and finds no installation selects the per-machine mode. It used to go on without asking for elevation, also when it was not run with administrator rights, and exited with code `0` without the rights to write to `Program Files` or `HKEY_LOCAL_MACHINE`.

Such an install now restarts itself elevated when it is not run with administrator rights, as `/S /allusers` and a silent update of a per-machine installation already did. Windows shows a UAC prompt, which asks a standard user for the name and password of an administrator. When the prompt is declined, nothing is installed and the installer exits with code `1223`. This also applies with `/D=<folder>` and a folder the user can write to.

The same goes for every assisted installer without `perMachine` whose silent install is in the per-machine mode without a per-machine installation to update, such as one with a `customInit` macro that selects that mode; the build warns only for `selectPerMachineByDefault`. With `allowElevation: false` the installer does not ask for elevation: it exits with code `740` and installs nothing.

Nothing changes for a silent install that is run with administrator rights (from an elevated process, or as SYSTEM), for `/S /currentuser`, for interactive installs, or for one-click and `perMachine: true` installers.

**Action:** run a silent per-machine install with administrator rights, or pass `/currentuser` to install per-user without elevation.

### The running-app check gives each PowerShell and `tasklist` command 120 seconds, and `KILL_PROCESS` keeps the stack {#nsis-running-app-check}

**How you'll find out:** **Warns (custom script only).** A build with a custom NSIS script (`nsis.include` or `build/installer.nsh`, `nsis.script` or `build/installer.nsi`) logs a warning once. On your users' machines the change is silent: where PowerShell hangs or fails, the installer, the uninstaller and updates go on, at the latest when the time limit below is reached.

At the start of an installation or uninstallation, the installer and the uninstaller check whether the app runs, through PowerShell where it is available. Each PowerShell and `tasklist` command of the check has 120 seconds without output (`APP_PROCESS_QUERY_TIMEOUT`, in milliseconds: `120000`); electron-builder 26 waited for PowerShell without a limit. No failure of PowerShell or `tasklist` ends the installer, also in silent (`/S`) and update (`--updated`) runs. When a PowerShell availability probe times out, the check finds the app by image name through `tasklist` and ends it only through its path-filtered PowerShell command, never by image name. When the PowerShell process query fails, times out, cannot start or exits with a code other than `0` (the app runs) and `1` (it does not run), such as `0xC0000142` when PowerShell crashes at startup, that process check finds the app by image name through `tasklist`; electron-builder 26 counted the app as not running after such a query. A `tasklist` that cannot list processes, times out or cannot start counts the app as not running. A probe that fails without timing out (PowerShell missing, restricted by policy or crashing at startup) selects the `tasklist`/`taskkill` fallback. Only an app that runs ends the check: when the user cancels the prompt that it runs, or when it cannot be closed (the Retry/Cancel dialog of the force/retry loop, which silent runs answer with Cancel, exit code `2`). See [Application-running checks](../nsis.md#application-running-checks).

**In a custom NSIS script** (`nsis.include` or `build/installer.nsh`, `nsis.script` or `build/installer.nsi`), for example in a `customCheckAppRunning` macro, `KILL_PROCESS` leaves `$0`, `$1` and the stack as it found them and returns no exit code: a `Pop` after `!insertmacro KILL_PROCESS` takes one of the script's own values from the stack, and `$0` holds the script's own value. `$IsPowerShellAvailable` is `2` after an availability probe that timed out: `FIND_PROCESS` then finds the app through `tasklist`, and `KILL_PROCESS` ends it only through its path-filtered PowerShell command (`0`: PowerShell, `1`: the `tasklist`/`taskkill` fallback).

**Action:** none for most apps. In a custom script, remove a `Pop` that follows `!insertmacro KILL_PROCESS` and read no exit code from `$0` after it; insert a `FIND_PROCESS` there to find out whether the app runs, as the built-in check does. A custom script that runs `taskkill` itself whenever `$IsPowerShellAvailable` is not `0` should run it only where it is `1`. Where PowerShell starts slowly on your users' machines, define a larger `APP_PROCESS_QUERY_TIMEOUT`, in milliseconds, at the top level of your custom include, for example `!define APP_PROCESS_QUERY_TIMEOUT 300000` (see [Application-running checks](../nsis.md#application-running-checks)).

---

## Windows (MSI) {#windows-msi}

### MSI: `INSTALLDIR` sets the install directory {#msi-installdir}

**How you'll find out:** **Silent.**

An `msi` installer takes the install directory from `INSTALLDIR` on the `msiexec` command line; `APPLICATIONFOLDER`, the id of that directory, works too, and `INSTALLDIR` wins (electron-builder 26: only `APPLICATIONFOLDER`). Windows Installer applies these properties when an administrator, or a deployment that runs as SYSTEM (Intune, Configuration Manager), starts the installation, and in an installation that it doesn't elevate, such as a per-user one. When it elevates an installation by policy for a user who is not an administrator (the AlwaysInstallElevated policy, or a product assigned or published through Group Policy), it drops them, and the app installs into the default directory, unless the EnableUserControl policy is set. Any other upgrade that passes neither property installs into the directory the installed version recorded (an MSI built with electron-builder 26 or a 27.0.0 prerelease records none, so the first upgrade from one goes to the default directory unless the property is passed).

**Action:** a deployment that passes `INSTALLDIR` installs the app into that directory: point a detection rule that names the default path at it. An `msiProjectCreated` hook that sets `APPLICATIONFOLDER` with `SetProperty` or `SetDirectory` fails the build with a duplicate `SetAPPLICATIONFOLDER` action: remove it. See [Install directory](../msi.md#install-directory).

---

## Linux {#linux}

Also affecting shipped Linux apps, documented elsewhere:

- The installed `.desktop` filename always follows `desktopName`: [`linux.syncDesktopName` (always synced)](./v27-config-changes.md#linuxsyncdesktopname-always-synced).
- Flatpak bundles target the `26.08` runtime by default: [Flatpak: native build, minimum tool versions, `26.08` runtime by default](./v27-build-changes.md#flatpak-tooling-requirements).

### Linux launcher entrypoint {#linux-launcher-entrypoint}

**How you'll find out:** **Silent**, except for a build warning when `linux.executableArgs` contains a desktop-entry field code such as `%F`.

deb, rpm and the other fpm targets launch through a generated `<executableName>-launcher` shell script, which starts the executable; AppImage passes `executableArgs` through `AppRun`, snap through `command.sh`. Two things change in the built artifact:

- deb, rpm and the other fpm packages ship a **new file** — `<executableName>-launcher` (e.g. `/opt/MyApp/MyApp-launcher`).
- Their generated `.desktop` **`Exec` key points at the launcher**, not at the executable (e.g. `Exec=/opt/MyApp/MyApp-launcher %U`), and `executableArgs` are written into the launcher, not into `Exec`, as they are into `AppRun` for an AppImage (`Exec=AppRun %U`).

The `.desktop` `Exec` holds a plain command. `executableArgs` reach every launch of an AppImage (through `AppRun`), a snap and a flatpak, and the launches of a deb, rpm or pacman app through its `.desktop` entry; electron-builder 26 wrote an AppImage's `executableArgs` into its desktop entry only, so starting the `.AppImage` file itself passed none. `/usr/bin/<executableName>` links to the executable, so a start from a terminal gets no `executableArgs`: run `/opt/<sanitizedProductName>/<executableName>-launcher` there.

The flatpak target keeps the entrypoint it had in v26: its own `/app/bin/electron-wrapper` script (which runs the app through `zypak-wrapper`), with `Exec=electron-wrapper %U` in the `.desktop` file and no `*-launcher` file. `executableArgs` are injected into that script, and in v27 they are single-quoted there as in the other launchers.

**Action is required only if** you ship a custom `.desktop` override, an AppArmor profile, a MIME handler, or external tooling that hard-codes the `Exec` command or assumes the executable itself is the launch target. Point those at the `*-launcher` script (or the executable, as appropriate).

**Desktop-entry field codes in `executableArgs` are literal.** `executableArgs` are written into the launcher script and quoted, so `%F` reaches your app as the literal string `"%F"`, not as the file list; electron-builder 26 passed an argument like `%F` into the `.desktop` `Exec` key unquoted (and skipped appending `%U`). If you relied on a field code to receive opened files, remove it from `executableArgs`: the `Exec` key passes the opened files to the launcher as `%U`. electron-builder warns when `linux.executableArgs` holds one; one in a target's own `executableArgs`, such as `deb.executableArgs` or `appImage.executableArgs`, reaches the app as literal text without a warning.

**AppImage `--no-sandbox` default changed.** electron-builder adds the `--no-sandbox` launch argument **only for the legacy FUSE2 runtime** (`toolsets.appimage: "0.0.0"`); electron-builder 26 added it whenever `toolsets.appimage` was unset too. With the default static FUSE3 runtime (unset / `"latest"` → `1.2.1`), `AppRun` adds `--no-sandbox` on its own only when user namespaces are unavailable. If you need the Chromium sandbox disabled unconditionally, set `appImage.executableArgs: ["--no-sandbox"]` explicitly: in `linux.executableArgs` it would reach the other Linux targets too, the [flatpak](../flatpak.md#executable-args) included.

### `pacman` default dependencies changed

**How you'll find out:** **Silent.**

The default pacman `depends` list leaves out `http-parser` (electron-builder 26 listed it). `depends` for deb/rpm/pacman accepts the `"default"` keyword, which expands to the built-in list, so you can extend the list without replacing it:

```json5
{ "build": { "pacman": { "depends": ["default", "my-extra-package"] } } }
```

### Flatpak: narrower default permissions {#flatpak-default-permissions}

**How you'll find out:** **Warns during the build** when `flatpak.finishArgs` is not set.

A build that does not set `flatpak.finishArgs` gets electron-builder's default permissions. Two of them change:

- the app gets the Downloads folder (`--filesystem=xdg-download`), not the whole home directory (`--filesystem=home`);
- `--talk-name=org.freedesktop.Notifications` is in the list only for the Electron base app before `23.08`.

A build that sets `finishArgs` is not affected: its list is used as given. The build does not fail either way: the changes show on the users' machines once they update the app. A build that uses the default list warns once, with a link to this section.

**To keep the v26 permissions,** set `finishArgs` to the complete v26 default list:

```yaml
flatpak:
  finishArgs:
    - "--socket=wayland"
    - "--socket=x11"
    - "--share=ipc"
    - "--device=dri"
    - "--socket=pulseaudio"
    - "--filesystem=home"
    - "--share=network"
    - "--talk-name=org.freedesktop.Notifications"
```

#### No home directory access

<details>
<summary>What home access reaches, and what keeps working</summary>

**What home access reaches.** `--filesystem=home` gives the app read/write access to everything in the home directory, dotfiles included, except other apps' data under `~/.var/app` and the flatpak installation in `~/.local/share/flatpak`.

**What keeps working:**

- **App data.** Inside the sandbox `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and `XDG_CACHE_HOME` always point into `~/.var/app/<id>`, with or without home access, so `app.getPath("userData")` and the data that installed copies keep there do not move.
- **Files the user picks.** File dialogs go through the file chooser portal (Electron 14 and later), which gives the app access to the chosen files.
- **Files opened from the desktop.** The desktop entry runs `electron-wrapper %U`, and flatpak forwards those files to the app through the document portal.

</details>

**What breaks.** Without home access the app cannot reach:

- absolute paths outside Downloads that it did not get from a dialog, such as recent-file lists, project folders and paths stored in its settings or typed by the user;
- default save locations such as `~/Documents`: `app.getPath("documents")`, `"desktop"`, `"pictures"`, `"music"` and `"videos"` return folders the app cannot reach;
- other apps' configuration and dotfiles, such as `~/.gitconfig` or `~/.ssh`, and data the app keeps in a hard-coded `~/.myapp`, not under `app.getPath()`: the app does not find it, and what it writes there is not kept;
- files passed on a terminal command line (`flatpak run <id> ~/notes.txt`): flatpak forwards only the files of a launch from the desktop entry;
- the user's certificate database in `~/.pki/nssdb`: corporate CA certificates, which TLS-inspecting proxies need, and client certificates are not used. Grant `--filesystem=~/.pki/nssdb:ro`, or `--filesystem=~/.pki/nssdb` if the app imports certificates.

**To grant less than the whole home directory,** start from the v27 default list in the [option reference](../flatpak.md#configuration), since `finishArgs` replaces it, and add what the app needs:

- `--filesystem=xdg-documents`, `xdg-download`, `xdg-desktop`, `xdg-pictures`, `xdg-music` or `xdg-videos`: one of the user's folders, without the dotfiles around it;
- `--persist=.myapp`: keeps a hard-coded `~/.myapp` between runs, stored in `~/.var/app/<id>/.myapp`. Data that an earlier version left in the real `~/.myapp` is not moved there; grant `--filesystem=~/.myapp` to keep using it;
- `:ro` after a filesystem grant, for example `--filesystem=xdg-documents:ro`, for read-only access.

#### No notifications talk-name on current base apps

Electron shows notifications through libnotify. From version 0.8, libnotify sends them through the notification portal when it runs in a sandbox, and talks to the notification daemon (`org.freedesktop.Notifications`) directly only when no portal answers. The Electron base app ships libnotify 0.8 or later since `23.08`, so the default list has the talk-name only when `base` is `org.electronjs.Electron2.BaseApp` (the default) and `baseVersion` is older than `23.08`. With the default `26.08`, and with any other `base`, it is left out. Without it, the app's notifications can only go through the notification portal.

**Who is affected:** users whose desktop has no xdg-desktop-portal backend that implements notifications, for example sway with only `xdg-desktop-portal-wlr`. The app's notifications do not appear there. To bring them back:

- add `--talk-name=org.freedesktop.Notifications` to `finishArgs`, or
- the user runs `flatpak override --user --talk-name=org.freedesktop.Notifications <id>`.

### Flatpak: the MIME types of file associations are declared {#flatpak-mime-types}

**How you'll find out:** **Silent.**

The flatpak declares each `mimeType` of `fileAssociations` in `share/mime/packages/<id>.xml`, which flatpak exports to the desktop, with the association's `description`, or `<productName> document` without one; electron-builder 26 declared none in the flatpak. The MIME data that flatpak exports comes before the system's, so for a standard type such as `text/markdown` that description can replace the one the desktop shows for every file of the type.

**Action:** set `mimeType` in `fileAssociations` only for a type of your own; list standard types in `linux.mimeTypes`, which adds them to the desktop entry only. See [What electron-builder Puts in the Bundle](../flatpak.md#what-electron-builder-puts-in-the-bundle).

### Flatpak: `useWaylandFlags` follows the Electron version {#flatpak-wayland-flags}

**How you'll find out:** **Warns during the build** for Electron 16 to 37 with `useWaylandFlags`.

With `flatpak.useWaylandFlags`, the app gets `--ozone-platform=wayland` alone in a Wayland session for Electron 16 to 37, where Ozone is on by default, and no flag from Electron 38, which picks Wayland by itself; Electron 12 to 15 and an unknown version get `--enable-features=UseOzonePlatform --ozone-platform=wayland`. electron-builder 26 added both flags whatever the Electron version, and its second `--enable-features` overrode one in `executableArgs`, such as `--enable-features=WaylandWindowDecorations`, because Chromium keeps the last value of a repeated switch. A build with Electron 16 to 37 warns once about the change.

**Action is required only if** the app relied on the `UseOzonePlatform` feature being passed: add `--enable-features=UseOzonePlatform` to `flatpak.executableArgs`. See [Wayland Support](../flatpak.md#wayland-support).

### Snap core24: no `allow-sandbox` by default {#snap-core24-no-allow-sandbox-by-default}

**How you'll find out:** **Info log only.** A core24 build that leaves `snapcraft.core24.plugs` unset, unless `snapcraft.core24.confinement` is `classic`, logs once, with a link here, that the snap requests plain `browser-support` and the app is launched with `--no-sandbox`.

When `snapcraft.core24.plugs` is unset, core24 snaps request the plain `browser-support` interface, as electron-builder 26.18 does. electron-builder 26.12 to 26.17 requested `browser-support` with `allow-sandbox: true`, which the Snap Store reserves for vetted publishers (browsers), so store review rejected those uploads. Without `allow-sandbox` the app is launched with `--no-sandbox` and the setuid `chrome-sandbox` helper is left out of the snap, as with the legacy bases (core18/core20/core22), and snap confinement isolates the app. The build logs this once at info level, unless `confinement` is `classic`, where the snap requests no plugs.

**No action is required for most apps.** If your publisher has been granted `allow-sandbox`, request it explicitly to keep Chromium's sandbox:

```json
{ "snapcraft": { "base": "core24", "core24": { "plugs": ["default", { "browser-support": { "allow-sandbox": true } }] } } }
```

electron-builder warns whenever a configuration (on any base) requests `allow-sandbox`, because store review rejects it for everyone else.

### Snap core24: `"default"` in `plugs` merges the full default set {#snap-core24-default-in-plugs-merges-the-full-default-set}

**How you'll find out:** **Warns during the build**, listing the plugs the expansion adds.

`"default"` in `snapcraft.core24.plugs` expands to the full default set — the app-level plug list (`desktop`, `desktop-legacy`, `home`, `x11`, `wayland`, `unity7`, `network`, `gsettings`, `audio-playback`, `pulseaudio`, `opengl`) plus everything electron-builder declares when `plugs` is unset for that build (`browser-support`, and for strict builds without the `gnome` extension or destructive mode, `gtk-3-themes`, `icon-themes`, `sound-themes`, `gnome-46-2404` and `gpu-2404`) — and your other entries are added to it, deduplicated by plug name. electron-builder 26 expanded it to the app-level list only, so `["default", "camera"]` silently dropped `browser-support` and, without the `gnome` extension, the content-snap plugs that the default `layout` relies on. A descriptor object named like a default plug overrides that plug's attributes, and a `null` descriptor removes a default content-snap plug (for example `{ "sound-themes": null }`) or resets `browser-support` to the snapd defaults. The build logs a one-time warning listing the plugs the expansion adds.

**Action is required only if** you relied on `"default"` leaving those plugs out. A `plugs` list without `"default"` replaces the defaults entirely.
