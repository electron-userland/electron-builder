---
"electron-updater": major
"builder-util-runtime": major
---

feat(updater)!: electron-updater and builder-util-runtime are ES modules with named exports only: `import { autoUpdater } from "electron-updater"`. The default import that ES modules used with electron-updater 6 (`import electronUpdater from "electron-updater"`) fails to load. An ES-module or bundled main process loads them, and an unbundled CommonJS main process loads them with `require()` on Electron 34.5 and later. On earlier versions, `require("electron-updater")` throws `ERR_REQUIRE_ESM`: bundle the main process, load it with `await import("electron-updater")` (Electron 28 and later), upgrade Electron, or keep electron-updater 6 with `"electronUpdaterCompatibility": ">=6"`. See https://www.electron.build/docs/migration/v27-runtime-changes#electron-updater-named-exports-only and https://www.electron.build/docs/migration/v27-runtime-changes#electron-updater-esm
