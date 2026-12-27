---
"app-builder-lib": major
"electron-builder": major
---

feat: build-time packages (`electron`, `electron-builder`) listed in `dependencies` are excluded from the packaged app (logged once), not rejected, configurable via the new `ignoredProductionDependencies` option. BREAKING: removed the `ALLOW_ELECTRON_BUILDER_AS_PRODUCTION_DEPENDENCY` env var — `electron-builder` is excluded by default; drop a name from `ignoredProductionDependencies` to bundle it. A build with `ALLOW_ELECTRON_BUILDER_AS_PRODUCTION_DEPENDENCY` set fails, naming `ignoredProductionDependencies`. See https://www.electron.build/docs/migration/v27-build-changes#allow_electron_builder_as_production_dependency-is-removed-and-the-default-flipped
