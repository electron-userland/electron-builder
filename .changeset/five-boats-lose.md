---
"app-builder-lib": major
---

feat: remove the `USE_SYSTEM_WINE` environment variable, which fails the build when set: `toolsets.wine` defaults to `"system"`, the Wine installed on the build machine, so drop it; a custom Wine bundle is a `ToolsetCustom` object. See https://www.electron.build/docs/migration/v27-build-changes#toolset-env-var-overrides-removed
