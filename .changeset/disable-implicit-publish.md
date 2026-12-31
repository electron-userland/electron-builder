---
"app-builder-lib": major
---

fix: publish only when a publish policy is given

BREAKING CHANGE: electron-builder publishes only when the build is given a publish policy: the `--publish` CLI flag (`--publish always`, `--publish onTag`, `--publish onTagOrDraft`) or the `publish` option of the `build()` API. A CI environment, a git tag or an npm lifecycle event alone does not publish, and the `publish` key of the configuration only selects the providers. See https://www.electron.build/docs/migration/v27-build-changes#implicit-publish-removed
