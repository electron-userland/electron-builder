---
"electron-updater": major
---

fix(updater)!: an update manifest whose YAML aliases expand to more than 100000 values, keys and string characters (or more than the length of a larger file) is rejected with `ERR_UPDATER_INVALID_UPDATE_INFO`. Manifests electron-builder writes contain no aliases; one that another tool writes or rewrites with aliases (e.g. js-yaml `dump` without `noRefs`) can exceed the limit: write it without aliases, or with the shared values repeated inline. The error links the migration guide. Private GitHub repositories parse their manifest the same way as the other providers, and the Bitbucket and Keygen providers report a manifest they cannot parse with `ERR_UPDATER_INVALID_UPDATE_INFO` (electron-updater 6: `ERR_UPDATER_LATEST_VERSION_NOT_FOUND`). The `ERR_UPDATER_INVALID_UPDATE_INFO` messages name the channel file URL without its query string.

See https://www.electron.build/docs/migration/v27-runtime-changes#update-manifest-yaml-aliases-are-limited
