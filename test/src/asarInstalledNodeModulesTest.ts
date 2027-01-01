import { readAsar } from "app-builder-lib/internal"
import { dynamicImport } from "app-builder-lib/src/util/dynamicImport"
import { createHash } from "crypto"
import * as fs from "fs/promises"
import * as path from "path"
import * as tar from "tar"
import type { ExpectStatic } from "vitest"
import { diagnoseNodeModulesFiles, verifyAsarFileTree } from "./helpers/asarVerifier"

type Asar = { createPackage(src: string, dest: string): Promise<void> }
const asar = () => dynamicImport<Asar>("@electron/asar")

const registry = "https://registry.test/"
const fullLib = "module.exports = 1\n".repeat(80)
const shortLib = fullLib.slice(0, 160)
// as long as the complete file, with different content
const otherLib = fullLib.replace("1", "2")
const longLib = fullLib + "module.exports = 1\n"
const facts = (data: string) => ({ size: Buffer.byteLength(data), sha256: createHash("sha256").update(data).digest("hex") })
const sha512Integrity = (data: Buffer) => `sha512-${createHash("sha512").update(data).digest("base64")}`

// The `expected` of vitest's snapshot mismatch error for a header that lists `node_modules/pkg/lib.js` with `libSize`, printed as pretty-format
// prints it. Its package.json size matches nothing: packing rewrites package.json, so it never involves a file.
const snapshotListingLib = (libSize: number) =>
  `
{
  "files": {
    "node_modules": {
      "files": {
        "pkg": {
          "files": {
            "lib.js": {
              "offset": 0,
              "size": ${libSize},
            },
            "package.json": {
              "offset": 1520,
              "size": 1,
            },
          },
        },
      },
    },
  },
}`.trim()

async function write(file: string, data: string) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}

// An app with an unscoped and a scoped package, packed into `<tmp>/resources/app.asar` with `packed` as `node_modules/pkg/lib.js`, then
// installed with `disk` there (none when null) and its package.json reformatted, as packing rewrites it. The registry stub serves each
// package's version metadata, with the `dist` built by `dist`, and its published tarball, with `published` as pkg's `lib.js` (none when null).
async function setup(
  tmp: string,
  lib: { packed: string; disk: string | null; published: string | null },
  dist = (tarball: string, data: Buffer): object => ({ tarball, integrity: sha512Integrity(data) })
) {
  const appDir = path.join(tmp, "app")
  const served = new Map<string, Buffer>()
  const packages = [
    { name: "pkg", version: "1.0.0", files: { "index.js": "module.exports = require('./lib')\n", "lib.js": lib.published } },
    { name: "@scope/other", version: "2.0.0", files: { "index.js": "module.exports = 2\n" } },
  ]
  await write(path.join(appDir, "index.js"), "require('pkg')\n")
  for (const { name, version, files } of packages) {
    const tarballSrc = path.join(tmp, "tarball-src", name)
    for (const [file, data] of Object.entries({ "package.json": JSON.stringify({ name, version }), ...files })) {
      await write(path.join(appDir, "node_modules", name, file), file === "lib.js" ? lib.packed : (data ?? ""))
      if (data != null) {
        await write(path.join(tarballSrc, "package", file), data)
      }
    }
    const tarballFile = path.join(tmp, `${name.replaceAll("/", "-")}-${version}.tgz`)
    await tar.c({ gzip: true, file: tarballFile, cwd: tarballSrc }, ["package"])
    const tarball = await fs.readFile(tarballFile)
    const tarballUrl = `${registry}${name}/-/${path.basename(tarballFile)}`
    served.set(tarballUrl, tarball)
    served.set(`${registry}${name.replaceAll("/", "%2f")}/${version}`, Buffer.from(JSON.stringify({ name, version, dist: dist(tarballUrl, tarball) })))
  }
  const resourceDir = path.join(tmp, "resources")
  await (await asar()).createPackage(appDir, path.join(resourceDir, "app.asar"))

  const pkgDir = path.join(appDir, "node_modules", "pkg")
  await (lib.disk == null ? fs.rm(path.join(pkgDir, "lib.js")) : fs.writeFile(path.join(pkgDir, "lib.js"), lib.disk))
  await fs.writeFile(path.join(pkgDir, "package.json"), JSON.stringify({ name: "pkg", version: "1.0.0" }, null, 2))

  const requested: Array<string> = []
  const download = async (url: string) => {
    requested.push(url)
    const data = served.get(url)
    if (data == null) {
      throw new Error(`404 ${url}`)
    }
    return data
  }
  return { appDir, resourceDir, asarFs: await readAsar(path.join(resourceDir, "app.asar")), options: { appDir, registry, download }, requested }
}

const pkgUrls = [`${registry}pkg/1.0.0`, `${registry}pkg/-/pkg-1.0.0.tgz`]
const libDiagnosis = (verdict: string, asar: string, disk: string | null, tarball: string | null) => ({
  file: "node_modules/pkg/lib.js",
  package: "pkg@1.0.0",
  verdict,
  asar: facts(asar),
  disk: disk == null ? null : facts(disk),
  tarball: tarball == null ? null : facts(tarball),
})

describe("verifyAsarFileTree", () => {
  const matchingSnapshot = (() => ({ toMatchSnapshot: () => undefined })) as unknown as ExpectStatic
  const mismatchingSnapshot = (error: Error) =>
    (() => ({
      toMatchSnapshot: () => {
        throw error
      },
    })) as unknown as ExpectStatic
  const snapshotError = () => Object.assign(new Error("Snapshot `asar 1` mismatched"), { expected: snapshotListingLib(1520) })

  test("a matching snapshot fetches nothing", async ({ expect, tmpDir }) => {
    const { resourceDir, options, requested } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: shortLib, disk: fullLib, published: fullLib })

    await verifyAsarFileTree(matchingSnapshot, resourceDir, options)
    expect(requested).toEqual([])
  })

  test("a snapshot mismatch keeps the snapshot failure and adds a verdict with the sizes and hashes of each node_modules file involved", async ({ expect, tmpDir }) => {
    const { resourceDir, options } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: shortLib, disk: fullLib, published: fullLib })
    const error = snapshotError()

    await expect(verifyAsarFileTree(mismatchingSnapshot(error), resourceDir, options)).rejects.toBe(error)
    expect(error.message).toBe(
      [
        "Snapshot `asar 1` mismatched",
        "",
        "node_modules diagnosis:",
        "  node_modules/pkg/lib.js (pkg@1.0.0): packing read it short (the file on disk matches the published tarball, the asar entry does not)",
        `    asar 160 bytes sha256 ${facts(shortLib).sha256}, disk 1520 bytes sha256 ${facts(fullLib).sha256}, published tarball 1520 bytes sha256 ${facts(fullLib).sha256}`,
      ].join("\n")
    )
  })

  test("a snapshot mismatch shows a file without an installed copy or a published one as such", async ({ expect, tmpDir }) => {
    const { resourceDir, options } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: shortLib, disk: null, published: fullLib })
    const error = snapshotError()

    await expect(verifyAsarFileTree(mismatchingSnapshot(error), resourceDir, { ...options, download: url => Promise.reject(new Error(`offline ${url}`)) })).rejects.toBe(error)
    expect(error.message.split("\n").slice(3)).toEqual([
      `  node_modules/pkg/lib.js (node_modules/pkg): could not fetch reference tarball (offline ${registry}pkg/1.0.0)`,
      `    asar 160 bytes sha256 ${facts(shortLib).sha256}, disk -, published tarball -`,
    ])
  })

  test("a snapshot mismatch that involves no node_modules file says so", async ({ expect, tmpDir }) => {
    const { resourceDir, options, requested } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: fullLib, disk: fullLib, published: fullLib })
    const error = snapshotError()

    await expect(verifyAsarFileTree(mismatchingSnapshot(error), resourceDir, options)).rejects.toBe(error)
    expect(error.message).toBe("Snapshot `asar 1` mismatched\n\nnode_modules diagnosis:\n  no node_modules file differs from the snapshot in size or from its installed copy")
    expect(requested).toEqual([])
  })

  test("a snapshot mismatch without diagnosis options is rethrown as it is", async ({ expect, tmpDir }) => {
    const { resourceDir } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: shortLib, disk: fullLib, published: fullLib })
    const error = snapshotError()

    await expect(verifyAsarFileTree(mismatchingSnapshot(error), resourceDir)).rejects.toBe(error)
    expect(error.message).toBe("Snapshot `asar 1` mismatched")
  })
})

describe("diagnoseNodeModulesFiles", () => {
  test("an asar entry shorter than the installed file and the published one is reported as packing reading it short, fetching only its package", async ({ expect, tmpDir }) => {
    const { asarFs, options, requested } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: shortLib, disk: fullLib, published: fullLib })

    expect(await diagnoseNodeModulesFiles(asarFs, undefined, options)).toEqual([
      libDiagnosis("packing read it short (the file on disk matches the published tarball, the asar entry does not)", shortLib, fullLib, fullLib),
    ])
    expect(requested).toEqual(pkgUrls)
  })

  test("an asar entry as long as the installed file and the published one but different is reported as packing reading it different", async ({ expect, tmpDir }) => {
    const { asarFs, options } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: otherLib, disk: fullLib, published: fullLib })

    expect(await diagnoseNodeModulesFiles(asarFs, undefined, options)).toEqual([
      libDiagnosis("packing read it different (the file on disk matches the published tarball, the asar entry does not)", otherLib, fullLib, fullLib),
    ])
  })

  test("an installed file shorter than the published one, packed as it is, is involved by its snapshot size and reported as the install writing it short", async ({
    expect,
    tmpDir,
  }) => {
    const { asarFs, options } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: shortLib, disk: shortLib, published: fullLib })

    expect(await diagnoseNodeModulesFiles(asarFs, snapshotListingLib(1520), options)).toEqual([
      libDiagnosis("the install wrote it short (the file on disk does not match the published tarball)", shortLib, shortLib, fullLib),
    ])
    // the asar entry matches its installed copy, so without the snapshot nothing involves it
    expect(await diagnoseNodeModulesFiles(asarFs, undefined, options)).toEqual([])
  })

  test("an installed file longer than the published one, packed as it is, is reported as the install writing it different", async ({ expect, tmpDir }) => {
    const { asarFs, options } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: longLib, disk: longLib, published: fullLib })

    expect(await diagnoseNodeModulesFiles(asarFs, snapshotListingLib(1520), options)).toEqual([
      libDiagnosis("the install wrote it different (the file on disk does not match the published tarball)", longLib, longLib, fullLib),
    ])
  })

  test("an asar entry that differs from the published file without an installed copy says the two can't be told apart", async ({ expect, tmpDir }) => {
    const { asarFs, options } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: shortLib, disk: null, published: fullLib })

    expect(await diagnoseNodeModulesFiles(asarFs, snapshotListingLib(1520), options)).toEqual([
      libDiagnosis(
        "the asar entry does not match the published tarball, and no installed copy was found to tell whether the install or packing changed it",
        shortLib,
        null,
        fullLib
      ),
    ])
  })

  test("an asar entry, installed file and published file that agree with each other but not with the snapshot are reported as the published file differing", async ({
    expect,
    tmpDir,
  }) => {
    const { asarFs, options } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: fullLib, disk: fullLib, published: fullLib })

    expect(await diagnoseNodeModulesFiles(asarFs, snapshotListingLib(160), options)).toEqual([
      libDiagnosis("the published tarball itself differs from the snapshot (the asar entry, the installed file and the published tarball agree)", fullLib, fullLib, fullLib),
    ])
  })

  test("a file the published tarball does not have is reported as such", async ({ expect, tmpDir }) => {
    const { asarFs, options } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: fullLib, disk: fullLib, published: null })

    expect(await diagnoseNodeModulesFiles(asarFs, snapshotListingLib(160), options)).toEqual([libDiagnosis("the published tarball has no such file", fullLib, fullLib, null)])
  })

  test("a registry that can't be reached is reported as the reference tarball not being fetched", async ({ expect, tmpDir }) => {
    const { asarFs, options } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: shortLib, disk: fullLib, published: fullLib })

    expect(await diagnoseNodeModulesFiles(asarFs, undefined, { ...options, download: url => Promise.reject(new Error(`offline ${url}`)) })).toEqual([
      { ...libDiagnosis(`could not fetch reference tarball (offline ${registry}pkg/1.0.0)`, shortLib, fullLib, null), package: "node_modules/pkg" },
    ])
  })

  test("a downloaded tarball that does not match the registry's dist.integrity is not used as the reference", async ({ expect, tmpDir }) => {
    const { asarFs, options } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: shortLib, disk: fullLib, published: fullLib }, tarball => ({
      tarball,
      integrity: sha512Integrity(Buffer.from("another tarball")),
    }))

    expect(await diagnoseNodeModulesFiles(asarFs, undefined, options)).toEqual([
      {
        ...libDiagnosis(
          `could not fetch reference tarball (${registry}pkg/-/pkg-1.0.0.tgz does not match the registry's ${sha512Integrity(Buffer.from("another tarball"))})`,
          shortLib,
          fullLib,
          null
        ),
        package: "node_modules/pkg",
      },
    ])
  })

  test("a tarball is verified by the registry's dist.shasum when it lists no dist.integrity", async ({ expect, tmpDir }) => {
    const { asarFs, options } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: shortLib, disk: fullLib, published: fullLib }, (tarball, data) => ({
      tarball,
      shasum: createHash("sha1").update(data).digest("hex"),
    }))

    expect(await diagnoseNodeModulesFiles(asarFs, undefined, options)).toEqual([
      libDiagnosis("packing read it short (the file on disk matches the published tarball, the asar entry does not)", shortLib, fullLib, fullLib),
    ])
  })

  test("a registry that lists neither dist.integrity nor dist.shasum is reported as the reference tarball not being fetched", async ({ expect, tmpDir }) => {
    const { asarFs, options } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: shortLib, disk: fullLib, published: fullLib }, tarball => ({
      tarball,
    }))

    expect(await diagnoseNodeModulesFiles(asarFs, undefined, options)).toEqual([
      {
        ...libDiagnosis("could not fetch reference tarball (the registry lists no dist.integrity or dist.shasum for pkg@1.0.0)", shortLib, fullLib, null),
        package: "node_modules/pkg",
      },
    ])
  })

  test("a size the snapshot's tolerance rounds to the expected one and a package.json do not involve a file", async ({ expect, tmpDir }) => {
    const lib = fullLib.slice(0, 1515)
    const { asarFs, options, requested } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: lib, disk: lib, published: lib })

    expect(await diagnoseNodeModulesFiles(asarFs, snapshotListingLib(1520), options)).toEqual([])
    expect(requested).toEqual([])
  })

  test("an expected snapshot that is not an asar header leaves the installed copies to tell which files are involved", async ({ expect, tmpDir }) => {
    const { asarFs, options } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: shortLib, disk: fullLib, published: fullLib })

    expect(await diagnoseNodeModulesFiles(asarFs, "[not an asar header", options)).toEqual([
      libDiagnosis("packing read it short (the file on disk matches the published tarball, the asar entry does not)", shortLib, fullLib, fullLib),
    ])
  })

  test("the installed copy is looked up in the parent directories of the app, as in a hoisted workspace", async ({ expect, tmpDir }) => {
    const { asarFs, options } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: shortLib, disk: fullLib, published: fullLib })

    expect(await diagnoseNodeModulesFiles(asarFs, undefined, { ...options, appDir: path.join(options.appDir, "packages", "app") })).toEqual([
      libDiagnosis("packing read it short (the file on disk matches the published tarball, the asar entry does not)", shortLib, fullLib, fullLib),
    ])
  })

  test("a scoped package is fetched by its encoded name, and a package with several files involved is fetched once", async ({ expect, tmpDir }) => {
    const { appDir, asarFs, options, requested } = await setup(await tmpDir.getTempDir({ prefix: "asar-diagnosis" }), { packed: fullLib, disk: otherLib, published: fullLib })
    await fs.writeFile(path.join(appDir, "node_modules", "pkg", "index.js"), "module.exports = require('./lib.js')\n")
    await fs.writeFile(path.join(appDir, "node_modules", "@scope", "other", "index.js"), "module.exports = 3\n")

    expect(await diagnoseNodeModulesFiles(asarFs, undefined, options)).toEqual([
      {
        file: "node_modules/@scope/other/index.js",
        package: "@scope/other@2.0.0",
        verdict: "the install wrote it different (the file on disk does not match the published tarball)",
        asar: facts("module.exports = 2\n"),
        disk: facts("module.exports = 3\n"),
        tarball: facts("module.exports = 2\n"),
      },
      {
        file: "node_modules/pkg/index.js",
        package: "pkg@1.0.0",
        verdict: "the install wrote it different (the file on disk does not match the published tarball)",
        asar: facts("module.exports = require('./lib')\n"),
        disk: facts("module.exports = require('./lib.js')\n"),
        tarball: facts("module.exports = require('./lib')\n"),
      },
      libDiagnosis("the install wrote it different (the file on disk does not match the published tarball)", fullLib, otherLib, fullLib),
    ])
    expect(requested).toEqual([`${registry}@scope%2fother/2.0.0`, `${registry}@scope/other/-/@scope-other-2.0.0.tgz`, ...pkgUrls])
  })

  test.ifNotWindows("a symlink in node_modules is not compared", async ({ expect, tmpDir }) => {
    const tmp = await tmpDir.getTempDir({ prefix: "asar-diagnosis" })
    const appDir = path.join(tmp, "app")
    await write(path.join(appDir, "node_modules", "pkg", "lib.js"), fullLib)
    await fs.symlink("lib.js", path.join(appDir, "node_modules", "pkg", "link.js"))
    await (await asar()).createPackage(appDir, path.join(tmp, "app.asar"))
    const asarFs = await readAsar(path.join(tmp, "app.asar"))
    expect(asarFs.header.files?.node_modules.files?.pkg.files?.["link.js"].link).toBe("node_modules/pkg/lib.js")

    expect(await diagnoseNodeModulesFiles(asarFs, undefined, { appDir, registry, download: url => Promise.reject(new Error(`offline ${url}`)) })).toEqual([])
  })
})
