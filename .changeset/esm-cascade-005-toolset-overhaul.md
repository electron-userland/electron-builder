---
"app-builder-lib": major
"builder-util": major
---

feat(toolsets)!: introduce `ToolsetCustom` for user-supplied bundles; remove env-var toolset overrides; split toolset modules into single-purpose files; make `PlatformPackager.info` and `PlatformPackager.platformSpecificBuildOptions` protected: use the pass-through getters, `platformOptions` and `getOptionsForTarget()` (see https://www.electron.build/docs/migration/v27-developer-changes#programmatic-plugin-author-api-changes)
