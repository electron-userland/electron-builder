import { Arch } from "electron-builder"
import { directorySource, findUnusedAppFiles, warnAboutUnusedAppFiles } from "app-builder-lib/src/util/nativeBinaryVerifier.js"
import fse from "fs-extra"
import * as path from "path"
import { TmpDir } from "temp-file"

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

test("the check never fails the build: a package.json it cannot evaluate skips it", async ({ expect, tmpDir }) => {
  const resourcesDir = await tree(tmpDir, {
    // a non-string `cpu` entry, which npm rejects, makes the os/cpu comparison throw
    "app/node_modules/bad/package.json": { name: "bad", cpu: [null] },
    "app/node_modules/bad/build/Release/bad.node": bytes(10),
  })
  await expect(warnAboutUnusedAppFiles({ resourcesDir, platform: "linux", arch: Arch.x64 })).resolves.toBeUndefined()
})
