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
| Silent install | `/quiet` flag | Custom scripting | N/A |
| Group Policy | Yes | No | No |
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
msiexec /i "MyApp 1.0.0.msi" /qn

rem Passive install (progress bar only)
msiexec /i "MyApp 1.0.0.msi" /passive

rem Silent install with a verbose log
msiexec /i "MyApp 1.0.0.msi" /qn /l*v "%TEMP%\MyApp-install.log"

rem Install per-machine
msiexec /i "MyApp 1.0.0.msi" /qn ALLUSERS=1

rem Install to a custom directory
msiexec /i "MyApp 1.0.0.msi" /qn INSTALLDIR="C:\MyCustomPath\MyApp"

rem Silent uninstall, with the .msi that was installed, or its product code
msiexec /x "MyApp 1.0.0.msi" /qn
msiexec /x {PRODUCT-CODE} /qn
```

### Install directory

`INSTALLDIR` sets the directory the app is installed into. `APPLICATIONFOLDER`, the id of that directory in the generated WiX project, does the same; if both are given, `INSTALLDIR` wins. Both are [secure properties](https://learn.microsoft.com/en-us/windows/win32/msi/securecustomproperties), so they also apply when a standard user starts an installation that Windows Installer elevates.

An MSI built with electron-builder 26.18.1 or older does not read `INSTALLDIR`, only `APPLICATIONFOLDER`, and there `APPLICATIONFOLDER` is not a secure property, so it is dropped when a standard user starts an installation that Windows Installer elevates.

The directory is not stored: an upgrade installs into the default directory again, unless the same property is passed again. In the assisted installer (`oneClick: false`), the directory page, which a per-machine installation shows, starts with the directory from the property.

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
