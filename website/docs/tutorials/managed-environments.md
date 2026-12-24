---
title: "Managed Environments (Intune, Configuration Manager, Group Policy, Jamf)"
---

This page is for teams that ship one app to machines an IT department manages: installed by a deployment tool instead of by the user, often for users without administrator rights, behind a corporate proxy and under application control. It is an overview. The target pages have the details: [NSIS](../nsis.md), [MSI](../msi.md), [MSI Wrapped](../msi-wrapped.md), [PKG](../pkg.md) and [Auto Update](../features/auto-update.md).

Where a behaviour is that of Windows, macOS, Electron or Chromium and not of electron-builder, the text says so and links to their documentation.

## Choosing a target

| Channel | Target | Who installs | Who updates |
| --- | --- | --- | --- |
| Windows, users install the app themselves | [`nsis`](../nsis.md) (the default: one-click, per-user) | The user, without administrator rights | electron-updater, without elevation |
| Windows, installed for all users by an administrator or a deployment tool | [`nsis`](../nsis.md) with `perMachine: true` | An administrator: the installer requests administrator rights | electron-updater, with a UAC prompt for every update, or the deployment tool when the build does not update itself |
| Windows, the deployment tool takes an `.msi` | [`msi`](../msi.md) with `perMachine: true` | Windows Installer, run by the deployment tool | The deployment tool, with the MSI of the new version. Not electron-updater |
| Windows, the deployment tool takes an `.msi` and you keep your NSIS installer | [`msi-wrapped`](../msi-wrapped.md) (needs the `nsis` target) | Windows Installer runs the wrapped NSIS installer | As for the NSIS installation it makes |
| macOS, users install the app themselves | `dmg` and `zip` (the default) | The user | electron-updater, through Squirrel.Mac |
| macOS, installed by an MDM | [`pkg`](../pkg.md) | The macOS installer, run by the management tool | The management tool, with the `.pkg` of the new version. electron-updater never downloads a `.pkg` |

Notes on the table:

- **`nsis`, per-user.** The one-click installer installs into the profile of the account that runs it and registers the app in that account's registry hive (`HKCU`). See [When the consumer build is deployed by a management tool](#consumer-build-deployed) for what that means when a deployment tool runs it.
- **`nsis`, per-machine.** Installs under Program Files and registers the app in `HKLM`. electron-builder marks every update of a `perMachine: true` build with `isAdminRightsRequired`, and electron-updater starts such an update through `elevate.exe` — see [Per-target behavior](../features/auto-update.md#per-target-behavior).
- **`msi`.** `perMachine` is `false` by default, and a per-user MSI that a deployment tool runs as SYSTEM (the device context) ends up in the SYSTEM account's profile. Read the warning on the [MSI](../msi.md#per-machine-vs-per-user-installation) page before you deploy one.
- **`msi-wrapped`.** The MSI is a shell that runs the NSIS installer with `wrappedInstallerArgs`. The MSI installs nothing of its own, so what is on the machine afterwards is an NSIS installation: detect and inventory it by what the NSIS installer registers, not by the MSI. With `impersonate: false` (the default) the NSIS installer does not run as the signed-in user, so wrap a `perMachine: true` NSIS installer.
- **`pkg`.** The macOS updater of electron-updater downloads the `zip` of a release and hands it to Squirrel.Mac. It has no code path that downloads or runs a `.pkg`.

## Auto-update in a managed fleet

What electron-updater does depends on how the app was installed:

- **Per-user NSIS installs update themselves.** No elevation is involved.
- **Per-machine NSIS installs need elevation for every update.** Under Program Files, the update installer is started through `elevate.exe` and Windows shows its UAC prompt. A user who cannot approve that prompt cannot install the update. The automatic install at launch (`autoInstallEvent: "onNextLaunch"`) skips per-machine updates for that reason. The one exception is opt-in: an assisted installer (`oneClick: false`, `perMachine` not set) built with [`nsis.allowUnelevatedPerMachineUpdate`](../nsis.md#configuration) updates a per-machine installation without a UAC prompt on machines where an administrator has granted standard users every access right the update uses. electron-builder does not recommend granting those rights, and the first update to a build with the option still elevates. See [Per-target behavior](../features/auto-update.md#per-target-behavior) and [NSIS update installer start and elevate.exe](../migration/v27-runtime-changes.md#nsis-update-installer-start-and-elevate-exe).
- **MSI installs are not updated by electron-updater.** On Windows the updater only installs NSIS installers.
- **PKG installs are not updated with a `.pkg`.** On macOS the updater only installs the `zip` through Squirrel.Mac, Electron's built-in updater. Squirrel.Mac can replace the app without a prompt only when the user can write to the app bundle and to the folder that contains it; see [When the consumer build is deployed by a management tool](#consumer-build-deployed).

So a build for managed machines is usually one that does not update itself: the deployment tool ships every version.

### Shipping a build that does not update itself

Three things are often taken for an "off" switch. Only the first two are one.

**1. The app does not use `autoUpdater`.** The updater is created when the app first reads or sets a property of `autoUpdater`, or calls a method of it; importing it does nothing. An app that decides before that, and then leaves `autoUpdater` alone, never contacts the update feed. This is the reliable switch, and it is app code.

Only leaving out `checkForUpdates()` and `checkForUpdatesAndNotify()` is not enough. When an earlier session marked a downloaded update for the next launch (`autoInstallEvent: "onNextLaunch"`, or `quitAndInstall({ waitUntilNextLaunch: true })`), a per-user NSIS or AppImage app that only sets `autoUpdater.logger`, for example, requests the feed and installs that update right after the app is `ready`. An app that has to touch `autoUpdater` although updates are off must also set `autoUpdater.autoInstallEvent = "manual"` before the app is `ready`, or synchronously in a `ready` handler, not after an `await`. See [Install on Next Launch](../features/auto-update.md#install-on-next-launch-windowslinux).

**2. The build has no `app-update.yml`.** `app-update.yml` in the app's `resources` folder holds the update feed, the name of the updater's cache folder and what a downloaded update is verified against (`publisherName`, `updateManifestPublicKey`). Without it a packaged app has no feed: `checkForUpdates()` rejects with the `ENOENT` error of the missing file and emits `error`, and no request is sent. A `setFeedURL()` call in the app does not make such a build updatable: the check then reaches the feed, but every download reads `app-update.yml` first and fails with the same `ENOENT` error. (When `autoUpdater.crossOriginHeaders` is not set, the call rejects with `ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED` before that.) Guard the call so that a managed build does not log an error on every start:

```js
const fs = require("fs")
const path = require("path")
const { app } = require("electron")
const { autoUpdater } = require("electron-updater")

// app-update.yml is written at build time; a build without it has no update feed.
// A Mac App Store build can contain the file (see the table below) and is updated by the store.
if (app.isPackaged && !process.mas && fs.existsSync(path.join(process.resourcesPath, "app-update.yml"))) {
  autoUpdater.crossOriginHeaders = () => []
  autoUpdater.checkForUpdatesAndNotify()
}
```

When electron-builder writes `app-update.yml`:

| Build | `app-update.yml` |
| --- | --- |
| Windows, no `nsis`, `nsis-web` or electron-updater-aware `appx` target among the targets built from the app directory (for example only `msi`) | Not written |
| macOS, neither `dmg` nor `zip` among the targets built from the app bundle (for example only `pkg`) | Not written |
| macOS, the `mas` or `mas-dev` app (a bundle of its own) | Written whenever a `publish` configuration or a detected provider applies, as in the rows below: the `dmg`/`zip` rule does not apply to it |
| A target that writes update info, and `publish: null` is the setting that applies to it and to its platform | Not written |
| A target that writes update info, and a `publish` configuration applies | Written, with the first provider as the feed |
| A target that writes update info, and no `publish` at any level | Written when electron-builder detects a provider: GitHub from the `repository` of `package.json` or, without one, from the repository variables of the CI service (`TRAVIS_REPO_SLUG`, `APPVEYOR_REPO_NAME`, `CIRCLE_PROJECT_USERNAME`/`CIRCLE_PROJECT_REPONAME`) or the `origin` remote in the project's `.git/config`; or the provider of a `GH_TOKEN`, `GITHUB_TOKEN`, `GITLAB_TOKEN`, `KEYGEN_TOKEN` or `BITBUCKET_TOKEN` in the build environment |

Two consequences:

- **Leaving `publish` out is not enough.** A CI checkout of a GitHub repository has a `.git/config` with that remote, so such a build gets a GitHub feed without any `publish` or `repository` setting. Set `publish: null` to be sure. Set it at the platform level (`win.publish: null`, `mac.publish: null`) or at the top level: when only the target is set to `null` (`nsis.publish: null`), the platform and top-level `publish` still become the feed. See [Which settings become the auto-update feed](../publish.md#app-update-yml-feed).
- **One app directory holds one `app-update.yml`, and every target built from it ships it.** See the warning below.

:::warning[An MSI built together with an NSIS target carries the NSIS update feed]
All targets of one platform and architecture in one electron-builder run are built from the same packed app directory (`win-unpacked`, or the `.app` bundle). When that run includes `nsis`, the directory holds the `app-update.yml` of the NSIS target, and the `msi` target packages every file of the directory, `app-update.yml` included. The app installed by the MSI then checks the NSIS feed and, when it finds an update, downloads and runs the NSIS installer. That installer knows nothing of the MSI: it installs into the folder of its own registry key or, without one, into its default folder, and registers itself. When that default folder is the MSI's folder, which is the case when both targets install in the same scope with the same folder name (both per-user, the defaults, or both with `perMachine: true`), it writes the new version over the MSI's files without Windows Installer knowing, and the machine then has two uninstall entries for one folder. Otherwise it installs a second copy (for example `msi.perMachine: true` with the default per-user `nsis`, or per-user installs with a `menuCategory`, which the MSI uses as a parent folder and a per-user NSIS installation does not). Either way the installation the MSI made is not updated as far as Windows Installer and the deployment tool can tell.

The same holds for a `pkg` built together with `dmg` or `zip`: the app inside the `.pkg` is the same bundle, with the same `app-update.yml`.

Build the managed targets in a separate electron-builder run with their own configuration (for example `electron-builder --win msi --config managed.yml`), or do not call the updater in the app when it was installed that way.
:::

**3. `autoDownload = false` and `autoInstallEvent = "manual"` do not turn the updater off.** With `autoUpdater.autoDownload = false`, `checkForUpdates()` still requests the feed and emits `update-available`; only the download waits for `downloadUpdate()`. With `autoUpdater.autoInstallEvent = "manual"`, a downloaded update stays in the cache until the app calls `quitAndInstall()`. Use them to let the user or the app decide *when*, not to make a build that never updates.

### A switch that policy controls is app code

electron-updater has no setting that an administrator can change from outside the app. It reads no registry value, no Group Policy and no managed preference, and on Windows and macOS no environment variable turns update checks off. If administrators must be able to turn updates off, or point the app at another feed, the app has to read that setting itself (from a registry key your administrative template writes, a managed preference, or a file the deployment places) and then [not use `autoUpdater`](#shipping-a-build-that-does-not-update-itself), or call `setFeedURL()` with the feed it read. `setFeedURL()` replaces the feed of a build that has `app-update.yml`; it does not stand in for the file. A build without it cannot download an update even after `setFeedURL()`, so for a feed that administrators can change, ship `app-update.yml` and override the feed at runtime. The `publisherName` and `updateManifestPublicKey` of the file stay what a downloaded update is verified against. Treat such a setting as trusted only when users cannot write to where it is stored: it decides where the app downloads code from.

On macOS, Electron's [`systemPreferences.getUserDefault`](https://www.electronjs.org/docs/latest/api/system-preferences) does not meet that condition: it also returns a value the user set, for example with `defaults write`, and does not say which one it returned. Use it for a switch that turns updates off. For a feed URL, accept only hosts that are built into the app.

## When the consumer build is deployed by a management tool {#consumer-build-deployed}

It happens that an organisation takes the regular, self-updating installer from your download page and deploys it with its management tool, although you never made a managed build. This is what the installer and the app do then.

**Installation.** The default NSIS installer is one-click and per-user. It asks Windows for the per-user program folder and the registry hive of the *current user*, and writes the installation folder, the shortcuts and the uninstall entry (with `DisplayVersion`) there. The current user is the account that runs the installer. A deployment tool that runs it in the device context runs it as SYSTEM (for Intune, the [install behavior](https://learn.microsoft.com/intune/app-management/deployment/add-win32) "System" of a Win32 app), so the app is installed into the SYSTEM account's profile and registered in that account's hive, and the people who sign in to the machine do not get it. This is the same effect the [MSI](../msi.md#per-machine-vs-per-user-installation) page warns about for a per-user MSI. An assisted installer (`oneClick: false`) is per-user by default too, unless it is run with `/allusers`, finds a per-machine installation, or was built with `selectPerMachineByDefault` or `perMachine`. Run in the signed-in user's context, the per-user installer installs for that user only.

**Updates.** The installed app is still the consumer build, so it checks its feed, finds the update and downloads it. Installing it is what fails:

- **Windows, installed for all users.** The update needs administrator rights. For a `perMachine: true` build electron-updater starts the update installer through `elevate.exe`; an assisted installer that finds its per-machine installation elevates itself. Either way Windows shows a UAC prompt, for every update (unless the assisted installer was built with `nsis.allowUnelevatedPerMachineUpdate` and the user holds the rights it checks). A user without administrator credentials cannot approve it, and the update is not installed. See [Per-target behavior](../features/auto-update.md#per-target-behavior).
- **Windows, under application control.** The update installer is started from the user's profile. Where the policy lets only administrators run files there, the start is refused and retried through `elevate.exe`, or fails with `ERR_UPDATER_INSTALLER_ELEVATION_REFUSED`. See [Application control](#application-control-applocker-wdac).
- **macOS, app bundle owned by root.** By default, electron-updater only logs a warning when the user cannot write to the app bundle or its folder. It downloads the `zip` and hands it to Squirrel.Mac, which does the install. Squirrel.Mac checks whether the user can write to the bundle and to the folder that contains it, and when they cannot, it [decides](https://github.com/Squirrel/Squirrel.Mac/blob/0e5d146ba13101a1302d59ea6e6e0b3cace4ae38/Squirrel/SQRLUpdater.m#L324-L335) to run its installer as root and [asks for administrator authorization](https://github.com/Squirrel/Squirrel.Mac/blob/0e5d146ba13101a1302d59ea6e6e0b3cace4ae38/Squirrel/SQRLShipItLauncher.m#L92-L116) ("An update is ready to install."). The links show the Squirrel.Mac revision that Electron 30 to 43 ship; the revision in Electron 44 checks only the bundle when the app's `SquirrelMacEnableDirectContentsWrite` user default is set. A user without administrator credentials cannot answer that prompt, the update is not installed, and electron-updater emits `error`. The prompt is Squirrel.Mac's and macOS's, not electron-updater's; `autoUpdater.allowAdministratorPrompt = false` makes the update fail before the download instead. See [macOS: apps the current user cannot replace](../features/auto-update.md#macos-install-access).

The app's version does not change, so the next check finds the same update again. With the default `autoDownload` and `autoInstallEvent: "onQuit"`, the app keeps offering or attempting an update it cannot install, and users keep getting prompts or errors they cannot resolve. An install on quit cannot wait for the installer to start, so the app quits whether or not the update was installed.

**What you can do as the app team:**

1. **Ship a dedicated managed build.** A per-machine NSIS installer, or an `msi` or `pkg`, built in its own run and [without the updater](#shipping-a-build-that-does-not-update-itself). The deployment tool then ships every version.
2. **Make the consumer build detect that it cannot update in place, and not try.** The decision is app code. When the app cannot be updated in place, do not check for updates; tell the user, if at all, that their administrator updates the app.
   - **macOS:** `autoUpdater.installAccess()` tells whether the current user can replace the app bundle, and `autoUpdater.allowAdministratorPrompt = false` keeps the administrator prompt from being shown. See [macOS: apps the current user cannot replace](../features/auto-update.md#macos-install-access).
   - **Windows:** electron-updater does not do this check for you. The sign to test for is that the current user cannot write to the app's installation folder (a per-machine install). Do it the way electron-updater decides about `elevate.exe`: try to create and remove a file in the folder, since Windows folder permissions decide.
3. **Tell administrators which build to deploy.** State on your download page and in your deployment notes which artifact is for managed deployment, in which context to install it, how to detect it and who updates it. Most deployments of the wrong build happen because nothing said which one to take.

## Hosting the update feed yourself

When the update files must come from your own or your customer's infrastructure, use the [generic provider](../publish.md#byo-generic-create-your-own):

```yaml
publish:
  provider: generic
  url: https://updates.example.com/my-app
```

- **You upload the files.** electron-builder does not publish to a generic server. Upload the installers, the `latest*.yml` files and the `.blockmap` files of each release yourself.
- **`https` only.** Every request of the updater — the feed, the downloads and each redirect — must use `https`, except to a loopback host; plain `http` fails with `ERR_UPDATER_INSECURE_FEED`. See [`allowInsecureFeed`](../features/auto-update.md#allowinsecurefeed), which is for development only.
- **`autoUpdater.crossOriginHeaders` is required.** Without it, `checkForUpdates()` rejects. It chooses which request headers go to another origin than the feed, such as a CDN the feed redirects to. `() => []` sends none of yours. See [`crossOriginHeaders`](../features/auto-update.md#crossoriginheaders).
- **Sign the update manifest.** The checksum in `latest.yml` protects the installer, but `latest.yml` itself is only as safe as the server that hosts it. With [Signed Update Manifests](../features/signed-update-manifests.md), the app verifies the manifest against a public key embedded at build time before it downloads anything. This matters most for a feed that someone else hosts. See also [Key Rotation](../features/key-rotation.md) and [Security & Hardening](../features/security.md).
- **Don't put credentials in `publish`.** Every option of the feed's provider is written in plain text to `app-update.yml` inside the app.

## Corporate proxies and TLS inspection

electron-updater sends its requests with Electron's [`net`](https://www.electronjs.org/docs/latest/api/net) module, not with Node.js `http`/`https`, on a session of its own (the in-memory partition `electron-updater`). Proxy resolution and certificate verification are therefore Electron's and Chromium's, not electron-updater's, which has no proxy or certificate options of its own:

- **Proxy configuration.** Electron's `net` documentation describes automatic handling of the system proxy configuration, including WPAD and PAC files. That is where a managed machine's proxy settings take effect. The updater sets no proxy configuration on its session, and Electron's [`ProxyConfig`](https://www.electronjs.org/docs/latest/api/structures/proxy-config) documentation says that a session without one falls back to the system settings unless a command-line switch of the app changes the proxy configuration.
- **Custom proxy settings.** The updater's session is available as `autoUpdater.netSession`. To give the updater other proxy settings than the system's, call Electron's [`session.setProxy`](https://www.electronjs.org/docs/latest/api/session#sessetproxyconfig) on it after the app is ready and before the first check, for example `app.whenReady().then(() => autoUpdater.netSession.setProxy({ pacScript: "https://proxy.corp.example/proxy.pac" }))`. Reading `autoUpdater.netSession` before the app is ready throws, because Electron creates sessions only then. Proxy settings are per session in Electron: what the app sets on `session.defaultSession` does not apply to the updater's session.
- **Proxy authentication.** A proxy that asks for credentials makes the updater emit [`login`](../features/auto-update.md#event-login) with `authInfo.isProxy`. Without a `login` listener the challenge is cancelled and the request fails. Chromium raises that event only after its own attempt: on Windows it answers an NTLM or Negotiate (Kerberos) challenge of a proxy with the credentials of the signed-in user, so behind such a proxy a domain-joined machine usually authenticates without `login` being emitted. Expect `login` for Basic and Digest proxies and when those credentials are refused. This is Chromium behaviour, so test it with your proxy. Give a proxy only the proxy's credentials, as the example in that section does.
- **TLS inspection.** A proxy that inspects TLS presents its own certificates, and the request fails unless Chromium's certificate verification accepts them. How Chromium takes trusted roots from the operating system is Chromium behaviour that differs by platform and version; test it with your Electron version on a managed machine. The [local update server](../features/auto-update.md#local-update-server) section shows the same requirement for a test server: its root CA is installed on the machine. If you must decide in the app, Electron's [`session.setCertificateVerifyProc`](https://www.electronjs.org/docs/latest/api/session#sessetcertificateverifyprocproc) works on `autoUpdater.netSession` like on any session.
- **macOS.** electron-updater downloads the update itself and serves it to Squirrel.Mac from a server on `127.0.0.1`, so the download follows the same rules as on the other platforms.

## Application control (AppLocker, WDAC)

**Signature check of a downloaded update.** Before electron-updater installs an NSIS update, it verifies the installer's Authenticode signature against the `publisherName` in `app-update.yml`. The built-in check runs Windows PowerShell (`Get-AuthenticodeSignature`), started by its absolute path under `%SystemRoot%`. The check fails closed: when `powershell.exe` cannot be started, fails or times out, the update is rejected with `ERR_UPDATER_SIGNATURE_UNVERIFIABLE` and is not installed. The script avoids what PowerShell's [Constrained Language Mode](https://learn.microsoft.com/powershell/module/microsoft.powershell.core/about/about_language_modes) (AppLocker and WDAC script enforcement) forbids, so the check also runs there.

If PowerShell may be blocked on your users' machines, assign a native verifier to [`autoUpdater.verifyUpdateFileAuthenticodeSignature`](../win.md#how-do-you-use-a-custom-verify-function-to-enable-nsis-signature-verification-alternatives-instead-of-powershell). Do it in the first release you build with electron-updater 7: an install that cannot verify rejects every later update, including the one that would add the verifier. See [Windows update signature verification fails closed](../migration/v27-runtime-changes.md#windows-update-signature-verification-fails-closed).

**Starting the update installer.** The downloaded installer is run from the updater's cache in the user's profile, outside Program Files. When Windows refuses to start it, electron-updater retries through `elevate.exe` under the rule described in [NSIS update installer start and elevate.exe](../migration/v27-runtime-changes.md#nsis-update-installer-start-and-elevate-exe). Whether that retry helps depends on the policy:

- **AppLocker.** Its [default rules](https://learn.microsoft.com/windows/security/application-security/application-control/app-control-for-business/applocker/understanding-applocker-default-rules) let members of the Administrators group run every file and everyone else only files in the Windows and Program Files folders. Under them the refusal is for non-administrators, and the elevated start gets through. Install the app per-machine under Program Files, or have the policy allow your update installer.
- **App Control for Business (WDAC).** Its policies [apply to the whole device and all of its users](https://learn.microsoft.com/windows/security/application-security/application-control/app-control-for-business/appcontrol-and-applocker-overview), administrators included. An installer the policy blocks is blocked when started elevated too, so the retry only adds a UAC prompt, and a per-machine install does not change that. Have the policy allow the update installer and every file it installs, for example with a signer (publisher) rule for your certificate. Where the policy trusts apps through a [managed installer](https://learn.microsoft.com/windows/security/application-security/application-control/app-control-for-business/design/configure-authorized-apps-deployed-with-a-managed-installer) such as Intune, Microsoft states that apps that update themselves are not supported: the files a self-update writes lack the managed installer's origin information and may be blocked. Ship updates through the deployment tool there, or add a signer rule.

**Unpacked native modules.** By default electron-builder signs only `.exe` files on Windows. Native modules (`.node` files, which are DLLs) and other DLLs in `app.asar.unpacked` are signed only when you list their suffixes in `win.signExts`:

```yaml
win:
  signExts:
    - ".node"
    - ".dll"
```

Whether a policy checks DLLs, and by which rule (publisher, path or hash), is the policy's decision; see Microsoft's documentation for [AppLocker](https://learn.microsoft.com/windows/security/application-security/application-control/app-control-for-business/applocker/applocker-overview) and [App Control for Business](https://learn.microsoft.com/windows/security/application-security/application-control/app-control-for-business/appcontrol). Under a publisher rule, sign everything the app loads with the same certificate. See [Windows Signing](../features/code-signing/code-signing-win.md).

## Checklist for a first managed rollout

1. Decide per platform who updates the app: the app itself, or the deployment tool. Pick the target from the [table](#choosing-a-target).
2. For a build the deployment tool updates, build it in its own electron-builder run, check that the installed app has no `resources/app-update.yml`, and make sure the app does not call the updater without it.
3. Install per-machine on Windows (`perMachine: true`) when the deployment tool runs in the device context. Test the installation in the context the tool uses, not as an administrator at a desktop.
4. Give administrators the silent install and uninstall commands and a detection rule, and say who updates the app. The NSIS installer and its uninstaller run silently with `/S`, and the installer registers `QuietUninstallString` and `DisplayVersion` in the app's uninstall key. For an MSI see [Silent Installation](../msi.md#silent-installation). A `.pkg` is installed with `sudo installer -pkg <file> -target /`. See also the [NSIS](../nsis.md) and [PKG](../pkg.md) pages.
5. Sign the app and its installers; on Windows add `win.signExts` for unpacked native modules when the fleet enforces application control. On macOS, sign and [notarize](../features/code-signing/notarization.md) the app and sign the `.pkg` with a Developer ID Installer certificate.
6. For a build that updates itself: serve the feed over `https`, set `crossOriginHeaders`, sign the update manifest, and run an update on a managed machine: behind the proxy, with TLS inspection, as a user without administrator rights and with the application control policy applied.
7. If PowerShell may be blocked, ship a native `verifyUpdateFileAuthenticodeSignature` from the first release on.
8. If administrators need to turn updates off, implement that switch in the app and document it.
