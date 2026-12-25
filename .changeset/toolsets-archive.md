---
"app-builder-lib": major
---

feat(toolsets): add the `archive` toolset (`xz`, `lzip`, GNU `tar`/`ar` and `bsdtar` on Linux x64/arm64/ia32 and macOS arm64/x64, plus `rpmbuild` from rpm 6.1.0 on Linux x64/arm64 and macOS arm64), put first on fpm's `PATH` on macOS and Linux and used for `tar.lz`. It replaces the linux-tools-mac bundle that electron-builder 26 downloaded on macOS (a build with its `LINUX_TOOLS_MAC_PATH` override set fails, see https://www.electron.build/docs/migration/v27-build-changes#toolset-env-var-overrides-removed); Intel macOS and 32-bit Linux build `rpm` with the host `rpmbuild`.

Its `rpmbuild` ignores the host's rpm configuration (`/etc/rpm`, `~/.rpmmacros`); pass a macro with `rpm.fpm: ["--rpm-rpmbuild-define=<name> <value>"]`.

See https://www.electron.build/docs/migration/v27-build-changes#rpm-builds-use-a-bundled-rpmbuild
