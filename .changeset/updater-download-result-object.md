---
"electron-updater": major
---

refactor(updater)!: `downloadUpdate()` and `UpdateCheckResult.downloadPromise` resolve with a `DownloadExecutorResult` object, not a positional `Array<string>`

BREAKING CHANGE: `AppUpdater.downloadUpdate()` and `UpdateCheckResult.downloadPromise` (with `autoDownload`) resolve with a `DownloadExecutorResult` object, `{ updateFile, packageFile? }` (exported from `electron-updater`), which names the installer and the optional NSIS web-installer package. TypeScript code that reads the result as `Array<string>` fails to compile. In JavaScript, indexing it (`files[0]`, `files[1]`) or destructuring it as an array returns `updateFile` and `packageFile` and logs a warning once per updater instance until electron-updater 8; `files.length` reads `undefined`, and array methods such as `files.forEach` throw a `TypeError`. `UpdateDownloadedEvent` has an optional `packageFile` field for web installers. See https://www.electron.build/docs/migration/v27-runtime-changes#downloadupdate-resolves-with-a-downloadexecutorresult-object

```ts
// electron-updater 6
const files = await autoUpdater.downloadUpdate()
const installer = files[0]
const webInstallerPackage = files[1] // only for NSIS web installers

// electron-updater 7
const { updateFile, packageFile } = await autoUpdater.downloadUpdate()
```

The same applies to the result of `checkForUpdates()`:

```ts
// electron-updater 6
const result = await autoUpdater.checkForUpdates()
const [installer] = (await result?.downloadPromise) ?? []

// electron-updater 7
const result = await autoUpdater.checkForUpdates()
const download = await result?.downloadPromise
const installer = download?.updateFile
```
