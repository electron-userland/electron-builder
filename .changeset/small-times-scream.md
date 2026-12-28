---
"electron-builder-squirrel-windows": major
"builder-util-runtime": major
"electron-builder": major
"electron-publish": major
"electron-updater": major
"app-builder-lib": major
"builder-util": major
"dmg-builder": major
"electron-forge-maker-appimage": major
"electron-forge-maker-nsis": major
"electron-forge-maker-nsis-web": major
"electron-forge-maker-snap": major
---

feat!: every package is a native ES module with an `exports` map: an import of a file inside a package (`app-builder-lib/out/…`, `electron-updater/out/…`, `dist/` paths) fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`; import from the package root (`<package>/package.json` resolves; `<package>/internal` is not a public API). electron-builder, app-builder-lib, builder-util, builder-util-runtime, dmg-builder, electron-publish and electron-updater have named exports only, so a default import such as `import electronBuilder from "electron-builder"` fails in an ES module. Every package declares `"engines": { "node": ">=22.12.0" }`: the machine that installs the packages and runs the build needs Node.js 22.12.0 or later; in the app, electron-updater and builder-util-runtime run on the Node.js of Electron. See https://www.electron.build/docs/migration/v27-developer-changes#native-esm-output, https://www.electron.build/docs/migration/v27-developer-changes#deep-imports and https://www.electron.build/docs/migration/v27-build-changes#nodejs-22120-required
