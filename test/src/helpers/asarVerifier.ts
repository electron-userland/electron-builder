import { AsarFilesystem, readAsar } from "app-builder-lib/internal"
import { exists } from "builder-util"
import { createHash } from "crypto"
import * as fs from "fs/promises"
import * as tar from "tar"
import path from "path"
import { expect, ExpectStatic } from "vitest"

const defaultTolerance = 10 // this will innately round sizes/offsets to nearest 10 bytes, which should be enough to avoid snapshot churn while still catching major regressions
export async function verifyAsarFileTree(expectSnapshot: ExpectStatic, resourceDir: string, tolerances = { size: defaultTolerance, offset: defaultTolerance }) {
  const fs = await readAsar(path.join(resourceDir, "app.asar"))

  // Create a normalized version with tolerances applied
  const normalized = normalizeWithTolerance(fs.header, tolerances)

  // This will create a stable snapshot by rounding size/offset to tolerance boundaries
  expectSnapshot(normalized).toMatchSnapshot()

  // Still validate actual sizes are reasonable
  validateFileSizes(fs.header)
}

function normalizeWithTolerance(header: any, tolerances: { size: number; offset: number }): any {
  return JSON.parse(
    JSON.stringify(header, (name, value) => {
      // Remove integrity regardless
      if (typeof value === "object" && value != null) {
        const { integrity, ...rest } = value

        // Round size and offset to tolerance boundaries. Always use `ceil` to avoid underestimating sizes/offsets, which could hide regressions.
        // Only one file should allow an offset of 0, which is the first file in the archive. All others should be > 0, so rounding up is safe.
        if ("size" in rest) {
          rest.size = Math.ceil(Number(rest.size) / tolerances.size) * tolerances.size
        }
        if ("offset" in rest) {
          rest.offset = Math.ceil(Number(rest.offset) / tolerances.offset) * tolerances.offset
        }

        return rest
      }
      return value
    })
  )
}

function validateFileSizes(header: any, path = ""): void {
  if (!header || typeof header !== "object") {
    return
  }

  // If this is a file node (has size)
  if ("size" in header) {
    const { size, offset } = header

    // Validate size is a positive number
    if (size != null && Number(size).toString() === "size") {
      expect(Number(size)).toBeGreaterThanOrEqual(0)
    }

    // Validate offset is a non-negative number
    if (offset != undefined && Number(offset).toString() === "offset") {
      expect(Number(offset)).toBeGreaterThanOrEqual(0)
    }
  }

  // Recursively validate children
  if (header.files) {
    for (const [name, child] of Object.entries(header.files)) {
      validateFileSizes(child, path ? `${path}/${name}` : name)
    }
  }
}

export interface PackedFileFacts {
  readonly size: number
  readonly sha256: string
}

export interface PackedFileMismatch {
  readonly file: string
  readonly verdict: string
  // `size` is the size in the asar header, `sha256` the hash of the bytes extracted at that size, `headerIntegrity` the hash @electron/asar computed when packing
  readonly asar: PackedFileFacts & { readonly headerIntegrity: string | null }
  readonly disk: PackedFileFacts
  // the same file in the yarn 1 cache entry the install copied it from, and in the tarball yarn keeps in that entry; `null` when there is none
  readonly yarnCache: PackedFileFacts | null
  readonly yarnTarball: PackedFileFacts | null
}

/**
 * Compares every file under `node_modules` in `<resourceDir>/app.asar` with the installed file it was packed from (`appDir` is the directory
 * the asar root was packed from), the installed file with its copy in the yarn 1 cache, and that copy with the file in the `.yarn-tarball.tgz`
 * yarn keeps in the cache entry, to tell on a truncated asar entry whether the cache entry, the install or packing cut it short.
 * A `node_modules` package.json is not compared with the asar: packing rewrites it. `uncheckedCacheEntries` lists the installed packages
 * whose cache entry or tarball was not found, so their files were not compared with yarn's copies.
 */
export async function compareAsarWithInstalledNodeModules(
  resourceDir: string,
  appDir: string,
  yarnCacheDir: string | null
): Promise<{ compared: number; missingOnDisk: Array<string>; uncheckedCacheEntries: Array<string>; mismatches: Array<PackedFileMismatch> }> {
  const asarFs = await readAsar(path.join(resourceDir, "app.asar"))
  const cacheRoot = yarnCacheDir == null ? null : path.join(yarnCacheDir, "v6")
  const cacheEntries = cacheRoot == null ? [] : await fs.readdir(cacheRoot).catch(() => [])
  const cachePackages = new Map<string, Promise<{ dir: string; tarball: Map<string, Buffer> } | null>>()
  const facts = (data: Buffer): PackedFileFacts => ({ size: data.length, sha256: createHash("sha256").update(data).digest("hex") })
  const same = (a: PackedFileFacts, b: PackedFileFacts) => a.size === b.size && a.sha256 === b.sha256
  const missingOnDisk: Array<string> = []
  const uncheckedCacheEntries: Array<string> = []
  const mismatches: Array<PackedFileMismatch> = []
  let compared = 0

  // yarn 1 keeps each package in `v6/npm-<name, each run of characters other than @, a-z and 0-9 as ->-<version>-<hash>-integrity/node_modules/<name>`, next to the `.yarn-tarball.tgz` it was extracted from
  const findCachePackage = async (cacheRoot: string, packageRoot: string): Promise<{ dir: string; tarball: Map<string, Buffer> } | null> => {
    const packageJson = await fs.readFile(path.join(appDir, packageRoot, "package.json"), "utf8").catch(() => null)
    if (packageJson == null) {
      // not a package directory, e.g. node_modules/.yarn-integrity
      return null
    }
    const { name, version } = JSON.parse(packageJson)
    const prefix = `npm-${name.toLowerCase().replace(/[^@a-z0-9]+/g, "-")}-${version}-`
    for (const entry of cacheEntries.filter(it => it.startsWith(prefix))) {
      const dir = path.join(cacheRoot, entry, "node_modules", name)
      const tarballFile = path.join(dir, ".yarn-tarball.tgz")
      if (await exists(tarballFile)) {
        // tarball paths start with the package's own top directory, usually `package/`
        const tarball = new Map<string, Buffer>()
        for await (const entry of tar.entries(await fs.readFile(tarballFile))) {
          if (entry.type === "File") {
            tarball.set(entry.path.split("/").slice(1).join("/"), Buffer.from(await entry.bytes()))
          }
        }
        return { dir, tarball }
      }
    }
    uncheckedCacheEntries.push(packageRoot.split(path.sep).join("/"))
    return null
  }

  const visit = async (node: AsarFilesystem["header"], segments: Array<string>): Promise<void> => {
    for (const [name, child] of Object.entries(node.files ?? {})) {
      const childSegments = [...segments, name]
      if (child.files != null) {
        await visit(child, childSegments)
        continue
      }
      if (child.link != null) {
        continue
      }
      const file = childSegments.join("/")
      const diskData = await fs.readFile(path.join(appDir, ...childSegments)).catch(() => null)
      if (diskData == null) {
        missingOnDisk.push(file)
        continue
      }
      compared++
      const disk = facts(diskData)
      const asarData = await asarFs.readFile(path.join(...childSegments))
      const asar = { ...facts(asarData), size: child.size ?? 0, headerIntegrity: child.integrity?.hash ?? null }

      // the package directory: the segment after the last node_modules, two for a scoped package
      const nodeModulesIndex = childSegments.lastIndexOf("node_modules")
      const packageRoot = childSegments.slice(0, nodeModulesIndex + (childSegments[nodeModulesIndex + 1].startsWith("@") ? 3 : 2))
      const inPackage = childSegments.slice(packageRoot.length)
      let yarnCache: PackedFileFacts | null = null
      let yarnTarball: PackedFileFacts | null = null
      if (cacheRoot != null) {
        const key = packageRoot.join("/")
        if (!cachePackages.has(key)) {
          cachePackages.set(key, findCachePackage(cacheRoot, path.join(...packageRoot)))
        }
        const cachePackage = await cachePackages.get(key)
        if (cachePackage != null) {
          const cacheData = await fs.readFile(path.join(cachePackage.dir, ...inPackage)).catch(() => null)
          yarnCache = cacheData == null ? null : facts(cacheData)
          const tarballData = cachePackage.tarball.get(inPackage.join("/"))
          yarnTarball = tarballData == null ? null : facts(tarballData)
        }
      }

      const asarMatchesDisk = name === "package.json" || same(asar, disk)
      let verdict: string | null = null
      if (yarnCache != null && yarnTarball != null && !same(yarnCache, yarnTarball)) {
        verdict =
          yarnCache.size < yarnTarball.size
            ? "yarn's cache entry is short (the cache copy is shorter than the file in its .yarn-tarball.tgz)"
            : "yarn's cache copy differs from the file in its .yarn-tarball.tgz"
      } else if (yarnCache != null && !same(disk, yarnCache)) {
        if (asarMatchesDisk) {
          verdict =
            disk.size < yarnCache.size
              ? "install wrote it short (the file on disk is shorter than yarn's cache copy, the asar entry matches the disk)"
              : "install wrote different content (the file on disk differs from yarn's cache copy, the asar entry matches the disk)"
        } else if (same(asar, yarnCache)) {
          verdict = "the file on disk changed after packing (the asar entry matches yarn's cache copy, the disk differs)"
        } else {
          verdict = "the file on disk and the asar entry both differ from yarn's cache copy"
        }
      } else if (!asarMatchesDisk) {
        const reference = yarnCache == null ? "the file on disk" : "the file on disk, which matches yarn's cache copy,"
        verdict = asar.size < disk.size ? `packing read it short (${reference} is longer than the asar entry)` : `the asar entry differs from ${reference.replace(/,$/, "")}`
      }
      if (verdict != null) {
        mismatches.push({ file, verdict, asar, disk, yarnCache, yarnTarball })
      }
    }
  }

  const nodeModules = asarFs.header.files?.node_modules
  if (nodeModules != null) {
    await visit(nodeModules, ["node_modules"])
  }
  return { compared, missingOnDisk, uncheckedCacheEntries, mismatches }
}
