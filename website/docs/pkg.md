The top-level [pkg](configuration.md) key contains a set of options instructing electron-builder on how it should build macOS [PKG](https://en.wikipedia.org/wiki/Package_(macOS)) product archive installers.

## When to Use PKG

PKG (`.pkg`) files are macOS installer packages that run Apple's native Installer application. Use PKG when:

- **System-level installs are required** — installing launch daemons, kernel extensions (or System Extensions on modern macOS), or files outside `/Applications`
- **Custom install scripts are needed** — pre/postinstall shell scripts run with root privileges during installation
- **Enterprise managed deployment** — PKG integrates with MDM systems and software management tools like Munki, Jamf, and SCCM for macOS (see [MDM Deployment](#mdm-deployment))
- **Installer UI customization** — displaying welcome screens, license agreements, and conclusion pages

For standard consumer app distribution, [DMG](dmg.md) is the conventional choice. For Mac App Store distribution, see [MAS](mas.md).

## Certificate Requirements

Signing a PKG file requires a **Developer ID Installer** certificate — this is a different certificate from the **Developer ID Application** certificate used to sign the app bundle inside the PKG.

Name it in `pkg.identity` without the `Developer ID Installer:` prefix: electron-builder picks the installer certificate of that name, and a name with the prefix fails the build.

```yaml
pkg:
  identity: "My Company (TEAM1234AB)"
```

Or use the `CSC_INSTALLER_LINK` and `CSC_INSTALLER_KEY_PASSWORD` environment variables in CI.

:::tip
You can have both `Developer ID Application` and `Developer ID Installer` certificates. The application certificate signs the `.app` bundle, and the installer certificate signs the `.pkg` wrapper.
:::

:::note[v27: pkg.identity is not inherited]
The `pkg` target signs the installer with `pkg.identity`, else with the identity `CSC_NAME` names, else with the first installer identity in the [identity sources](./features/code-signing/code-signing-mac.md#identity-sources) `mac.sign.allowedCredentials` lists (with `CSC_LINK` listed and set, the keychain it creates from `CSC_LINK` and `CSC_INSTALLER_LINK`; the keychain search list only with `keychainSearchList` listed). It does not use the mac-level signing identity (`mac.sign.identity`, see [v27 Build Changes → `.pkg` installer identity](./migration/v27-build-changes.md#pkg-installer-identity)). To sign the `.pkg` with an identity that the configuration names only at the mac level, set it in `pkg.identity` too.
:::

## Installation Location

By default the app is installed to `/Applications`. Override with `installLocation`:

```yaml
pkg:
  installLocation: "/Applications"
```

Setting a non-standard install location (e.g., `/usr/local/bin`) is unusual for Electron apps but may be needed for CLI tools bundled with the app.

## Install Scripts

Place shell scripts in the `scripts` directory (default: `build/pkg-scripts/`). These run at install time with root privileges:

| Script Name | When It Runs |
|---|---|
| `preinstall` | Before files are installed |
| `postinstall` | After files are installed |

```yaml
pkg:
  scripts: build/pkg-scripts   # default
```

Example `postinstall` script:

```bash
#!/bin/bash
# Register a launch daemon after install
launchctl load /Library/LaunchDaemons/com.mycompany.myapp.daemon.plist
exit 0
```

:::warning[Script Permissions]
Scripts must be executable (`chmod +x`). Scripts run as root during installation — test thoroughly. A failing script (non-zero exit code) will abort the installation.
:::

See the [macOS Kernel Extensions tutorial](tutorials/macos-kernel-extensions.md) for a detailed example.

## Installer UI Customization

Customize the pages displayed in Apple's Installer:

```yaml
pkg:
  welcome: build/welcome.html    # or .rtf, .txt
  license: build/license.html    # or .rtf, .txt
  conclusion: build/conclusion.html
```

Supported file formats for each page: HTML, RTF, plain text.

**Background image** — displayed behind the installer pages (macOS 10.5+):

```yaml
pkg:
  background:
    file: build/installer-background.png
    alignment: center       # center | left | right | top | bottom | topleft | topright | bottomleft | bottomright
    scaling: tofit          # tofit | proportional | none
```

For anything these options do not cover (for example, the installer window's `<title>`), the `pkgDistributionCreated` [hook](/docs/features/hooks#pkgdistributioncreated) receives the path to the generated `distribution.xml` before `productbuild` uses it:

```js
// electron-builder.config.js, used with --config electron-builder.config.js
pkgDistributionCreated: async (distributionPath) => {
  const fs = require("fs")
  const xml = fs.readFileSync(distributionPath, "utf8")
  fs.writeFileSync(distributionPath, xml.replace("</installer-gui-script>", "    <title>My App</title>\n</installer-gui-script>"))
}
```

## Installation Behavior Options

Control how the installer behaves when re-installing or upgrading:

| Option | Default | Description |
|---|---|---|
| `isRelocatable` | `true` | Install over a previous version of the app that the user moved somewhere else, instead of at the install location (see [Relocation](#relocation)) |
| `isVersionChecked` | `true` | Don't install the app when a newer version is already on disk |
| `hasStrictIdentifier` | `true` | Require the bundle at the install path to have the same bundle identifier |
| `overwriteAction` | `upgrade` | `upgrade` (recommended) or `update` |

For most apps, leave these at their defaults. For a package deployed by MDM, see [Relocation](#relocation).

## Forcing App Closure Before Install

If your installer or upgrade requires the app to not be running:

```yaml
pkg:
  mustClose:
    - com.mycompany.myapp
    - com.mycompany.myapp.helper
```

The Installer will prompt the user to quit any running processes with matching bundle IDs before proceeding.

## Extra Component Packages

Bundle additional `.pkg` files alongside the main component:

```yaml
pkg:
  extraPkgsDir: build/extra-pkgs
```

All `.pkg` files in this directory will be included as additional components in the installer. Useful for installing additional software alongside your app (e.g., a CLI tool, a system extension).

## MDM Deployment

This section covers deploying the `.pkg` with a device management tool such as Jamf Pro, Microsoft Intune or Kandji. Each tool has its own requirements for the packages it accepts; check its documentation. What follows is what electron-builder puts in the package and how the installed app behaves.

### What the Build Produces

The `pkg` target runs `pkgbuild` to make one component package from the app bundle, then `productbuild --distribution` to wrap it in a product archive (a distribution package). The values a management tool usually asks for are:

| Value | Where it comes from |
|---|---|
| Package identifier | [`appId`](configuration.md), passed to `pkgbuild --identifier` as written |
| Package version | The app's `CFBundleShortVersionString`: `mac.bundleShortVersion` if set, otherwise the app version. Passed to `pkgbuild --version` |
| Bundle identifier (`CFBundleIdentifier`) | `appId` with spaces replaced by hyphens and every character other than letters, digits, `-` and `.` removed |
| Install path | `<installLocation>/<app>.app`, by default in `/Applications`. `<app>` is `mac.executableName` or the top-level `executableName` if set, otherwise `productName`, with characters that are not allowed in file names removed |

Use an `appId` made only of letters, digits, hyphens and periods, so that the package identifier and the bundle identifier are the same string.

The package also declares, as install requirements, the architecture it was built for (a `universal` build declares both `arm64` and `x86_64`) and `mac.minimumSystemVersion` when it is set.

After a test install you can read back what was registered with `pkgutil --pkgs` and `pkgutil --pkg-info <package identifier>` (see `man pkgutil`).

### Sign and Notarize the Package

Apple's [packaging guide](https://developer.apple.com/documentation/xcode/packaging-mac-software-for-distribution) says an installer package needs to be signed, with a **Developer ID Installer** identity when you distribute it yourself, and of installer packages the notary service only accepts [signed flat installer packages](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow). Apple also recommends stapling the ticket to the package so that Gatekeeper can find it without a network connection.

electron-builder signs the package when it finds a Developer ID Installer identity in the sources `mac.sign.allowedCredentials` lists (see [Certificate Requirements](#certificate-requirements)), and after `productbuild` it submits the package for [notarization](features/code-signing/notarization.md) and staples the ticket when notarization credentials are set.

:::warning[An unsigned package is not a build error by default]
When no Developer ID Installer identity is found, the `.pkg` is built unsigned, without a message about the missing identity. Without notarization credentials the build still succeeds. With them, electron-builder still submits the unsigned package, Apple does not accept it, and the build fails with a `notarytool` error rather than one from electron-builder about the installer identity: check `CSC_INSTALLER_LINK` or `pkg.identity`. Set [`forceCodeSigning: true`](features/code-signing/code-signing.md#the-forcecodesigning-option) for the builds you hand to an MDM: the build then fails when the identity or the notarization credentials are missing, checks the package with `pkgutil --check-signature`, and checks the stapled ticket with `stapler validate`.
:::

To check a package yourself:

```bash
pkgutil --check-signature "dist/My App-1.0.0.pkg"
xcrun stapler validate "dist/My App-1.0.0.pkg"
```

### Silent Install

To install without the Installer window, the way a management tool does, run as root:

```bash
sudo installer -pkg "My App-1.0.0.pkg" -target /
```

`-target /` selects the root of the system volume, so the app goes to `installLocation` (`/Applications` by default). The `welcome`, `license`, `conclusion` and `background` options configure pages of the Installer window and have no part in a command-line install.

By default the package may also be installed at the root of another volume or into the current user's home directory (`allowAnywhere`, `allowCurrentUserHome` and `allowRootDirectory` all default to `true`), where `/Applications` becomes `$HOME/Applications`. For a package that should only ever be installed on the system volume:

```yaml
pkg:
  allowAnywhere: false
  allowCurrentUserHome: false
```

Apple's MDM command for installing a package ([`InstallEnterpriseApplication`](https://developer.apple.com/documentation/devicemanagement/installenterpriseapplicationcommand/command-data.dictionary)) only considers an app installed in `/Applications` as managed, so keep the default `installLocation` if your tool installs the app as managed. On macOS 11 through 13, Apple also requires the package to contain only a single signed app, so don't use `extraPkgsDir` for a package installed as managed.

### Scripts {#mdm-scripts}

`preinstall` and `postinstall` scripts from the [scripts directory](#install-scripts) are included in every build of the package; there is no separate switch for managed builds. Write them so that they need no interaction and no logged-in user, and test them with the `installer` command above.

The scripts directory is passed to `pkgbuild --scripts`, which runs files named exactly `preinstall` and `postinstall` as the package's scripts (see `man pkgbuild`). electron-builder also registers any file in that directory whose name contains `preinstall` or `postinstall` as the app bundle's own pre- or postinstall script. Two things follow:

- A script named exactly `preinstall` or `postinstall` is registered both ways and can run twice in one install. Make it safe to run twice and don't depend on its arguments, or name it for example `postinstall.sh` so that it is registered once, as the bundle's script.
- Keep no other file whose name contains `preinstall` or `postinstall` in the scripts directory (a helper such as `postinstall-lib.sh`): it can be registered as the bundle's script and run on its own.

### Relocation

`isRelocatable` defaults to `true`, which marks the app bundle as relocatable: Installer searches the target volume for an existing bundle with the same bundle identifier and, if it finds one somewhere other than the install path, installs the upgrade there (`BundleIsRelocatable` in the component property list electron-builder gives to `pkgbuild`; `man pkgbuild` describes it as "Install bundle over previous version if moved by user?"). On a managed Mac this means an install can land on an old copy the user moved or unpacked elsewhere, for example in `~/Downloads`, and leave `/Applications` without the app, so a detection rule that looks for `/Applications/<app>.app` fails.

For a package deployed by MDM, turn relocation off:

```yaml
pkg:
  isRelocatable: false
```

### Upgrades and Downgrades

Deploying a newer package over an installed one replaces the app bundle: with the default `overwriteAction: upgrade`, files that no longer exist in the new version are removed.

With the default `isVersionChecked: true`, the bundle is not installed when a newer version is already on disk. To roll back to an older version with a package, build that package with `isVersionChecked: false`.

With the default `hasStrictIdentifier: true`, the bundle at the install path must have the same bundle identifier. Changing `appId` between versions changes both the package identifier and the bundle identifier, so a management tool sees a different package and a different app.

### Uninstall

The package contains no uninstaller and electron-builder does not generate one. An uninstall script for your management tool has to remove:

- the app bundle, `/Applications/<app>.app` unless you changed `installLocation`;
- anything your own `preinstall`/`postinstall` scripts or [extra component packages](#extra-component-packages) installed;
- the package receipt, with `pkgutil --forget <package identifier>` (see `man pkgutil`), so that inventory no longer lists the package;
- per-user data the app created, if you want it gone, such as the directory Electron's `app.getPath("userData")` returns.

### Auto-Update of a Managed Install

The `pkg` target writes no update metadata, and `electron-updater` never downloads or installs a `.pkg`: on macOS it downloads the `zip` artifact listed in `latest-mac.yml` and hands it to Electron's built-in updater (Squirrel.Mac), which replaces the app bundle. An app installed from a `.pkg` can therefore only update itself if the same release also publishes the [`zip` target](features/auto-update.md).

Whether that update can be installed depends on the permissions of the installed bundle. electron-builder calls `pkgbuild` without an `--ownership` option, so the installed files get `pkgbuild`'s default ownership (see `man pkgbuild`) rather than that of the person who uses the Mac; check a test install with `ls -ld "/Applications/<app>.app"`. Squirrel.Mac checks whether the running user can write to the app bundle and to the directory that contains it. If not, it [asks for administrator authorization](https://github.com/Squirrel/Squirrel.Mac/blob/4ad097499fab49c34755981aefaa66ffcd608d71/Squirrel/SQRLUpdater.m#L415-L426) ("An update is ready to install.") to run its installer as root. A standard user cannot grant it, the update is not installed, and `electron-updater` emits an `error` event.

An update installed this way also bypasses the package: the receipt keeps the version of the last `.pkg`, and with `isVersionChecked` a later deployment of an older package no longer installs the app.

For a managed deployment, choose one owner for updates:

- **MDM owns updates (recommended).** Don't start the updater in managed installs, and deploy each new version as a new `.pkg`. Either ship a separate build that never calls `autoUpdater`, or keep one build and let the administrator switch updates off with a managed preference (below).
- **The app owns updates.** Only workable when the people using the app can authorize as administrators. Publish the `zip` target alongside the `.pkg`, and expect the installed version to move ahead of what MDM deployed.

### Managed Preferences

electron-builder has no option for managed preferences; nothing is needed at build time. An MDM configuration profile with the [`com.apple.ManagedClient.preferences`](https://developer.apple.com/documentation/devicemanagement/managedpreferences) payload sets values for a preference domain, which for your app is its bundle identifier. The app reads them like any other default: the managed domain is part of the [`UserDefaults` search order](https://developer.apple.com/documentation/foundation/userdefaults), and Electron's [`systemPreferences.getUserDefault`](https://www.electronjs.org/docs/latest/api/system-preferences) returns the value of a key in `NSUserDefaults`. That includes a value the user set, for example with `defaults write`, and `getUserDefault` does not say which one it returned. Use it for a switch like the one below, not for a setting such as the update feed that only an administrator may choose.

For example, to let an administrator switch off auto-update with a key of your choosing:

```js
const { systemPreferences } = require("electron")
const { autoUpdater } = require("electron-updater")

// "DisableAutoUpdate" is a key this app defines; a configuration profile sets it for the app's bundle identifier
const updatesDisabled = process.platform === "darwin" && systemPreferences.getUserDefault("DisableAutoUpdate", "boolean") === true

// required: chooses the request headers sent to another origin than the update feed (none of them here)
autoUpdater.crossOriginHeaders = () => []

if (!updatesDisabled) {
  autoUpdater.checkForUpdatesAndNotify()
}
```

## Complete Example

```yaml
pkg:
  identity: "My Company (TEAM1234AB)"
  installLocation: "/Applications"
  scripts: build/pkg-scripts
  welcome: build/welcome.html
  license: build/license.rtf
  conclusion: build/conclusion.html
  background:
    file: build/background.png
    alignment: center
    scaling: tofit
  mustClose:
    - com.mycompany.myapp
  isRelocatable: true
  overwriteAction: upgrade
```

## Troubleshooting

**"The package is not signed" error:** Ensure you have a valid Developer ID Installer certificate (not Application). Check the certificate identity string matches exactly.

**Script fails silently:** Run the PKG in verbose mode via Terminal: `sudo installer -verbose -pkg YourApp.pkg -target /`. Non-zero exit from a script aborts installation.

**App not found after install:** Verify `installLocation` is correct and the app bundle ends up at the expected path. Check Console.app for installer logs.

**PKG won't overwrite existing version:** The `isVersionChecked: false` option disables version checking, allowing downgrades.

## Configuration

{!./app-builder-lib.Interface.PkgOptions.md!}
