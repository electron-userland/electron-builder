The top-level [msi](configuration.md) key contains a set of options instructing electron-builder on how it should build Windows MSI (Microsoft Installer) packages.

## When to Use MSI

MSI packages use Windows Installer technology and are the standard format for enterprise software deployment:

- **Group Policy deployment** — IT administrators can silently push MSI packages to managed machines via Active Directory
- **SCCM / Intune / MDM** — Microsoft's enterprise management tools work natively with MSI
- **Silent installation** — standard `/quiet` and `/passive` flags work without custom configuration
- **Windows Store compatibility** — MSI can be used as a basis for MSIX packaging (see [MSI-Wrapped](msi-wrapped.md))
- **Upgrade/downgrade control** — Windows Installer handles version management via upgrade codes

## MSI vs. NSIS vs. Portable

| Aspect | MSI | NSIS | Portable |
|---|---|---|---|
| Enterprise deployment | Excellent | Limited | None |
| Silent install | `/quiet` flag | `/S` switch ([details](nsis.md#silent-install)) | N/A |
| Group Policy software installation | Yes | No | No |
| Customizability | Moderate (WiX) | Excellent | N/A |
| UI flexibility | Limited | Highly customizable | N/A |
| File size | Typically larger | Compressed | No overhead |
| Auto-update | Not supported via electron-updater | electron-updater | Manual |
| Recommended for | Enterprise | Consumer | USB/no-install |

## Upgrade Code

The `upgradeCode` is a GUID that uniquely identifies your product across all versions. It persists through upgrades and is used by Windows Installer to find and upgrade existing installations.

:::warning[Critical: Do Not Change After First Release]
If you change the `upgradeCode` after your first release, Windows Installer will treat the new version as a completely different product — existing installations will NOT be upgraded, and users will end up with both versions installed. Set this once and never change it.
:::

```yaml
msi:
  upgradeCode: "{A1234567-BCDE-F012-3456-789ABCDEF012}"
```

If not specified, a deterministic GUID is generated from the app ID (`appId`). Explicitly setting it is strongly recommended for production.

## One-Click Installation

```yaml
msi:
  oneClick: true    # Default: true
```

When `oneClick` is `true`, the installer runs without showing UI (silent install). Set to `false` for a traditional wizard-style installer.

## Per-Machine vs. Per-User Installation

```yaml
msi:
  perMachine: false   # Default: false (per-user install)
```

- `perMachine: false` — installs for the current user only, no admin required
- `perMachine: true` — installs for all users, requires administrator privileges

For enterprise deployment via Group Policy, `perMachine: true` is typically required.

:::warning[Deploying with Intune, Configuration Manager or another MDM]
With the default `perMachine: false`, the MSI sets `ALLUSERS=2` and `MSIINSTALLPERUSER=1`, which Windows Installer treats as a per-user installation. Management tools that install in the device (SYSTEM) context therefore install the app into the SYSTEM account's own profile, where no signed-in user can find it. Set `perMachine: true` for those deployments, so the app installs into Program Files for every user.

`runAfterFinish` only launches the app when the installer shows UI. A silent install (`msiexec /qn`) does not start it.
:::

## Desktop and Start Menu Shortcuts

Shortcut creation is controlled via the inherited `CommonWindowsInstallerConfiguration` options:

```yaml
msi:
  createDesktopShortcut: true         # Default: true
  createStartMenuShortcut: true       # Default: true
  menuCategory: "My Company"          # Creates a subfolder in Start Menu
  shortcutName: "My App"             # Overrides default shortcut name
  runAfterFinish: true                # Launch app after installation completes
```

## File Associations and Deep Links

The installer registers `fileAssociations`, but not `protocols`: see [Deep Links and File Associations](features/deep-links.md#windows-links).

## WiX Customization

The MSI target uses [WiX Toolset](https://wixtoolset.org/) internally. You can pass additional arguments to the WiX compiler (`candle.exe`) and linker (`light.exe`):

```yaml
msi:
  additionalWixArgs:
    - "-dMyVariable=MyValue"
    - "-ext WixUIExtension"
  additionalLightArgs:
    - "-sice:ICE80"
```

Use `msiProjectCreated` hook to modify the generated WiX project files before they are compiled:

```yaml
msiProjectCreated: ./msi-hook.js
```

### WiX version and arm64

The MSI target builds with WiX 3.14.1 ([`toolsets.wix`](./toolsets.md) `"latest"`), which produces a native `arm64` MSI for an `arm64` build. The legacy WiX bundle used before v27 (a WiX 4.0.0.5512 preview) has no `arm64`: with it, an `arm64` MSI build fails (before v27 it was packaged in an **x64** MSI that installed the arm64 app; see [the migration note](./migration/v27-build-changes.md#msi-arm64-requires-wix-3)). To keep the legacy bundle for x64 and ia32 builds:

```yaml
toolsets:
  wix: "0.0.0"
```

For an x64 or ia32 build, both bundles install the same files in the same place, with the same upgrade code. An `arm64` build needs WiX 3, which builds an `Arm64` MSI.

The `.wxs` dialect differs too: WiX 3 uses the namespace `http://schemas.microsoft.com/wix/2006/wi`, so an `msiProjectCreated` hook that inserts elements of a WiX 4 extension namespace must use the WiX 3 one, for example `http://schemas.microsoft.com/wix/UtilExtension` instead of `http://wixtoolset.org/schemas/v4/wxs/util` (or pin `"0.0.0"`). With WiX 3, a project that declares a WiX 4 namespace after the hook runs fails the build with an error that names it.

## Warnings as Errors

```yaml
msi:
  warningsAsErrors: true    # Default: true
```

WiX compiler warnings are treated as errors by default. Set to `false` if you're using advanced WiX features that trigger known benign warnings.

## Silent Installation

MSI packages take the standard Windows Installer (`msiexec`) command line:

```cmd
rem Silent install (no UI); /quiet is the same as /qn
msiexec /i "MyApp 1.0.0.msi" /qn /norestart

rem Passive install (progress bar only)
msiexec /i "MyApp 1.0.0.msi" /passive /norestart

rem Silent install with a verbose log
msiexec /i "MyApp 1.0.0.msi" /qn /norestart /l*v "%TEMP%\MyApp-install.log"

rem Install per-machine
msiexec /i "MyApp 1.0.0.msi" /qn /norestart ALLUSERS=1

rem Install to a custom directory
msiexec /i "MyApp 1.0.0.msi" /qn /norestart INSTALLDIR="C:\MyCustomPath\MyApp"

rem Silent uninstall, with the .msi that was installed
msiexec /x "MyApp 1.0.0.msi" /qn /norestart
```

Keep `/norestart` in unattended commands: without a restart option, Windows Installer [restarts the computer whenever necessary, without a prompt or warning](https://learn.microsoft.com/en-us/windows/win32/msi/standard-installer-command-line-options#norestart). These [exit codes](https://learn.microsoft.com/en-us/windows/win32/msi/error-codes) are not plain failures:

- `3010`: success, and a restart is needed to complete it.
- `1641`: success, and Windows Installer has started a restart.
- `1618`: another installation is running and nothing was installed. Try again later.

A silent installation or uninstallation [may close the running app](https://learn.microsoft.com/en-us/windows/win32/msi/using-windows-installer-with-restart-manager) without asking when it uses files that have to be replaced or removed, and unsaved work can be lost. An installation that runs as SYSTEM does not reach an app in the session of a user: the app keeps running, `msiexec` exits with `3010`, and files in use, such as `app.asar`, are replaced at the next restart, so the app runs its old code until then. In Configuration Manager, [Check for running executable files](https://learn.microsoft.com/en-us/intune/configmgr/apps/deploy-use/check-for-running-executable-files) controls what happens when the app is running.

### Install directory

`INSTALLDIR` sets the directory the app is installed into. `APPLICATIONFOLDER`, the id of that directory in the generated WiX project, does the same; if both are given, `INSTALLDIR` wins. Both are [secure properties](https://learn.microsoft.com/en-us/windows/win32/msi/securecustomproperties), so they also apply when a standard user starts an installation that Windows Installer elevates.

Write the path without a trailing backslash. Callers that quote arguments by the C runtime rules, such as PowerShell, .NET, Node.js `child_process` and bootstrappers that pass properties on to `msiexec`, read `\"` as an escaped quote, so in `INSTALLDIR="C:\Apps\My App\"` the closing quote can be lost and the rest of the command line becomes part of the path.

`INSTALLDIR` is read since electron-builder 27; an MSI built with an older version only reads `APPLICATIONFOLDER`, and there it is not a secure property, so it is dropped when a standard user starts an installation that Windows Installer elevates.

The directory is remembered: the installer writes it to the registry value `InstallLocation` under `Software\<upgrade code>` (`HKLM` for a per-machine installation, `HKCU` for a per-user one; the scope at install time can differ from the built one, through `ALLUSERS=1` on the command line or the scope page of the assisted installer, so the upgrade looks in both, `HKLM` first), and an upgrade that passes neither property installs into the same directory again. Only an upgrade reads the value: a first installation, for example a per-user one next to a per-machine installation of the same app, goes to the default directory. On a machine with both a per-user and a per-machine installation of the app, an upgrade of the per-user one finds the `HKLM` value first and installs into the directory of the per-machine installation; pass `INSTALLDIR` to upgrade it in place. A property on the command line wins over the remembered directory. An MSI built with an electron-builder version before 27 does not write the value, so the first upgrade from one still needs the property. In the assisted installer (`oneClick: false`), the directory page, which a per-machine installation shows, starts with the directory from the property. The assisted installer reads the remembered directory before its scope page, in the scope the build defaults to, so it is only right when the scope picked on the page is the scope of the installed version: if the installed version is per-machine and the default scope is per-user, the directory page starts with the default directory, and if the installed version is per-user and the user picks "everyone", it starts with the directory of the per-user installation. Change the directory on that page, or upgrade silently with the same `ALLUSERS` as the installed version.

### Upgrades, downgrades and detection

- **Upgrades are major upgrades.** Every build gets a new product code, and the [`upgradeCode`](#upgrade-code) ties the versions together: installing a newer MSI removes the installed version and installs the new one. A rebuild of the same version (it has a new product code) replaces the installed one too. Running the same `.msi` again starts a maintenance installation that changes nothing; repair with `msiexec /fa "MyApp 1.0.0.msi" /qn /norestart`.
- **Downgrades are blocked.** Installing an older MSI over a newer one fails with `A newer version of "<product name>" is already installed.` Uninstall the newer version first.
- **Versions are compared on major.minor.patch only.** Builds that differ only in a prerelease tag or a build number count as the same version and replace each other, whichever is installed second.
- **An upgrade installs every file.** The MSI sets `REINSTALLMODE=amus`, unless the command line sets it. An MSI built without this setting (before 27) loses a file whose file version is lower than the installed one, for example `dxil.dll` when an app moves from Electron 41 to 42; pass `REINSTALLMODE=amus` to `msiexec` to install such an MSI as an upgrade.
- **Upgrades and the downgrade check stay within one installation context.** A per-machine MSI does not find a per-user installation, or the other way round, so both stay installed. Keep `perMachine` (and `ALLUSERS`) the same across versions, and remove per-user installations before you deploy per-machine.
- **Detection.** The product code changes with every build, so a detection rule of a deployment tool that names a product code matches that one build only. Use a rule that matches this version and any later one, such as the main executable with a file version greater than or equal to the deployed version, or look the product up by its `upgradeCode` and compare its version. The [`InstallLocation` registry value](#detecting-the-install-directory) is stable across versions and says where the app is installed.
- **Uninstall.** `msiexec /x` takes the `.msi` that was installed, or its product code (`msiexec /x {PRODUCT-CODE} /qn /norestart`).
- **Auto-update.** `electron-updater` does not update an MSI installation, and the `msi` target writes no update metadata (`latest.yml`). Deploy a new version by installing its MSI. An MSI built on its own contains no `app-update.yml`, so `electron-updater` stays inactive in it. When the same build also makes an `nsis` or `nsis-web` target, the MSI contains `app-update.yml`, and an MSI-installed app that calls `autoUpdater` downloads and runs the NSIS installer, which installs next to or over the MSI's files. Build the MSI in a separate build, or don't call `autoUpdater` in an MSI installation.

### Detecting the install directory

The value that [remembers the install directory](#install-directory) can serve as a detection source for a deployment tool, for example a registry or script detection rule of an Intune [Win32 app](https://learn.microsoft.com/en-us/intune/app-management/deployment/add-win32#step-4-detection-rules) or a Configuration Manager [deployment type](https://learn.microsoft.com/en-us/intune/configmgr/apps/deploy-use/create-applications#bkmk_dt-detect). Unlike the product code, its location stays the same in every version:

- **Key:** `Software\<upgrade code>`, the upgrade code in upper case and without braces, under `HKLM` or `HKCU` (see below).
- **Value:** `InstallLocation`, a string with the install directory. It ends with a backslash (for example `C:\Program Files\MyApp\`), so build a path with `Join-Path` or append the file name directly (`${InstallLocation}MyApp.exe`).

For `upgradeCode: "{A1234567-BCDE-F012-3456-789ABCDEF012}"`, the per-machine value is `HKLM\Software\A1234567-BCDE-F012-3456-789ABCDEF012`, `InstallLocation`.

**Finding the upgrade code.** If [`msi.upgradeCode`](#upgrade-code) is set, that is the code. Otherwise it is derived from `appId` (by default `com.electron.` followed by the `name` in `package.json` in lower case): it is the name-based (version 5) UUID of the `appId` in the namespace `d752fe43-5d44-44d5-9fc9-6dd1bf19d5cc`. For example:

```sh
npx uuid@11 v5 com.example.myapp d752fe43-5d44-44d5-9fc9-6dd1bf19d5cc
# 9e5d26b2-619f-56d7-a125-918712f338a8, so the key is Software\9E5D26B2-619F-56D7-A125-918712F338A8
```

The built `.msi` also has it as `UpgradeCode` in its `Property` table, which [Orca](https://learn.microsoft.com/en-us/windows/win32/msi/orca-exe) shows. A change of `appId` without an explicit `upgradeCode` changes the derived code, and with it the key.

**Which hive.** The value is written to `HKLM` when the installation is per-machine and to `HKCU` of the installing user when it is per-user, and the scope is decided at install time, not by `perMachine` alone: `ALLUSERS=1` on the command line, or "everyone" on the scope page of the assisted installer, makes a `perMachine: false` build write `HKLM`. Check the hive that matches how you deploy, or both. An `HKCU` value is only visible in that user's context, so a rule that looks for it must be evaluated as that user. When the same app is installed both per-machine and per-user on one machine, both hives have a value; an upgrade of the per-user installation without `INSTALLDIR` installs into the per-machine directory (see [Install directory](#install-directory)), and the `HKCU` value then names that directory.

**32-bit builds.** An `ia32` MSI is a 32-bit package, so on 64-bit Windows its `HKLM` value is in the 32-bit registry view (`HKLM\Software\WOW6432Node\<upgrade code>`). Both tools have a setting for that: "Associated with a 32-bit app on 64-bit clients" in Intune, "This registry key is associated with a 32-bit application on 64-bit systems" in Configuration Manager. `x64` and `arm64` builds write the 64-bit view.

**Limits.**

- The value says that a version is installed and where, not which version. A newer or an older version writes the same value, so a rule on its existence alone also matches an outdated installation and the tool won't install the new version over it. To detect a minimum version, combine it with the file version of the main executable in that directory, for example in a detection script.
- An MSI built with an electron-builder version before 27 does not write the value. A machine that only has such a version installed has no value until it is upgraded with a newer MSI; until all machines are, keep a detection rule that does not depend on it.
- The value belongs to the installed product and is removed with it on uninstall.

## Complete Example

```yaml
win:
  target:
    - msi

msi:
  oneClick: true
  perMachine: true
  upgradeCode: "{A1234567-BCDE-F012-3456-789ABCDEF012}"
  createDesktopShortcut: true
  createStartMenuShortcut: true
  menuCategory: "My Company"
  runAfterFinish: false       # Don't auto-launch after silent enterprise install
  warningsAsErrors: true
```

## Troubleshooting

**Build fails with WiX error:** Enable verbose output with `DEBUG=electron-builder` and check the WiX error codes. Common issues include missing files or invalid GUIDs.

**Upgrade installs alongside old version:** Verify the `upgradeCode` is set and has not changed between versions. Also ensure `ProductCode` (auto-generated per version) is different.

**Silent install shows UI:** Confirm `oneClick: true` is set and the `/quiet` flag is being used. Some antivirus software intercepts installer launches.

**Per-machine install fails without admin:** Per-machine installation requires elevation. Ensure the deployment mechanism (SCCM, Intune, GPO) runs the installer in a privileged context.

## Configuration

{!./app-builder-lib.Interface.MsiOptions.md!}
