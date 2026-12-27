---
"electron-updater": patch
---

fix(updater): make GitHubProvider pick the newest available release if `allowPrerelease=true` but current version is stable

- `allowPrerelease=true` with no explicit channel and a stable current version selects the newest valid semver release in the Atom feed, skipping unrelated non-semver tags such as other packages in a monorepo.
- When every published release is older than the installed version, the updater reports "update not available" (and honors `allowDowngrade`).
- When the latest release tag (from `/releases/latest`) is absent from GitHub's truncated Atom feed, `allowPrerelease=false` proceeds with the resolved tag.
- A release tag containing `.` or `..` path segments is rejected with `ERR_UPDATER_INVALID_TAG`.
