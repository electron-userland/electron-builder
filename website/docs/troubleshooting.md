# Troubleshooting

This page covers common errors by category. Enable verbose logging to get more detail:

```bash
DEBUG=electron-builder electron-builder build
```

## Code Signing

### macOS

**"No identity found for code signing"**
: No Developer ID certificate is installed, or `mac.sign.allowedCredentials` lists no source that holds one. Run `security find-identity -v -p codesigning` to list available identities. On a local machine, list `keychainSearchList` in `mac.sign.allowedCredentials` to search your keychain search list, and name the identity in `mac.sign.identity` or `CSC_NAME` to pin it (see [Code Signing for macOS](./features/code-signing/code-signing-mac.md#identity-sources)). On CI, list `CSC_LINK` and verify `CSC_LINK` is set and contains a valid base64-encoded `.p12`.

**"CSSMERR_TP_CERT_REVOKED"**
: Your certificate was revoked by Apple. Renew it in the Apple Developer portal.

**"The certificate has expired"**
: Renew the certificate in Apple Developer portal, re-export it, and update your CI secrets.

**Build produces unsigned output without an error**
: No signing certificate was found: electron-builder only logs it (`skipped macOS application code signing`, or `signing skipped` on Windows) and goes on. Set `forceCodeSigning: true` to turn this — and skipped notarization or update-manifest signing — into a build failure so you catch it early, and run [`electron-builder verify`](./cli.md#verify) to check a build's output.

**"Keychain not unlocked" / codesign hangs**
: Verify `CSC_LINK` and `CSC_KEY_PASSWORD` are set correctly — electron-builder creates a temporary keychain and runs all required setup commands, including `set-key-partition-list`, automatically. If using a manually managed keychain (via `CSC_KEYCHAIN`), ensure you run `security set-key-partition-list -S apple-tool:,apple: -s -k <password> <keychain>` after importing.

**"App cannot be opened because the developer cannot be verified"** (Gatekeeper)
: The app is unsigned, signed with the wrong certificate type (e.g., Mac App Store cert used for direct distribution), or not notarized. Check the certificate type and notarization status with `spctl --assess --verbose dist/mac/MyApp.app`.

### macOS Notarization

**"Package Invalid: the binary is not signed with a valid Developer ID certificate"**
: You used an Apple Distribution / Mac App Store certificate. Notarization for direct distribution requires a Developer ID Application certificate.

**"The executable does not have the Hardened Runtime enabled"**
: Hardened Runtime is on by default for direct distribution: remove `hardenedRuntime: false` from your `mac.sign` config. If you sign in a hook of your own, sign with the Hardened Runtime there. See [Hardened Runtime Requirements](./features/code-signing/notarization.md#hardened-runtime-requirements).

**"Notarization failed: invalid credentials"**
: The `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` combination is wrong, or the app-specific password was revoked. Regenerate it at [appleid.apple.com](https://appleid.apple.com).

**Notarization takes very long, or the CI job times out**
: Don't restart the build at once: it uploads the app again. See [Notarization hangs indefinitely](./features/code-signing/notarization.md#troubleshooting) for how to check the submission.

### Windows

**SmartScreen warning at install time**
: Normal for a new release, with an OV or an EV certificate: trust builds over time from downloads. See [SmartScreen warning appears even after signing](./features/code-signing/code-signing.md#troubleshooting).

**"Publisher does not match" (AppX)**
: The `appx.publisher` value in your config must exactly match the Subject field in your certificate. Copy it from the certificate's Properties → Details → Subject.

**"SignTool error: No certificates were found that met all the given criteria"**
: The certificate isn't in the certificate store, or `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD` are wrong. Verify the base64 decodes to a valid `.pfx` and that the password is correct.

---

## ASAR and File Packaging

**Native module fails to load: "Module did not self-register", "was compiled against a different Node.js version" or "invalid ELF header"**
: Usually the `.node` file was built for another Electron version, platform or architecture. A build rebuilds native modules for its Electron version unless `nativeModules.npmRebuild` is `false`; for development, run `npx electron-builder install-app-deps` after each install. A module without prebuilt binaries can only be compiled on the target platform, see [Multi Platform Build](./features/multi-platform-build.md).

**Native module or bundled program works in development but fails after packaging**
: Something outside Electron's `fs` needs the file on disk, such as a program started with `spawn` or a library that a native module opens. [Smart unpack](./contents.md#smart-unpack) already unpacks each package in `node_modules` that contains a native module, library or executable. Unpack what it does not detect, such as files outside `node_modules`:
```yaml
asar:
  unpack:
    - "native/**"
```
The files are then in `app.asar.unpacked`, next to `app.asar`.

**"ENOENT: no such file or directory" at runtime**
: List the packaged files with `npx @electron/asar list <resources directory>/app.asar`.

- **The file is not listed:** a `fileOptions.files` pattern or a [default exclusion](./contents.md#default-file-inclusion) leaves it out. Build with `DEBUG=electron-builder` and read the resolved patterns in `builder-debug.yml` in the output directory.
- **The file is listed:** the app looks in the wrong place. A relative path resolves against the working directory; use `path.join(__dirname, "…")`, which also works inside `app.asar`. Files from `extraResources` are in `process.resourcesPath`.

**App directory is too large**
: Profile the ASAR after building:
```bash
npx @electron/asar list dist/mac/MyApp.app/Contents/Resources/app.asar | sort
```
Common culprits: TypeScript source files (`.ts`), source maps (`.map`), test fixtures, large binary assets. Add exclusion patterns to `fileOptions.files`:
```yaml
fileOptions:
  files:
    - "**/*"
    - "!src/**"
    - "!**/*.ts"
    - "!**/*.map"
    - "!**/__tests__/**"
```

**"Cannot find module" at runtime after packaging**
: A production dependency isn't being included. Check that it's in `dependencies` (not `devDependencies`) in `package.json`. electron-builder only includes production dependencies. In a monorepo, it must be in the [`package.json` of the app](./package-managers.md#dependencies-of-the-app). For a package with per-platform binaries such as `sharp`, [install the one of the target](./package-managers.md#per-platform-binaries).

**FileSet `from` path not found**
: In `files`, the `from` path is relative to the **app directory**. In `extraResources` / `extraFiles`, `from` is relative to the **project root**. These are different when `directories.app` is set.

---

## Auto-Update

For an error with a code, such as `ERR_UPDATER_CHANNEL_FILE_NOT_FOUND`, see [Auto-Update Error Codes](./features/auto-update-errors.md).

**Updates not detected: app reports "up to date" when a new version exists**
: Check that the `publish` configuration matches your distribution channel. For GitHub, ensure the release isn't a draft (draft releases are invisible to electron-updater). Verify `app.getVersion()` matches the version in `package.json` at build time.

**"Cannot find latest.yml" / update server 404**
: Each build that has a [`publish`](./publish.md) configuration and an [auto-updatable target](./features/auto-update.md#auto-updatable-targets) writes `latest.yml` (Windows), `latest-mac.yml` (macOS) or `latest-linux.yml` to the output directory, with or without `--publish`. If the file is missing there, check that configuration, that `publishAutoUpdate` is not `false`, and on macOS that the `zip` target is built. If it is there, upload it with the release: pass `--publish always`, or copy it yourself for the `generic` provider.

**"sha512 checksum mismatch"**
: The downloaded update file is corrupt or the wrong file is being served. Verify that the artifact and the `.yml` metadata file were generated together in the same build and not mixed from different builds. The manifest `sha512` should be base64-encoded — a 128-hex-character "expected" value in the error message is the tell that a hand-rolled manifest uses hex, which is accepted but deprecated, and is planned to be removed in electron-updater 8; convert it with `sha512sum file.ext | cut -d' ' -f1 | xxd -r -p | base64 -w0`.

**401/403 or a failed download after the update host or CDN changed its redirects**
: A redirect to a new origin gets only the headers [`autoUpdater.crossOriginHeaders`](./features/auto-update.md#crossoriginheaders) keeps for it. Log the hops the callback receives, allow specific headers only for trusted origins (`hop.to.origin`), and test against a staging feed before rollout. See [When the update host changes its redirects](./features/auto-update.md#cross-origin-host-changes).

**`ERR_UPDATER_DOWNLOAD_SIZE_EXCEEDED`: "The download is larger than the … bytes declared for it"**
: The server sent more bytes than the `size` that `latest*.yml` declares for the file, so electron-updater stopped the download. As with a checksum mismatch, the artifact and the `.yml` were not generated together, or the file was changed after the `.yml` was written. Publish the `.yml` generated with the file. See [Full downloads stop at the declared size](./migration/v27-runtime-changes.md#full-downloads-stop-at-the-declared-size).

**macOS: "Could not get code signature for running application"**
: The installed app is not signed, or its signature is broken. Sign the version you install for the test as well, and check it with `codesign --verify --deep --strict --verbose=2 /Applications/MyApp.app`. An update installs only into a [signed](./features/code-signing/code-signing-mac.md) app.

**macOS: "Code signature at URL … did not pass validation"**
: Squirrel.Mac, which installs the update, rejected the app in the update `zip`:

- **"code object is not signed at all":** the new version was built without a certificate.
- **"code failed to satisfy specified code requirement(s)":** the new version is not signed as the same app. Compare `codesign -d -r- <path to the app>` of the installed and the new version: the bundle identifier (`appId`) and the [Team ID](./features/key-rotation.md#macos-certificate-and-team-id) must be the same.
- **"a sealed resource is missing or invalid":** the app was changed after it was signed.

**macOS: the app relaunches with the old version, or an `error` follows `update-downloaded`**
: `update-downloaded` means that electron-updater has the file. Squirrel.Mac validates and installs it afterwards, and reports a failure with the `error` event, so keep listening to it. The log of the install itself is `~/Library/Caches/<appId>.ShipIt/ShipIt_stderr.log`. Also check that the user [can replace the app](./features/auto-update.md#macos-install-access).

**Delta updates (AppImage / NSIS-Web) fail**
: For AppImage delta updates, electron-builder embeds a blockmap directly in the AppImage binary — no separate file needs to be published. If delta updates aren't working, verify the AppImage was built with electron-builder and that a publish provider is configured. For NSIS differential packages, `nsis.differentialPackage` must not be `false` (any other value — `true`, `"compressed"`, `"store-asar"`, or unset — builds a differential-aware package; `"store-asar"` additionally stores `resources/app.asar` uncompressed so app-code deltas stay proportional to what changed).

---

## Build Environment

**"Cannot compute electron version from installed node modules"**
: electron-builder reads the Electron version from the installed `electron` package. Add `electron` to `devDependencies` and install, or set `electronVersion` in the configuration.

**"Resource does not exist" when downloading Electron**
: The Electron version specified in your devDependencies doesn't exist for the target architecture. Check [Electron releases](https://github.com/electron/electron/releases) to confirm the version and architecture combination exists.

**Build hangs with no output**
: Often caused by a native module rebuild that's hanging. Run with `DEBUG=electron-builder` and check the last log line. Also check if a spawned process is waiting for input (some postinstall scripts do this).

**Out-of-memory error during packaging**
: Large apps can exhaust memory during ASAR creation. Set `NODE_OPTIONS=--max-old-space-size=4096` before running electron-builder.

**Build fails in an offline / air-gapped environment**
: electron-builder downloads build toolsets (e.g. WinCodeSign, AppImage tools) the first time they are needed, then caches the archive at `<ELECTRON_BUILDER_CACHE>/<releaseName>/<filename>`. On every subsequent build it reads from that cache and makes no network request.

For a first-time setup in a fully air-gapped environment, run the build once on a machine with internet access so the cache is populated, then copy the entire `ELECTRON_BUILDER_CACHE` directory to the air-gapped machine. Point both machines at the same directory with `ELECTRON_BUILDER_CACHE=/path/to/shared/cache`.

**"Downloading" progress appears for an artifact that should be cached**
: The toolset archive cache lives inside `ELECTRON_BUILDER_CACHE` (default: `~/Library/Caches/electron-builder` on macOS, `%LOCALAPPDATA%/electron-builder/Cache` on Windows, `~/.cache/electron-builder` on Linux). If this directory is cleared or not persisted between builds (common on ephemeral CI runners), the archive is re-downloaded. Persist the cache directory across CI runs to avoid repeated downloads.

---

## Linux-Specific

**"fpm not found"**
: The DEB, RPM, Pacman, APK, FreeBSD, and P5P targets use FPM internally. electron-builder bundles FPM — if it fails to find it, try reinstalling electron-builder or clearing `~/.cache/electron-builder`.

**AppImage won't run: "FUSE not found" / "fusermount not found"**
: As of v27 the default AppImage runtime is static and needs no host FUSE, so this affects only builds pinned to the legacy runtime (`toolsets.appimage: "0.0.0"`). Rebuild on the default runtime (remove the `0.0.0` pin), or install FUSE2 on the host:
```bash
# Ubuntu/Debian
sudo apt install fuse libfuse2

# Fedora
sudo dnf install fuse fuse-libs
```
Or run with `--appimage-extract-and-run`:
```bash
./MyApp.AppImage --appimage-extract-and-run
```

**AppImage won't run: "squashfs: FATAL ERROR aborting"**
: This is a symptom of the legacy FUSE2 runtime. Remove any `toolsets.appimage: "0.0.0"` pin so the build uses the default static runtime.

**Flatpak build fails: "flatpak-builder 1.0.12 is not supported"**
: As of v27 the flatpak target requires `flatpak` 1.12.4 or newer and `flatpak-builder` 1.2.2 or newer; with an older tool the build fails with `<tool> <version> is not supported - version <minimum> or newer is required to build the flatpak target`. The stock packages of Ubuntu 22.04, Debian 12, RHEL 8 and 9 and newer releases are new enough; older releases, such as Ubuntu 20.04 (now only covered by Ubuntu Pro) and Debian 11, ship older tools. Without the tools the build fails with `cannot run flatpak - flatpak and flatpak-builder must be installed to build the flatpak target`, which is what happens in an `electronuserland/builder` Docker Hub image with the date tag `-05.26` or an older one: the `ghcr.io/electron-userland/builder` images [include the tools](features/multi-platform-build.md#flatpak-in-the-docker-images).

**Flatpak build fails: "No remote refs found"**
: A build needs the runtime, the SDK and the base app (`org.freedesktop.Platform`, `org.freedesktop.Sdk` and `org.electronjs.Electron2.BaseApp` in version `26.08` by default; [`20.08` before v27](migration/v27-build-changes.md#flatpak-tooling-requirements)). electron-builder installs whichever of them is missing itself, with `flatpak install --user`, which only searches the remotes of the user installation. Add Flathub there, and check that the configured `runtimeVersion` and `baseVersion` exist:
```bash
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
```
The `ghcr.io/electron-userland/builder` Docker images that include `flatpak` have the remote for `root` with `HOME=/root` only; a container that runs as another user or with another `HOME` has to add it — see [Flatpak in the Docker Images](features/multi-platform-build.md#flatpak-in-the-docker-images).

**Flatpak build fails in a container: "Failure spawning rofiles-fuse" or "is not a valid icon: bwrap: ..."**
: FUSE or user namespaces are not available, which is typical in unprivileged containers. electron-builder logs a hint naming the option to set for each of the two errors:
```yaml
flatpak:
  additionalArgs:
    flatpakBuilder:
      - "--disable-rofiles-fuse"   # for "Failure spawning rofiles-fuse"
    buildExport:
      - "--disable-sandbox"        # for "is not a valid icon: bwrap: ..."
```
See [Building in unprivileged containers](flatpak.md#building-in-unprivileged-containers) for what the two arguments do and what such a container cannot build, [Building Flatpak Bundles in CI and Containers](tutorials/flatpak-in-ci-and-containers.md) for an image to build in, and [Flatpak → Troubleshooting](flatpak.md#troubleshooting) for other Flatpak errors.

**Snap confinement issues: permission denied at runtime**
: The snap is trying to access something not declared in its interface plugs. Run `snap run --shell myapp` to get a shell inside the snap, then test access. Add the appropriate plug to `snapcraft.<base>.plugs` in your config (for example `snapcraft.core24.plugs`), see [Snap → Plugs](snap.md#plugs).

---

## macOS-Specific

**DMG window layout doesn't look right**
: DMG window positions are set by the macOS system and can behave unexpectedly if `dmg.window.width` and `dmg.window.height` don't match the `contents` positions. Ensure icon positions fit within the window bounds with some padding. Test by opening the built DMG manually.

**"App is damaged and can't be opened"**
: Usually means the app was downloaded without Gatekeeper quarantine being cleared, and notarization failed or wasn't performed. Run `xattr -dr com.apple.quarantine /path/to/app` temporarily during testing. Ensure notarization succeeds before distributing.

**PKG installer fails: "The package … is not compatible with this version of macOS"**
: The `.pkg` takes its minimum macOS version from `mac.minimumSystemVersion`. Check it matches your actual minimum supported macOS version.

**App exits at launch with "Failed to get integrity for validatable asar archive"**
: With the `enableEmbeddedAsarIntegrityValidation` fuse, Electron looks up the archive in the `ElectronAsarIntegrity` entries of `Info.plist`, and with Electron 41+ first checks those entries against the digest electron-builder embedded into the Electron Framework after the `afterPack` hook. This message means it found no valid entry: `Info.plist` was changed after the digest was embedded, or it has no entry for the archive (as with `asar.disableIntegrity: true`). Change `Info.plist` in `afterPack` at the latest, or set `mac.asarIntegrityDigest: false` if it has to change later. A modified `app.asar` whose hash was not updated fails with "Integrity check failed for asar archive" instead: electron-builder computes the hashes before `afterPack`, so changing `app.asar` in `afterPack` or later also means updating its hash in `Info.plist`.

**"The application cannot be opened" on Apple Silicon**
: The app may be x64-only but running on an ARM Mac without Rosetta. Either build a universal binary or ensure Rosetta 2 is installed (`softwareupdate --install-rosetta`).

---

## Windows-Specific

**NSIS installer: "The installer you are trying to use is corrupt or incomplete"**
: The file was damaged or cut off after the build. Compare its SHA-512 with the one of the file you built, then upload or download it again.

**NSIS installer: "MyApp cannot be closed. Please close it manually and click Retry to continue."**
: A process still runs from the installation directory after the installer tried to end it, or a file there is locked. The process can have another name than the app, such as a helper program or a service, or run elevated. To list such processes, run PowerShell as administrator, which also shows the paths of elevated processes, with your installation directory:
```powershell
Get-CimInstance Win32_Process | Where-Object { $_.Path -like "$env:LOCALAPPDATA\Programs\MyApp\*" } | Select-Object ProcessId, Name, Path
```
Make the app end its helper processes before it quits for the update. See [Application-running checks](nsis.md#application-running-checks).

**NSIS installer: "Failed to uninstall old application files. Please try running the installer again.: 2"**
: The number is the exit code of the uninstaller of the **installed** version, which the installer runs first. `2` means that it could not close the app or remove a file in use, see the entry above. A fix in the uninstaller, from you or from a newer electron-builder, takes effect only when a version that contains it is updated. An affected user can restart Windows, so that nothing holds the files, and run the installer of the new version again.

**Antivirus reports the installer as malware (false positive)**
: First make sure that the reported file is the one you built: compare its SHA-512. Then [submit it to Microsoft](https://learn.microsoft.com/en-us/defender-xdr/submission-guide#how-do-i-dispute-the-detection-of-my-program) as a software developer, or to the vendor that reports it, and [sign](features/code-signing/code-signing-win.md) every release. Don't ask users to turn off their antivirus.

**"The publisher could not be verified" (Windows SmartScreen)**
: The app isn't code-signed, or signed with an untrusted certificate. See [Windows Code Signing](features/code-signing/code-signing-win.md).

**MSI: upgrades don't remove the old version**
: The `upgradeCode` was changed between versions. The `upgradeCode` (a GUID) must remain **identical** across all versions of your application. See [MSI Configuration](msi.md).

**AppX installation fails: "The package could not be installed"**
: Common causes: certificate not trusted on the target machine; `publisher` in config doesn't match certificate Subject; Windows version below the `minVersion` requirement. Check Event Viewer → Applications and Services Logs → Microsoft → Windows → AppxPackagingOM for detailed error codes.

---

## Docker / Cross-Platform Builds

**Linux build on macOS/Windows hangs or fails**
: Use the official Docker image:
```bash
docker run --rm -ti \
  -v ${PWD}:/project \
  -v ~/.cache/electron:/root/.cache/electron \
  -v ~/.cache/electron-builder:/root/.cache/electron-builder \
  ghcr.io/electron-userland/builder:wine \
  /bin/bash -c "npm ci && npx electron-builder --linux"
```
For the `flatpak` target the image has to be a `ghcr.io/electron-userland/builder` one (or a Docker Hub one with a date tag newer than `-05.26`), and the configuration needs `flatpak.additionalArgs` with the two arguments for unprivileged containers — see [Flatpak in the Docker Images](features/multi-platform-build.md#flatpak-in-the-docker-images) and the Flatpak entries under [Linux-Specific](#linux-specific).

**"wine: command not found" when building Windows on Linux**
: Use the `ghcr.io/electron-userland/builder:wine` Docker image which includes Wine. Or install Wine on the host system.

---

## Getting More Help

- Run `DEBUG=electron-builder electron-builder build 2>&1 | tee build.log` to capture full debug output
- Search [GitHub Issues](https://github.com/electron-userland/electron-builder/issues)
- When filing a bug report, use [electron/minimal-repro](https://github.com/electron/minimal-repro) to create a minimal reproduction case — issues with a repro get resolved significantly faster
