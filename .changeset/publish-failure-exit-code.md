---
"electron-builder": major
---

fix(publish)!: `electron-builder publish` exits with code 1 when publishing fails, so a CI step no longer passes although publishing failed, while the `publish()` and `publishArtifactsWithOptions()` API functions still resolve `null` and leave the exit code of their host process alone. See https://www.electron.build/docs/migration/v27-build-changes#publish-command-exits-with-code-1
