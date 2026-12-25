---
"app-builder-lib": major
"electron-builder-squirrel-windows": patch
---

feat!: Electron is the only supported framework: the `proton` / `proton-native` and `libui` support is removed, and a configuration that sets `framework`, `nodeVersion` or `launchUiVersion` fails the build; `electron-builder migrate-schema` removes them. See https://www.electron.build/docs/migration/v27-config-changes#framework-nodeversion-launchuiversion
