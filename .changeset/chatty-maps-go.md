---
"app-builder-lib": major
---

feat!: `linux.syncDesktopName` is removed: the installed `.desktop` file is named after the `desktopName` of package.json (without `.desktop`), else `executableName`, and a build whose `desktopName` gives another file name than `executableName` warns once; update packaging, AppArmor or MIME tooling that names the file. A configuration that sets `linux.syncDesktopName` fails the build; `electron-builder migrate-schema` removes it. See https://www.electron.build/docs/migration/v27-config-changes#linuxsyncdesktopname-always-synced
