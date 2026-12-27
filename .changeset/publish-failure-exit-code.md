---
"electron-builder": major
---

fix(publish)!: `electron-builder publish` exits with code 1 when publishing fails, so the CI step fails. The `publish()` and `publishArtifactsWithOptions()` API functions resolve `null` when an upload fails or no publish configuration is found, reject when the configuration or an update manifest fails its check, and leave the exit code of their host process alone. See https://www.electron.build/docs/migration/v27-build-changes#publish-command-exits-with-code-1
