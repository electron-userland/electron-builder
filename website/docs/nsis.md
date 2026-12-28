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

## Silent Install and Managed Deployment {#silent-install}

The `nsis` and `nsis-web` installers and their uninstaller can run unattended, so they can be deployed with Microsoft Intune, Configuration Manager (SCCM) or a Group Policy script. This section describes what the default NSIS script does. A custom [`include` or `script`](#custom-nsis-script) can change any of it.

Which switches apply depends on how the installer was built:

| Installer kind | Configuration | Installs |
| --- | --- | --- |
| One-click, per-user | the default (`oneClick: true`) | for the account that runs the installer |
| Per-machine | `perMachine: true`, one-click or assisted | for all users |
| Assisted | `oneClick: false`, `perMachine` not set | per-user or per-machine: chosen on the install mode page, or with a switch in a silent run |

### Command-line switches

Installer:

| Switch | What it does | Honoured by |
| --- | --- | --- |
| `/S` | Runs without any UI. Stock NSIS switch, case-sensitive. | all kinds |
| `/D=<dir>` | Installs into `<dir>` instead of the default directory or the directory of an installed version. Must be the last switch: the rest of the command line is the path, so do not quote it, even with spaces (`/S /D=C:\Program Files\My App`). | all kinds |
| `/allusers` | Installs per-machine. | assisted only; a one-click or `perMachine` installer ignores it |
| `/currentuser` | Installs per-user. | assisted only; a one-click or `perMachine` installer ignores it |
| `--force-run` | Starts the app after a silent install. | all kinds |
| `--no-desktop-shortcut` | Does not create the desktop shortcut. | all kinds |
| `--delete-app-data` | When the installer replaces an installed version, the app data of the account that runs it is deleted too (see the uninstaller switch below). | all kinds |
| `--updated` | Marks the run as an update started by electron-updater: the license and directory pages are skipped, a running app is closed without a prompt, and an app started by the installer gets `--updated` as its argument. A deployment does not need it. | all kinds |
| `--package-file=<path>` | Installs the app package at `<path>` instead of downloading it. Only the `=` form is supported. See [Web Installer](#web-installer). | `nsis-web` |

Uninstaller (`Uninstall <product file name>.exe` in the installation directory):

| Switch | What it does | Honoured by |
| --- | --- | --- |
| `/S` | Runs without any UI. Without it, the one-click uninstaller asks for confirmation and then runs silently; the assisted one shows its pages. | all kinds |
| `/allusers`, `/currentuser` | Selects the per-machine or the per-user installation. The registered `UninstallString` already carries the right one. | assisted only |
| `--delete-app-data` | Deletes the app data directories under `%APPDATA%` of the account that runs the uninstaller. The build option `deleteAppDataOnUninstall` does the same on every uninstall that is not part of an update. | all kinds |
| `--keep-shortcuts` | Leaves the desktop and Start Menu shortcuts in place. The installer can pass it when it replaces an installed version. | all kinds |
| `--updated` | Marks the uninstall as part of an update: the files are moved aside first and restored if one of them is in use, and `deleteAppDataOnUninstall` is not applied. The installer passes it when it replaces an installed version, unless the installer got `--delete-app-data`, which it passes instead: the old version is then removed without moving its files aside first. | all kinds |

Two more switches come from NSIS itself, not from electron-builder's script, see [Installer Usage](https://nsis.sourceforge.io/Docs/Chapter3.html#installerusage) in the NSIS documentation:

- `/NCRC` skips the installer's CRC self-check. The script does not force the check, so the stock behaviour applies. There is no reason to pass it in a deployment.
- `_?=<dir>` makes the uninstaller run in place instead of copying itself to the temporary directory and returning at once, so that the caller can wait for it. It must be the last switch and must not be quoted. See [Silent uninstall](#silent-uninstall).

:::note[Quoting `/D=`]
A caller that quotes the whole argument (`"/D=C:\Program Files\My App"`, as Node's `child_process.spawn` does for a value with a space) is handled as well. Do not quote only the path (`/D="C:\Program Files\My App"`).
:::

### What a silent install does

- **Per-user or per-machine.** A one-click installer without `perMachine` always installs per-user, and a `perMachine` installer always per-machine. A silent assisted installer shows no install mode page: it installs per-machine with `/allusers` or when it finds only a per-machine installation, and per-user with `/currentuser` or when it finds only a per-user installation. With neither a switch nor an installation, or with both a per-user and a per-machine installation, it uses the default mode: per-user, or per-machine when built with `selectPerMachineByDefault: true`. Pass the switch explicitly in a deployment command.
- **Per-user result.** The app is installed for the account that runs the installer: into that account's user program files directory (`%LOCALAPPDATA%\Programs\<name>` by default), with the registry entries in that account's `HKCU` and the shortcuts in its Start Menu and desktop. Run by a deployment agent as SYSTEM, that account is SYSTEM, not the logged-on user, so run a per-user installer in the user's context.
- **Per-machine result.** The app is installed into Program Files (`<name>`, below the `menuCategory` directory if one is set), with the registry entries in `HKLM` and the shortcuts in the all-users Start Menu and the public desktop.
- **Elevation.** A `perMachine` installer has `RequestExecutionLevel admin` in its manifest, so Windows asks a standard user for elevation before the installer starts, also with `/S`. A silent assisted installer that installs per-machine and does not have administrator rights restarts itself elevated, which shows a UAC prompt; the first process then quits with the exit code of the elevated one, which the UAC plugin passes on; when the UAC prompt is declined, nothing is installed and the exit code is not `0`. Neither happens when the installer is started with administrator rights already, as a deployment agent running as SYSTEM does. A per-user install never elevates.
- **Installed version.** The installer first runs the uninstaller of the installed version, silently, so running the installer of a new version upgrades the app in place and keeps its directory. A per-machine install also removes a per-user installation of the account that runs the installer.
- **Running app.** The installer looks for processes running from the installation directory (and from the directory of an installed version). In a silent run it ends them without asking: first with `Stop-Process`, then, if they are still running, with `Stop-Process -Force`. Neither asks the app to close, so unsaved work is lost. The match is by path, not by user, so it covers every process whose path the installer can read. Where the installer cannot run Windows PowerShell with `Get-CimInstance` (it is missing, the execution policy of its process scope is `Restricted`, or the installer was started from PowerShell 7 and inherited its `PSModulePath`), it matches by executable name instead and uses `taskkill`, first without `/F`, which asks the app to close, then with `/F`: a `perMachine` installer for all users, any other for the current user only. If the app is still running after the retries, a silent install quits with exit code `2`.
- **Launch.** A silent install does not start the app, whatever `runAfterFinish` says. Pass `--force-run` to start it. The app is started through `StdUtils.ExecShellAsUser`, which asks the desktop shell (Explorer) to start it, so the app runs as the user signed in to that shell, not elevated. When no desktop shell can be reached (for example, an install as SYSTEM before anyone signs in), the plugin starts the app itself, as the account that runs the installer, such as SYSTEM. Do not pass `--force-run` in a deployment that runs as SYSTEM.
- **One at a time.** A second installer of the same app started in the same Windows session quits with exit code `2` while the first one is still running. Installers in different sessions, such as one running as SYSTEM and one in the user's session, are not kept apart.

:::note[`selectPerMachineByDefault` and silent installs]
With `selectPerMachineByDefault: true`, a silent assisted installer that gets no switch and finds no installation installs per-machine. Run without administrator rights, it asks for elevation with a UAC prompt; when the prompt is declined, nothing is installed and the exit code is `1223`. With `allowElevation: false` it does not ask: it installs nothing and quits with exit code `740`. Pass `/currentuser` to install per-user, without elevation.
:::

### Exit codes

The script sets these exit codes itself:

| Exit code | When |
| --- | --- |
| `0` | The one-click installer and the one-click uninstaller finished. |
| `2` | The app is running and cannot be closed, or the user pressed Cancel when asked to close it. |
| `2` | The uninstaller of the installed version failed (after five attempts). |
| `2` | `nsis-web`: the app package is missing, does not match or cannot be downloaded, see [Web Installer](#web-installer). |
| `2` | An app package in zip format cannot be decompressed. |
| `740` | An assisted installer with `allowElevation: false` would install per-machine for the first time, silently and without administrator rights. |
| `1223` | A silent installation or update of an assisted installer that has to elevate: the UAC prompt was declined. |

Everything else follows the [stock NSIS error levels](https://nsis.sourceforge.io/Docs/AppendixD.html#errorlevels): `0` for a normal end (also of the assisted installer and uninstaller), `1` when the user cancels the wizard, `2` when the script aborts. Treat any non-zero exit code as a failure.

Exit code `0` means that the script ran to its end, not that every file and registry value was written: in a silent run, a file that cannot be written can be skipped, and a failed registry write or shortcut does not stop the script. Confirm the result with a [detection](#detection) rule, as Intune and Configuration Manager do.

Start the installer so that the shell waits for it, then read the exit code:

```bat
start /wait "" "My App Setup 1.2.3.exe" /S /allusers
echo %ERRORLEVEL%
```

```powershell
$p = Start-Process -FilePath ".\My App Setup 1.2.3.exe" -ArgumentList "/S /allusers" -Wait -PassThru
$p.ExitCode
```

Pass the arguments to `Start-Process` as one string when `/D=` has a path with spaces: `-ArgumentList "/S /allusers /D=C:\Program Files\My App"`.

### Detection

The installer writes two registry keys, in `HKLM` for a per-machine installation and in `HKCU` of the installing account for a per-user one:

| Key | Values |
| --- | --- |
| `Software\Microsoft\Windows\CurrentVersion\Uninstall\<GUID>` | `DisplayName`, `DisplayVersion`, `UninstallString`, `QuietUninstallString`, `DisplayIcon`, `EstimatedSize`, `NoModify`, `NoRepair`, `Comments` (the app description), `Publisher` when a company name is known, and `HelpLink`, `URLInfoAbout`, `URLUpdateInfo`, `Readme` when `homepage` or the matching `uninstallUrl*` option is set |
| `Software\<GUID>` | `InstallLocation`, `ShortcutName`, `KeepShortcuts`, `MenuDirectory` when `menuCategory` is set, and `UnelevatedUpdate` with `allowUnelevatedPerMachineUpdate` |

- `<GUID>` is the [application GUID](#guid-vs-application-name): a UUID v5 of the `appId`, written in lowercase without braces, or the value of [nsis.guid](#guid) if set. It stays the same across versions as long as the `appId` (or `guid`) does not change. To find it, install the app once on a test machine and look for the Uninstall key whose `UninstallString` points at the app.
- `DisplayVersion` is the app version, with its prerelease tag if it has one (`1.2.3-beta.1`). Use it to detect a minimum version.
- `DisplayName` is `uninstallDisplayName`, by default `${productName} ${version}`. It changes with every version, so do not match it exactly.
- `UninstallString` is `"<installation directory>\Uninstall <product file name>.exe" /allusers` (or `/currentuser`). `QuietUninstallString` is the same with ` /S` appended.
- `InstallLocation` is **not** in the Uninstall key. Read it from `Software\<GUID>`.
- An installer that contains a 64-bit app (x64 or arm64) uses the 64-bit registry view on 64-bit Windows. An ia32-only installer uses the 32-bit view, which is `HKLM\SOFTWARE\WOW6432Node\...` there.
- A per-user installation is registered in the `HKCU` of one account. A rule evaluated under another account, such as SYSTEM, does not see it.

Example rule for a per-machine installation of version 1.2.3: the value `DisplayVersion` of `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\<GUID>`, compared as a version, is greater than or equal to `1.2.3`. Do not test for equality: an app that updated itself to 1.3.0 would no longer be detected, and the deployment tool would install 1.2.3 over it.

As a script, which also handles a version with a prerelease tag (`1.2.3-beta.1` counts as `1.2.3`) and does not detect the app when the value is missing:

```powershell
$key = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\<GUID>"
$version = (Get-ItemProperty -Path $key -ErrorAction SilentlyContinue).DisplayVersion
# drop a prerelease tag or build metadata, which [version] cannot parse; $null when there is no value
$installed = ("$version" -split "[-+]")[0] -as [version]
if ($installed -and $installed -ge [version]"1.2.3") {
  Write-Output "Detected $version"
  exit 0
}
exit 1
```

Run the script in 64-bit PowerShell for a 64-bit app and in 32-bit PowerShell for an ia32-only one, so that it reads the registry view the installer wrote to. The registry rule and the detection script of an Intune [Win32 app](https://learn.microsoft.com/en-us/intune/app-management/deployment/add-win32#step-4-detection-rules) each have a setting for this, and use 64-bit by default.

### Silent uninstall {#silent-uninstall}

Run the registered `QuietUninstallString`:

```bat
"C:\Program Files\My App\Uninstall My App.exe" /allusers /S
```

Run without administrator rights, the uninstaller of a per-machine installation restarts itself elevated, which shows a UAC prompt. A silent uninstall closes a running app in the same way as the installer does.

As every NSIS uninstaller does, this process copies itself to the temporary directory, starts the copy and returns at once, so the command ends before the app is removed and its exit code says nothing about the result. To wait for the uninstall, do what the installer does when it replaces an installed version: copy the uninstaller out of the installation directory and run the copy with `_?=<installation directory>` as the last switch. Do not quote the directory, also when it has spaces.

For a per-machine installation:

```powershell
$ErrorActionPreference = "Stop"
$guid = "<GUID>"

# x64 and arm64 apps are registered in the 64-bit registry view, ia32 apps in the 32-bit one
$dir = $null
foreach ($view in "Registry64", "Registry32") {
  $key = [Microsoft.Win32.RegistryKey]::OpenBaseKey("LocalMachine", $view).OpenSubKey("SOFTWARE\$guid")
  if ($key) { $dir = $key.GetValue("InstallLocation") }
  if ($dir) { break }
}
if (-not $dir) {
  Write-Output "My App is not installed for all users"
  exit 1
}

$uninstaller = Join-Path $env:TEMP "uninstall-$([guid]::NewGuid()).exe"
Copy-Item -LiteralPath (Join-Path $dir "Uninstall My App.exe") -Destination $uninstaller
$p = Start-Process -FilePath $uninstaller -ArgumentList "/S /allusers _?=$dir" -Wait -PassThru
Remove-Item -LiteralPath $uninstaller -ErrorAction SilentlyContinue
exit $p.ExitCode
```

The script opens both registry views itself because 32-bit PowerShell does not see the 64-bit one under `HKLM:\SOFTWARE`, and Intune [starts 32-bit PowerShell](https://learn.microsoft.com/en-us/intune/app-management/deployment/add-win32#step-2-program) when an install or uninstall command calls `powershell.exe`.

### Logging

The installer has no switch that turns on a log. Logging is a build option: with [installerDebugLogging](#installerdebuglogging) set to `true`, the installer and the uninstaller write `install.log` into the installation directory. The installer logs from the point where it installs the files, after the installed version is uninstalled. The uninstaller logs from its start. The option needs a log-enabled NSIS, which the default `toolsets.nsis` version provides.

### Updates in managed environments

- An update of a per-machine installation needs elevation every time. For a `perMachine: true` build, electron-updater starts the update installer through `elevate.exe`, which shows a UAC prompt, and does not install such an update automatically at launch. An assisted build installed with `/allusers` elevates in the installer itself. A standard user who cannot answer the UAC prompt cannot install the update. See [Install on Next Launch → Per-target behavior](./features/auto-update.md#per-target-behavior) and `autoUpdater.autoInstallEvent` in [Install on Next Launch](./features/auto-update.md#install-on-next-launch-windowslinux) for when a downloaded update is installed.
- [nsis.allowUnelevatedPerMachineUpdate](#allowunelevatedpermachineupdate) lets an assisted build update a per-machine installation without a UAC prompt on machines where an administrator granted users the rights that the update uses. Read the option's description before using it.
- To ship a build that does not update itself and is updated by the deployment tool only, do not call electron-updater in the app, or build without an update feed. electron-updater reads the feed from `resources/app-update.yml`, which electron-builder writes from the [publish](./publish.md) configuration. That configuration can also be detected from the `repository` field of `package.json`, CI environment variables or `.git/config`, so set `publish: null` to be sure that none is used. Deploy a new version by running its installer with `/S`, as described above.
- If the deployment channel accepts only MSI packages, build the [msi](./msi.md) target, or [msiWrapped](./msi-wrapped.md), which wraps the NSIS installer in an MSI. Build the `msi` in its own electron-builder run: an `msi` built in the same run as `nsis` is packaged from the same app directory and contains the NSIS target's `app-update.yml`. For `msi-wrapped`, pass the installer switches above in `msiWrapped.wrappedInstallerArgs` (at least `/S`; it has no default), and wrap a `perMachine: true` build, because the MSI runs the installer as SYSTEM unless `impersonate: true` is set.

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
