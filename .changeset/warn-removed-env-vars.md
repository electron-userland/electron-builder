---
"app-builder-lib": major
---

feat(app-builder-lib)!: an environment variable that electron-builder 26 read and electron-builder 27 removed fails the build, except six that only warn

- At build start (CLI and `build()` API) electron-builder logs a warning for each removed variable that is set, naming its replacement, and then fails with an `InvalidConfigurationError` that lists them, for every variable below except `MKSQUASHFS_PATH`, `CUSTOM_NSIS_RESOURCES`, `ELECTRON_BUILDER_OSSL_SIGNCODE_PATH`, `ELECTRON_BUILDER_RCEDIT_PATH`, `ELECTRON_BUILDER_WINDOWS_KITS_PATH` and `ELECTRON_BUILDER_BINARIES_ALLOW_HTTP`, which have no effect and only warn. See https://www.electron.build/docs/migration/v27-build-changes#toolset-env-var-overrides-removed
- Covers the removed toolset-path overrides (`APPIMAGE_TOOLS_PATH`, `MKSQUASHFS_PATH`, `LINUX_TOOLS_MAC_PATH`, `CUSTOM_FPM_PATH`, `ELECTRON_BUILDER_NSIS_DIR`, `ELECTRON_BUILDER_NSIS_RESOURCES_DIR`, `CUSTOM_NSIS_RESOURCES`, `ELECTRON_BUILDER_WINE_TOOLSET_DIR`, `ELECTRON_BUILDER_7ZIP_PATH`, `ELECTRON_BUILDER_ICONS_TOOLSET_DIR`, `ELECTRON_BUILDER_OSSL_SIGNCODE_PATH`, `ELECTRON_BUILDER_RCEDIT_PATH`, `ELECTRON_BUILDER_WINDOWS_KITS_PATH`, `SIGNTOOL_PATH`) → `toolsets.*` / `win.sign`; the `USE_SYSTEM_*` toggles; `ELECTRON_BUILDER_BINARIES_ALLOW_HTTP` → `ELECTRON_BUILDER_DANGEROUSLY_ALLOW_HTTP`; `CI_BUILD_TAG` → `CI_COMMIT_TAG`; and `ALLOW_ELECTRON_BUILDER_AS_PRODUCTION_DEPENDENCY` → `ignoredProductionDependencies`.
