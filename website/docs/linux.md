---
title: "Linux"
---

{!./partials/_upgrading-from-v26.md!}

The top-level [linux](configuration.md) key contains a set of options instructing electron-builder on how it should build Linux targets. These options are applicable to any Linux target.

## Linux Target Overview

electron-builder supports a wide range of Linux package formats. Choose based on your target audience and distribution method:

| Target | Format | Best For | Distro Support |
|---|---|---|---|
| `AppImage` | Single file | Broad compatibility, no install | Universal |
| `deb` | Debian package | Ubuntu, Debian, Mint | Debian-based |
| `rpm` | RPM package | Fedora, RHEL, openSUSE | Red Hat-based |
| `snap` | Snap package | Ubuntu-primary | Any (snapd required) |
| `flatpak` | Flatpak | Cross-distro sandboxed | Any (flatpak required) |
| `pacman` | Arch package | Arch Linux, Manjaro | Arch-based |
| `apk` | Alpine package | Alpine Linux, [with a musl build of Electron](#alpine-apk-package-apk) | Alpine |
| `freebsd` | FreeBSD pkg | [Packaging only](#freebsd-package-freebsd), wraps the Linux app | FreeBSD |
| `p5p` | Solaris IPS | [Packaging only](#solaris-package-p5p), wraps the Linux app | Solaris-based |
| `sh` | Self-extracting script | [Prefer a tar archive](#self-extracting-script-sh) | Universal |
| `zip`, `7z`, `tar.*` | Archive | Custom CDN distribution | Universal |
| `dir` | Directory | Development/debugging | N/A |

The default targets are `AppImage` and `Snap`.

## Common Linux Configuration

Options set in the `linux` key apply to all Linux targets:

```yaml
linux:
  target:
    - AppImage
    - deb
    - rpm
  category: Utility                  # freedesktop.org category
  synopsis: "A short description"    # one-line description
  description: "Full description"    # longer description
  maintainer: "Name <email>"         # package maintainer
  vendor: "My Company"               # package vendor
  mimeTypes:
    - application/x-myapp
  executableArgs:
    - --enable-features=WebContentsFocusOnResize
```

:::note[v27: launcher entrypoint]
deb, rpm and the other fpm targets (`pacman`, `apk`, `freebsd`, `p5p`, `sh`) launch the app through a generated `<executableName>-launcher` shell script: `executableArgs` are written into that launcher, and the generated `.desktop` `Exec` key points at it (e.g. `Exec=/opt/MyApp/MyApp-launcher %U`). An AppImage passes `executableArgs` through its `AppRun` (`Exec=AppRun %U`), a snap through its `command.sh` (where [`snapcraft.core24.forceX11`](./snap.md#wayland) adds `--ozone-platform=x11`), and the flatpak through its own `electron-wrapper` script (`Exec=electron-wrapper %U`). If you ship a custom `.desktop` override, an AppArmor profile, or a MIME handler that hard-codes the `Exec` command of an fpm package, point it at the `*-launcher` script. See [v27 Breaking Changes → Linux launcher entrypoint](./migration/v27-runtime-changes.md#linux-launcher-entrypoint).
:::

## Desktop File Customization

All Linux targets include a `.desktop` file for application menu integration. Customize it via `linux.desktop`:

```yaml
linux:
  desktop:
    entry:
      Name: My Application
      Comment: A fantastic application
      Categories: Office;Productivity
      Keywords: productivity;notes;organizer
      StartupWMClass: my-app       # helps window managers match window to icon
      Terminal: false
      Type: Application
    desktopActions:
      NewWindow:
        Name: New Window
        Exec: my-app --new-window
      NewFile:
        Name: New File
        Exec: my-app --new-file
```

Standard freedesktop.org category values include: `AudioVideo`, `Audio`, `Video`, `Development`, `Education`, `Game`, `Graphics`, `Network`, `Office`, `Science`, `Settings`, `System`, `Utility`.

`protocols` and `fileAssociations` add the MIME types of links and files: see [Deep Links and File Associations](features/deep-links.md).

### Desktop entry validation {#desktop-entry-validation}

Keys and values are written to the file as given, so escape sequences such as `\;` in a list value are kept. Every Linux target that writes a desktop entry checks them first, and fails the build with an `InvalidConfigurationError` that names the group and the key (or the action) when:

- a key, in `entry` or in an action, is empty, contains `=` or a line break, or has brackets other than around a trailing locale of letters, digits, `-`, `_`, `.` and `@`, right after the key, such as `Name[de]` or `Comment[sr@latin]`. These are the keys that GLib, which most desktops read the file with, rejects, and it then ignores the whole file. Keys that the specification does not allow but desktop environments read, such as `X_Foo`, are kept;
- a value contains a line break, which would end the line and start a new key or group. A value must be on one line: write a newline in a string value as `\n`. Line breaks at the end of a value, as in a YAML block scalar (`|`), are dropped. This also applies to the values built from other options: `Categories` from `linux.category`, and `MimeType` from `linux.mimeTypes`, `fileAssociations` and `protocols`;
- an action name contains `[`, `]` or a control character.

The `Name`, `Comment` and `StartupWMClass` values that electron-builder derives from the product name, the description and `desktopName` are escaped instead, so they are not affected. Each of these cases would otherwise produce a file that desktop environments read differently from what was configured, or not at all. To fix the error, write the value on one line and use a key that the [Desktop Entry Specification](https://specifications.freedesktop.org/desktop-entry/latest/basic-format.html) allows; your own keys start with `X-`, such as `X-MyApp-Feature`.

## Window Association (`desktopName`)

Electron derives its [`app_id`](https://github.com/electron/electron/blob/main/lib/browser/init.ts) — which becomes the window's `WM_CLASS` — from the `desktopName` field in your root `package.json`. Desktop environments (GNOME, KDE, etc.) use `WM_CLASS` to match a running window to its `.desktop` entry for taskbar grouping, dock badges, and launcher highlighting.

**Without `desktopName` set, this association can break**: the fallback `WM_CLASS` may not match the installed `.desktop` filename, so the DE treats the running app as an unknown window.

To fix this, set `desktopName` in `package.json`:

```json title="package.json"
{
  "desktopName": "com.example.MyApp"
}
```

electron-builder installs the `.desktop` file as `${desktopName}.desktop` (here `com.example.MyApp.desktop`) and sets `StartupWMClass=com.example.MyApp`, both matching Electron's `app_id`. A trailing `.desktop` in `desktopName` is tolerated (stripped before the filename is composed), so configs written for earlier versions keep working. When `desktopName` is absent, the filename falls back to `executableName`. The flatpak target is the exception: its `.desktop` file is always named after the [Flatpak application ID](flatpak.md#application-id), so for the flatpak `desktopName` has to be that ID followed by `.desktop` — see [Desktop Name](flatpak.md#desktop-name).

:::note[Changed in v27]
The installed `.desktop` filename follows `desktopName` as described above; v27 has no `linux.syncDesktopName` flag — see the [v27 breaking changes](./migration/v27-config-changes.md#linuxsyncdesktopname-always-synced).
:::

:::warning[desktopName is required for reliable window association]
If `desktopName` is absent, electron-builder will log a warning at build time. Without it, desktop environments on GNOME, KDE, and others may not correctly link the running application window to its launcher entry.
:::

See the [freedesktop.org specification](https://specifications.freedesktop.org/desktop-entry-spec/latest/example.html) for all valid keys.

## Icon Configuration

Provide a directory of PNG icons named with their size:

```yaml
linux:
  icon: build/icons/
```

Files must be named `NxN.png` (e.g., `256x256.png`, `512x512.png`). If not specified, electron-builder auto-generates Linux icons from the macOS `.icns` file (if present) or the Windows `.ico` file.

Recommended sizes: 16, 24, 32, 48, 64, 96, 128, 256, 512 pixels.

## AppStream Metainfo (`metainfo`)

[AppStream metainfo](https://www.freedesktop.org/software/appstream/docs/chap-Quickstart.html) files describe your application to Linux software centers (GNOME Software, KDE Discover, Flathub, AppImageHub, etc.) — screenshots, long description, release notes, content rating. Point `linux.metainfo` at a metainfo XML file you maintain (path resolved relative to the build resources directory, then the project directory) and electron-builder installs it into the right place for each target:

```yaml
linux:
  metainfo: build/com.example.MyApp.metainfo.xml
```

| Target | Install location |
|---|---|
| `deb`, `rpm`, `pacman`, `apk` | `/usr/share/metainfo/` |
| `AppImage` | `usr/share/metainfo/` inside the image |
| `flatpak` | `share/metainfo/` in the app prefix, always as `<flatpak id>.metainfo.xml` |
| `freebsd`, `p5p`, `sh` | not supported, the option is ignored (no AppStream consumer, or a different install prefix) |
| `snap` | not supported: `snap.metainfo` is rejected by the schema, and a `linux.metainfo` value is ignored (snap store listings are managed via the Snap Store) |

Because the option cascades from `linux` into each target's options, you can also set it per target (e.g. only under `appImage`) or opt a single target out with `null`:

```yaml
linux:
  metainfo: build/com.example.MyApp.metainfo.xml
appImage:
  metainfo: null   # skip staging for AppImage only
```

**Installed file name:** the file is installed as `<component-id>.metainfo.xml`, the name the AppStream spec and `appstreamcli validate` expect. A basename ending in `.appdata.xml` (legacy naming, still the convention appimagetool/AppImageHub look for in AppImages) is kept as-is. The `flatpak` target is the exception: `flatpak-builder` composes AppStream data only from a file named after the [flatpak application id](flatpak.md#application-id), so there the file is always installed as `<flatpak id>.metainfo.xml`, whatever its source name.

**Flatpak build requirement:** composing the metainfo file needs `flatpak-builder` 1.4 or newer on the freedesktop SDK `24.08` or newer (the default) — older `flatpak-builder` composes with `appstream-compose`, which those SDKs no longer ship, so the build fails early with instructions (see [flatpak build requirements](flatpak.md#build-requirements)). `flatpak-builder` 1.4 and newer compose with `appstreamcli`, which must be installed on the build machine (the `appstream` package on Debian/Ubuntu, Fedora and Arch Linux) — the build checks for it up front. Note that this compose step validates the file itself, so a flatpak build can still fail on the file even with `metainfo: { validate: false }`. Upgrade `flatpak-builder`, or set `flatpak: { metainfo: null }` to opt only the flatpak target out.

**Validation:** the file is checked at build time. The build fails for a missing/unreadable file, malformed XML, a root element other than `<component type="desktop-application">` (the legacy `desktop` type alias is accepted), or a missing/empty `<id>`, `<name>`, `<summary>`, `<description>` or `<metadata_license>`. Non-fatal warnings are logged when the `<id>` is not reverse-DNS-shaped, differs from your `appId`, or when `<launchable type="desktop-id">` is missing or doesn't match the `.desktop` file the target installs. If `appstreamcli` is installed (found through [`toolsets.executables`](toolsets.md#executables) or at its default install locations — never looked up on `PATH`), `appstreamcli validate --no-net` is additionally run and its findings are reported as warnings (never fatal). Each warning is logged once per build, not once per target and arch. To skip all validation, use the object form; the file is still staged:

```yaml
linux:
  metainfo:
    file: build/com.example.MyApp.metainfo.xml
    validate: false
```

## What a Package Installs {#installed-files}

`deb`, `rpm` and `pacman` packages install these files, here for the product name `My App` and the executable name `my-app`:

| Path | Content |
|---|---|
| `/opt/My App/` | the app |
| `/opt/My App/my-app-launcher` | the script the menu entry starts, which adds `executableArgs` |
| `/usr/bin/my-app` | the command, a link to `/opt/My App/my-app` |
| `/usr/share/applications/my-app.desktop` | the menu entry, named after [`desktopName`](#window-association-desktopname) if set |
| `/usr/share/icons/hicolor/<size>/apps/my-app.png` | the icons |
| `/usr/share/mime/packages/my-app.xml` | the MIME types, with `fileAssociations` that set a `mimeType` |
| `/etc/apparmor.d/my-app` | the [AppArmor profile](#apparmor-profile-ubuntu-24), where AppArmor supports it |

The command in `/usr/bin` starts the app directly, without `executableArgs`. The [after-install script](#maintainer-scripts) creates it and the AppArmor profile.

Install and remove a package with the package manager, which also installs the dependencies (`dpkg -i` and `rpm -i` do not):

| | Install | Remove |
|---|---|---|
| Debian, Ubuntu | `sudo apt install ./my-app_1.0.0_amd64.deb` | `sudo apt remove my-app` |
| Fedora, RHEL | `sudo dnf install ./my-app-1.0.0.x86_64.rpm` | `sudo dnf remove my-app` |
| Arch Linux | `sudo pacman -U ./my-app-1.0.0.pacman` | `sudo pacman -R my-app` |

The package name is `packageName`, by default the `name` in `package.json` (for a scoped name, the product name; a deb writes it in lower case, with `-` for spaces). Removing the package keeps the data the app wrote to each user's home directory, by default in `~/.config/<app name>` ([`userData`](https://www.electronjs.org/docs/latest/api/app#appgetpathname)).

## Dependencies (`depends`) {#dependencies}

`deb`, `rpm` and `pacman` packages depend on the libraries a typical Electron app needs. A `depends` list replaces these defaults; to add to them, start the list with `"default"`:

```yaml
deb:
  depends:
    - default
    - my-extra-lib
```

The defaults are in the option tables for [`deb`](#debian-package-options) and [the other targets](#linuxtargetspecificoptions-apk-freebsd-pacman-p5p-and-rpm-options). `apk`, `freebsd` and `p5p` have none.

## Debian Package (`deb`)

The `deb` target creates a `.deb` package installable via `apt` on Debian, Ubuntu, Mint, and other Debian-based distributions.

```yaml
deb:
  recommends:
    - libappindicator3-1     # system tray support (the default)
  packageCategory: utils
  priority: optional
```

**Priority values:** `required`, `important`, `standard`, `optional` (use `optional` for most apps)

## RPM Package (`rpm`)

The `rpm` target creates a `.rpm` package for Fedora, RHEL, CentOS, openSUSE, and other RPM-based distributions.

```yaml
rpm:
  compression: xzmt   # gzip | bzip2 | xz | xzmt (default: xzmt)
  packageCategory: Applications/Internet
```

**RHEL 10:** the default dependency `libXScrnSaver` is not in its repositories, so installing the package fails with `nothing provides libXScrnSaver` ([#9352](https://github.com/electron-userland/electron-builder/issues/9352)). List the other defaults instead:

```yaml
rpm:
  depends:
    - gtk3
    - libnotify
    - nss
    - (libXtst or libXtst6)
    - xdg-utils
    - at-spi2-core
    - (libuuid or libuuid1)
```

**Build-id links and package format:** RPMs are built without `/usr/lib/.build-id` links and with the v4 package format, so the output is the same whichever `rpm` version is installed on the build host. Without this, rpm 4.x adds a build-id link for every bundled ELF file, and two apps that ship the same Electron binaries conflict on install. To restore the links, override the define through `fpm` (user args come last, so they win):

```yaml
rpm:
  fpm:
    - "--rpm-rpmbuild-define=_build_id_links compat"
```

**`rpmbuild`:** fpm runs the `rpmbuild` (rpm 6.1.0) from the [`toolsets.archive`](./toolsets.md) toolset on Linux x64 and arm64 and macOS arm64, so those hosts need no `rpm` package. On Intel macOS and 32-bit Linux the toolset has no `rpmbuild`: install one (`brew install rpm`, `apt-get install rpm`) and fpm uses the host `rpmbuild` on `PATH`.

**After-install/after-remove scripts** replace the default ones, see [Maintainer Scripts](#maintainer-scripts):

```yaml
rpm:
  afterInstall: build/scripts/after-install.sh
  afterRemove: build/scripts/after-remove.sh
```

:::note[v27: maintainer-script variable syntax]
electron-builder interpolates variables into maintainer scripts (`afterInstall` / `afterRemove`) using shell-style `${var}`. The legacy EJS `<%= var %>` interpolation was **removed** in v27 — update any templated maintainer scripts to `${var}`. See [v27 Breaking Changes → Linux maintainer-script EJS syntax](./migration/v27-developer-changes.md#linux-maintainer-script-ejs-template-syntax).
:::

## Pacman Package (`pacman`)

:::warning[Beta]
The `pacman` target is in beta. Test thoroughly before distributing.
:::

Creates a `.pacman` package for Arch Linux and Arch-based distributions (Manjaro, EndeavourOS, etc.):

```yaml
pacman:
  depends:
    - default
    - libsecret
```

## Alpine APK Package (`apk`)

:::warning[Needs a musl build of Electron]
Alpine uses musl libc, and the official Electron builds need glibc: an app built from them does not start (`Error relocating …: symbol not found`, [#8998](https://github.com/electron-userland/electron-builder/issues/8998)). Point [`electronDist`](features/hooks.md#electrondist) at a build of Electron for musl, and build native modules for musl as well. The target is not covered by electron-builder's tests.
:::

```yaml
electronDist: ./electron-musl    # directory with the unpacked musl build
apk:
  depends:
    - bash          # the default after-install and after-remove scripts need it
    - gtk+3.0
    - libnotify
    - nss
```

## FreeBSD Package (`freebsd`)

Creates a `.freebsd` file in the FreeBSD `pkg` format. Electron has no official FreeBSD build, and electron-builder packages the Linux one: point [`electronDist`](features/hooks.md#electrondist) at a FreeBSD build for a native app. The package is marked for FreeBSD 13; set another version through `fpm`:

```yaml
freebsd:
  fpm:
    - "--freebsd-osversion=14"
```

## Solaris Package (`p5p`)

Packages the Linux app in the Solaris IPS format. The build needs the `pkgsend` command of Solaris and illumos and fails on a host without it (`Need executable 'pkgsend' to convert dir to p5p`).

## Self-Extracting Script (`sh`)

Not recommended: use an AppImage or a `tar.gz` where no package fits. The script has no uninstaller, dependencies or auto-update, and by default unpacks into a new `/<date and time>` directory, where the menu entry and the command do not find the app. It also saves the environment variables it runs with, secrets included, in the world-readable `/.install-metadata`. The next install reads that file as shell code and can fail on its content.

## FPM Passthrough Options

The DEB, RPM, Pacman, APK, FreeBSD, P5P and `sh` targets are built using [FPM](https://github.com/jordansissel/fpm) internally. Pass additional FPM command-line arguments:

```yaml
deb:
  fpm:
    - "--deb-changelog=CHANGELOG.md"
    - "--deb-no-default-config-files"
```

## Maintainer Scripts (`afterInstall`, `afterRemove`) {#maintainer-scripts}

The default scripts, [`after-install.tpl`](https://github.com/electron-userland/electron-builder/blob/master/packages/app-builder-lib/templates/linux/after-install.tpl) and [`after-remove.tpl`](https://github.com/electron-userland/electron-builder/blob/master/packages/app-builder-lib/templates/linux/after-remove.tpl), run as root. After the install:

- link the command in `/usr/bin`, through `update-alternatives` where it exists;
- make `chrome-sandbox` setuid root on systems without user namespaces, so that Chromium's sandbox starts;
- update the MIME and desktop databases;
- install and load the [AppArmor profile](#apparmor-profile-ubuntu-24).

After the removal, the command and the AppArmor profile are removed.

**A script of your own replaces the default one**, and nothing in this list happens unless your script does it. To extend a default script, copy it from `templates/linux` in the `app-builder-lib` package you build with, add your commands at the end, and compare the copy with the default when you upgrade electron-builder:

```yaml
deb:
  afterInstall: build/after-install.sh
  afterRemove: build/after-remove.sh
```

electron-builder replaces `${executable}`, `${sanitizedProductName}`, `${productFilename}` and the names of `linux` options in the script. Any other `${name}` made of letters fails the build (`Macro name is not defined`), so write shell variables as `$name`.

- **deb and rpm also run the after-remove script on every upgrade**, so check its first argument before you delete user data: on a removal it is `remove` or `purge` for deb and `0` for rpm.
- rpm runs the scripts with `/bin/sh`, whatever their first line says.
- pacman runs the after-install script on the first install only, not on [upgrades](https://wiki.archlinux.org/title/PKGBUILD#install).

For work that can run before the files are unpacked, keep the default scripts and add a before-install script through `fpm`. Its path is relative to the directory you run electron-builder in, and electron-builder replaces nothing in it:

```yaml
deb:
  fpm:
    - "--before-install=build/before-install.sh"
```

## AppArmor Profile (Ubuntu 24+) {#apparmor-profile-ubuntu-24}

Ubuntu 23.10 and later [restrict unprivileged user namespaces](https://ubuntu.com/blog/ubuntu-23-10-restricted-unprivileged-user-namespaces), which Chromium's sandbox uses, to apps whose AppArmor profile allows them. The fpm targets package such a [default profile](https://github.com/electron-userland/electron-builder/blob/master/packages/app-builder-lib/templates/linux/apparmor-profile.tpl), and the default after-install script installs it where AppArmor is enabled and supports it. It allows user namespaces and restricts nothing, so most apps need no profile of their own.

`appArmorProfile` replaces it. Start from a copy of the default and keep the `userns` rule, or the sandbox cannot start:

```yaml
deb:
  appArmorProfile: build/apparmor-profile
```

An AppImage or an archive (`zip`, `tar.gz`) installs no profile. An AppImage then [starts without the sandbox](appimage.md#default--static-runtime); for an app run from an archive, the user can [add a profile or set up the setuid sandbox](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md).

## Base Linux Configuration

{!./app-builder-lib.Interface.LinuxConfiguration.md!}

## Debian Package Options

The top-level [deb](configuration.md) key contains a set of options for Debian packages.

{!./app-builder-lib.Interface.DebOptions.md!}

All [LinuxTargetSpecificOptions](linux.md#linuxtargetspecificoptions-apk-freebsd-pacman-p5p-and-rpm-options) can also be specified in `deb` to customize Debian packages.

## `LinuxTargetSpecificOptions` — APK, FreeBSD, Pacman, P5P and RPM Options {#linuxtargetspecificoptions-apk-freebsd-pacman-p5p-and-rpm-options}

The top-level `apk`, `freebsd`, `pacman`, `p5p` and `rpm` keys contain options for their respective Linux targets.

{!./app-builder-lib.Interface.LinuxTargetSpecificOptions.md!}

The `compression` values depend on the target; `apk`, `freebsd` and `p5p` ignore the option:

| Target | Values | Default |
|---|---|---|
| `deb` | `gz`, `bzip2`, `xz`, `zst` | `xz` |
| `rpm` | `gzip`, `bzip2`, `xz`, `xzmt` | `xzmt` |
| `pacman` | `gz`, `bzip2`, `xz`, `zstd` | `xz` |
