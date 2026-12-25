---
"app-builder-lib": major
---

feat: validate `to` destinations in `extraFiles`/`extraResources` file sets. An absolute `to` path (POSIX, Windows drive-letter, or UNC) or a relative `to` that leaves the build output directory fails the build with an `InvalidConfigurationError`. Relative hops that stay inside the build output directory (e.g. `to: "../Frameworks"` from `Contents/Resources` on macOS) are accepted. The error suggests the fpm file-mapping syntax (`"deb": { "fpm": ["src=/abs/dest"] }`) for users who want absolute in-package paths on deb/rpm.

See https://www.electron.build/docs/migration/v27-build-changes#extrafiles--extraresources-destinations-are-validated
