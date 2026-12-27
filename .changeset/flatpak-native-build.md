---
"app-builder-lib": major
---

feat(flatpak): build bundles with `flatpak` and `flatpak-builder` directly, without `@malept/flatpak-bundler`, and build in unprivileged containers

The flatpak target runs `flatpak` and `flatpak-builder` itself, and the `@malept/flatpak-bundler` dependency is removed. A failed command prints the tool's output in the build error, and five known failures (`Failure spawning rofiles-fuse`, a `bwrap:` failure in `flatpak build-export`, `No remote refs found`, `Command 'electron-wrapper' not found` when rofiles-fuse cannot mount the app directory, and `execvp appstream-compose` when a `flatpak-builder` older than 1.4 composes AppStream metadata with the freedesktop SDK 24.08 or newer) log how to fix them first. A build with `flatpak.modules` warns once when `flatpak-builder` is older than 1.4.4, which the 24.08 and newer SDKs recommend for meson and cmake modules. The scratch directory is removed when the build ends.

New options:

- `flatpak.additionalArgs` passes extra arguments to the tools, by tool: `flatpakBuilder`, `buildExport` and `buildBundle`. With `{ flatpakBuilder: ["--disable-rofiles-fuse"], buildExport: ["--disable-sandbox"] }` the target builds in CI containers that have neither FUSE nor user namespaces (#10306).
- `flatpak.installOrUpdateRefs`, `"all"` (the default) or a list of `"runtime"`, `"sdk"` and `"base"`: the refs that are left out are used as installed, without a `flatpak install` or `flatpak update`, and a missing one fails the build before anything is downloaded. `[]` builds with the refs of an image or an offline machine, and where the build user cannot update the base app (based on the options proposed in #10313).

BREAKING CHANGE: `flatpak` >= 1.12.4 and `flatpak-builder` >= 1.2.2 are required, and checked before a runtime is installed. The stock packages of Ubuntu 22.04, Debian 12, RHEL 8 and 9 and newer releases meet this; electron-builder 26 accepted older tools. `DEBUG=@malept/flatpak-bundler` has no effect, and a flatpak build warns once when `DEBUG` names it: use `DEBUG=electron-builder` to log every command.

BREAKING CHANGE: `flatpak.runtimeVersion` and `flatpak.baseVersion` default to `26.08` (electron-builder 26: `20.08`, which Flathub reports as end-of-life). A build that sets neither is built for the `26.08` runtime, and the build machine installs the `26.08` runtime, SDK and base app if they are missing (about 3.2 GB). A build that leaves either option unset warns once, naming electron-builder v27 and the migration guide. Set both to `"20.08"` to build for the `20.08` runtime and base app.

BREAKING CHANGE: the default `flatpak.finishArgs` grant `--filesystem=xdg-download` (electron-builder 26: `--filesystem=home`). App data under `~/.var/app` and files picked in a dialog are not affected; paths the app opens on its own outside Downloads are. They also leave out `--talk-name=org.freedesktop.Notifications` unless the base is `org.electronjs.Electron2.BaseApp` older than `23.08`, whose libnotify predates the notification portal; on desktops without a portal backend for notifications, the app's notifications do not appear. Builds that set `flatpak.finishArgs` are not affected, and a build that uses the defaults warns once, naming electron-builder v27 and the migration guide. To keep the v26 permissions, set `finishArgs` to the v26 list from the migration guide.

BREAKING CHANGE: a `flatpak.files` destination or a `flatpak.symlinks` link that leaves the app prefix with `..` fails the build with an `InvalidConfigurationError`, before anything is installed. The pairs of `flatpak.files` are copied one after another, and copying a directory onto a symlink to a directory fails the build with `Cannot overwrite non-directory with directory` (`ERR_FS_CP_DIR_TO_NON_DIR`): use the directory the link points to as the destination. Symlinks inside a copied directory are kept as they are. The errors of the tool-version check and of the app-prefix check say that they are new in electron-builder v27 and link the migration guide.

See https://www.electron.build/docs/migration/v27-build-changes#flatpak-tooling-requirements and https://www.electron.build/docs/migration/v27-runtime-changes#flatpak-default-permissions
