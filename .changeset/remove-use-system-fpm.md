---
"app-builder-lib": major
---

feat(toolsets)!: remove `USE_SYSTEM_FPM` env override; require an explicit custom toolset on Windows

- `USE_SYSTEM_FPM` and `CUSTOM_FPM_PATH` are removed: a build with either set fails (see https://www.electron.build/docs/migration/v27-build-changes#toolset-env-var-overrides-removed). For a non-bundled fpm, set `toolsets.fpm` to a custom toolset pointing at the directory that contains the `fpm` executable, e.g. `{ url: "file:///opt/homebrew/bin" }`.
- On Windows, the fpm-based Linux targets (`deb`, `rpm`, `pacman`, …) need such a custom `toolsets.fpm`: without one the build fails with an `InvalidConfigurationError`, and an `fpm` on `PATH` is not used.
