import { describe, type ExpectStatic, test } from "vitest"
import * as fse from "fs-extra"
import * as path from "path"
import { NpmNodeModulesCollector } from "app-builder-lib/src/node-module-collector/npmNodeModulesCollector"
import { PnpmNodeModulesCollector } from "app-builder-lib/src/node-module-collector/pnpmNodeModulesCollector"
import { TraversalNodeModulesCollector } from "app-builder-lib/src/node-module-collector/traversalNodeModulesCollector"
import { LogMessageByKey } from "app-builder-lib/src/node-module-collector/moduleManager"
import type { NodeModuleInfo, NpmDependency, PnpmDependency } from "app-builder-lib/src/node-module-collector/types"
import type { TmpDir } from "temp-file"

// Peer dependencies of production dependencies are needed at runtime: `@agentclientprotocol/sdk` imports its
// peer `zod`, which npm 7+ / pnpm install automatically, but the packaged app failed with "Cannot find package
// 'zod'" because the collectors only followed `dependencies` (#10642). Only installed peers may be kept: a missing
// (optional) peer must not fail the build, and a peer the app declares as a devDependency (`electron`) stays out.
//
// Shared on-disk layout (flat, like a hoisted install):
//   my-app -> sdk (peers: zod, electron, shared) and ws (peers: bufferutil, missing-peer, neither installed,
//   and the optional peer encoding, installed for some other package)
//   sdk -> shared (declared as both a dependency and a peer) -> shared-dep
//   ws -> opt-shared (declared as both an optional dependency and a peer) -> opt-shared-dep
//   zod -> zod-core
//   devDependencies: electron (also a peer of sdk), dev-only
const PACKAGES: Record<string, object> = {
  "package.json": {
    name: "my-app",
    version: "1.0.0",
    dependencies: { sdk: "^2.0.0", ws: "^8.0.0" },
    devDependencies: { electron: "^30.0.0", "dev-only": "^1.0.0" },
  },
  "node_modules/sdk/package.json": {
    name: "sdk",
    version: "2.6.0",
    dependencies: { shared: "^1.0.0" },
    peerDependencies: { zod: "^3.0.0", electron: ">=13.0.0", shared: "^1.0.0" },
  },
  "node_modules/shared/package.json": { name: "shared", version: "1.0.0", dependencies: { "shared-dep": "^1.0.0" } },
  "node_modules/shared-dep/package.json": { name: "shared-dep", version: "1.0.0" },
  "node_modules/zod/package.json": { name: "zod", version: "3.23.0", dependencies: { "zod-core": "^1.0.0" } },
  "node_modules/zod-core/package.json": { name: "zod-core", version: "1.0.0" },
  "node_modules/ws/package.json": {
    name: "ws",
    version: "8.18.0",
    optionalDependencies: { "opt-shared": "^1.0.0" },
    peerDependencies: { bufferutil: "^4.0.1", "missing-peer": "^1.0.0", "opt-shared": "^1.0.0", encoding: "^0.1.0" },
    peerDependenciesMeta: { bufferutil: { optional: true }, encoding: { optional: true } },
  },
  "node_modules/encoding/package.json": { name: "encoding", version: "0.1.13" },
  "node_modules/opt-shared/package.json": { name: "opt-shared", version: "1.0.0", dependencies: { "opt-shared-dep": "^1.0.0" } },
  "node_modules/opt-shared-dep/package.json": { name: "opt-shared-dep", version: "1.0.0" },
  "node_modules/electron/package.json": { name: "electron", version: "30.0.0" },
  "node_modules/dev-only/package.json": { name: "dev-only", version: "1.0.0" },
}

async function writePackages(tmpDir: TmpDir, packages: Record<string, object> = PACKAGES): Promise<string> {
  const root = await tmpDir.getTempDir({ prefix: "peer-deps" })
  for (const [rel, json] of Object.entries(packages)) {
    const file = path.join(root, rel)
    await fse.ensureDir(path.dirname(file))
    await fse.writeJson(file, json)
  }
  return root
}

function collectedNames(nodeModules: NodeModuleInfo[]): string[] {
  const names = new Set<string>()
  const visit = (nodes: NodeModuleInfo[]) => {
    for (const node of nodes) {
      names.add(node.name)
      visit(node.dependencies ?? [])
    }
  }
  visit(nodeModules)
  return [...names].sort()
}

async function expectInstalledPeersCollected(result: Awaited<ReturnType<NpmNodeModulesCollector["getNodeModules"]>>, expect: ExpectStatic) {
  expect(collectedNames(result.nodeModules)).toEqual(["opt-shared", "opt-shared-dep", "sdk", "shared", "shared-dep", "ws", "zod", "zod-core"])
  // the missing peers are neither invented nor reported as missing production dependencies (which fails the build)
  expect(result.logSummary[LogMessageByKey.PKG_NOT_FOUND]).toEqual([])
  expect(result.logSummary[LogMessageByKey.PKG_NOT_ON_DISK]).toEqual([])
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

class CannedPnpmCollector extends PnpmNodeModulesCollector {
  constructor(
    rootDir: string,
    tmpDir: TmpDir,
    private readonly cannedTree: PnpmDependency
  ) {
    super(rootDir, tmpDir)
  }

  protected override getDependenciesTree(): Promise<PnpmDependency> {
    return this.parseDependenciesTree(JSON.stringify([this.cannedTree]))
  }
}

describe("installed peer dependencies are collected (#10642)", () => {
  test("npm", async ({ expect, tmpDir }) => {
    const root = await writePackages(tmpDir)
    const nm = (name: string) => path.join(root, "node_modules", name)
    // Shape of `npm list -a --omit dev --json --long`: peer edges are listed in `dependencies` but not in
    // `_dependencies`, a missing optional peer is `{}` and a missing required one has no version.
    const tree = {
      name: "my-app",
      version: "1.0.0",
      path: root,
      _dependencies: { sdk: "^2.0.0", ws: "^8.0.0" },
      devDependencies: { electron: "^30.0.0", "dev-only": "^1.0.0" },
      peerDependencies: {},
      dependencies: {
        sdk: {
          name: "sdk",
          version: "2.6.0",
          path: nm("sdk"),
          _dependencies: { shared: "^1.0.0" },
          peerDependencies: { zod: "^3.0.0", electron: ">=13.0.0", shared: "^1.0.0" },
          dependencies: {
            shared: {
              name: "shared",
              version: "1.0.0",
              path: nm("shared"),
              _dependencies: { "shared-dep": "^1.0.0" },
              peerDependencies: {},
              dependencies: { "shared-dep": { name: "shared-dep", version: "1.0.0", path: nm("shared-dep"), _dependencies: {}, peerDependencies: {} } },
            },
            electron: { name: "electron", version: "30.0.0", path: nm("electron"), _dependencies: {}, peerDependencies: {} },
            zod: {
              name: "zod",
              version: "3.23.0",
              path: nm("zod"),
              _dependencies: { "zod-core": "^1.0.0" },
              peerDependencies: {},
              dependencies: { "zod-core": { name: "zod-core", version: "1.0.0", path: nm("zod-core"), _dependencies: {}, peerDependencies: {} } },
            },
          },
        },
        ws: {
          name: "ws",
          version: "8.18.0",
          path: nm("ws"),
          _dependencies: { "opt-shared": "^1.0.0" },
          peerDependencies: { bufferutil: "^4.0.1", "missing-peer": "^1.0.0", "opt-shared": "^1.0.0", encoding: "^0.1.0" },
          peerDependenciesMeta: { bufferutil: { optional: true }, encoding: { optional: true } },
          dependencies: {
            bufferutil: {},
            encoding: { name: "encoding", version: "0.1.13", path: nm("encoding"), _dependencies: {}, peerDependencies: {} },
            "missing-peer": { required: "^1.0.0", missing: true },
            "opt-shared": {
              name: "opt-shared",
              version: "1.0.0",
              path: nm("opt-shared"),
              _dependencies: { "opt-shared-dep": "^1.0.0" },
              peerDependencies: {},
              dependencies: { "opt-shared-dep": { name: "opt-shared-dep", version: "1.0.0", path: nm("opt-shared-dep"), _dependencies: {}, peerDependencies: {} } },
            },
          },
        },
      },
    } as unknown as NpmDependency

    await expectInstalledPeersCollected(await new CannedNpmCollector(root, tmpDir, tree).getNodeModules({ packageName: "my-app" }), expect)
  })

  test("pnpm", async ({ expect, tmpDir }) => {
    const root = await writePackages(tmpDir)
    const dep = (name: string, version: string, dependencies: Record<string, unknown> = {}) => ({
      from: name,
      version,
      resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
      path: path.join(root, "node_modules", name),
      dependencies,
    })
    // `pnpm list --prod --json` lists the peers it resolved (including a dev-only one) as dependencies, and
    // leaves out the ones that are not installed.
    const tree = {
      name: "my-app",
      version: "1.0.0",
      path: root,
      dependencies: {
        sdk: dep("sdk", "2.6.0", {
          electron: dep("electron", "30.0.0"),
          shared: dep("shared", "1.0.0", { "shared-dep": dep("shared-dep", "1.0.0") }),
          zod: dep("zod", "3.23.0", { "zod-core": dep("zod-core", "1.0.0") }),
        }),
        ws: dep("ws", "8.18.0", { encoding: dep("encoding", "0.1.13"), "opt-shared": dep("opt-shared", "1.0.0", { "opt-shared-dep": dep("opt-shared-dep", "1.0.0") }) }),
      },
    } as unknown as PnpmDependency

    await expectInstalledPeersCollected(await new CannedPnpmCollector(root, tmpDir, tree).getNodeModules({ packageName: "my-app" }), expect)
    // the app's devDependencies are also read from the app node's own directory, which pnpm may leave out
    const treeWithoutRootPath = { ...tree, path: undefined } as unknown as PnpmDependency
    await expectInstalledPeersCollected(await new CannedPnpmCollector(root, tmpDir, treeWithoutRootPath).getNodeModules({ packageName: "my-app" }), expect)
  })

  test("node_modules traversal (bun and fallback)", async ({ expect, tmpDir }) => {
    const root = await writePackages(tmpDir)
    await expectInstalledPeersCollected(await new TraversalNodeModulesCollector(root, tmpDir).getNodeModules({ packageName: "my-app" }), expect)
  })

  test("npm workspace collected from its root: the app's own devDependencies still keep a peer out", async ({ expect, tmpDir }) => {
    const root = await writePackages(tmpDir, {
      "package.json": { name: "workspace-root", version: "1.0.0", workspaces: ["packages/*"] },
      "packages/app/package.json": { name: "my-app", version: "1.0.0", dependencies: { sdk: "^2.0.0" }, devDependencies: { electron: "^30.0.0" } },
      "node_modules/sdk/package.json": { name: "sdk", version: "2.6.0", peerDependencies: { electron: ">=13.0.0" } },
      "node_modules/electron/package.json": { name: "electron", version: "30.0.0" },
    })
    const nm = (name: string) => path.join(root, "node_modules", name)
    const tree = {
      name: "workspace-root",
      version: "1.0.0",
      path: root,
      workspaces: ["packages/*"],
      _dependencies: {},
      dependencies: {
        "my-app": {
          name: "my-app",
          version: "1.0.0",
          path: path.join(root, "packages", "app"),
          _dependencies: { sdk: "^2.0.0" },
          dependencies: {
            sdk: {
              name: "sdk",
              version: "2.6.0",
              path: nm("sdk"),
              _dependencies: {},
              peerDependencies: { electron: ">=13.0.0" },
              dependencies: { electron: { name: "electron", version: "30.0.0", path: nm("electron"), _dependencies: {} } },
            },
          },
        },
      },
    } as unknown as NpmDependency

    const { nodeModules } = await new CannedNpmCollector(root, tmpDir, tree).getNodeModules({ packageName: "my-app" })
    expect(collectedNames(nodeModules)).toEqual(["sdk"])
  })

  test("an installed peer that is an ignored production dependency is not collected", async ({ expect, tmpDir }) => {
    // electron is installed as a peer of sdk only (the app does not declare it at all)
    const root = await writePackages(tmpDir, {
      "package.json": { name: "my-app", version: "1.0.0", dependencies: { sdk: "^2.0.0" } },
      "node_modules/sdk/package.json": { name: "sdk", version: "2.6.0", peerDependencies: { electron: ">=13.0.0" } },
      "node_modules/electron/package.json": { name: "electron", version: "30.0.0" },
    })
    const collect = (ignoredDependencies: string[]) => new TraversalNodeModulesCollector(root, tmpDir).getNodeModules({ packageName: "my-app", ignoredDependencies })
    expect(collectedNames((await collect([])).nodeModules)).toEqual(["electron", "sdk"])
    expect(collectedNames((await collect(["electron"])).nodeModules)).toEqual(["sdk"])
  })

  test("devDependencies of the workspace root keep a peer out, but not those of a package.json above it", async ({ expect, tmpDir }) => {
    const outer = await writePackages(tmpDir, {
      "package.json": { name: "unrelated", version: "1.0.0", devDependencies: { zod: "^3.0.0" } },
      "workspace/package.json": { name: "workspace-root", version: "1.0.0", workspaces: ["packages/*"], devDependencies: { typescript: "^5.0.0" } },
      "workspace/packages/app/package.json": { name: "my-app", version: "1.0.0", dependencies: { i18n: "^1.0.0" } },
      "workspace/node_modules/i18n/package.json": { name: "i18n", version: "1.0.0", peerDependencies: { typescript: "^5.0.0", zod: "^3.0.0" } },
      "workspace/node_modules/typescript/package.json": { name: "typescript", version: "5.8.2" },
      "workspace/node_modules/zod/package.json": { name: "zod", version: "3.23.0" },
    })
    const workspaceRoot = path.join(outer, "workspace")
    const appDir = path.join(workspaceRoot, "packages", "app")
    // as appFileCopier passes them: the app dir, the project dir and the workspace root
    const { nodeModules } = await new TraversalNodeModulesCollector(appDir, tmpDir).getNodeModules({ packageName: "my-app", devDependencyDirs: [appDir, workspaceRoot] })
    expect(collectedNames(nodeModules)).toEqual(["i18n", "zod"])
  })

  // A package used in several places is fully listed only once; with only peers, its other occurrences have no children.
  const DEDUPED_PACKAGES: Record<string, object> = {
    "package.json": { name: "my-app", version: "1.0.0", dependencies: { "a-pkg": "^1.0.0", sdk: "^2.0.0" } },
    "node_modules/a-pkg/package.json": { name: "a-pkg", version: "1.0.0", dependencies: { sdk: "^2.0.0" } },
    "node_modules/sdk/package.json": { name: "sdk", version: "2.6.0", peerDependencies: { zod: "^3.0.0", "missing-peer": "^1.0.0" } },
    "node_modules/zod/package.json": { name: "zod", version: "3.23.0" },
  }

  test("npm: a peer of a package whose first occurrence is deduped", async ({ expect, tmpDir }) => {
    const root = await writePackages(tmpDir, DEDUPED_PACKAGES)
    const nm = (name: string) => path.join(root, "node_modules", name)
    const sdk = { name: "sdk", version: "2.6.0", path: nm("sdk"), _dependencies: {}, peerDependencies: { zod: "^3.0.0", "missing-peer": "^1.0.0" } }
    const tree = {
      name: "my-app",
      version: "1.0.0",
      path: root,
      _dependencies: { "a-pkg": "^1.0.0", sdk: "^2.0.0" },
      dependencies: {
        "a-pkg": { name: "a-pkg", version: "1.0.0", path: nm("a-pkg"), _dependencies: { sdk: "^2.0.0" }, dependencies: { sdk } },
        sdk: { ...sdk, dependencies: { "missing-peer": { required: "^1.0.0", missing: true }, zod: { name: "zod", version: "3.23.0", path: nm("zod"), _dependencies: {} } } },
      },
    } as unknown as NpmDependency

    const result = await new CannedNpmCollector(root, tmpDir, tree).getNodeModules({ packageName: "my-app" })
    expect(collectedNames(result.nodeModules)).toEqual(["a-pkg", "sdk", "zod"])
    expect(result.logSummary[LogMessageByKey.PKG_NOT_FOUND]).toEqual([])
    expect(result.logSummary[LogMessageByKey.PKG_NOT_ON_DISK]).toEqual([])
  })

  test("pnpm: a peer of a package listed without its children (a link: package or a deduped stub)", async ({ expect, tmpDir }) => {
    const root = await writePackages(tmpDir, DEDUPED_PACKAGES)
    const dep = (name: string, version: string, extra: object = {}) => ({ from: name, version, path: path.join(root, "node_modules", name), ...extra })
    const tree = {
      name: "my-app",
      version: "1.0.0",
      path: root,
      dependencies: { "a-pkg": dep("a-pkg", "1.0.0", { dependencies: { sdk: dep("sdk", "2.6.0") } }), sdk: dep("sdk", "2.6.0") },
    } as unknown as PnpmDependency

    const result = await new CannedPnpmCollector(root, tmpDir, tree).getNodeModules({ packageName: "my-app" })
    expect(collectedNames(result.nodeModules)).toEqual(["a-pkg", "sdk", "zod"])
    expect(result.logSummary[LogMessageByKey.PKG_NOT_FOUND]).toEqual([])
    expect(result.logSummary[LogMessageByKey.PKG_NOT_ON_DISK]).toEqual([])
  })
})
