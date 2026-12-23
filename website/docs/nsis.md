---
title: "NSIS"
---

The top-level [nsis](./configuration.md#nsis) key contains a set of options instructing electron-builder on how it should build NSIS target (default target for Windows).

These options are also applicable for the [Web installer](#web-installer), use top-level `nsisWeb` key.

---

Unicode enabled by default. Large strings are supported (maximum string length of 8192 bytes instead of the default of 1024 bytes).

:::note[File paths written into the generated script]
electron-builder writes file paths into the generated NSIS script inside double quotes: the output installer, the portable installer icon, file association icons, license files, custom `include` scripts, plugin and include directories, and the pre-compressed files it copies. If one of these paths contains a double quote (`"`), a line break or a NUL character, the build fails and names the path. Rename the file or directory.
:::

## 32 bit + 64 bit

If you build both ia32 and x64 arch (`--x64 --ia32`), you will always get one installer. The appropriate arch will be installed automatically.
The same applied to web installer (`nsis-web` [target](win.md#target)). The same dual-arch installer mechanism also applies to `--x64 --arm64`.

:::note[ia32 requires Electron <= 43]
[Electron 44 removed Windows ia32 builds](https://github.com/electron/electron/pull/51816) — building ia32 requires `electronVersion` <= 43.x (supported until the v43 series reaches end-of-life in January 2027).
:::

## Web Installer

To build web installer, set [target](win.md#target) to `nsis-web`. Web Installer automatically detects OS architecture and downloads corresponding package file. So, the user doesn't need to guess what installer to download and at the same time you don't bundle package files for all architectures in one installer (as in case of default `nsis` target). It doesn't matter for common Electron application (due to superb LZMA compression, size difference is acceptable), but if your application is huge, Web Installer is a solution.

To customize web installer, use the top-level `nsisWeb` key (not `nsis`).

If for some reasons web installer cannot download (antivirus, offline):

- Download package file into the same directory where installer located. It will be detected automatically and used instead of downloading from the Internet. Please note — only original package file is allowed (checksum is checked).
- Specify a local package file using `--package-file=path_to_file`. It must be one of the packages built with the installer (any arch; checksum is checked).

The web installer verifies the package it installs against the SHA-512 of the packages built with it:

- A package passed via `--package-file` (electron-updater passes the package it verified against the update manifest) must match one of them, for any arch.
- A package downloaded from the default, publish-derived (versioned) URL must match the package for the detected arch.
- A package downloaded from an explicit `appPackageUrl` (e.g. a version-independent `latest` URL) is **not** verified, since that URL can serve packages of other builds.

A local package (passed via `--package-file`, or found next to the installer) is first copied into the installer's own temporary directory. The installer verifies and installs that copy. The local file itself is left in place; for an update, electron-updater removes the package it passed once the updated app starts. With `allowUnverifiedAppPackage` a package passed via `--package-file` is still copied, but not verified.

A mismatch, a `--package-file` package that does not exist or cannot be copied, or a package that cannot be downloaded (also a download cancelled in the progress window) aborts the installation (exit code `2`); a package next to the installer that doesn't match or cannot be copied is ignored and the package is downloaded instead. When a download fails, an interactive run first offers to retry, and a silent run (`/S`) aborts right away. The installer copies, verifies and, if needed, downloads the package before it removes an installed version, so an installation aborted for one of these reasons leaves that version in place. Because the download can take a while, a run that isn't an update (`--updated`) then checks again whether the app is running, with the same prompt as at the start (Cancel aborts with exit code `2`), before the installed version is removed; a custom `customCheckAppRunning` macro is not run a second time. Set `nsisWeb.allowUnverifiedAppPackage: true` (default `false`) to skip the `--package-file` and versioned-download checksum checks (a package next to the installer is still checked) only if you intentionally use one web installer with packages of other builds (e.g. a version-independent installer with `--package-file`).

An update run (`--updated`, as electron-updater starts the installer) must pass `--package-file`: without it the installer aborts (exit code `2`), and neither looks for a package next to it nor downloads one. electron-updater passes it whenever `latest.yml` lists the web installer's `packages`, as the one electron-builder writes does, and rejects an update whose `packages` have none for the app's arch or `ia32` (`ERR_UPDATER_NO_WEB_PACKAGE_FOR_ARCH`).

For auto-update, electron-updater installs web-installer updates only when `disableWebInstaller` is `false`; installs made by an `nsis-web` installer (which carries a `resources/package-type` marker) default to `false` automatically — see [Auto Update](./features/auto-update.md#disablewebinstaller). Don't set `updateManifest: false` for `nsis-web` apps: [signed update manifests](./features/signed-update-manifests.md) cover the web package's path, SHA-512 and size. Without them, the web installer of an older release can be served to an install that has `allowDowngrade` on (setting `autoUpdater.channel` turns it on), and it runs with whatever package the unsigned `latest.yml` lists for it (see [What a signed manifest does not cover](./features/signed-update-manifests.md#what-a-signed-manifest-does-not-cover)).

## Application-running checks

The built-in app-running check ends the installation (exit code `2`) only because of an app that runs: when the user cancels the prompt that it runs, or when it cannot be closed. No failure of PowerShell or `tasklist` ends it. This also applies to silent (`/S`) and update (`--updated`) runs, and to the uninstaller. If the availability probes succeed, the installer uses PowerShell. When the PowerShell process query does not tell whether the app runs, because its `Get-CimInstance` call fails (exit code `3`), it times out, cannot start, or exits with a code other than `0` (the app runs) and `1` (it does not run), such as `0xC0000142` when PowerShell crashes at startup, that process check finds the app by image name through `tasklist`, while ending the app stays path-filtered through PowerShell. If an availability probe times out, the check finds the app by image name through `tasklist` and runs no PowerShell process query, and it ends the app only through the path-filtered PowerShell termination, never by image name. If a probe fails without timing out (for example, PowerShell is missing, restricted by policy, or exits with `0xC0000142` at startup), the installer uses the `tasklist`/`taskkill` fallback, which matches processes by image name.

`tasklist` queries WMI as well: when it cannot list processes (for example, when the WMI service is disabled), times out or cannot start, the app counts as not running. The path-filtered termination calls `Get-CimInstance` too: where that call keeps failing or PowerShell keeps hanging, the termination ends nothing, and an app that `tasklist` finds and that keeps running leads to the Retry/Cancel dialog of the force/retry loop, which asks the user to close it manually. A timed-out or failed path-filtered operation does not enable name-based termination. A path-filtered termination is followed by another process check and the force/retry loop, also when it times out or cannot start: a process that has exited does not fail the installation, while a process that keeps running through the forced attempts offers Retry/Cancel (silent runs default to Cancel and exit `2`).

Once the check has run in the same process, a `FIND_PROCESS` or `KILL_PROCESS` in a custom script (such as `customInstall` or `customUnInstall`) uses its filter: through PowerShell it matches the processes that run from the installation directory (in the installer, also from the previous installation directories), whatever image name it is given, while the `tasklist`/`taskkill` fallback, and the `tasklist` check of a `FIND_PROCESS` whose PowerShell query fails or that follows an availability probe that timed out, match processes by the image name it is given. `$IsPowerShellAvailable` tells a custom script which applies: `0` for PowerShell, `1` for the `tasklist`/`taskkill` fallback, and `2` after an availability probe that timed out (`tasklist` finds the app, the path-filtered PowerShell termination ends it). The elevated process of an assisted installer (after the per-machine choice of the installation-mode page, or for a silent per-machine update) does not run the check, and there these macros match no process.

Each PowerShell and `tasklist` command of the check has 120 seconds without output: nsExec ends a command after 120 seconds without output, and the PowerShell commands write none (only the termination command writes error messages, such as for a process it cannot end, after which its 120 seconds start again). To override it, define `APP_PROCESS_QUERY_TIMEOUT` in milliseconds at the top level of your [custom include](#custom-nsis-script), before the built-in template is included, for example:

```nsis
!define APP_PROCESS_QUERY_TIMEOUT 300000
```

An update runs the uninstaller embedded in the installed version, with the check of the electron-builder version that built it.

## Custom NSIS script

Two options are available — [include](#include) and [script](#script). `script` allows you to provide completely different NSIS script. For most cases it is not required as you need only to customise some aspects, but still use well-tested and maintained default NSIS script. So, `include` is recommended.

:::warning[Custom `script` disables built-in safeguards]
When you provide a custom `script`, electron-builder no longer generates (and signs) the uninstaller for you and skips installer size verification. Prefer `include` unless you really need to replace the whole script.
:::

For `nsis-web`, a custom `script` that copies installSection.nsh should insert `!insertmacro prepareWebPackage` before `uninstallOldVersion`; otherwise the package is prepared in `installApplicationFiles`, after the installed version is removed.

Keep in mind — if you customize the NSIS script, you should always mention it in issue reports. And don't expect that your issue will be resolved.

:::warning[v27: file-association ProgID format changed]
NSIS installers now register each `fileAssociations` entry under a unique generated **ProgID** (`<program>.<component>`, derived from `productName` + the app GUID) instead of using the association `name`/extension verbatim, which could collide with unrelated apps. `fileAssociations` and its `name`/`ext`/`description` fields are unchanged and nothing needs migrating — **but** if your custom `include`/`script` (or external tooling) hard-codes the old ProgID (the association name or extension) to add shell verbs or registry keys, update it to the new generated value. See [v27 Breaking Changes → NSIS file-association ProgID](./migration/v27-runtime-changes.md#nsis-file-association-progid-format-changed).
:::

1. Add file `build/installer.nsh` (or set [include](#include) explicitly — a single path, or an array of paths that are all included in order, e.g. `"include": ["build/installer.nsh", "build/signing.nsh"]`; each path is resolved relative to the build resources directory first, then relative to the project directory).
2. Define wanted macro to customise: `customHeader`, `preInit`, `customInit`, `customUnInit`, `customInstall`, `customUnInstall`, `customRemoveFiles`, `customInstallMode`, `customWelcomePage`, `customUnWelcomePage`, `customUnInstallSection`.

:::note[Example]

```nsis
!macro customHeader
  !system "echo '' > ${BUILD_RESOURCES_DIR}/customHeader"
!macroend

!macro preInit
  ; This macro is inserted at the beginning of the NSIS .OnInit callback
  !system "echo '' > ${BUILD_RESOURCES_DIR}/preInit"
!macroend

!macro customInit
  !system "echo '' > ${BUILD_RESOURCES_DIR}/customInit"
!macroend

!macro customInstall
  !system "echo '' > ${BUILD_RESOURCES_DIR}/customInstall"
!macroend

!macro customInstallMode
  # set $isForceMachineInstall or $isForceCurrentInstall
  # to enforce one or the other modes.
!macroend

!macro customWelcomePage
  # Welcome Page is not added by default for installer.
  !insertMacro MUI_PAGE_WELCOME
!macroend

!macro customUnWelcomePage
  !define MUI_WELCOMEPAGE_TITLE "custom title for uninstaller welcome page"
  !define MUI_WELCOMEPAGE_TEXT "custom text for uninstaller welcome page $\r$\n more"
  !insertmacro MUI_UNPAGE_WELCOME
!macroend

!macro customUnInstallSection
  Section /o "un.Some cool checkbox"
    ; You can add some uninstall section as component page
    ; If defined, then always run after `customUnInstall`
  SectionEnd
!macroend
```

:::

- `BUILD_RESOURCES_DIR` and `PROJECT_DIR` are defined.
- `build` is added as `addincludedir` (i.e. you don't need to use `BUILD_RESOURCES_DIR` to `!include` sibling files from the build resources directory).
- `build/x86-unicode` and `build/x86-ansi` are added as `addplugindir` (each one only when the directory exists, regardless of the `unicode` option).
- File associations macro `registerFileAssociations` and `unregisterFileAssociations` are still defined.
- All other electron-builder specific flags (e.g. `ONE_CLICK`) are still defined.

:::note[Uninstaller lifecycle — `customUnInstall` changes take effect one version later]
The uninstaller that runs during an uninstall **or during an update** is the `Uninstall <app>.exe` that was written to disk by the **previously installed** version — not the one embedded in the installer that is currently running. So when you add or change `customUnInstall` (or anything else affecting the uninstaller), the change only becomes active after the _next_ install: version N ships the new uninstaller, and it is first executed when version N is uninstalled or updated to N+1. If your `customUnInstall` "does not fire", it is almost always because the machine still runs the old uninstaller from the previous version.
:::

:::warning[Uninstall registry key — do not hard-code `...\Uninstall\<appId>`]
electron-builder registers the uninstall entry under `Software\Microsoft\Windows\CurrentVersion\Uninstall\${UNINSTALL_APP_KEY}`, where `UNINSTALL_APP_KEY` is the application **GUID** (with each `\` replaced by " - ", i.e. space, hyphen, space) — _not_ the `appId`. In a custom script use the provided defines instead of building the path yourself: `${UNINSTALL_REGISTRY_KEY}` (the full key, see `multiUser.nsh`) or `${UNINSTALL_APP_KEY}`. A hard-coded `Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}` points at a key electron-builder never writes.
:::

If you want to include additional resources for use during installation, such as scripts or additional installers, you can place them in the `build` directory and include them with `File`. For example, to include and run `extramsi.msi` during installation, place it in the `build` directory and use the following:

```nsis
!macro customInstall
  File /oname=$PLUGINSDIR\extramsi.msi "${BUILD_RESOURCES_DIR}\extramsi.msi"
  ExecWait '"$SYSDIR\msiexec.exe" /i "$PLUGINSDIR\extramsi.msi" /passive'
!macroend
```

Custom scripts start system programs by their absolute path, such as `$SYSDIR\msiexec.exe` above: Windows looks up a bare program name in the installer's directory and the current directory first.

:::tip[Is there a way to call just when the app is installed (or uninstalled) manually and not on update?]
Use `${isUpdated}`.

```nsis
${ifNot} ${isUpdated}
  # your code
${endIf}
```

:::

## GUID vs Application Name

Windows requires to use registry keys (e.g. INSTALL/UNINSTALL info). Squirrel.Windows simply uses application name as key.
But it is not robust — Google can use key Google Chrome SxS, because it is a Google.

So, it is better to use [GUID](http://stackoverflow.com/a/246935/1910191).
You are not forced to explicitly specify it — name-based [UUID v5](https://en.wikipedia.org/wiki/Universally_unique_identifier#Version_5_.28SHA-1_hash_.26_namespace.29) will be generated from your [appId](./configuration.md#appid) or [name](configuration.md#metadata).
It means that you **should not change appId** once your application in use (or name if `appId` was not set). Application product name (title) or description can be safely changed.

You can explicitly set guid using option [nsis.guid](#guid), but it is not recommended — consider using [appId](./configuration.md#appid).

It is also important to set the Application User Model ID (AUMID) to the [appId](./configuration.md#appid) of the application, in order for notifications on Windows 8/8.1 to function and for Window 10 notifications to display the app icon within the notifications by default. The AUMID should be set within the Main process and before any BrowserWindows have been opened, it is normally the first piece of code executed: `app.setAppUserModelId(appId)`

## Portable

To build portable app, set target to `portable` (or pass `--win portable`).

For portable app, following environment variables are available:

- `PORTABLE_EXECUTABLE_FILE` - path to the portable executable.
- `PORTABLE_EXECUTABLE_DIR` - directory where the portable executable is located.
- `PORTABLE_EXECUTABLE_APP_FILENAME` - sanitized app name to use in [file paths](https://github.com/electron-userland/electron-builder/issues/3186#issue-345489962).

The portable target also supports a custom NSIS script via `portable.include` (a single path or an array of paths). Unlike the installer targets, `build/installer.nsh` is **not** auto-discovered for portable builds — a custom script is only included when the option is explicitly set, so an `installer.nsh` written for the installer target does not silently leak into portable builds.

## Common Questions

:::tip[How do I change the default installation directory?]

It is very specific requirement. Do not do if you are not sure. Add [custom macro](#custom-nsis-script):

```nsis
!macro preInit
  SetRegView 64
  WriteRegExpandStr HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation "C:\MyApp"
  WriteRegExpandStr HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation "C:\MyApp"
  SetRegView 32
  WriteRegExpandStr HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation "C:\MyApp"
  WriteRegExpandStr HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation "C:\MyApp"
!macroend
```

:::

:::tip[Is it possible to make a single installer that will allow configuring user/machine installation?]

Yes, you need to switch to assisted installer (not default one-click).

package.json

```json
"build": {
  "nsis": {
    "oneClick": false
  }
}
```

electron-builder.yml

```yaml
nsis:
  oneClick: false
```

:::

## Configuration

{!./app-builder-lib.Interface.NsisOptions.md!}
