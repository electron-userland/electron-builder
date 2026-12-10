import { ASAR_DESTINATIONS_DOCS_URL, ASAR_DESTINATIONS_MIGRATION_URL, AsarPackager } from "app-builder-lib/src/asar/asarUtil"
import { FileMatcher, getFileMatchers } from "app-builder-lib/src/fileMatcher"
import {
  assertValidDependencyName,
  DEPENDENCY_NAMES_DOCS_URL,
  DEPENDENCY_NAMES_MIGRATION_URL,
  ERR_INVALID_DEPENDENCY_NAME,
  ModuleManager,
} from "app-builder-lib/src/node-module-collector/moduleManager"
import { NpmNodeModulesCollector } from "app-builder-lib/src/node-module-collector/npmNodeModulesCollector"
import { PM } from "app-builder-lib/src/node-module-collector/packageManager"
import { PnpmNodeModulesCollector } from "app-builder-lib/src/node-module-collector/pnpmNodeModulesCollector"
import { TraversalNodeModulesCollector } from "app-builder-lib/src/node-module-collector/traversalNodeModulesCollector"
import type { DependencyGraph, NodeModuleInfo, NpmDependency, PnpmDependency } from "app-builder-lib/src/node-module-collector/types"
import { YarnBerryNodeModulesCollector } from "app-builder-lib/src/node-module-collector/yarnBerryNodeModulesCollector"
import { computeFileSets, computeNodeModuleFileSets, ResolvedFileSet } from "app-builder-lib/src/util/appFileCopier"
import { Arch, ExternalLinkPolicy, InvalidConfigurationError } from "builder-util"
import { Stats } from "fs"
import * as fs from "fs/promises"
import * as fse from "fs-extra"
import * as path from "path"
import type { TmpDir } from "temp-file"
import { afterEach, vi } from "vitest"

async function rejection(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  )
  if (!(error instanceof Error)) {
    throw new Error("expected the promise to reject")
  }
  return error
}

/** Writes each package.json of `packages` (path relative to the new directory → contents) and returns the directory. */
async function writePackages(tmpDir: TmpDir, packages: Record<string, object>): Promise<string> {
  const root = await tmpDir.getTempDir({ prefix: "dependency-name" })
  for (const [file, json] of Object.entries(packages)) {
    await fse.outputJson(path.join(root, file), json)
  }
  return root
}

/** my-app -> lib, and lib lists `key` under `field`. Looked up below lib/node_modules, "../sub" is lib/sub, which holds a package.json. */
function libDeclaring(field: string, key = "../sub"): Record<string, object> {
  return {
    "package.json": { name: "my-app", version: "1.0.0", dependencies: { lib: "^1.0.0" } },
    "node_modules/lib/package.json": { name: "lib", version: "1.0.0", [field]: { [key]: "*" } },
    "node_modules/lib/sub/package.json": { name: "sub", version: "1.0.0" },
  }
}

/**
 * my-app lists `key`, installed at node_modules/<key> as the package `name`. The tree has the shape of `npm list -a --omit dev --json --long`, which
 * reports that folder under `key` with the name from its package.json, and my-app's `_dependencies` are as given.
 */
async function listedByApp(tmpDir: TmpDir, key: string, name: string, _dependencies: Record<string, string>): Promise<{ root: string; tree: NpmDependency }> {
  const root = await writePackages(tmpDir, {
    "package.json": { name: "my-app", version: "1.0.0", dependencies: { [key]: "^1.0.0" } },
    [`node_modules/${key}/package.json`]: { name, version: "1.0.0" },
  })
  const dependency = { name, version: "1.0.0", path: path.join(root, "node_modules", key), _dependencies: {} }
  return { root, tree: { name: "my-app", version: "1.0.0", path: root, _dependencies, dependencies: { [key]: dependency } } as unknown as NpmDependency }
}

class CannedNpmCollector extends NpmNodeModulesCollector {
  constructor(
    rootDir: string,
    tmpDir: TmpDir,
    private readonly cannedTree: NpmDependency
  ) {
    super(rootDir, tmpDir)
  }

  protected override getDependenciesTree(): Promise<NpmDependency> {
    return Promise.resolve(this.cannedTree)
  }
}

class CannedYarnBerryCollector extends YarnBerryNodeModulesCollector {
  constructor(
    rootDir: string,
    tmpDir: TmpDir,
    private readonly cannedTree: NpmDependency
  ) {
    super(rootDir, tmpDir)
  }

  protected override getDependenciesTree(): Promise<NpmDependency> {
    return Promise.resolve(this.cannedTree)
  }
}

/** The npm collector with the production graph `graph` as given, so its names reach the collected modules without the checks of a collector's graph step. */
class CannedGraphCollector extends CannedNpmCollector {
  constructor(
    rootDir: string,
    tmpDir: TmpDir,
    cannedTree: NpmDependency,
    private readonly graph: DependencyGraph
  ) {
    super(rootDir, tmpDir, cannedTree)
  }

  protected override extractProductionDependencyGraph(): Promise<void> {
    Object.assign(this.productionGraph, this.graph)
    return Promise.resolve()
  }
}

class CannedPnpmCollector extends PnpmNodeModulesCollector {
  constructor(
    rootDir: string,
    tmpDir: TmpDir,
    private readonly cannedTree: PnpmDependency
  ) {
    super(rootDir, tmpDir)
  }

  protected override getDependenciesTree(): Promise<PnpmDependency> {
    // what parseDependenciesTree keeps of the `pnpm list --json` output, without running pnpm
    ;(this as any)._allWorkspacePackages = [this.cannedTree]
    return Promise.resolve(this.cannedTree)
  }
}

describe("dependency names", () => {
  test("a dependency name is one folder name or @scope/name", ({ expect }) => {
    for (const name of ["lib", "@scope/lib", "lib.js", "..lib", "lib..", "Lib_Name-1", "@scope/..lib", "@/lib"]) {
      expect(() => assertValidDependencyName(name, "my-app")).not.toThrow()
    }
    for (const name of [
      "",
      ".",
      "..",
      "../lib",
      "./lib",
      "lib/..",
      "lib/sub",
      "@scope/lib/sub",
      "@scope/",
      "@scope/..",
      "/lib",
      "lib\\sub",
      "c:lib",
      "lib\0",
      "a@b",
      "@scope/a@b",
      "@lib",
    ]) {
      expect(() => assertValidDependencyName(name, "my-app"), name).toThrow(InvalidConfigurationError)
    }
  })

  test("the error names the key and where it was found", ({ expect }) => {
    expect(() => assertValidDependencyName("../sub", "lib")).toThrow(
      expect.objectContaining({
        code: ERR_INVALID_DEPENDENCY_NAME,
        message:
          `Dependency name "../sub" of lib is not a valid package name: a dependency name is one folder name or "@scope/name", with no empty, "." or ".." segment, ` +
          `no "@" other than the one that starts the scope, and no backslash, colon or NUL character. See ${DEPENDENCY_NAMES_DOCS_URL} and ${DEPENDENCY_NAMES_MIGRATION_URL}`,
      })
    )
  })

  test("the linked section exists on the contents page", async ({ expect }) => {
    expect(DEPENDENCY_NAMES_DOCS_URL.endsWith("/docs/contents#dependency-names")).toBe(true)
    const doc = await fs.readFile(path.join(import.meta.dirname, "../../website/docs/contents.md"), "utf8")
    expect(doc).toContain("{#dependency-names}")
  })

  test("the linked migration section exists on the build changes page", async ({ expect }) => {
    expect(DEPENDENCY_NAMES_MIGRATION_URL).toBe("https://www.electron.build/docs/migration/v27-build-changes#dependency-names-are-validated")
    const doc = await fs.readFile(path.join(import.meta.dirname, "../../website/docs/migration/v27-build-changes.md"), "utf8")
    expect(doc).toContain("{#dependency-names-are-validated}")
  })

  test("the name is checked before the first lookup on disk", async ({ expect, tmpDir }) => {
    const parentDir = await tmpDir.getTempDir({ prefix: "dependency-name" })
    const manager = new ModuleManager()
    const error = await rejection(manager.locatePackageVersion({ parentDir, pkgName: "../sub" }))
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    // the first lookup is <parentDir>/node_modules/../sub/package.json
    expect(path.join(parentDir, "sub", "package.json") in manager.exists).toBe(false)
  })
})

describe("a dependency name that is not a folder below node_modules fails the collection", () => {
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    test(`node_modules traversal: a key of ${field}, named with the directory of the package that lists it`, async ({ expect, tmpDir }) => {
      const root = await writePackages(tmpDir, libDeclaring(field))
      const error = await rejection(new TraversalNodeModulesCollector(root, tmpDir).getNodeModules({ packageName: "my-app" }))
      expect(error).toBeInstanceOf(InvalidConfigurationError)
      expect(error.message).toContain(`"../sub" of ${path.join(root, "node_modules", "lib")} `)
    })
  }

  test("node_modules traversal: a key that climbs several levels from a nested package", async ({ expect, tmpDir }) => {
    // looked up below b/node_modules, "../../.." is a, the package that b is nested in
    const root = await writePackages(tmpDir, {
      "package.json": { name: "my-app", version: "1.0.0", dependencies: { lib: "^1.0.0" } },
      "node_modules/lib/package.json": { name: "lib", version: "1.0.0", dependencies: { a: "^1.0.0" } },
      "node_modules/lib/node_modules/a/package.json": { name: "a", version: "1.0.0", dependencies: { b: "^1.0.0" } },
      "node_modules/lib/node_modules/a/node_modules/b/package.json": { name: "b", version: "1.0.0", dependencies: { "../../..": "*" } },
    })
    const error = await rejection(new TraversalNodeModulesCollector(root, tmpDir).getNodeModules({ packageName: "my-app" }))
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect(error.message).toContain(`"../../.." of ${path.join(root, "node_modules", "lib", "node_modules", "a", "node_modules", "b")} `)
  })

  test(`node_modules traversal: the key "..@x", named with the directory of the package that lists it`, async ({ expect, tmpDir }) => {
    const root = await writePackages(tmpDir, {
      "package.json": { name: "my-app", version: "1.0.0", dependencies: { lib: "^1.0.0" } },
      "node_modules/lib/package.json": { name: "lib", version: "1.0.0", dependencies: { "..@x": "*" } },
      // a folder of that name exists; a graph id is `${name}@${version}`, so "..@x@1.0.0" names the module ".."
      "node_modules/..@x/package.json": { name: "x", version: "1.0.0" },
    })
    const error = await rejection(new TraversalNodeModulesCollector(root, tmpDir).getNodeModules({ packageName: "my-app" }))
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect(error.message).toContain(`"..@x" of ${path.join(root, "node_modules", "lib")} `)
  })

  for (const key of ["../sub", ".."]) {
    test(`pnpm: the key ${JSON.stringify(key)} of a package that pnpm lists without its dependencies`, async ({ expect, tmpDir }) => {
      const root = await writePackages(tmpDir, libDeclaring("dependencies", key))
      const lib = path.join(root, "node_modules", "lib")
      // listed without children, lib's dependencies are read from its package.json
      const tree = { name: "my-app", version: "1.0.0", path: root, dependencies: { lib: { from: "lib", version: "1.0.0", path: lib } } } as unknown as PnpmDependency
      const error = await rejection(new CannedPnpmCollector(root, tmpDir, tree).getNodeModules({ packageName: "my-app" }))
      expect(error).toBeInstanceOf(InvalidConfigurationError)
      expect(error.message).toContain(`${JSON.stringify(key)} of ${lib} `)
    })
  }

  test("pnpm: a key of one dependency fails the collection while another is being looked up, with no unhandled rejection", async ({ expect, tmpDir }) => {
    // pnpm lists a with c and b with d, so the graph reads the other keys of a and b from their package.json files: e0..e3 are not
    // installed and keep a's lookups on disk while b reaches "../x"
    const root = await writePackages(tmpDir, {
      "package.json": { name: "my-app", version: "1.0.0", dependencies: { a: "^1.0.0", b: "^1.0.0" } },
      "node_modules/a/package.json": { name: "a", version: "1.0.0", dependencies: { c: "^1.0.0", e0: "^1.0.0", e1: "^1.0.0", e2: "^1.0.0", e3: "^1.0.0" } },
      "node_modules/b/package.json": { name: "b", version: "1.0.0", dependencies: { d: "^1.0.0", "../x": "*" } },
      "node_modules/c/package.json": { name: "c", version: "1.0.0" },
      "node_modules/d/package.json": { name: "d", version: "1.0.0" },
    })
    const entry = (name: string, dependencies?: Record<string, unknown>) => ({ from: name, version: "1.0.0", path: path.join(root, "node_modules", name), dependencies })
    const tree = { name: "my-app", version: "1.0.0", path: root, dependencies: { a: entry("a", { c: entry("c") }), b: entry("b", { d: entry("d") }) } } as unknown as PnpmDependency

    const unhandledRejections: Array<unknown> = []
    const onUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason)
    process.on("unhandledRejection", onUnhandledRejection)
    try {
      const error = await rejection(new CannedPnpmCollector(root, tmpDir, tree).getNodeModules({ packageName: "my-app" }))
      expect(error).toBeInstanceOf(InvalidConfigurationError)
      expect(error.message).toContain(`"../x" of ${path.join(root, "node_modules", "b")} `)
      expect(unhandledRejections).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandledRejection)
    }
  })

  test("npm: a name in the dependency tree that the package manager lists", async ({ expect, tmpDir }) => {
    const root = await writePackages(tmpDir, libDeclaring("dependencies"))
    const lib = path.join(root, "node_modules", "lib")
    // the shape of `npm list -a --omit dev --json --long`
    const tree = {
      name: "my-app",
      version: "1.0.0",
      path: root,
      _dependencies: { lib: "^1.0.0" },
      dependencies: {
        lib: {
          name: "lib",
          version: "1.0.0",
          path: lib,
          _dependencies: { "../sub": "*" },
          dependencies: { "../sub": { name: "sub", version: "1.0.0", path: path.join(lib, "sub"), _dependencies: {} } },
        },
      },
    } as unknown as NpmDependency
    const error = await rejection(new CannedNpmCollector(root, tmpDir, tree).getNodeModules({ packageName: "my-app" }))
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect(error.message).toContain(`"../sub" of ${lib} `)
  })

  // key → the valid name in its folder's package.json, which npm list reports as the entry's name. A graph id is `${key}@${version}`, and the name
  // read back from it ends at its first "@" after a scope, so the key is checked as listed, whatever the entry's name
  for (const [key, name] of Object.entries({ "a@b": "a", "lib@x": "lib", "@s/a@b": "@s/a" })) {
    test(`npm: the key ${JSON.stringify(key)} as npm list reports it`, async ({ expect, tmpDir }) => {
      const { root, tree } = await listedByApp(tmpDir, key, name, { [key]: "^1.0.0" })
      const error = await rejection(new CannedNpmCollector(root, tmpDir, tree).getNodeModules({ packageName: "my-app" }))
      expect(error).toBeInstanceOf(InvalidConfigurationError)
      expect(error.message).toContain(`${JSON.stringify(key)} of ${root} `)
    })

    test(`yarn berry: the key ${JSON.stringify(key)}, kept from the dependencies npm list reports`, async ({ expect, tmpDir }) => {
      // yarn berry keeps every key of `dependencies`, also one that `_dependencies` leaves out
      const { root, tree } = await listedByApp(tmpDir, key, name, {})
      const error = await rejection(new CannedYarnBerryCollector(root, tmpDir, tree).getNodeModules({ packageName: "my-app" }))
      expect(error).toBeInstanceOf(InvalidConfigurationError)
      expect(error.message).toContain(`${JSON.stringify(key)} of ${root} `)
    })
  }

  test("a module's name is checked where the module is collected, whichever collector built the graph", async ({ expect, tmpDir }) => {
    const root = await writePackages(tmpDir, {
      "package.json": { name: "my-app", version: "1.0.0" },
      "node_modules/x/package.json": { name: "x", version: "1.0.0" },
    })
    // the package at node_modules/x, in the graph under the name ".."
    const tree = {
      name: "my-app",
      version: "1.0.0",
      path: root,
      dependencies: { "..": { name: "x", version: "1.0.0", path: path.join(root, "node_modules", "x") } },
    } as unknown as NpmDependency
    const graph: DependencyGraph = { "my-app": { dependencies: ["..@1.0.0"] }, "..@1.0.0": { dependencies: [] } }
    const error = await rejection(new CannedGraphCollector(root, tmpDir, tree, graph).getNodeModules({ packageName: "my-app" }))
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect(error.message).toContain(`".." of my-app `)
  })
})

describe("node_modules destinations", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  /** The file sets of the dependencies `nodeModules`, as a collector returns them, for an app copied to `<appDir>/out/app`. */
  async function nodeModuleFileSets(appDir: string, tmpDir: TmpDir, nodeModules: Array<NodeModuleInfo>) {
    vi.spyOn(TraversalNodeModulesCollector.prototype, "getNodeModules").mockResolvedValue({ nodeModules, logSummary: new ModuleManager().logSummary })
    const dependencies = Object.fromEntries(nodeModules.map(it => [it.name, it.version]))
    const packager = {
      appDir,
      projectDir: appDir,
      tempDirManager: tmpDir,
      nodePackageName: "my-app",
      platform: { nodeName: "linux" },
      originalMetadata: { dependencies },
      metadata: { dependencies },
      config: {},
      appInfo: { type: "commonjs" },
      getWorkspaceRoot: () => Promise.resolve(appDir),
      getPackageManager: () => Promise.resolve(PM.TRAVERSAL),
    }
    return computeNodeModuleFileSets(packager as any, {}, new FileMatcher(appDir, path.join(appDir, "out", "app"), it => it), Arch.x64, false)
  }

  async function packageDir(appDir: string, name: string): Promise<string> {
    const dir = path.join(appDir, "node_modules", name)
    await fse.outputJson(path.join(dir, "package.json"), { name, version: "1.0.0" })
    return dir
  }

  test("a scoped dependency is copied into node_modules/@scope/name", async ({ expect, tmpDir }) => {
    const appDir = await tmpDir.getTempDir({ prefix: "dependency-destination" })
    const dir = await packageDir(appDir, "@scope/lib")
    const fileSets = await nodeModuleFileSets(appDir, tmpDir, [{ name: "@scope/lib", version: "1.0.0", dir }])
    expect(fileSets.map(it => it.destination)).toEqual([path.join(appDir, "out", "app", "node_modules", "@scope", "lib")])
  })

  test("a dependency whose destination is not a folder inside node_modules is refused", async ({ expect, tmpDir }) => {
    const appDir = await tmpDir.getTempDir({ prefix: "dependency-destination" })
    const dir = await packageDir(appDir, "sub")
    for (const name of ["../sub", "..", "."]) {
      const error = await rejection(nodeModuleFileSets(appDir, tmpDir, [{ name, version: "1.0.0", dir }]))
      expect(error, name).toBeInstanceOf(InvalidConfigurationError)
      expect(error.message).toContain(`refusing to copy the dependency ${JSON.stringify(name)}`)
      vi.restoreAllMocks()
    }
  })

  test("so is a nested dependency whose destination leaves node_modules", async ({ expect, tmpDir }) => {
    const appDir = await tmpDir.getTempDir({ prefix: "dependency-destination" })
    const lib = await packageDir(appDir, "lib")
    const sub = await packageDir(appDir, "sub")
    // lib is copied to out/app/node_modules/lib, so "../../../sub" below its node_modules is out/app/sub
    const error = await rejection(
      nodeModuleFileSets(appDir, tmpDir, [{ name: "lib", version: "1.0.0", dir: lib, dependencies: [{ name: "../../../sub", version: "1.0.0", dir: sub }] }])
    )
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect(error.message).toContain(path.join(appDir, "out", "app", "sub"))
  })

  test("a nested dependency whose destination leaves the node_modules folder of the package that depends on it is refused, naming that folder", async ({ expect, tmpDir }) => {
    const appDir = await tmpDir.getTempDir({ prefix: "dependency-destination" })
    const lib = await packageDir(appDir, "lib")
    const other = await packageDir(appDir, "other")
    // below lib's node_modules, "../../other" is out/app/node_modules/other, the folder of another package
    const error = await rejection(
      nodeModuleFileSets(appDir, tmpDir, [{ name: "lib", version: "1.0.0", dir: lib, dependencies: [{ name: "../../other", version: "1.0.0", dir: other }] }])
    )
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect(error.message).toContain(`"${path.join(appDir, "out", "app", "node_modules", "lib", "node_modules")}"`)
    expect(error.message.endsWith(` See ${DEPENDENCY_NAMES_DOCS_URL} and ${DEPENDENCY_NAMES_MIGRATION_URL}`)).toBe(true)
  })

  test("a nested scoped dependency is copied into node_modules/@scope/name of the package that depends on it", async ({ expect, tmpDir }) => {
    const appDir = await tmpDir.getTempDir({ prefix: "dependency-destination" })
    const lib = await packageDir(appDir, "lib")
    const scoped = await packageDir(appDir, "@scope/name")
    const fileSets = await nodeModuleFileSets(appDir, tmpDir, [{ name: "lib", version: "1.0.0", dir: lib, dependencies: [{ name: "@scope/name", version: "1.0.0", dir: scoped }] }])
    const libDestination = path.join(appDir, "out", "app", "node_modules", "lib")
    expect(fileSets.map(it => it.destination)).toEqual([libDestination, path.join(libDestination, "node_modules", "@scope", "name")])
  })
})

describe("app.asar", () => {
  async function fileSetOf(src: string, destination: string, names: Array<string>): Promise<ResolvedFileSet> {
    const metadata = new Map<string, Stats>()
    const files = names.map(it => path.join(src, it))
    for (const file of files) {
      metadata.set(file, await fs.lstat(file))
    }
    return { src, destination, files, metadata }
  }

  /** An app with main.js and a dependency file set (lib/sub, holding native.node) copied to `dependencyDestination`, relative to the app destination. */
  async function packWithDependencyAt(base: string, dependencyDestination: (defaultDestination: string) => string) {
    const appDir = path.join(base, "app")
    const resourcesDir = path.join(base, "out", "resources")
    const defaultDestination = path.join(resourcesDir, "app")
    const dependencyDir = path.join(appDir, "node_modules", "lib", "sub")
    await fse.outputFile(path.join(appDir, "main.js"), "main")
    await fse.outputFile(path.join(dependencyDir, "native.node"), "native")
    await fs.mkdir(resourcesDir, { recursive: true })

    const fileSets = [await fileSetOf(appDir, defaultDestination, ["main.js"]), await fileSetOf(dependencyDir, dependencyDestination(defaultDestination), ["native.node"])]
    const packager = { projectDir: base, appDir, getWorkspaceRoot: () => Promise.resolve(base), getExternalLinkPolicy: () => Promise.resolve(ExternalLinkPolicy.NONE) }
    const pack = new AsarPackager(packager as any, {
      defaultDestination,
      resourcePath: resourcesDir,
      options: { smartUnpack: false },
      // unpacked: written to the file system next to app.asar
      unpackPattern: file => file.endsWith(".node"),
    }).pack(fileSets)
    return { pack, resourcesDir }
  }

  test("a file whose path in the archive leads outside it is refused before anything is written", async ({ expect, tmpDir }) => {
    const base = await tmpDir.getTempDir({ prefix: "asar-destination" })
    // the destination of a dependency named "../../sub": resources/sub, outside both app.asar and app.asar.unpacked
    const { pack, resourcesDir } = await packWithDependencyAt(base, defaultDestination => path.join(defaultDestination, "node_modules", "../../sub"))
    const error = await rejection(pack)
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect(error.message).toContain(JSON.stringify(path.join("..", "sub", "native.node")))
    expect(error.message.endsWith(` See ${ASAR_DESTINATIONS_DOCS_URL} and ${ASAR_DESTINATIONS_MIGRATION_URL}`)).toBe(true)
    await expect(fs.lstat(path.join(resourcesDir, "sub"))).rejects.toThrow("ENOENT")
    await expect(fs.lstat(path.join(resourcesDir, "app.asar"))).rejects.toThrow("ENOENT")
  })

  test("so is a file of a fileOptions.files entry whose to leads out of the app directory", async ({ expect, tmpDir }) => {
    const base = await tmpDir.getTempDir({ prefix: "asar-destination" })
    const appDir = path.join(base, "app")
    const outDir = path.join(base, "out")
    const resourcesDir = path.join(outDir, "resources")
    const defaultDestination = path.join(resourcesDir, "app")
    await fse.outputFile(path.join(appDir, "main.js"), "main")
    await fse.outputFile(path.join(appDir, "extra", "data.txt"), "data")
    await fs.mkdir(resourcesDir, { recursive: true })

    const matchers = getFileMatchers({ fileOptions: { files: ["main.js", { from: "extra", to: "../extra" }] } }, "files", defaultDestination, {
      macroExpander: it => it,
      customBuildOptions: {},
      globalOutDir: outDir,
      defaultSrc: appDir,
    })
    const packager = { projectDir: base, appDir, getWorkspaceRoot: () => Promise.resolve(base), getExternalLinkPolicy: () => Promise.resolve(ExternalLinkPolicy.NONE) }
    const fileSets = await computeFileSets(matchers ?? [], null, packager as any)
    const error = await rejection(
      new AsarPackager(packager as any, { defaultDestination, resourcePath: resourcesDir, options: { smartUnpack: false }, unpackPattern: undefined }).pack(fileSets)
    )
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect(error.message).toContain(JSON.stringify(path.join("..", "extra", "data.txt")))
    await expect(fs.lstat(path.join(resourcesDir, "app.asar"))).rejects.toThrow("ENOENT")
  })

  test("the linked sections exist on the contents and build changes pages", async ({ expect }) => {
    expect(ASAR_DESTINATIONS_DOCS_URL).toBe("https://www.electron.build/docs/contents#destinations-inside-app-asar")
    expect(ASAR_DESTINATIONS_MIGRATION_URL).toBe("https://www.electron.build/docs/migration/v27-build-changes#files-destinations-stay-inside-app-asar")
    const docs = path.join(import.meta.dirname, "../../website/docs")
    expect(await fs.readFile(path.join(docs, "contents.md"), "utf8")).toContain("{#destinations-inside-app-asar}")
    expect(await fs.readFile(path.join(docs, "migration", "v27-build-changes.md"), "utf8")).toContain("{#files-destinations-stay-inside-app-asar}")
  })

  test.ifWindows("a file on another drive than the archive is refused", async ({ expect, tmpDir }) => {
    const base = await tmpDir.getTempDir({ prefix: "asar-destination" })
    // path.relative gives an absolute path between drives; nothing is read or written on the other drive
    const otherDrive = base.toUpperCase().startsWith("Z") ? "Y:\\" : "Z:\\"
    const { pack } = await packWithDependencyAt(base, () => path.join(otherDrive, "sub"))
    const error = await rejection(pack)
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect(error.message).toContain(JSON.stringify(path.join(otherDrive, "sub", "native.node")))
  })
})
