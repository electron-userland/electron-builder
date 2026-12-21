---
"app-builder-lib": major
"electron-builder": major
---

feat!: a `fileOptions.files` pattern that names a default-excluded file (e.g. Wavefront `.obj` with `**/*.obj`) includes the files it matches (fixes #6126). The `disableDefaultIgnoredFiles` option is removed: a configuration that sets it fails the build, and `electron-builder migrate-schema` removes it; include specific files with `fileOptions.files` patterns, e.g. `"fileOptions": { "files": ["**/*", "**/*.obj"] }`. See https://www.electron.build/docs/migration/v27-config-changes#disabledefaultignoredfiles
