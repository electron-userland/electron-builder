---
"app-builder-lib": major
---

feat!: `allowMissingDependencies` defaults to `false` (electron-builder 26: `true`, which only warns): when node-module collection completes and a production dependency could not be resolved (`cannot find path for dependency` / `dependency not found on disk`), the build fails with an error listing every missing dependency. `true` only warns, a `string[]` allows only the listed dependency names to be missing (bare package name, or exact `name@version`), and `false`, `null` or omitted fails on any missing production dependency. Missing optional dependencies (declared in `optionalDependencies`, e.g. `fsevents` on Linux/Windows, or platform-specific packages) never fail the build. Fix the installation, list the affected names in `allowMissingDependencies`, or set it to `true`. See https://www.electron.build/docs/migration/v27-build-changes#allowmissingdependencies-now-fails-the-build
