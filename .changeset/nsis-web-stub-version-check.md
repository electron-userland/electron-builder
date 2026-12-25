---
"app-builder-lib": major
"electron-updater": major
---

feat(nsis)!: an `nsis-web` installer started as an update (`--updated`) without `--package-file` aborts (exit code 2), electron-updater rejects a web-installer update without a package for the app's arch or `ia32` before downloading it (`ERR_UPDATER_NO_WEB_PACKAGE_FOR_ARCH`), and, when it verifies the installer's signature against a `publisherName` and the update manifest's signature is not verified, the NSIS updater installs the update only when the ProductVersion of its installer is the update version (`ERR_UPDATER_INSTALLER_VERSION_MISMATCH`). See https://www.electron.build/docs/migration/v27-runtime-changes#an-nsis-web-installer-started-as-an-update-needs-a-package-file and https://www.electron.build/docs/migration/v27-runtime-changes#nsis-update-installers-must-carry-the-updates-version
