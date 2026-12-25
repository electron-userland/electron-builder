---
"electron-updater": major
"app-builder-lib": major
---

feat!: NSIS web-installer updates are rejected unless `disableWebInstaller` is `false`, also when the update was cached by an earlier launch or is pending an install on next launch, and when it is installed; a cached or pending web package is checked again against the update info. The nsis-web installer verifies `--package-file` and versioned package downloads against its built-in SHA-512 hashes (opt out with `nsisWeb.allowUnverifiedAppPackage`). Set `disableWebInstaller` before the app is ready: a pending install-on-next-launch web update is checked against it at app `ready`. See https://www.electron.build/docs/migration/v27-runtime-changes#disablewebinstaller-defaults-to-true
