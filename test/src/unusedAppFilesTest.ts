import { Arch, log } from "builder-util"
import { directorySource, findUnusedAppFiles, UNUSED_APP_FILES_WARNING_THRESHOLD, warnAboutUnusedAppFiles } from "app-builder-lib/src/util/nativeBinaryVerifier.js"
import fse from "fs-extra"
import * as path from "path"
import { TmpDir } from "temp-file"
import { afterEach, describe, test, vi } from "vitest"

// Files the packed app ships but never loads: native binaries for another platform or arch, and source maps. Their content is never
// read, only their path, package and size.

afterEach(() => {
  vi.restoreAllMocks()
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

    const unused = await findUnusedAppFiles([directorySource(root, "app")], "linux", "x64")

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
    expect((await findUnusedAppFiles([directorySource(root, "app")], "darwin", "arm64")).otherTargetBinaries).toEqual([])
  })
})

describe("warnAboutUnusedAppFiles", () => {
  function captureWarnings() {
    const warnings: Array<{ key: string; fields: any; message: string }> = []
    vi.spyOn(log, "once").mockImplementation(((key: string) => ({ warn: (fields: any, message: string) => warnings.push({ key, fields, message }) })) as any)
    return warnings
  }

  const linuxX64 = { platform: "linux" as const, arch: Arch.x64 }

  test("stays quiet below the threshold", async ({ expect, tmpDir }) => {
    const warnings = captureWarnings()
    const resourcesDir = await tree(tmpDir, {
      "app.asar.unpacked/node_modules/foo/prebuilds/win32-x64/foo.node": bytes(UNUSED_APP_FILES_WARNING_THRESHOLD - 1),
      "app/dist/main.js.map": bytes(UNUSED_APP_FILES_WARNING_THRESHOLD - 1),
    })
    await warnAboutUnusedAppFiles({ resourcesDir, ...linuxX64 })
    expect(warnings).toEqual([])
  })

  test("warns per category at the threshold, naming the largest packages, for files in app.asar and on disk", async ({ expect, tmpDir }) => {
    const warnings = captureWarnings()
    const half = UNUSED_APP_FILES_WARNING_THRESHOLD / 2
    const resourcesDir = await tree(tmpDir, {
      "app.asar": asar({
        "package.json": Buffer.from("{}"),
        "dist/main.js.map": bytes(UNUSED_APP_FILES_WARNING_THRESHOLD),
      }),
      "app.asar.unpacked/node_modules/foo/prebuilds/win32-x64/foo.node": bytes(half),
      "app.asar.unpacked/node_modules/foo/prebuilds/darwin-arm64/foo.node": bytes(half),
    })
    await warnAboutUnusedAppFiles({ resourcesDir, ...linuxX64 })

    expect(warnings.map(it => it.key)).toEqual(["unused-app-files-binaries", "unused-app-files-source-maps"])
    const [binaries, maps] = warnings
    expect(binaries.fields).toMatchObject({ size: "1.0 MB", files: 2, largest: ["node_modules/foo (1.0 MB)"] })
    expect(binaries.message).toContain("another platform or arch than linux x64")
    expect(maps.fields).toMatchObject({ size: "1.0 MB", files: 1, largest: ["dist/main.js.map (1.0 MB)"] })
    for (const { fields } of warnings) {
      expect(fields.docs).toBe("https://www.electron.build/docs/file-patterns#files-the-app-never-loads")
    }
  })

  test("universal is not checked directly (each slice is checked before the merge)", async ({ expect, tmpDir }) => {
    const warnings = captureWarnings()
    const resourcesDir = await tree(tmpDir, { "app/dist/main.js.map": bytes(UNUSED_APP_FILES_WARNING_THRESHOLD) })
    await warnAboutUnusedAppFiles({ resourcesDir, platform: "darwin", arch: Arch.universal })
    expect(warnings).toEqual([])
  })
})
