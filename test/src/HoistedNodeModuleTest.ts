import { AsarFilesystem, PM, PnpmNodeModulesCollector, readAsar } from "app-builder-lib/internal"
import { spawn } from "builder-util"
import { Arch, DIR_TARGET, Platform } from "electron-builder"
import * as path from "path"
import { appTwoThrows, assertPack, linuxDirTarget, modifyPackageJson, verifyAsarFileTree } from "./helpers/packTester"
import { ELECTRON_VERSION } from "./helpers/testConfig"
import { copy, lstat, mkdir, outputFile, outputJson, pathExists, readJson, realpath, rm, symlink, writeJson } from "fs-extra"
import { assertThat } from "./helpers/fileAssert"
import { dump } from "js-yaml"
import type { ExpectStatic } from "vitest"
import type { TmpDir } from "temp-file"

describe("node_module collectors", () => {
  test("yarn workspace", ({ expect }) =>
    assertPack(
      expect,
      "test-app-yarn-workspace",
      {
        targets: linuxDirTarget,
        projectDir: "packages/test-app",
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.YARN,
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  test("conflict versions", ({ expect }) =>
    assertPack(
      expect,
      "test-app-yarn-workspace-version-conflict",
      {
        targets: linuxDirTarget,
        projectDir: "packages/test-app",
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.YARN,
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  // https://github.com/electron-userland/electron-builder/issues/10033
  // An app with zero production dependencies must not bundle anything: without the guard in
  // collectNodeModulesWithLogging, the search skips the app's empty node_modules, climbs to the
  // workspace root, and vacuously accepts the entire hoisted workspace tree.
  test("yarn workspace app with zero production dependencies bundles no node_modules", ({ expect }) =>
    assertPack(
      expect,
      "test-app-yarn-workspace",
      {
        targets: linuxDirTarget,
        projectDir: "packages/test-app",
      },
      {
        packageManager: PM.YARN,
        projectDirCreated: async projectDir => {
          // Populate the workspace-root node_modules with production dependencies of its own,
          // so a walk-up from the app would find a non-empty tree to (wrongly) bundle.
          await modifyPackageJson(projectDir, data => {
            data.dependencies = {
              "is-odd": "3.0.1",
            }
          })
          await modifyPackageJson(path.join(projectDir, "packages", "test-app"), data => {
            delete data.dependencies
          })
        },
        packed: async context => {
          const asarFs = await readAsar(path.join(context.getResources(Platform.LINUX), "app.asar"))
          expect(asarFs.searchNodeFromDirectory("node_modules", false)).toBeNull()
        },
      }
    ))

  test("yarn several workspaces", ({ expect }) =>
    assertPack(
      expect,
      "test-app-yarn-several-workspace",
      {
        targets: linuxDirTarget,
        projectDir: "packages/test-app",
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.YARN,
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  test("yarn several workspaces and asarUnpack", ({ expect }) =>
    assertPack(
      expect,
      "test-app-yarn-several-workspace",
      {
        targets: linuxDirTarget,
        projectDir: "packages/test-app",
        config: {
          asar: { unpack: ["**/node_modules/ms/**/*"] },
        },
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.YARN,
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  test.ifLinux("yarn two package.json w/ native mac-only module (optional dep)", ({ expect }) =>
    assertPack(
      expect,
      "test-app-two-native-modules",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.YARN,
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    )
  )

  // https://github.com/electron-userland/electron-builder/issues/9865
  // esbuild pulls a single-arch darwin binary (`@esbuild/darwin-arm64` or `@esbuild/darwin-x64`) via its
  // optionalDependencies; npm installs only the host's variant. Before the collector's `cpu`/`os` filter, that
  // single-arch binary was copied identically into BOTH universal slices and `@electron/universal` aborted with
  // `Detected file "…@esbuild/…/bin/esbuild" that's the same in both x64 and arm64 builds`. The build should now
  // succeed: the binary is filtered out of the mismatched slice and reported as `singleArchFiles` for the merge.
  test.ifMac("mac universal build with a single-arch platform-specific optional dependency (esbuild)", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: Platform.MAC.createTarget(DIR_TARGET, Arch.universal),
      },
      {
        signedMac: false,
        projectDirCreated: projectDir =>
          modifyPackageJson(projectDir, data => {
            data.dependencies = {
              esbuild: "0.21.5",
            }
          }),
        packed: async context => {
          const resourceDir = context.getResources(Platform.MAC, Arch.universal)
          // The universal app was produced (the merge no longer aborts) and esbuild's JS package is bundled.
          const asarFs = await readAsar(path.join(resourceDir, "app.asar"))
          expect(await asarFs.readJson(`node_modules${path.sep}esbuild${path.sep}package.json`)).toMatchObject({ name: "esbuild" })

          // npm installs only the *host* arch's platform binary, so the universal app carries that single-arch
          // binary through the merge (and not the other arch's, which was never on disk). Deriving the expected
          // arch from `process.arch` keeps this deterministic across arm64 and x64 CI runners.
          const esbuildScope = path.join(resourceDir, "app.asar.unpacked", "node_modules", "@esbuild")
          const hostArch = process.arch === "x64" ? "x64" : "arm64"
          const otherArch = hostArch === "x64" ? "arm64" : "x64"
          await assertThat(expect, path.join(esbuildScope, `darwin-${hostArch}`, "bin", "esbuild")).isFile()
          await assertThat(expect, path.join(esbuildScope, `darwin-${otherArch}`)).doesNotExist()
        },
      }
    )
  )

  // Companion to the test above: when the project opts into installing *both* macOS arch variants
  // (here via pnpm `supportedArchitectures`), the symmetric universal slices carry both single-arch
  // binaries into the final app — so a runtime dependency resolves correctly on Intel AND Apple Silicon.
  test.ifMac("mac universal build bundles both arch variants when both are installed (pnpm supportedArchitectures)", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: Platform.MAC.createTarget(DIR_TARGET, Arch.universal),
      },
      {
        signedMac: false,
        packageManager: PM.PNPM,
        // Force pnpm to install the platform packages for BOTH macOS arches, not just the build host's.
        packageManagerSettings: { supportedArchitectures: { os: ["darwin"], cpu: ["x64", "arm64"] } },
        projectDirCreated: projectDir =>
          modifyPackageJson(projectDir, data => {
            data.dependencies = {
              esbuild: "0.21.5",
            }
          }),
        packed: async context => {
          const esbuildScope = path.join(context.getResources(Platform.MAC, Arch.universal), "app.asar.unpacked", "node_modules", "@esbuild")
          // Both arch variants are present, so esbuild's runtime resolution works on either architecture.
          await assertThat(expect, path.join(esbuildScope, "darwin-x64", "bin", "esbuild")).isFile()
          await assertThat(expect, path.join(esbuildScope, "darwin-arm64", "bin", "esbuild")).isFile()
        },
      }
    )
  )

  test("yarn two package.json", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.YARN,
        projectDirCreated: async (projectDir, _tmpDir, testEnv) => {
          await modifyPackageJson(projectDir, data => {
            data.dependencies = {
              "is-odd": "3.0.1",
            }
            data.devDependencies = {
              electron: ELECTRON_VERSION,
              "fs-extra": "11.0.0",
              "patch-package": "8.0.0",
            }
            data.build.directories = {
              app: "app",
            }
          })

          await mkdir(path.join(projectDir, "app"))
          await copy(path.join(projectDir, "index.html"), path.join(projectDir, "app", "index.html"))
          await copy(path.join(projectDir, "index.js"), path.join(projectDir, "app", "index.js"))

          // delete package.json devDependencies
          const packageJson = await readJson(path.join(projectDir, "package.json"))
          delete packageJson.devDependencies
          delete packageJson.build
          delete packageJson.scripts
          await writeJson(path.join(projectDir, "app", "package.json"), packageJson)

          await spawn("yarn", ["install"], {
            cwd: projectDir,
            env: testEnv,
            stdio: "ignore",
          })
          await spawn("yarn", ["install"], {
            cwd: path.join(projectDir, "app"),
            env: testEnv,
            stdio: "ignore",
          })
        },
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  test("yarn two package.json without node_modules", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.YARN,
        projectDirCreated: async (projectDir, _tmpDir, testEnv) => {
          await modifyPackageJson(projectDir, data => {
            data.dependencies = {
              "is-odd": "3.0.1",
            }
            data.devDependencies = {
              electron: ELECTRON_VERSION,
              "fs-extra": "11.0.0",
            }
            data.build.directories = {
              app: "app",
            }
          })
          await spawn("yarn", ["install"], {
            cwd: projectDir,
            env: testEnv,
            stdio: "ignore",
          })

          await mkdir(path.join(projectDir, "app"))
          await rm(path.join(projectDir, "app", "node_modules"), { recursive: true, force: true })
          await copy(path.join(projectDir, "index.html"), path.join(projectDir, "app", "index.html"))
          await copy(path.join(projectDir, "index.js"), path.join(projectDir, "app", "index.js"))

          // delete package.json devDependencies
          const packageJson = await readJson(path.join(projectDir, "package.json"))
          delete packageJson.devDependencies
          delete packageJson.build
          delete packageJson.scripts
          await writeJson(path.join(projectDir, "app", "package.json"), packageJson)
        },
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  // Pre-existing, never-executed test: it lived inside the former `describe.ifNotWindows` block,
  // so the inner `ifWindows` guard meant it ran on no platform. Unlike the symlink case below, it
  // adds a *non-symlink* absolute system path to `files`, which the glob layer simply does not
  // collect, so `protectSystemAndUnsafePaths` never fires and nothing throws. The expectation does
  // not hold for plain (non-symlink) paths; tracked for separate investigation of unsafe-path
  // rejection. Skipped here so it does not block the node-module-collector Windows coverage.
  test.skip("should throw when attempting to package a system file", async ({ expect }) => {
    const invalidPath = "C:\\Windows\\System32\\drivers\\etc\\hosts"
    return appTwoThrows(
      expect,
      {
        targets: Platform.WINDOWS.createTarget("dir", Arch.x64),
        projectDir: "app",
        config: {
          electronVersion: ELECTRON_VERSION,
          fileOptions: { files: ["index.js", "package.json", invalidPath] },
        },
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.YARN,
      },
      error => {
        expect(error).toBeInstanceOf(Error)
        expect(error.message).toContain("outside the package: electron-builder only packages files whose real path is inside the workspace root")
      }
    )
  })

  test.ifNotWindows("should throw when attempting to package a symlink to a system file", async ({ expect }) => {
    const invalidPath = "/etc/passwd"
    const buildConfig = {
      targets: Platform.current().createTarget("dir", Arch.x64),
      projectDir: "app",
      config: {
        electronVersion: ELECTRON_VERSION,
      },
    }
    await appTwoThrows(
      expect,
      buildConfig,
      {
        packageManager: PM.YARN,
        projectDirCreated: async projectDir => {
          await symlink(invalidPath, path.join(projectDir, "app", "badlink"))
        },
      },
      error => {
        expect(error).toBeInstanceOf(Error)
        expect(error.message).toContain("outside the package: electron-builder only packages files whose real path is inside the workspace root")
      }
    )
  })

  test("yarn workspace for scope name", ({ expect }) =>
    assertPack(
      expect,
      "test-app-yarn-several-workspace",
      {
        targets: linuxDirTarget,
        projectDir: "packages/test-app",
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.YARN,
        projectDirCreated: async projectDir => {
          const subAppDir = path.join(projectDir, "packages", "test-app")
          return modifyPackageJson(subAppDir, data => {
            data.name = "@scope/xxx-app"
            data.dependencies = {
              "is-odd": "3.0.1",
            }
          })
        },
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  // https://github.com/electron-userland/electron-builder/issues/8493
  test("pnpm es5-ext without hoisted config", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.PNPM,
        projectDirCreated: projectDir => {
          return Promise.all([
            modifyPackageJson(projectDir, data => {
              data.dependencies = {
                "es5-ext": "0.10.53",
              }
            }),
          ])
        },
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  // Same project as above, installed and listed by a pnpm >= 10.29.3. Since pnpm/pnpm#10601 `pnpm list --json`
  // prints a repeated subtree once and every later occurrence is a childless `deduped` stub, so the collector
  // has to recover those packages' dependencies from their package.json. Resolving them by name only wired
  // d@1.0.2 (needs es5-ext ^0.10.64) to the app's hoisted es5-ext@0.10.53 and dropped the whole 0.10.64
  // closure (nested es5-ext, esniff, event-emitter, next-tick@1.1.0) from the asar — #8493 again.
  // The exact version is pinned through `packageManager` so that this pnpm is what corepack activates for
  // both the install and the collector's `pnpm list`; the tree is asserted explicitly rather than via an
  // offset-based snapshot.
  test("pnpm es5-ext without hoisted config (pnpm 10.29.3+ deduped list output)", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        projectDirCreated: projectDir =>
          modifyPackageJson(projectDir, data => {
            data.packageManager =
              "pnpm@10.34.5+sha512.a4ee05f2f73658255bd6a89859c065a45c28a57daefae2c893a168ee2b73168c37b91e83e57ea67654ad03f03031746430e8bce38e362e042605fb8abc80192e"
            data.dependencies = {
              "es5-ext": "0.10.53",
            }
          }),
        packed: async context => {
          const asarFs = await readAsar(path.join(context.getResources(Platform.LINUX), "app.asar"))
          const packages = [...(await readAsarPackageVersions(asarFs))].map(([dir, version]) => `${dir}@${version}`).sort()

          // The app's es5-ext@0.10.53 is hoisted (three dependents); d and esniff need ^0.10.64 and keep
          // their own nested copy. The nested copies and esniff/event-emitter are what the bug removed.
          expect(packages.filter(it => !it.includes("next-tick"))).toEqual([
            "node_modules/d/node_modules/es5-ext@0.10.64",
            "node_modules/d@1.0.2",
            "node_modules/es5-ext@0.10.53",
            "node_modules/es6-iterator@2.0.3",
            "node_modules/es6-symbol@3.1.4",
            "node_modules/esniff/node_modules/es5-ext@0.10.64",
            "node_modules/esniff@2.0.1",
            "node_modules/event-emitter@0.3.5",
            "node_modules/ext@1.7.0",
            "node_modules/type@2.7.3",
          ])
          // next-tick@1.0.0 (es5-ext@0.10.53) and @1.1.0 (es5-ext@0.10.64) have one dependent each, so the
          // hoister breaks the tie by pnpm's output order — assert on the versions, not on the placement.
          const nextTicks = packages.filter(it => it.includes("next-tick"))
          expect(nextTicks.some(it => it.startsWith("node_modules/next-tick@"))).toBe(true)
          expect([...new Set(nextTicks.map(it => it.split("@").at(-1)))].sort()).toEqual(["1.0.0", "1.1.0"])
        },
      }
    ))

  // https://github.com/electron-userland/electron-builder/issues/10277
  // The app is named `debug` and depends on debug@4.4.1. Resolving the app's own package.json by name found
  // node_modules/debug instead, so only debug@4.4.1's dependencies (ms) were kept and the app's own `debug`
  // and `is-number` were silently left out of the asar.
  test("pnpm app named like one of its dependencies", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        projectDirCreated: projectDir =>
          modifyPackageJson(projectDir, data => {
            data.packageManager =
              "pnpm@10.34.5+sha512.a4ee05f2f73658255bd6a89859c065a45c28a57daefae2c893a168ee2b73168c37b91e83e57ea67654ad03f03031746430e8bce38e362e042605fb8abc80192e"
            data.name = "debug"
            data.dependencies = {
              debug: "4.4.1",
              "is-number": "7.0.0",
              ms: "2.1.3",
            }
          }),
        packed: async context => {
          const asarFs = await readAsar(path.join(context.getResources(Platform.LINUX), "app.asar"))
          const packages = [...(await readAsarPackageVersions(asarFs))].map(([dir, version]) => `${dir}@${version}`).sort()
          expect(packages).toEqual(["node_modules/debug@4.4.1", "node_modules/is-number@7.0.0", "node_modules/ms@2.1.3"])
        },
      }
    ))

  test("pnpm optional dependencies", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.PNPM,
        projectDirCreated: projectDir => {
          return Promise.all([
            modifyPackageJson(projectDir, data => {
              data.dependencies = {
                "electron-clear-data": "1.0.5",
              }
              data.optionalDependencies = {
                debug: "3.1.0",
              }
            }),
          ])
        },
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  test.ifLinux("pnpm optional dependency not installable on linux", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.PNPM,
        projectDirCreated: projectDir => {
          return Promise.all([
            modifyPackageJson(projectDir, data => {
              data.dependencies = {
                "electron-clear-data": "1.0.5",
              }
              data.optionalDependencies = {
                "node-mac-permissions": "2.3.0",
              }
            }),
          ])
        },
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    )
  )

  test("yarn electron-clear-data", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: Platform.WINDOWS.createTarget(DIR_TARGET, Arch.x64),
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.YARN,
        projectDirCreated: projectDir => {
          return Promise.all([
            modifyPackageJson(projectDir, data => {
              data.dependencies = {
                "electron-clear-data": "1.0.5",
              }
              data.optionalDependencies = {
                debug: "3.1.0",
              }
            }),
          ])
        },
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.WINDOWS), context.packager.appDir),
      }
    ))

  test("npm electron-clear-data", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: Platform.WINDOWS.createTarget(DIR_TARGET, Arch.x64),
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.NPM,
        projectDirCreated: projectDir => {
          return Promise.all([
            modifyPackageJson(projectDir, data => {
              data.dependencies = {
                "electron-clear-data": "1.0.5",
              }
              data.optionalDependencies = {
                debug: "3.1.0",
              }
            }),
          ])
        },
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.WINDOWS), context.packager.appDir),
      }
    ))

  // https://github.com/electron-userland/electron-builder/issues/8842
  test("yarn some module add by manual instead of install", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: Platform.WINDOWS.createTarget(DIR_TARGET, Arch.x64),
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.YARN,
        projectDirCreated: async projectDir => {
          await outputFile(path.join(projectDir, "node_modules", "foo", "package.json"), `{"name":"foo","version":"9.0.0","main":"index.js","license":"MIT"}`)
          await modifyPackageJson(projectDir, data => {
            data.dependencies = {
              debug: "3.1.0",
            }
          })
        },
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.WINDOWS), context.packager.appDir),
      }
    ))

  //https://github.com/electron-userland/electron-builder/issues/8857
  test("yarn max stack", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.YARN,
        projectDirCreated: projectDir => {
          return Promise.all([
            modifyPackageJson(projectDir, data => {
              data.dependencies = {
                "npm-run-all": "4.1.5",
              }
            }),
          ])
        },
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  test("pnpm max stack", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.PNPM,
        projectDirCreated: projectDir => {
          return Promise.all([
            modifyPackageJson(projectDir, data => {
              data.dependencies = {
                "npm-run-all": "4.1.5",
              }
            }),
          ])
        },
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  // Control for "yarn max stack": the same dependencies, installed by pnpm into a hoisted node_modules, so a node_modules file that comes
  // out different in only one of the two points at that package manager's install rather than at packing.
  test("pnpm max stack with node-linker=hoisted", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManagerSettings: { nodeLinker: "hoisted" },
        projectDirCreated: projectDir =>
          modifyPackageJson(projectDir, data => {
            data.packageManager = PNPM_11_PACKAGE_MANAGER
            data.dependencies = {
              "npm-run-all": "4.1.5",
            }
          }),
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  //github.com/electron-userland/electron-builder/issues/8842
  test("yarn ms", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.YARN,
        projectDirCreated: async (projectDir, _tmpDir, testEnv) => {
          await modifyPackageJson(projectDir, data => {
            data.dependencies = {
              "@sentry/electron": "5.11.0",
              "electron-clear-data": "1.0.5",
            }
            data.devDependencies = {
              electron: ELECTRON_VERSION,
            }
          })
          await spawn("yarn", ["install"], {
            cwd: projectDir,
            env: testEnv,
            stdio: "ignore",
          })
        },
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  //github.com/electron-userland/electron-builder/issues/8426
  test("yarn parse-asn1", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.YARN,
        projectDirCreated: projectDir => {
          return Promise.all([
            modifyPackageJson(projectDir, data => {
              data.dependencies = {
                "parse-asn1": "5.1.7",
              }
            }),
          ])
        },
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  //github.com/electron-userland/electron-builder/issues/8431
  test("npm tar", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.NPM,
        projectDirCreated: projectDir => {
          return Promise.all([
            modifyPackageJson(projectDir, data => {
              data.dependencies = {
                tar: "7.5.6",
              }
            }),
          ])
        },
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  //github.com/electron-userland/electron-builder/issues/8881
  test("pnpm node-linker=hoisted", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.PNPM,
        packageManagerSettings: { nodeLinker: "hoisted" },
        projectDirCreated: projectDir =>
          modifyPackageJson(projectDir, data => {
            data.dependencies = {
              dayjs: "1.11.13",
            }
          }),
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))
  test("pnpm shamefully-hoist=true", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.PNPM,
        packageManagerSettings: { shamefullyHoist: true },
        projectDirCreated: projectDir =>
          modifyPackageJson(projectDir, data => {
            data.dependencies = {
              dayjs: "1.11.13",
            }
          }),
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))
  test("pnpm public-hoist-pattern=*", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.PNPM,
        packageManagerSettings: { publicHoistPattern: ["*"] },
        projectDirCreated: projectDir =>
          modifyPackageJson(projectDir, data => {
            data.dependencies = {
              dayjs: "1.11.13",
            }
          }),
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  test("pnpm workspace with native module", ({ expect }) =>
    assertPack(
      expect,
      "test-app-yarn-several-workspace",
      {
        targets: linuxDirTarget,
        projectDir: "packages/test-app",
        config: {
          fileOptions: {
            files: [
              "!node_modules/better-sqlite3/**",
              {
                from: "node_modules/better-sqlite3/build/Release",
                to: "./",
                filter: ["*.node"],
              },
            ],
          },
        },
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.PNPM,
        projectDirCreated: projectDir => {
          return Promise.all([
            modifyPackageJson(path.join(projectDir, "packages", "test-app"), data => {
              data.dependencies = {
                "better-sqlite3": "11.10.0",
                debug: "4.4.3",
              }
              data.devDependencies = {
                electron: ELECTRON_VERSION,
              }
            }),
          ])
        },
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  // https://github.com/electron-userland/electron-builder/issues/9711
  test("pnpm v11 workspace", ({ expect }) =>
    assertPack(
      expect,
      "test-app-yarn-several-workspace",
      {
        targets: linuxDirTarget,
        projectDir: "packages/test-app",
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.PNPM,
        projectDirCreated: async projectDir => {
          return Promise.all([
            modifyPackageJson(projectDir, data => {
              data.packageManager = "pnpm@11.0.9"
            }),
            modifyPackageJson(path.join(projectDir, "packages", "test-app"), data => {
              data.dependencies = {
                debug: "4.4.3",
              }
              data.devDependencies = {
                electron: ELECTRON_VERSION,
              }
            }),
            // pnpm v11 requires explicit build script approval via allowBuilds in pnpm-workspace.yaml
            // (replaces the removed onlyBuiltDependencies / neverBuiltDependencies settings)
            outputFile(path.join(projectDir, "pnpm-workspace.yaml"), dump({ packages: ["packages/*"], allowBuilds: { electron: true } })),
          ])
        },
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  // https://github.com/electron-userland/electron-builder/issues/10228
  // A pnpm 11 workspace with `nodeLinker: hoisted` (pnpm 11 reads it from pnpm-workspace.yaml only) installs the app
  // package's dependencies into the workspace root's node_modules, and the app package gets no node_modules of its own.
  // lazystream needs readable-stream ^2 while the app and the workspace root pin readable-stream@3, so pnpm hoists 3.6.2
  // to the root and nests 2.3.8 under `node_modules/lazystream/node_modules`. The collector runs from the app package, so
  // it has to detect the hoisted layout and find that nested copy under the workspace root; before the fix lazystream was
  // packaged with the root readable-stream@3.
  // Every pnpm layout test below pins pnpm through `packageManager`, so the same pnpm 11 performs the install and the
  // collector's `pnpm list`, and checks the layout the collector detects on the real install next to the packaged tree.
  test("pnpm v11 hoisted workspace keeps nested dependency versions", ({ expect }) =>
    assertPack(
      expect,
      "test-app-yarn-several-workspace",
      {
        targets: linuxDirTarget,
        projectDir: "packages/test-app",
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManagerSettings: { nodeLinker: "hoisted" },
        projectDirCreated: projectDir =>
          Promise.all([
            modifyPackageJson(projectDir, data => {
              data.packageManager = PNPM_11_PACKAGE_MANAGER
              // A root dependency claims the workspace root's readable-stream slot for 3.6.2; without it pnpm's hoister
              // puts lazystream's 2.3.8 there and moves the app's 3.6.2 into `packages/test-app/node_modules` instead.
              data.dependencies = { "readable-stream": LAZYSTREAM_READABLE_STREAM_CONFLICT["readable-stream"] }
            }),
            modifyPackageJson(path.join(projectDir, "packages", "test-app"), data => {
              data.dependencies = LAZYSTREAM_READABLE_STREAM_CONFLICT
            }),
          ]),
        packed: async context => {
          const appDir = path.join(context.projectDir, "packages", "test-app")
          // The layout #10228 needs: everything lives under the workspace root, nothing under the app package.
          expect(await pathExists(path.join(appDir, "node_modules"))).toBe(false)
          expect(await pathExists(path.join(context.projectDir, "node_modules", "lazystream", "node_modules", "readable-stream"))).toBe(true)
          expect(await isPnpmLayoutHoisted(appDir, context.tmpDir)).toBe(true)
          await assertLazystreamKeepsNestedReadableStream(expect, context.getResources(Platform.LINUX))
        },
      }
    ))

  // Same dependency conflict in a single-package project with `nodeLinker: hoisted`: every package is a real directory
  // under node_modules and readable-stream@2.3.8 is only reachable by searching down from lazystream.
  test("pnpm v11 hoisted project keeps nested dependency versions", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManagerSettings: { nodeLinker: "hoisted" },
        projectDirCreated: projectDir =>
          modifyPackageJson(projectDir, data => {
            data.packageManager = PNPM_11_PACKAGE_MANAGER
            data.dependencies = LAZYSTREAM_READABLE_STREAM_CONFLICT
          }),
        packed: async context => {
          expect(await pathExists(path.join(context.projectDir, "node_modules", "lazystream", "node_modules", "readable-stream"))).toBe(true)
          expect(await isPnpmLayoutHoisted(context.projectDir, context.tmpDir)).toBe(true)
          await assertLazystreamKeepsNestedReadableStream(expect, context.getResources(Platform.LINUX))
        },
      }
    ))

  // Same dependency conflict with pnpm's default isolated layout: top-level packages are links into the `.pnpm` virtual
  // store, which the collector must detect so it resolves through the store instead of searching down node_modules.
  test("pnpm v11 isolated project keeps nested dependency versions", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        projectDirCreated: projectDir =>
          modifyPackageJson(projectDir, data => {
            data.packageManager = PNPM_11_PACKAGE_MANAGER
            data.dependencies = LAZYSTREAM_READABLE_STREAM_CONFLICT
          }),
        packed: async context => {
          expect(await pathExists(path.join(context.projectDir, "node_modules", ".pnpm"))).toBe(true)
          expect(await isPnpmLayoutHoisted(context.projectDir, context.tmpDir)).toBe(false)
          await assertLazystreamKeepsNestedReadableStream(expect, context.getResources(Platform.LINUX))
        },
      }
    ))

  // A `link:` dependency is a top-level node_modules link that resolves outside `.pnpm`; layout detection has to look past
  // it and still recognize the isolated store from the registry packages.
  test("pnpm v11 isolated project with a link: dependency keeps nested dependency versions", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        projectDirCreated: projectDir =>
          Promise.all([
            outputFile(path.join(projectDir, "local-linked", "index.js"), "module.exports = 'local-linked'\n"),
            outputJson(path.join(projectDir, "local-linked", "package.json"), { name: "local-linked", version: "1.0.0", main: "index.js" }),
            modifyPackageJson(projectDir, data => {
              data.packageManager = PNPM_11_PACKAGE_MANAGER
              data.dependencies = { ...LAZYSTREAM_READABLE_STREAM_CONFLICT, "local-linked": "link:./local-linked" }
            }),
          ]),
        packed: async context => {
          const linked = path.join(context.projectDir, "node_modules", "local-linked")
          expect((await lstat(linked)).isSymbolicLink()).toBe(true)
          expect((await realpath(linked)).split(path.sep)).not.toContain(".pnpm")
          expect(await isPnpmLayoutHoisted(context.projectDir, context.tmpDir)).toBe(false)
          await assertLazystreamKeepsNestedReadableStream(expect, context.getResources(Platform.LINUX), ["node_modules/local-linked@1.0.0"])
        },
      }
    ))

  // Nothing to install: node_modules holds no packages, so the collector falls back to the flat (non-hoisted) default
  // and the app ships without node_modules.
  test("pnpm v11 project without dependencies", ({ expect }) =>
    assertPack(
      expect,
      "test-app-hoisted",
      {
        targets: linuxDirTarget,
      },
      {
        storeDepsLockfileSnapshot: true,
        projectDirCreated: projectDir =>
          modifyPackageJson(projectDir, data => {
            data.packageManager = PNPM_11_PACKAGE_MANAGER
            delete data.dependencies
          }),
        packed: async context => {
          expect(await isPnpmLayoutHoisted(context.projectDir, context.tmpDir)).toBe(false)
          const asarFs = await readAsar(path.join(context.getResources(Platform.LINUX), "app.asar"))
          expect(asarFs.header.files?.node_modules).toBeUndefined()
        },
      }
    ))

  test("yarn berry version conflict with hoisted dependencies", ({ expect }) =>
    assertPack(
      expect,
      "test-app-yarn-workspace-version-conflict",
      {
        targets: linuxDirTarget,
        projectDir: "packages/test-app",
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.YARN_BERRY,
        projectDirCreated: async projectDir => {
          const subAppDir = path.join(projectDir, "packages", "test-app")
          return modifyPackageJson(subAppDir, data => {
            data.dependencies = {
              jsdom: "27.4.0",
              "markdown-it": "14.1.0",
            }
          })
        },
        packed: context => verifyAsarFileTree(expect, context.getResources(Platform.LINUX), context.packager.appDir),
      }
    ))

  test("yarn berry using extraMetadata.name should not unpack workspace app", ({ expect }) =>
    assertPack(
      expect,
      "test-app-yarn-workspace",
      {
        targets: linuxDirTarget,
        projectDir: "packages/test-app",
        config: {
          extraMetadata: {
            name: "overridden-app-name",
          },
        },
      },
      {
        storeDepsLockfileSnapshot: true,
        packageManager: PM.YARN_BERRY,
        packed: async context => {
          const resources = context.getResources(Platform.LINUX)

          await assertThat(expect, path.join(resources, "app.asar.unpacked", "node_modules", "test-app")).doesNotExist()
        },
      }
    ))
})

const PNPM_11_PACKAGE_MANAGER = "pnpm@11.26.0"

// lazystream@1.0.1 depends on readable-stream ^2.0.5, which conflicts with the app's own readable-stream@3.
const LAZYSTREAM_READABLE_STREAM_CONFLICT = {
  lazystream: "1.0.1",
  "readable-stream": "3.6.2",
}

/** The layout PnpmNodeModulesCollector detects for `rootDir` (true: hoisted, false: isolated `.pnpm` store or no packages). */
function isPnpmLayoutHoisted(rootDir: string, tmpDir: TmpDir): Promise<boolean> {
  return (new PnpmNodeModulesCollector(rootDir, tmpDir) as any).isHoisted.value
}

async function assertLazystreamKeepsNestedReadableStream(expect: ExpectStatic, resourceDir: string, extraPackages: Array<string> = []) {
  const versions = await readAsarPackageVersions(await readAsar(path.join(resourceDir, "app.asar")))
  // lazystream's readable-stream@2.3.8 closure keeps its own nested copies wherever the root copy (the app's
  // readable-stream@3.6.2 closure) is out of range; dependencies both accept (inherits, util-deprecate, ...) are shared.
  expect([...versions].map(([dir, version]) => `${dir}@${version}`).sort()).toEqual([...LAZYSTREAM_PACKAGES, ...extraPackages].sort())
}

const LAZYSTREAM_PACKAGES = [
  "node_modules/core-util-is@1.0.3",
  "node_modules/inherits@2.0.4",
  "node_modules/isarray@1.0.0",
  "node_modules/lazystream/node_modules/readable-stream@2.3.8",
  "node_modules/lazystream/node_modules/string_decoder@1.1.1",
  "node_modules/lazystream@1.0.1",
  "node_modules/process-nextick-args@2.0.1",
  "node_modules/readable-stream@3.6.2",
  "node_modules/safe-buffer@5.1.2",
  "node_modules/string_decoder/node_modules/safe-buffer@5.2.1",
  "node_modules/string_decoder@1.3.0",
  "node_modules/util-deprecate@1.0.2",
]

/**
 * Every package under `node_modules` in the asar, keyed by its directory relative to the asar root
 * (always `/`-separated, e.g. `node_modules/d/node_modules/es5-ext`) with its package.json version.
 */
async function readAsarPackageVersions(asarFs: AsarFilesystem): Promise<Map<string, string>> {
  const versions = new Map<string, string>()
  const walk = async (node: AsarFilesystem["header"], segments: Array<string>) => {
    for (const [name, child] of Object.entries(node.files ?? {})) {
      if (child.files != null) {
        await walk(child, [...segments, name])
      } else if (name === "package.json" && segments.includes("node_modules")) {
        const { version } = await asarFs.readJson(path.join(...segments, name))
        versions.set(segments.join("/"), String(version))
      }
    }
  }
  await walk(asarFs.header, [])
  return versions
}
