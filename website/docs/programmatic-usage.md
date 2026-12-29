---
title: "Programmatic Usage"
---

{!./partials/_upgrading-from-v26.md!}

:::note
**Node.js >=22.12.0 required.** electron-builder v27 ships as native ESM. CJS `require()` continues to work on Node >=22.12 via Node's stable `require(esm)` support.
:::

The example below uses ESM syntax (recommended). A CJS equivalent is shown at the bottom.

```javascript
import { build, Platform } from "electron-builder"

/**
* @type {import('electron-builder').Configuration}
* @see https://www.electron.build/configuration
*/
const options = {
  protocols: {
    name: "Your Deeplink Example",
    // Don't forget to set `MimeType: "x-scheme-handler/yourdeeplink"` for `linux.desktop` entry!
    schemes: [
      "yourdeeplink"
    ]
  },

  // "store” | “normal” | "maximum". - For testing builds, using 'store' can significantly reduce build time.
  compression: "normal",
  removePackageScripts: true,

  afterSign: async (context) => {
    // Mac releases require hardening+notarization: https://developer.apple.com/documentation/xcode/notarizing_macos_software_before_distribution
    if (!isDebug && context.electronPlatformName === "darwin") {
      await notarizeMac(context)
    }
  },
  artifactBuildStarted: (context) => {
    identifyLinuxPackage(context)
  },
  afterAllArtifactBuild: (buildResult) => {
    return stampArtifacts(buildResult)
  },

  directories: {
    output: "dist/artifacts/local",
    buildResources: "installer/resources"
  },
  fileOptions: {
    files: [
      "out"
    ],
    extraFiles: [
      {
        from: "build/Release",
        to: nodeAddonDir,
        filter: "*.node"
      }
    ],
  },

  win: {
    target: 'nsis'
  },
  nsis: {
    deleteAppDataOnUninstall: true,
    include: "installer/win/nsis-installer.nsh"
  },

  mac: {
    target: 'dmg',
    sign: {
      hardenedRuntime: true,
    },
    extendInfo: {
      NSAppleEventsUsageDescription: 'Let me use Apple Events.',
      NSCameraUsageDescription: 'Let me use the camera.',
      NSScreenCaptureDescription: 'Let me take screenshots.',
    }
  },
  dmg: {
    background: "installer/mac/dmg-background.png",
    iconSize: 100,
    contents: [
      {
        x: 255,
        y: 85,
        type: "file"
      },
      {
        x: 253,
        y: 325,
        type: "link",
        path: "/Applications"
      }
    ],
    window: {
      width: 500,
      height: 500
    }
  },

  linux: {
    desktop: {
      StartupNotify: "false",
      Encoding: "UTF-8",
      MimeType: "x-scheme-handler/yourdeeplink"
    },
    target: ["AppImage", "rpm", "deb", "pacman"]
  },
  deb: {
    priority: "optional",
    afterInstall:"installer/linux/after-install.tpl",
  },
  rpm: {
    fpm: ["--before-install", "installer/linux/before-install.tpl"],
    afterInstall:"installer/linux/after-install.tpl",
  }
};

// Promise is returned
const result = await build({
  targets: Platform.MAC.createTarget(),
  config: options
})
console.log(JSON.stringify(result))
```

**CJS equivalent (Node >=22.12.0):**
```javascript
const { build, Platform } = require("electron-builder")

build({
  targets: Platform.MAC.createTarget(),
  config: { /* options */ },
})
  .then((result) => console.log(JSON.stringify(result)))
  .catch((error) => console.error(error))
```

## Publishing {#publishing}

`build()` publishes only when it is given a publish policy, like the `--publish` CLI flag: pass `publish: "always"` (or `"onTag"`, `"onTagOrDraft"`, `"never"`) next to `targets` and `config`, e.g. `await build({ targets: Platform.MAC.createTarget(), config: options, publish: "always" })`. The `publish` key inside `config` only selects the providers (see [Publish](./publish.md)).

## Upgrading from electron-builder 26

If the `config` you pass to `build()` was written for electron-builder 26, run `electron-builder migrate-schema --config <path to this script>` (`--dry-run` to preview). It rewrites the object passed as `config`, written inline or in a variable declared in the script, as it rewrites a config file, and reports what it cannot read with the changes to make by hand. A build that finds removed or moved options fails with one message that names each of them and links its section of [v27 Config Changes](./migration/v27-config-changes.md), with two exceptions: flat `files` / `extraResources` / `extraFiles` keys are applied as their `fileOptions` counterparts with a warning, and a bare `sign: null` in `mac`, `mas` or `masDev` (electron-builder 26: "no custom signer") skips signing with a warning. See [Step 1 of the migration walkthrough](./migration/v26-to-v27.md#step-1-run-the-automated-migrator).
