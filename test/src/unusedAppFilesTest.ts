import { Arch, DIR_TARGET, log, Platform } from "electron-builder"
import { directorySource, findUnusedAppFiles, warnAboutUnusedAppFiles } from "app-builder-lib/src/util/nativeBinaryVerifier.js"
import fse from "fs-extra"
import * as path from "path"
import { TmpDir } from "temp-file"
import { afterEach, beforeEach, describe, test } from "vitest"
import { dynamicImport } from "app-builder-lib/src/util/dynamicImport"
import { appTwo } from "./helpers/packTester.js"

// Files the packed app ships but never loads: native binaries for another platform or arch, and source maps. Their content is never
// read, only their path, package and size.

async function tree(tmpDir: TmpDir, files: Record<string, Buffer | object>): Promise<string> {
  const root = await tmpDir.getTempDir({ prefix: "unused-app-files" })
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel)
    await fse.ensureDir(path.dirname(file))
    await fse.writeFile(file, Buffer.isBuffer(content) ? content : JSON.stringify(content))
  }
  return root
}

const bytes = (size: number) => Buffer.alloc(size, 1)

describe("findUnusedAppFiles", () => {
  test("lists native binaries declared for another target, by path or by package, and source maps", async ({ expect, tmpDir }) => {
    const root = await tree(tmpDir, {
      // prebuildify layout: only the linux-x64 one is loaded
      "node_modules/foo/prebuilds/linux-x64/foo.node": bytes(10),
      "node_modules/foo/prebuilds/darwin-arm64/foo.node": bytes(11),
      "node_modules/foo/prebuilds/win32-x64/foo.node": bytes(12),
      // optional platform packages: the package.json `os`/`cpu` decides
      "node_modules/@img/sharp-linux-x64/package.json": { name: "@img/sharp-linux-x64", os: ["linux"], cpu: ["x64"] },
      "node_modules/@img/sharp-linux-x64/lib/sharp.node": bytes(13),
      "node_modules/@img/sharp-linux-arm64/package.json": { name: "@img/sharp-linux-arm64", os: ["linux"], cpu: ["arm64"] },
      "node_modules/@img/sharp-linux-arm64/lib/libvips.so.42": bytes(14),
      // no declaration: loaded, so not unused (verifyNativeBinaries checks its header)
      "node_modules/baz/build/Release/baz.node": bytes(15),
      // the app's own addon, outside node_modules and without a platform directory
      "native/app.node": bytes(21),
      // extensionless: not considered
      "node_modules/tool/bin/darwin-arm64/tool": bytes(16),
      // source maps, and a data file that only ends in .map
      "dist/main.js.map": bytes(17),
      "dist/worker.mjs.map": bytes(18),
      "dist/style.css.map": bytes(19),
      "assets/world.map": bytes(20),
      "dist/empty.js.map": bytes(0),
    })

    const unused = await findUnusedAppFiles([directorySource(root, "app")], "linux", ["x64"])

    expect([...unused.otherTargetBinaries].sort((a, b) => a.file.localeCompare(b.file))).toEqual([
      { file: "app/node_modules/@img/sharp-linux-arm64/lib/libvips.so.42", size: 14 },
      { file: "app/node_modules/foo/prebuilds/darwin-arm64/foo.node", size: 11 },
      { file: "app/node_modules/foo/prebuilds/win32-x64/foo.node", size: 12 },
    ])
    // an empty map costs nothing
    expect([...unused.sourceMaps].sort((a, b) => a.file.localeCompare(b.file))).toEqual([
      { file: "app/dist/main.js.map", size: 17 },
      { file: "app/dist/style.css.map", size: 19 },
      { file: "app/dist/worker.mjs.map", size: 18 },
    ])
  })

  test("a universal prebuild is used by either macOS arch", async ({ expect, tmpDir }) => {
    const root = await tree(tmpDir, { "node_modules/foo/prebuilds/darwin-x64+arm64/foo.node": bytes(10) })
    expect((await findUnusedAppFiles([directorySource(root, "app")], "darwin", ["arm64"])).otherTargetBinaries).toEqual([])
  })

  test("an .exe for another arch is counted, except in a Windows build, which may still run it", async ({ expect, tmpDir }) => {
    const root = await tree(tmpDir, {
      "node_modules/tool/bin/win32-x64/tool.exe": bytes(10),
      "node_modules/tool/bin/win32-x64/tool.dll": bytes(11),
    })
    const files = async (platform: NodeJS.Platform) => (await findUnusedAppFiles([directorySource(root, "app")], platform, ["arm64"])).otherTargetBinaries.map(it => it.file).sort()
    expect(await files("win32")).toEqual(["app/node_modules/tool/bin/win32-x64/tool.dll"])
    expect(await files("linux")).toEqual(["app/node_modules/tool/bin/win32-x64/tool.dll", "app/node_modules/tool/bin/win32-x64/tool.exe"])
  })

  // MacPackager packs each slice of a universal build with the arch filter off, so both carry both arches' binaries
  test("a slice of a universal build loads the binaries of both macOS arches, a single-arch build only its own", async ({ expect, tmpDir }) => {
    const root = await tree(tmpDir, {
      "node_modules/foo/prebuilds/darwin-x64/foo.node": bytes(10),
      "node_modules/foo/prebuilds/darwin-arm64/foo.node": bytes(11),
      "node_modules/foo/prebuilds/win32-x64/foo.node": bytes(12),
      "node_modules/@img/sharp-darwin-x64/package.json": { name: "@img/sharp-darwin-x64", os: ["darwin"], cpu: ["x64"] },
      "node_modules/@img/sharp-darwin-x64/lib/sharp.node": bytes(13),
      "node_modules/@img/sharp-darwin-arm64/package.json": { name: "@img/sharp-darwin-arm64", os: ["darwin"], cpu: ["arm64"] },
      "node_modules/@img/sharp-darwin-arm64/lib/sharp.node": bytes(14),
    })
    const files = async (cpus: Array<string>) => (await findUnusedAppFiles([directorySource(root, "app")], "darwin", cpus)).otherTargetBinaries.map(it => it.file).sort()
    expect(await files(["x64", "arm64"])).toEqual(["app/node_modules/foo/prebuilds/win32-x64/foo.node"])
    expect(await files(["x64"])).toEqual([
      "app/node_modules/@img/sharp-darwin-arm64/lib/sharp.node",
      "app/node_modules/foo/prebuilds/darwin-arm64/foo.node",
      "app/node_modules/foo/prebuilds/win32-x64/foo.node",
    ])
  })
})

// the notices are the feature here: whether one was logged is read from its once-per-process limit, not from a spy on log
describe("warnAboutUnusedAppFiles", () => {
  const MB = 1024 * 1024
  const SOURCE_MAPS = "unused-app-files-source-maps"
  const binaries = (target: string) => `unused-app-files-binaries:${target}`
  const TARGETS = ["linux x64", "darwin x64", "darwin arm64", "darwin universal"]
  const reported = () => [SOURCE_MAPS, ...TARGETS.map(binaries)].filter(it => log.once(it).isExhausted)

  beforeEach(() => log.resetLimits())
  afterEach(() => log.resetLimits())

  const linuxX64 = { platform: "linux" as const, arch: Arch.x64 }

  test("reports nothing below 1 MB per category", async ({ expect, tmpDir }) => {
    const resourcesDir = await tree(tmpDir, {
      "app.asar.unpacked/node_modules/foo/prebuilds/win32-x64/foo.node": bytes(MB - 1),
      "app/dist/main.js.map": bytes(MB - 1),
    })
    await warnAboutUnusedAppFiles({ resourcesDir, ...linuxX64 })
    expect(reported()).toEqual([])
  })

  test("reports each category from 1 MB on, added up over its files", async ({ expect, tmpDir }) => {
    const binariesOnly = await tree(tmpDir, {
      "app.asar.unpacked/node_modules/foo/prebuilds/win32-x64/foo.node": bytes(MB / 2),
      "app/node_modules/foo/prebuilds/darwin-arm64/foo.node": bytes(MB / 2),
      "app/dist/main.js.map": bytes(MB - 1),
    })
    await warnAboutUnusedAppFiles({ resourcesDir: binariesOnly, ...linuxX64 })
    expect(reported()).toEqual([binaries("linux x64")])

    log.resetLimits()
    await warnAboutUnusedAppFiles({ resourcesDir: await tree(tmpDir, { "app/dist/main.js.map": bytes(MB) }), ...linuxX64 })
    expect(reported()).toEqual([SOURCE_MAPS])
  })

  test("counts the files inside app.asar", async ({ expect, tmpDir }) => {
    const app = await tree(tmpDir, { "package.json": {}, "dist/main.js.map": bytes(MB), "native/prebuilds/win32-x64/addon.node": bytes(MB) })
    const resourcesDir = await tmpDir.getTempDir({ prefix: "unused-app-files" })
    await fse.ensureDir(resourcesDir)
    const { createPackage } = await dynamicImport<{ createPackage(src: string, dest: string): Promise<void> }>("@electron/asar")
    await createPackage(app, path.join(resourcesDir, "app.asar"))
    await warnAboutUnusedAppFiles({ resourcesDir, ...linuxX64 })
    expect(reported()).toEqual([SOURCE_MAPS, binaries("linux x64")])
  })

  test("a universal slice counts the binaries of both macOS arches as loaded, but not another platform's", async ({ expect, tmpDir }) => {
    const bothArches = {
      "app/node_modules/foo/prebuilds/darwin-x64/foo.node": bytes(MB),
      "app/node_modules/foo/prebuilds/darwin-arm64/foo.node": bytes(MB),
    }
    const resourcesDir = await tree(tmpDir, bothArches)
    await warnAboutUnusedAppFiles({ resourcesDir, platform: "darwin", arch: Arch.x64, universalSlice: true })
    expect(reported()).toEqual([])
    // the same files in a single-arch build
    await warnAboutUnusedAppFiles({ resourcesDir, platform: "darwin", arch: Arch.x64 })
    expect(reported()).toEqual([binaries("darwin x64")])

    log.resetLimits()
    const withWindows = await tree(tmpDir, { ...bothArches, "app/node_modules/foo/prebuilds/win32-x64/foo.node": bytes(MB) })
    await warnAboutUnusedAppFiles({ resourcesDir: withWindows, platform: "darwin", arch: Arch.arm64, universalSlice: true })
    expect(reported()).toEqual([binaries("darwin universal")])
  })

  test("the merged universal app is not checked: each slice is, before the merge", async ({ expect, tmpDir }) => {
    await warnAboutUnusedAppFiles({ resourcesDir: await tree(tmpDir, { "app/dist/main.js.map": bytes(MB) }), platform: "darwin", arch: Arch.universal })
    expect(reported()).toEqual([])
  })

  test("never fails the build: a package.json it cannot evaluate skips the check", async ({ expect, tmpDir }) => {
    const resourcesDir = await tree(tmpDir, {
      // a non-string `cpu` entry, which npm rejects, makes the os/cpu comparison throw
      "app/node_modules/bad/package.json": { name: "bad", cpu: [null] },
      "app/node_modules/bad/build/Release/bad.node": bytes(MB),
      "app/dist/main.js.map": bytes(MB),
    })
    await warnAboutUnusedAppFiles({ resourcesDir, ...linuxX64 })
    expect(reported()).toEqual([])
  })

  const packWith = (prebuilds: Array<string>) => ({
    projectDirCreated: async (projectDir: string) => {
      for (const name of prebuilds) {
        await fse.outputFile(path.join(projectDir, "app", "native", "prebuilds", name, "addon.node"), bytes(MB))
      }
    },
  })

  // without the call in PlatformPackager.doPack nothing is reported
  test.skipIf(process.platform === "win32")("a pack is checked", async ({ expect }) => {
    await appTwo(expect, { targets: Platform.LINUX.createTarget(DIR_TARGET, Arch.x64) }, packWith(["win32-x64"]))
    expect(reported()).toEqual([binaries("linux x64")])
  })

  // each slice is packed through doPack, which has to pass `universalSlice`
  test.skipIf(process.platform !== "darwin")("a universal pack is checked as one target", async ({ expect }) => {
    await appTwo(expect, { targets: Platform.MAC.createTarget(DIR_TARGET, Arch.universal) }, packWith(["darwin-x64", "darwin-arm64", "win32-x64"]))
    expect(reported()).toEqual([binaries("darwin universal")])
  })
})
