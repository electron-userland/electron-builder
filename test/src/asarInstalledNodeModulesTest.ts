import { dynamicImport } from "app-builder-lib/src/util/dynamicImport"
import { createHash } from "crypto"
import * as fs from "fs/promises"
import * as path from "path"
import * as tar from "tar"
import { compareAsarWithInstalledNodeModules } from "./helpers/asarVerifier"

type Asar = { createPackage(src: string, dest: string): Promise<void> }
const asar = () => dynamicImport<Asar>("@electron/asar")

const fullLib = "module.exports = 1\n".repeat(80)
const shortLib = fullLib.slice(0, 160)
// as long as the complete file, with different content
const otherLib = fullLib.replace("1", "2")
const longLib = fullLib + "module.exports = 1\n"
const facts = (data: string) => ({ size: data.length, sha256: createHash("sha256").update(data).digest("hex") })
const asarFacts = (data: string) => ({ ...facts(data), headerIntegrity: facts(data).sha256 })
const full = facts(fullLib)
const short = facts(shortLib)
const other = facts(otherLib)
const shortAsar = asarFacts(shortLib)
const fullAsar = asarFacts(fullLib)

async function write(file: string, data: string) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}

// An installed app with an unscoped and a scoped package and the yarn 1 cache entries they were copied from, each with the `.yarn-tarball.tgz`
// of the complete package. `pkg/lib.js` is `packed` in the asar, `disk` in the install and `cache` in the cache entry. The asar has a
// rewritten `pkg/package.json`, as packing writes it.
async function setup(tmp: string, lib: { packed: string; disk: string; cache: string }) {
  const appDir = path.join(tmp, "app")
  const cacheDir = path.join(tmp, "yarn-cache")
  const packages: Array<{ name: string; version: string; files: Record<string, string> }> = [
    { name: "pkg", version: "1.0.0", files: { "lib.js": fullLib } },
    { name: "@scope/other", version: "2.0.0", files: { "index.js": "module.exports = 2\n" } },
  ]
  await write(path.join(appDir, "index.js"), "require('pkg')\n")
  for (const { name, version, files } of packages) {
    const contents = { "package.json": JSON.stringify({ name, version }), ...files }
    const cachePackageDir = path.join(cacheDir, "v6", `npm-${name.replace("/", "-")}-${version}-0123abcd-integrity`, "node_modules", name)
    const tarballSrc = path.join(tmp, "tarball-src", name)
    for (const [file, data] of Object.entries(contents)) {
      await write(path.join(appDir, "node_modules", name, file), data)
      await write(path.join(cachePackageDir, file), data)
      await write(path.join(tarballSrc, "package", file), data)
    }
    await tar.c({ gzip: true, file: path.join(cachePackageDir, ".yarn-tarball.tgz"), cwd: tarballSrc }, ["package"])
  }
  const appLib = path.join(appDir, "node_modules", "pkg", "lib.js")
  const appPackageJson = path.join(appDir, "node_modules", "pkg", "package.json")
  const installedPackageJson = await fs.readFile(appPackageJson, "utf8")
  await fs.writeFile(appLib, lib.packed)
  await fs.writeFile(appPackageJson, JSON.stringify({ name: "pkg", version: "1.0.0" }, null, 2))
  const resourceDir = path.join(tmp, "resources")
  await fs.mkdir(resourceDir)
  await (await asar()).createPackage(appDir, path.join(resourceDir, "app.asar"))
  await fs.writeFile(appLib, lib.disk)
  await fs.writeFile(appPackageJson, installedPackageJson)
  await fs.writeFile(path.join(cacheDir, "v6", "npm-pkg-1.0.0-0123abcd-integrity", "node_modules", "pkg", "lib.js"), lib.cache)
  return { appDir, cacheDir, resourceDir }
}

const libMismatch = (verdict: string, asar: object, disk: object, yarnCache: object | null, yarnTarball: object | null = full) => ({
  compared: 4,
  missingOnDisk: [],
  uncheckedCacheEntries: [],
  mismatches: [{ file: "node_modules/pkg/lib.js", verdict, asar, disk, yarnCache, yarnTarball }],
})

test("an asar packed from the complete install matches it, apart from the package.json packing rewrites", async ({ expect, tmpDir }) => {
  const { appDir, cacheDir, resourceDir } = await setup(await tmpDir.getTempDir({ prefix: "asar-install" }), { packed: fullLib, disk: fullLib, cache: fullLib })

  expect(await compareAsarWithInstalledNodeModules(resourceDir, appDir, cacheDir)).toEqual({ compared: 4, missingOnDisk: [], uncheckedCacheEntries: [], mismatches: [] })
})

test("an asar entry shorter than the complete file on disk is reported as packing reading it short", async ({ expect, tmpDir }) => {
  const { appDir, cacheDir, resourceDir } = await setup(await tmpDir.getTempDir({ prefix: "asar-install" }), { packed: shortLib, disk: fullLib, cache: fullLib })

  expect(await compareAsarWithInstalledNodeModules(resourceDir, appDir, cacheDir)).toEqual(
    libMismatch("packing read it short (the file on disk, which matches yarn's cache copy, is longer than the asar entry)", shortAsar, full, full)
  )
  // without a yarn cache to compare with, the disk alone is the reference
  expect((await compareAsarWithInstalledNodeModules(resourceDir, appDir, null)).mismatches.map(it => it.verdict)).toEqual([
    "packing read it short (the file on disk is longer than the asar entry)",
  ])
})

test("a file the install wrote shorter than yarn's cache copy is reported as the install writing it short", async ({ expect, tmpDir }) => {
  const { appDir, cacheDir, resourceDir } = await setup(await tmpDir.getTempDir({ prefix: "asar-install" }), { packed: shortLib, disk: shortLib, cache: fullLib })

  expect(await compareAsarWithInstalledNodeModules(resourceDir, appDir, cacheDir)).toEqual(
    libMismatch("install wrote it short (the file on disk is shorter than yarn's cache copy, the asar entry matches the disk)", shortAsar, short, full)
  )
  // without a yarn cache to compare with, an asar entry that matches the short file on disk is not a mismatch
  expect((await compareAsarWithInstalledNodeModules(resourceDir, appDir, null)).mismatches).toEqual([])
})

test("a file on disk that differs from the asar entry and yarn's cache copy, which agree, is reported as changed after packing", async ({ expect, tmpDir }) => {
  const { appDir, cacheDir, resourceDir } = await setup(await tmpDir.getTempDir({ prefix: "asar-install" }), { packed: fullLib, disk: shortLib, cache: fullLib })

  expect(await compareAsarWithInstalledNodeModules(resourceDir, appDir, cacheDir)).toEqual(
    libMismatch("the file on disk changed after packing (the asar entry matches yarn's cache copy, the disk differs)", fullAsar, short, full)
  )
})

test("a cache copy shorter than the file in its tarball is reported as a short cache entry, even when the install and the asar agree with it", async ({ expect, tmpDir }) => {
  const { appDir, cacheDir, resourceDir } = await setup(await tmpDir.getTempDir({ prefix: "asar-install" }), { packed: shortLib, disk: shortLib, cache: shortLib })

  expect(await compareAsarWithInstalledNodeModules(resourceDir, appDir, cacheDir)).toEqual(
    libMismatch("yarn's cache entry is short (the cache copy is shorter than the file in its .yarn-tarball.tgz)", shortAsar, short, short)
  )
})

test("a cache copy as long as the file in its tarball but different is reported as a differing cache entry, ahead of the install differing from it", async ({ expect, tmpDir }) => {
  const { appDir, cacheDir, resourceDir } = await setup(await tmpDir.getTempDir({ prefix: "asar-install" }), { packed: fullLib, disk: fullLib, cache: otherLib })

  expect(await compareAsarWithInstalledNodeModules(resourceDir, appDir, cacheDir)).toEqual(
    libMismatch("yarn's cache copy differs from the file in its .yarn-tarball.tgz", fullAsar, full, other)
  )
})

test("a file the install wrote as long as yarn's cache copy but different is reported as the install writing different content", async ({ expect, tmpDir }) => {
  const { appDir, cacheDir, resourceDir } = await setup(await tmpDir.getTempDir({ prefix: "asar-install" }), { packed: otherLib, disk: otherLib, cache: fullLib })

  expect(await compareAsarWithInstalledNodeModules(resourceDir, appDir, cacheDir)).toEqual(
    libMismatch("install wrote different content (the file on disk differs from yarn's cache copy, the asar entry matches the disk)", asarFacts(otherLib), other, full)
  )
})

test("a file on disk and an asar entry that differ from each other and from yarn's cache copy are reported as both differing", async ({ expect, tmpDir }) => {
  const { appDir, cacheDir, resourceDir } = await setup(await tmpDir.getTempDir({ prefix: "asar-install" }), { packed: shortLib, disk: otherLib, cache: fullLib })

  expect(await compareAsarWithInstalledNodeModules(resourceDir, appDir, cacheDir)).toEqual(
    libMismatch("the file on disk and the asar entry both differ from yarn's cache copy", shortAsar, other, full)
  )
})

test("an asar entry longer than the file on disk is reported as differing from it, not as read short", async ({ expect, tmpDir }) => {
  const { appDir, cacheDir, resourceDir } = await setup(await tmpDir.getTempDir({ prefix: "asar-install" }), { packed: longLib, disk: fullLib, cache: fullLib })

  expect(await compareAsarWithInstalledNodeModules(resourceDir, appDir, cacheDir)).toEqual(
    libMismatch("the asar entry differs from the file on disk, which matches yarn's cache copy", asarFacts(longLib), full, full)
  )
  // without a yarn cache to compare with, the disk alone is the reference
  expect((await compareAsarWithInstalledNodeModules(resourceDir, appDir, null)).mismatches.map(it => it.verdict)).toEqual(["the asar entry differs from the file on disk"])
})

test("an asar entry as long as the file on disk but different is reported as differing from it", async ({ expect, tmpDir }) => {
  const { appDir, cacheDir, resourceDir } = await setup(await tmpDir.getTempDir({ prefix: "asar-install" }), { packed: otherLib, disk: fullLib, cache: fullLib })

  expect(await compareAsarWithInstalledNodeModules(resourceDir, appDir, cacheDir)).toEqual(
    libMismatch("the asar entry differs from the file on disk, which matches yarn's cache copy", asarFacts(otherLib), full, full)
  )
})

test("a package whose cache entry has no tarball is listed as unchecked", async ({ expect, tmpDir }) => {
  const { appDir, cacheDir, resourceDir } = await setup(await tmpDir.getTempDir({ prefix: "asar-install" }), { packed: fullLib, disk: fullLib, cache: fullLib })
  await fs.rm(path.join(cacheDir, "v6", "npm-@scope-other-2.0.0-0123abcd-integrity", "node_modules", "@scope", "other", ".yarn-tarball.tgz"))
  await fs.rm(path.join(appDir, "node_modules", "@scope", "other", "index.js"))

  expect(await compareAsarWithInstalledNodeModules(resourceDir, appDir, cacheDir)).toEqual({
    compared: 3,
    missingOnDisk: ["node_modules/@scope/other/index.js"],
    uncheckedCacheEntries: ["node_modules/@scope/other"],
    mismatches: [],
  })
})
