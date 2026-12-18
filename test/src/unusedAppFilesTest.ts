import { Arch, DIR_TARGET, log, Platform } from "electron-builder"
import { directorySource, findUnusedAppFiles, UNUSED_APP_FILES_WARNING_THRESHOLD, warnAboutUnusedAppFiles } from "app-builder-lib/src/util/nativeBinaryVerifier.js"
import fse from "fs-extra"
import * as path from "path"
import { TmpDir } from "temp-file"
import { afterEach, beforeEach, describe, test, vi } from "vitest"
import { appTwo } from "./helpers/packTester.js"

// Files the packed app ships but never loads: native binaries for another platform or arch, and source maps. Their content is never
// read, only their path, package and size.

beforeEach(() => {
  log.resetLimits()
})

afterEach(() => {
  vi.restoreAllMocks()
  log.resetLimits()
})

/** A minimal app.asar: the size pickle, the header pickle, then the file contents. */
function asar(files: Record<string, Buffer>): Buffer {
  const header: any = { files: {} }
  const contents: Buffer[] = []
  let offset = 0
  for (const [rel, data] of Object.entries(files)) {
    const parts = rel.split("/")
    let dir = header
    for (const part of parts.slice(0, -1)) {
      dir = dir.files[part] ??= { files: {} }
    }
    dir.files[parts[parts.length - 1]] = { size: data.length, offset: String(offset) }
    offset += data.length
    contents.push(data)
  }
  const json = Buffer.from(JSON.stringify(header))
  const padded = Math.ceil(json.length / 4) * 4
  const headerPickle = Buffer.alloc(8 + padded)
  headerPickle.writeUInt32LE(4 + padded, 0)
  headerPickle.writeInt32LE(json.length, 4)
  json.copy(headerPickle, 8)
  const sizePickle = Buffer.alloc(8)
  sizePickle.writeUInt32LE(4, 0)
  sizePickle.writeUInt32LE(headerPickle.length, 4)
  return Buffer.concat([sizePickle, headerPickle, ...contents])
}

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
})

describe("warnAboutUnusedAppFiles", () => {
  // the warnings are what this pass produces; `log.warn` sees only what the once-per-key limit lets through
  function captureWarnings() {
    const warnings: Array<{ fields: any; message: string }> = []
    vi.spyOn(log, "warn").mockImplementation(((fields: any, message: string) => warnings.push({ fields, message })) as any)
    return warnings
  }

  const MB = UNUSED_APP_FILES_WARNING_THRESHOLD
  const linuxX64 = { platform: "linux" as const, arch: Arch.x64 }

  test("stays quiet below the threshold", async ({ expect, tmpDir }) => {
    const warnings = captureWarnings()
    const resourcesDir = await tree(tmpDir, {
      "app.asar.unpacked/node_modules/foo/prebuilds/win32-x64/foo.node": bytes(MB - 1),
      "app/dist/main.js.map": bytes(MB - 1),
    })
    await warnAboutUnusedAppFiles({ resourcesDir, ...linuxX64 })
    expect(warnings).toEqual([])
  })

  test("warns per category at the threshold, naming the largest packages, for files in app.asar and on disk", async ({ expect, tmpDir }) => {
    const warnings = captureWarnings()
    const resourcesDir = await tree(tmpDir, {
      "app.asar": asar({
        "package.json": Buffer.from("{}"),
        "dist/main.js.map": bytes(MB),
      }),
      "app.asar.unpacked/node_modules/foo/prebuilds/win32-x64/foo.node": bytes(MB / 2),
      "app.asar.unpacked/node_modules/foo/prebuilds/darwin-arm64/foo.node": bytes(MB / 2),
    })
    await warnAboutUnusedAppFiles({ resourcesDir, ...linuxX64 })

    expect(warnings).toHaveLength(2)
    const [binaries, maps] = warnings
    expect(binaries.fields).toMatchObject({ size: "1.0 MB", files: 2, largest: ["node_modules/foo (1.0 MB)"] })
    expect(binaries.message).toContain("another platform or arch than linux x64")
    // the example excludes the other platforms' prebuilds, never the target's own
    expect(binaries.fields.solution).toContain("`!**/prebuilds/{darwin,win32}-*/**`")
    expect(binaries.fields.solution).toContain("`fileOptions.files`")
    expect(maps.fields).toMatchObject({ size: "1.0 MB", files: 1, largest: ["dist/main.js.map (1.0 MB)"] })
    // only the extensions that were counted, next to the entries the list already has
    expect(maps.fields.solution).toContain('["default", "js.map", "mjs.map", "cjs.map", "css.map"]')
    for (const { fields } of warnings) {
      expect(fields.docs).toBe("https://www.electron.build/docs/file-patterns#files-the-app-never-loads")
    }
  })

  test("names the five largest packages, largest first", async ({ expect, tmpDir }) => {
    const warnings = captureWarnings()
    const sizes = { a: 3, b: 6, c: 1, d: 5, e: 2, f: 4 }
    const resourcesDir = await tree(
      tmpDir,
      Object.fromEntries(Object.entries(sizes).map(([name, size]) => [`app/node_modules/${name}/prebuilds/win32-x64/${name}.node`, bytes((size * MB) / 2)]))
    )
    await warnAboutUnusedAppFiles({ resourcesDir, ...linuxX64 })
    expect(warnings).toHaveLength(1)
    expect(warnings[0].fields.largest).toEqual([
      "node_modules/b (3.0 MB)",
      "node_modules/d (2.5 MB)",
      "node_modules/f (2.0 MB)",
      "node_modules/a (1.5 MB)",
      "node_modules/e (1.0 MB)",
    ])
  })

  test("universal is not checked directly (each slice is checked before the merge)", async ({ expect, tmpDir }) => {
    const warnings = captureWarnings()
    const resourcesDir = await tree(tmpDir, { "app/dist/main.js.map": bytes(MB) })
    await warnAboutUnusedAppFiles({ resourcesDir, platform: "darwin", arch: Arch.universal })
    expect(warnings).toEqual([])
  })

  // MacPackager packs each slice of a universal build with the arch filter off, so both carry both arches' binaries
  const universalSliceTree = {
    "app.asar.unpacked/node_modules/foo/prebuilds/darwin-x64/foo.node": bytes(MB),
    "app.asar.unpacked/node_modules/foo/prebuilds/darwin-arm64/foo.node": bytes(MB),
    "app.asar.unpacked/node_modules/@img/sharp-darwin-x64/package.json": { name: "@img/sharp-darwin-x64", os: ["darwin"], cpu: ["x64"] },
    "app.asar.unpacked/node_modules/@img/sharp-darwin-x64/lib/sharp.node": bytes(MB),
    "app.asar.unpacked/node_modules/@img/sharp-darwin-arm64/package.json": { name: "@img/sharp-darwin-arm64", os: ["darwin"], cpu: ["arm64"] },
    "app.asar.unpacked/node_modules/@img/sharp-darwin-arm64/lib/sharp.node": bytes(MB),
  }

  test("a universal slice loads the binaries of both macOS arches", async ({ expect, tmpDir }) => {
    const warnings = captureWarnings()
    const resourcesDir = await tree(tmpDir, universalSliceTree)
    await warnAboutUnusedAppFiles({ resourcesDir, platform: "darwin", arch: Arch.x64, universalSlice: true })
    await warnAboutUnusedAppFiles({ resourcesDir, platform: "darwin", arch: Arch.arm64, universalSlice: true })
    expect(warnings).toEqual([])

    // the same tree as a single-arch build: the other arch's binaries are never loaded
    await warnAboutUnusedAppFiles({ resourcesDir, platform: "darwin", arch: Arch.x64 })
    expect(warnings).toHaveLength(1)
    expect(warnings[0].fields.files).toBe(2)
    expect([...warnings[0].fields.largest].sort()).toEqual(["node_modules/@img/sharp-darwin-arm64 (1.0 MB)", "node_modules/foo (1.0 MB)"])
  })

  test("a universal slice still reports another platform's binaries, once for both slices", async ({ expect, tmpDir }) => {
    const warnings = captureWarnings()
    const resourcesDir = await tree(tmpDir, { ...universalSliceTree, "app.asar.unpacked/node_modules/foo/prebuilds/win32-x64/foo.node": bytes(MB) })
    await warnAboutUnusedAppFiles({ resourcesDir, platform: "darwin", arch: Arch.x64, universalSlice: true })
    await warnAboutUnusedAppFiles({ resourcesDir, platform: "darwin", arch: Arch.arm64, universalSlice: true })
    expect(warnings).toHaveLength(1)
    expect(warnings[0].fields).toMatchObject({ files: 1, largest: ["node_modules/foo (1.0 MB)"] })
    expect(warnings[0].message).toContain("another platform or arch than darwin universal")
    expect(warnings[0].fields.solution).toContain("`!**/prebuilds/{linux,win32}-*/**`")
  })

  test("each target reports its own binaries; source maps are reported once", async ({ expect, tmpDir }) => {
    const warnings = captureWarnings()
    const resourcesDir = await tree(tmpDir, {
      "app/node_modules/foo/prebuilds/linux-arm64/foo.node": bytes(MB),
      "app/node_modules/foo/prebuilds/linux-x64/foo.node": bytes(2 * MB),
      "app/dist/main.js.map": bytes(MB),
    })
    await warnAboutUnusedAppFiles({ resourcesDir, platform: "linux", arch: Arch.x64 })
    await warnAboutUnusedAppFiles({ resourcesDir, platform: "linux", arch: Arch.arm64 })
    await warnAboutUnusedAppFiles({ resourcesDir, platform: "linux", arch: Arch.arm64 })
    expect(warnings.map(it => [it.message.replace(/;.*/, ""), it.fields.size])).toEqual([
      ["the packaged app ships native binaries built for another platform or arch than linux x64", "1.0 MB"],
      ["the packaged app ships source maps", "1.0 MB"],
      ["the packaged app ships native binaries built for another platform or arch than linux arm64", "2.0 MB"],
    ])
  })

  test("never fails the build: a package.json it cannot evaluate skips the check", async ({ expect, tmpDir }) => {
    const warnings = captureWarnings()
    const resourcesDir = await tree(tmpDir, {
      // a non-string `cpu` entry, which npm rejects, makes the os/cpu comparison throw
      "app/node_modules/bad/package.json": { name: "bad", cpu: [null] },
      "app/node_modules/bad/build/Release/bad.node": bytes(MB),
    })
    await expect(warnAboutUnusedAppFiles({ resourcesDir, ...linuxX64 })).resolves.toBeUndefined()
    expect(warnings).toEqual([])
  })
})

// the pass runs on every pack: without the call in PlatformPackager.doPack nothing is reported
test("a pack reports the other-platform binaries it ships", async ({ expect }) => {
  const warn = vi.spyOn(log, "warn")
  await appTwo(
    expect,
    { targets: Platform.LINUX.createTarget(DIR_TARGET, Arch.x64) },
    {
      projectDirCreated: projectDir => fse.outputFile(path.join(projectDir, "app", "native", "prebuilds", "win32-x64", "addon.node"), bytes(UNUSED_APP_FILES_WARNING_THRESHOLD)),
    }
  )
  const reported = warn.mock.calls.filter(call => String(call[1]).includes("another platform or arch than linux x64"))
  expect(reported).toHaveLength(1)
  expect(reported[0][0]).toMatchObject({ size: "1.0 MB", files: 1, largest: ["native/prebuilds/win32-x64/addon.node (1.0 MB)"] })
})

// the real universal path: the x64 and the arm64 slice are each packed through doPack, which runs the pass on each before they are merged
test.skipIf(process.platform !== "darwin")("a universal pack reports another platform's binaries once, and neither macOS arch's", async ({ expect }) => {
  const warn = vi.spyOn(log, "warn")
  await appTwo(
    expect,
    { targets: Platform.MAC.createTarget(DIR_TARGET, Arch.universal) },
    {
      projectDirCreated: async projectDir => {
        for (const name of ["darwin-x64", "darwin-arm64", "win32-x64"]) {
          await fse.outputFile(path.join(projectDir, "app", "native", "prebuilds", name, "addon.node"), bytes(UNUSED_APP_FILES_WARNING_THRESHOLD))
        }
      },
    }
  )
  const reported = warn.mock.calls.filter(call => String(call[1]).includes("another platform or arch than"))
  expect(reported).toHaveLength(1)
  expect(String(reported[0][1])).toContain("another platform or arch than darwin universal")
  expect(reported[0][0]).toMatchObject({ size: "1.0 MB", files: 1, largest: ["native/prebuilds/win32-x64/addon.node (1.0 MB)"] })
})
