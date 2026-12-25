import { exec, TmpDir } from "builder-util"
import { Arch } from "electron-builder"
import { afterAll, ExpectStatic, TestContext } from "vitest"
import { readdir } from "fs/promises"
import * as path from "path"
import { readZipEntries } from "../helpers/archiveHelper"
import { NEW_VERSION_NUMBER, OLD_VERSION_NUMBER } from "../helpers/updaterTestUtil"
import { macAppBundle } from "./blackboxInstallMac"
import {
  ApplicationUpdatePaths,
  doBuild,
  generateManifestSigningKeys,
  keyRotationBuilds,
  optionsForFlakyE2E,
  optionsForFlakyMultiHopE2E,
  PrebuiltApps,
  runKeyRotationTest,
  runSignedManifestTest,
  runUpdateScenario,
  THIRD_VERSION_NUMBER,
  updateHop,
  VersionBuild,
  withEmptyUpdaterCaches,
} from "./blackboxUpdateHelpers"
import { runMacRequestRulesTest } from "./blackboxUpdateRuntimeChecks"
import { deriveMacBuild } from "./macDerivedBuild"
import { resignManifest, rewriteServedManifests } from "./signedManifestTestUtil"

/** Time the build of the test app may add to the case that makes it: ~3 min arm64, ~7 min universal on the macOS CI runner. */
const BUILD_TIMEOUT = 8 * 60 * 1000
/** Time each version derived from it may add (see deriveMacBuild): a copy, signing and the zip. */
const DERIVED_BUILD_TIMEOUT = 3 * 60 * 1000

/**
 * The versions of the test app one mac blackbox file updates between, made once by the first case that runs and shared by every case of
 * the file. The first version is a build of the test app (fixture copy, install, native rebuild, signing, zip); the others are derived
 * from it (see deriveMacBuild), since they only need to differ from it in version: the cases test the update, not the build.
 */
class SharedMacBuilds {
  private outDirs: Promise<Array<ApplicationUpdatePaths>> | null = null
  private readonly tmpDirs: Array<TmpDir> = []

  constructor(
    private readonly arch: Arch,
    private readonly versions: Array<VersionBuild>
  ) {}

  /**
   * Builds on the first call, so assertPack records the snapshots of the build under the case that runs first. A failed build is made
   * again by the next attempt (a retry, or the next case).
   */
  private build(expect: ExpectStatic): Promise<Array<ApplicationUpdatePaths>> {
    if (this.outDirs == null) {
      // outlives the case that builds (the tmpDir fixture of a case is removed when it ends): removed by cleanup() once the file is done
      const tmpDir = new TmpDir("mac-update-builds")
      this.tmpDirs.push(tmpDir)
      this.outDirs = this.buildAndDerive(expect, tmpDir).catch(error => {
        this.outDirs = null
        throw error
      })
    }
    return this.outDirs
  }

  private async buildAndDerive(expect: ExpectStatic, tmpDir: TmpDir): Promise<Array<ApplicationUpdatePaths>> {
    const [first, ...others] = this.versions
    const outDirs: Array<ApplicationUpdatePaths> = []
    await doBuild(expect, outDirs, "zip", this.arch, tmpDir, false, { toolsets: {} }, [first])
    for (const { version, extraConfig, compression } of others) {
      outDirs.push(
        await deriveMacBuild(expect, {
          from: outDirs[0],
          fromVersion: first.version,
          arch: this.arch,
          derived: { version, extraConfig, compression: compression ?? "store" },
          tmpDir,
        })
      )
    }
    return outDirs
  }

  /**
   * The builds, and a fresh copy of the app of the first one in the case's tmpDir, which the case installs: Squirrel.Mac replaces the
   * installed app in place, so a case must not install the shared build itself.
   */
  async forCase({ expect, tmpDir }: TestContext): Promise<PrebuiltApps> {
    const outDirs = await this.build(expect)
    const installDir = await tmpDir.getTempDir({ prefix: "installed-app" })
    // ditto keeps the symlinks of the bundle's frameworks and its code signature, which Squirrel.Mac compares with the update's
    await exec("ditto", [macAppBundle(outDirs[0].dir, this.arch), macAppBundle(installDir, this.arch)])
    return { outDirs, installDir }
  }

  async cleanup(): Promise<void> {
    await Promise.all(this.tmpDirs.map(it => it.cleanup()))
  }
}

/**
 * The update of runTest (blackboxUpdateHelpers.ts) for a mac zip: the installed 1.0.0 downloads 1.0.1 and Squirrel.Mac installs it.
 * `unsignManifest`: the shared 1.0.1 has a signed manifest, which is served without its signatures, as an unsigned build writes it.
 */
async function runMacUpdateTest(context: TestContext, arch: Arch, builds: Array<VersionBuild>, prebuilt: PrebuiltApps, unsignManifest: boolean): Promise<void> {
  await runUpdateScenario(context, {
    target: "zip",
    packageManager: "",
    arch,
    toolsets: {},
    tmpDirPrefix: "auto-update",
    builds,
    prebuilt,
    initialUpdateConfig: () => Promise.resolve({}),
    scenario: async ctx => {
      if (unsignManifest) {
        await rewriteServedManifests(ctx.rootDirectory, info => resignManifest(info, []))
      }
      await updateHop(ctx.expect, { ...ctx, fromVersion: OLD_VERSION_NUMBER, toVersion: NEW_VERSION_NUMBER })
    },
  })
}

/** The update zip in `dir` has the mac.differentialPackage "store-asar" layout: app.asar stored, and only the bundle directory dated. */
async function expectStoredAsarZip(expect: ExpectStatic, dir: string): Promise<void> {
  const zips = (await readdir(dir)).filter(it => it.endsWith(".zip"))
  expect(zips).toHaveLength(1)
  const entries = await readZipEntries(path.join(dir, zips[0]))
  expect(entries.find(it => it.name === "TestApp.app/Contents/Resources/app.asar")?.method).toBe(0)
  // deflated: the zip is not just stored as a whole
  expect(entries.find(it => it.name === "TestApp.app/Contents/Info.plist")?.method).toBe(8)
  // 7-Zip dates an entry without a time 1980-01-01 (DOS date 0x21)
  expect(entries.filter(it => it.times[1] !== 0x21).map(it => it.name)).toEqual(["TestApp.app/"])
}

type MacBlackboxCase = {
  options: typeof optionsForFlakyE2E | typeof optionsForFlakyMultiHopE2E
  run: (context: TestContext, apps: PrebuiltApps) => Promise<void>
}

type MacBlackboxFile = {
  arch: Arch
  /** Squirrel.Mac only updates an arm64 build on an arm64 host, so the cases are a no-op elsewhere (and build nothing). */
  arm64HostOnly?: boolean
  /** the versions the cases share: the first is built, the others are derived from it (their `compression` defaults to "store") */
  versions: Array<VersionBuild>
  /** each name is also the vitest test name (and so part of the snapshot key) */
  cases: Record<string, MacBlackboxCase>
}

const macBlackboxFiles = {
  arm64: (): MacBlackboxFile => {
    // Every arm64 case updates between the versions of the key rotation (1.0.0 signed by A, 1.0.1 by [A, B], 1.0.2 by B), with the served
    // manifests re-signed (or unsigned) where a case needs other signatures. The zip of the build is never downloaded (1.0.0 is installed
    // from its app folder), so it is stored; 1.0.1, the update most cases download and Squirrel.Mac installs, is a compressed ("normal")
    // zip like the ones apps ship; 1.0.2, which Squirrel.Mac installs at the end of the key rotation, is one with
    // mac.differentialPackage "store-asar": a stored app.asar among deflated files, and entries without a time. That option needs an
    // electronUpdaterCompatibility of electron-updater 6.3.0 and later, which keeps the JSON block maps of the other versions.
    const keys = generateManifestSigningKeys()
    const versions: Array<VersionBuild> = keyRotationBuilds(keys).map(build => {
      if (build.version === THIRD_VERSION_NUMBER) {
        const mac = { differentialPackage: "store-asar" as const, electronUpdaterCompatibility: ">=6.3.0" }
        return { ...build, compression: "normal", extraConfig: { ...build.extraConfig, mac } }
      }
      return { ...build, compression: build.version === NEW_VERSION_NUMBER ? "normal" : "store" }
    })
    // the plain update and the request rules take the first two
    const pair = (apps: PrebuiltApps): PrebuiltApps => ({ ...apps, outDirs: apps.outDirs.slice(0, 2) })
    return {
      arch: Arch.arm64,
      arm64HostOnly: true,
      versions,
      cases: {
        arm64: { options: optionsForFlakyE2E, run: (context, apps) => runMacUpdateTest(context, Arch.arm64, versions.slice(0, 2), pair(apps), true) },
        // The request rules of electron-updater 7 over five refused launches and the update (see runMacRequestRulesTest).
        "arm64 - update request rules": { options: optionsForFlakyMultiHopE2E, run: (context, apps) => runMacRequestRulesTest(context, pair(apps)) },
        // Ed25519-signed latest-mac.yml: the installed app verifies the manifest before updating.
        "arm64 - signed update manifest": { options: optionsForFlakyE2E, run: (context, apps) => runSignedManifestTest(context, "zip", "", Arch.arm64, {}, { keys, apps }) },
        // Key rotation A → [A, B] → B over the three versions, including manifests the installed app must refuse.
        "arm64 - key rotation": {
          options: optionsForFlakyMultiHopE2E,
          run: async (context, apps) => {
            await expectStoredAsarZip(context.expect, apps.outDirs[2].dir)
            await runKeyRotationTest(context, "zip", "", Arch.arm64, {}, { keys, apps })
          },
        },
      },
    }
  },
  universal: (): MacBlackboxFile => {
    const versions: Array<VersionBuild> = [
      // installed from its app folder: its zip is never downloaded
      { version: OLD_VERSION_NUMBER, compression: "store" },
      { version: NEW_VERSION_NUMBER, compression: "store" },
    ]
    return {
      arch: Arch.universal,
      versions,
      cases: {
        universal: { options: optionsForFlakyE2E, run: (context, apps) => runMacUpdateTest(context, Arch.universal, versions, apps, false) },
      },
    }
  },
}

export type MacBlackboxFileName = keyof typeof macBlackboxFiles

/**
 * Registers the mac blackbox auto-update cases of one file (`test/src/updater/mac/blackboxUpdate<Arch>.e2e.ts`) under `mac auto-update`.
 * Every case is a full install → launch → update cycle of the test app; the cases of a file share one build of one arch and the versions
 * derived from it (see SharedMacBuilds), and the CI sharder bin-packs whole files, so the archs land on different shards. Snapshot keys
 * are `mac > mac auto-update > <first case> N`: the first case to run makes the build.
 */
export function registerBlackboxMacTests(name: MacBlackboxFileName): void {
  const { arch, arm64HostOnly, versions, cases } = macBlackboxFiles[name]()
  const builds = new SharedMacBuilds(arch, versions)
  describe("mac auto-update", () => {
    afterAll(() => builds.cleanup())
    for (const [caseName, { options, run }] of Object.entries(cases)) {
      const testFn = arm64HostOnly ? test.ifEnv(process.arch === "arm64") : test
      // whichever attempt runs first also makes the build and the derived versions
      testFn(caseName, { ...options, timeout: options.timeout + BUILD_TIMEOUT + (versions.length - 1) * DERIVED_BUILD_TIMEOUT }, async context => {
        const apps = await builds.forCase(context)
        // the cases update between the same builds: without the update an earlier case left in the updater cache, each downloads its own
        await withEmptyUpdaterCaches(() => run(context, apps))
      })
    }
  })
}
