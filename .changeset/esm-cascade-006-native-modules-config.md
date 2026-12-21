---
"app-builder-lib": major
---

feat!: the native-module options are grouped under `nativeModules`: `buildDependenciesFromSource`, `nodeGypRebuild` and `npmRebuild` → `nativeModules.buildDependenciesFromSource`, `nativeModules.nodeGypRebuild` and `nativeModules.npmRebuild`; `nativeRebuilder` → `nativeModules.rebuildMode` (`"sequential"` or `"parallel"`; `"legacy"` is removed); `npmSkipBuildFromSource: true` → `nativeModules.buildDependenciesFromSource: false`. `npmArgs` stays at the root. A configuration that sets one of the removed keys fails the build, naming its replacement; `electron-builder migrate-schema` moves them. See https://www.electron.build/docs/migration/v27-config-changes#native-module-options-nativemodules
