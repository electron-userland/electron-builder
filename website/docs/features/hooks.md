## Build Hooks

Build hooks let you run custom code at specific points in the electron-builder build lifecycle. Use them to modify the app bundle, perform additional signing, upload symbols, or integrate with external services.

## Build Lifecycle

Hooks fire in this order during every build. Pick the hook that runs at the right stage for your task — modifying app files before signing, triggering external tools after all artifacts are ready, etc.

| Hook | When it fires | Common use |
|---|---|---|
| `beforePack` | Before files are copied into the app bundle | Inject generated files, modify source before pack |
| `beforeBuild` | Before native deps are installed/rebuilt | Skip or customize native module rebuild |
| `afterExtract` | After Electron binary is extracted | Modify the Electron binary or its resources |
| `afterPack` | After files are packaged, **before signing** | Modify app bundle structure, add unpacked files |
| `afterSign` | After signing, **before distributable is created**, only when something was signed | Custom post-sign steps, extra notarization workflows |
| `artifactBuildStarted` | When each installer/image starts building | Per-artifact logging or tracking |
| `artifactBuildCompleted` | When each installer/image finishes | Checksum capture, per-artifact upload |
| `afterAllArtifactBuild` | After **all** artifacts are done | Write checksums, generate changelogs, return extra publish paths |

Hook execution is serial within each platform/arch combination. Async hooks are awaited before the build proceeds.

**Target-specific hooks** (only fire for their respective target):
- `electronDist` — supply a custom Electron binary
- `msiProjectCreated` — edit WiX XML before MSI compilation
- `appxManifestCreated` — edit AppX manifest XML before packaging
- `pkgDistributionCreated` — edit the macOS PKG `distribution.xml` before `productbuild`
- `onNodeModuleFile` — keep `node_modules` files that are excluded by default

### How Often Pack Hooks Run {#how-often-pack-hooks-run}

`beforePack`, `beforeBuild`, `afterExtract`, `afterPack` and `afterSign` run for every app that is packed, not once per build:

- A macOS `universal` build packs an x64 and an arm64 app, then merges them. `beforePack`, `beforeBuild` and `afterExtract` run for each of the two. `afterPack` runs three times: for each of the two, whose `appOutDir` ends in `-x64-temp` and `-arm64-temp`, and for the merged app. `afterSign` runs for the merged app only.
- `mas` and `mas-dev` are packed separately from the other macOS targets, with `mas` as `electronPlatformName`.

`context.arch` is a number; `Arch[context.arch]` gives the name (`Arch` is exported by `electron-builder`). Only `beforeBuild` gets the name itself.

## Defining Hooks

Hooks can be defined in three ways:

### 1. Inline Function (JS/TS config only)

```js
// electron-builder.config.js, used with --config electron-builder.config.js
module.exports = {
  afterPack: async (context) => {
    console.log("afterPack:", context.appOutDir)
  }
}
```

### 2. Path to File

Use a file path string when using JSON/YAML config, or when you want to keep hooks in separate files:

```yaml
# electron-builder.yml
afterPack: ./scripts/afterPack.js
```

```js
// scripts/afterPack.js
exports.default = async function(context) {
  console.log("afterPack:", context.appOutDir)
}
```

The function must be the **default export** of the module.

### 3. Module ID

Reference a node module:

```yaml
afterPack: my-electron-builder-plugin
```

## Hook Reference

### `beforeBuild`

Runs after `beforePack`, before native dependencies are installed or rebuilt (before `npm rebuild`). Not called with `nativeModules.npmRebuild: false`.

Return `true` to continue with the install or rebuild. Any falsy result, **also returning nothing**, skips it and leaves `node_modules` out of the app.

```js
beforeBuild: async (context) => {
  // context: BeforeBuildContext
  // { appDir, electronVersion, platform, arch }
  console.log("Building for:", context.platform.name, context.arch)
  return true
}
```

Return `false` only if the app needs no `node_modules` (for example, because its dependencies are bundled) or if you copy them yourself. A pattern such as `node_modules/**` does not bring them back; a file set does, and copies the whole directory, development dependencies included:

```yaml
fileOptions:
  files:
    - "**/*"
    - from: node_modules
      to: node_modules
```

### `beforePack`

Runs before files are copied into the app bundle.

```js
beforePack: async (context) => {
  // context: BeforePackContext
  // { outDir, appOutDir, packager, electronPlatformName, arch, targets }
}
```

### `afterExtract`

Runs after the Electron binary has been extracted into the output directory, before app files are placed. Useful for manipulating the Electron binary or its resources.

```js
afterExtract: async (context) => {
  // context: AfterExtractContext (same shape as PackContext)
  // { outDir, appOutDir, packager, electronPlatformName, arch, targets }
}
```

### `afterPack`

Runs after the app is fully packaged but before code signing. This is the ideal hook for:
- Modifying the app bundle structure
- Adding files that should not be ASAR-archived
- Running post-processing on the packaged app

Don't change `app.asar` here: on macOS and Windows, electron-builder has already computed its integrity hash, and with the `enableEmbeddedAsarIntegrityValidation` [fuse](/docs/tutorials/adding-electron-fuses) the app then fails to start. Change the source files in `beforePack` instead.

```js
afterPack: async (context) => {
  // context: AfterPackContext
  // { outDir, appOutDir, packager, electronPlatformName, arch, targets }
  const path = require("path")
  const fs = require("fs")

  // Example: add a VERSION file to the app bundle
  const versionFile = path.join(context.appOutDir, "VERSION")
  fs.writeFileSync(versionFile, context.packager.appInfo.version)
}
```

### `afterSign`

Runs after the app is signed but before the distributable (DMG, NSIS installer, etc.) is created, only when something was signed: a build that signs nothing skips it with a warning, so put steps that must also run in unsigned builds in `afterPack`. Commonly used for macOS notarization in custom workflows.

```js
afterSign: async (context) => {
  // context: AfterPackContext
  // { outDir, appOutDir, packager, electronPlatformName, arch, targets }
}
```

:::tip[Notarization]
electron-builder has built-in notarization support: it notarizes whenever notarization credentials are set (`mac.notarize: true` makes them required). Only use `afterSign` for notarization if you need a custom notarization workflow. See [Notarization](/docs/features/code-signing/notarization).
:::

### `artifactBuildStarted`

Runs when an individual artifact (e.g., a DMG, an NSIS installer) starts being built.

```js
artifactBuildStarted: async (context) => {
  // context: ArtifactBuildStarted
  // { targetPresentableName, file, arch }
  console.log("Building artifact:", context.targetPresentableName)
}
```

### `artifactBuildCompleted`

Runs when an individual artifact finishes building.

```js
artifactBuildCompleted: async (context) => {
  // context: ArtifactCreated
  // { file, arch, target, packager, safeArtifactName, publishConfig, isWriteUpdateInfo, updateInfo }
  console.log("Built:", context.file)
}
```

### `afterAllArtifactBuild`

Runs after all artifacts have been built. Can return an array of additional file paths to publish.

```js
afterAllArtifactBuild: async (buildResult) => {
  // buildResult: BuildResult
  // { outDir, artifactPaths, platformToTargets, configuration }

  const { createHash } = require("crypto")
  const fs = require("fs")
  const path = require("path")

  // Example: write the checksums of the artifacts to a file
  const lines = buildResult.artifactPaths.map(file => {
    const hash = createHash("sha256").update(fs.readFileSync(file)).digest("hex")
    return `${hash}  ${path.basename(file)}\n`
  })
  const checksumFile = path.join(buildResult.outDir, "SHA256SUMS.txt")
  fs.writeFileSync(checksumFile, lines.join(""))

  // Return additional files to publish
  return [checksumFile]
}
```

### `electronDist`

Provide a custom Electron binary instead of the standard downloaded one. The hook receives `PrepareApplicationStageDirectoryOptions` and should return the path to a custom Electron build or a directory of Electron zip files.

```js
electronDist: async (context) => {
  // Return path to custom Electron directory
  return "/path/to/custom/electron-dist"
}
```

### `msiProjectCreated`

Runs after the WiX project has been created on disk but before it is compiled into an MSI. Receives the path to the WiX project file (`.wxs`); edit it in place.

```js
msiProjectCreated: async (projectFile) => {
  // Modify the WiX XML file at projectFile
}
```

### `appxManifestCreated`

Runs after the AppX manifest has been created but before the package is assembled. Receives the path to the manifest file.

```js
appxManifestCreated: async (manifestPath) => {
  // Modify the AppX manifest XML
  const fs = require("fs")
  let manifest = fs.readFileSync(manifestPath, "utf8")
  // ... modify manifest ...
  fs.writeFileSync(manifestPath, manifest)
}
```

### `pkgDistributionCreated`

Runs after the `distribution.xml` of a macOS PKG installer has been written (synthesized by `productbuild --synthesize`, then customized from the `pkg` options) but before `productbuild` builds the installer from it. Receives the path to the distribution file; edit it in place or overwrite it.

```js
pkgDistributionCreated: async (distributionPath) => {
  // Give the installer window a title
  const fs = require("fs")
  let xml = fs.readFileSync(distributionPath, "utf8")
  xml = xml.replace("</installer-gui-script>", "    <title>My App</title>\n</installer-gui-script>")
  fs.writeFileSync(distributionPath, xml)
}
```

### `onNodeModuleFile`

Called for each file and directory in `node_modules` during packaging. Return `true` to keep one that is excluded by default, such as a `README.md` or `.d.ts` file. This works only if `fileOptions.files` is set at the root of the configuration, for example to `["**/*"]`, or if the one of a platform section has a `!` pattern or a file set with a `filter`. Any other result, also `false`, applies the default rules.

```js
fileOptions: {
  files: ["**/*"]
},
onNodeModuleFile: async (filePath) => {
  // Keep the type definitions
  return filePath.endsWith(".d.ts")
}
```

To exclude files, use a pattern in `fileOptions.files`, such as `"!**/node_modules/**/*.test.js"`.

## Common Hook Patterns

### Modifying Info.plist After Pack

```js
const path = require("path")
const plist = require("plist")
const fs = require("fs")

afterPack: async (context) => {
  if (context.electronPlatformName !== "darwin") return

  const plistPath = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
    "Contents",
    "Info.plist"
  )
  const plistData = plist.parse(fs.readFileSync(plistPath, "utf8"))
  plistData.LSUIElement = true   // Hide from dock
  fs.writeFileSync(plistPath, plist.build(plistData))
}
```

### Custom Code Signing

```yaml
mac:
  sign: "./scripts/sign.js"
```

```js
// scripts/sign.js
exports.default = async function(configuration) {
  // configuration: SignOptions of @electron/osx-sign
  // { app, identity, platform, ... }
  if (configuration.identity == null) {
    throw new Error("No signing identity found")
  }
  const { execSync } = require("child_process")
  execSync(`codesign --force --deep --sign "${configuration.identity}" "${configuration.app}"`)
}
```

### Uploading Symbols to Sentry

`artifactPaths` in `afterAllArtifactBuild` lists the built artifacts, not debug symbols. Upload the symbols of a native module from its build directory, after it was rebuilt for the architecture:

```js
afterPack: async () => {
  const { execSync } = require("child_process")
  execSync("sentry-cli debug-files upload node_modules/my-native-module/build/Release", { stdio: "inherit" })
}
```

### Generating a Changelog File

```js
afterAllArtifactBuild: async (buildResult) => {
  const fs = require("fs")
  const changelogPath = `${buildResult.outDir}/CHANGELOG.txt`
  fs.writeFileSync(changelogPath, generateChangelog())
  return [changelogPath]   // include in publish
}
```

## Async and Error Handling

All hooks support async functions. If a hook throws an error, the build fails:

```js
afterPack: async (context) => {
  try {
    await doSomething()
  } catch (err) {
    console.error("afterPack failed:", err)
    throw err   // rethrow to fail the build
  }
}
```

## Debugging Hooks

Add `console.log` or `console.error` inside your hooks — output appears in the electron-builder terminal output.

Enable verbose electron-builder logging to see the full build lifecycle:

```bash
DEBUG=electron-builder electron-builder build
```

## Interface Reference

{!./app-builder-lib.Interface.Hooks.md!}
