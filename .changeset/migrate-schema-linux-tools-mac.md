---
"app-builder-lib": patch
"electron-builder": patch
---

fix(migrate-schema): remove a leftover `toolsets.linuxToolsMac` (a key of the v27 prereleases, replaced by `toolsets.archive`) whatever its value, in static and JS/TS configs, with a notice naming `toolsets.archive`, and fail a build that still sets it with a message naming `toolsets.archive` instead of a bare unknown-property error; both link https://www.electron.build/docs/migration/v27-config-changes#toolsetslinuxtoolsmac-replaced-by-toolsetsarchive
