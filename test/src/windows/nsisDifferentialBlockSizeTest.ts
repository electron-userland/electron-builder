import { Arch, Configuration, WinPackager } from "app-builder-lib"
import { ArchiveOptions } from "app-builder-lib/src/targets/archive"
import { NsisTarget } from "app-builder-lib/src/targets/win/nsis/NsisTarget"
import { WebInstallerTarget } from "app-builder-lib/src/targets/win/nsis/WebInstallerTarget"
import { AppPackageHelper, CopyElevateHelper } from "app-builder-lib/src/targets/win/nsis/nsisUtil"
import { validateConfiguration } from "app-builder-lib/src/util/config/config"
import { DebugLogger, InvalidConfigurationError } from "builder-util"
import { mkdir, writeFile } from "fs/promises"
import * as path from "path"
import { TmpDir } from "temp-file"
import { afterEach, vi } from "vitest"

// `nsis.differentialPackageBlockSize` sets the LZMA2 block size of the differential-aware app package of the nsis and
// nsis-web targets. A real `WinPackager` is built over a minimal fake `Packager` (the pattern of nsisUseZipTest.ts); only
// the 7za invocation is stubbed, so the options NsisTarget packages with are recorded without needing the toolset.

const archive = vi.hoisted(() => vi.fn())
vi.mock("app-builder-lib/src/targets/archive", async importOriginal => ({
  ...(await importOriginal<typeof import("app-builder-lib/src/targets/archive")>()),
  archive,
}))

afterEach(() => {
  archive.mockReset()
})

async function createWinPackager(tmpDir: TmpDir, config: Configuration) {
  const projectDir = await tmpDir.getTempDir({ prefix: "nsis-block-size" })
  await mkdir(projectDir, { recursive: true })
  const fakePackagerInfo = {
    config: { appId: "org.electron-builder.testApp", ...config },
    metadata: { name: "TestApp", productName: "Test App", version: "1.1.0", description: "Test Application", author: { name: "Foo Bar" } },
    devMetadata: null,
    options: {},
    projectDir,
    buildResourcesDir: path.join(projectDir, "build"),
    relativeBuildResourcesDirname: "build",
    repositoryInfo: Promise.resolve(null),
    tempDirManager: tmpDir,
    framework: { defaultAppIdPrefix: "com.electron." },
  }
  archive.mockImplementation(async (_format: string, outFile: string) => {
    await writeFile(outFile, "")
    return outFile
  })
  return { packager: new WinPackager(fakePackagerInfo as any), projectDir }
}

function createTarget(packager: WinPackager, outDir: string, targetName: string, helper = new AppPackageHelper(new CopyElevateHelper())) {
  return targetName === "nsis-web" ? new WebInstallerTarget(packager, outDir, targetName, helper) : new NsisTarget(packager, outDir, targetName, helper)
}

/** The options the app package of `targetName` is archived with. */
async function packagedWith(tmpDir: TmpDir, config: Configuration, targetName = "nsis"): Promise<ArchiveOptions> {
  const { packager, projectDir } = await createWinPackager(tmpDir, config)
  await createTarget(packager, projectDir, targetName).buildAppPackage(projectDir, Arch.x64)
  return archive.mock.calls[0][3]
}

test("the app package keeps the 4 MiB block size when differentialPackageBlockSize is not set", async ({ expect, tmpDir }) => {
  expect((await packagedWith(tmpDir, {})).blockSizeKiB).toBe(4096)
  expect((await packagedWith(tmpDir, { nsis: { differentialPackageBlockSize: null } })).blockSizeKiB).toBe(4096)
  expect((await packagedWith(tmpDir, {}, "nsis-web")).blockSizeKiB).toBe(4096)
})

test.for([64, 128, 256, 512, 1024, 2048, 4096] as const)("nsis packages with differentialPackageBlockSize %i", async (blockSize, { expect, tmpDir }) => {
  expect((await packagedWith(tmpDir, { nsis: { differentialPackageBlockSize: blockSize } })).blockSizeKiB).toBe(blockSize)
})

test("differentialPackageBlockSize applies with a stored asar and with the JSON block map format", async ({ expect, tmpDir }) => {
  const options = await packagedWith(tmpDir, { electronUpdaterCompatibility: ">=2.16", nsis: { differentialPackage: "store-asar", differentialPackageBlockSize: 256 } })
  expect(options.blockSizeKiB).toBe(256)
  expect(options.storedPaths).toEqual(["resources/app.asar"])
})

test("nsis-web takes differentialPackageBlockSize from nsisWeb, and from nsis when nsisWeb has none", async ({ expect, tmpDir }) => {
  expect((await packagedWith(tmpDir, { nsis: { differentialPackageBlockSize: 1024 }, nsisWeb: { differentialPackageBlockSize: 64 } }, "nsis-web")).blockSizeKiB).toBe(64)
  archive.mockClear()
  expect((await packagedWith(tmpDir, { nsis: { differentialPackageBlockSize: 1024 } }, "nsis-web")).blockSizeKiB).toBe(1024)
})

test.for([4, 1, 0, -256, 100, 8192, 256.5, "256", "1m", true] as Array<unknown>)(
  "differentialPackageBlockSize %j is rejected before packaging",
  async (value, { expect, tmpDir }) => {
    const { packager, projectDir } = await createWinPackager(tmpDir, { nsis: { differentialPackageBlockSize: value as any } })
    let error: unknown
    try {
      createTarget(packager, projectDir, "nsis")
    } catch (e: unknown) {
      error = e
    }
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect((error as Error).message).toBe(`nsis: differentialPackageBlockSize must be one of 64, 128, 256, 512, 1024, 2048, 4096 (KiB), got ${JSON.stringify(value)}`)
    expect(archive).not.toHaveBeenCalled()
  }
)

test.for(["nsis", "nsis-web"])("differentialPackageBlockSize with differentialPackage: false is rejected for %s", async (targetName, { expect, tmpDir }) => {
  const { packager, projectDir } = await createWinPackager(tmpDir, { nsis: { differentialPackage: false, differentialPackageBlockSize: 256 } })
  expect(() => createTarget(packager, projectDir, targetName)).toThrow(InvalidConfigurationError)
  expect(() => createTarget(packager, projectDir, targetName)).toThrow(
    `${targetName}: differentialPackageBlockSize applies to the differential-aware app package only, remove it or do not set differentialPackage to false`
  )
})

test("portable has no differential-aware package: it ignores nsis.differentialPackageBlockSize and rejects its own", async ({ expect, tmpDir }) => {
  const options = await packagedWith(tmpDir, { nsis: { differentialPackageBlockSize: 256 } }, "portable")
  expect(options.blockSizeKiB).toBeUndefined()
  const { packager, projectDir } = await createWinPackager(tmpDir, { portable: { differentialPackageBlockSize: 256 } as any })
  expect(() => createTarget(packager, projectDir, "portable")).toThrow(InvalidConfigurationError)
})

// nsis and nsis-web can share one AppPackageHelper; a cached package must only be reused by a target that would have
// built the very same archive.
test("targets with different block sizes don't share an app package", async ({ expect, tmpDir }) => {
  const { packager, projectDir } = await createWinPackager(tmpDir, { nsis: { differentialPackageBlockSize: 1024 }, nsisWeb: { differentialPackageBlockSize: 256 } })
  const keys = ["nsis", "nsis-web"].map(targetName => JSON.parse(createTarget(packager, projectDir, targetName).appPackageCacheKey).blockSize)
  expect(keys).toEqual([1024, 256])
  const defaults = await createWinPackager(tmpDir, { nsis: { differentialPackage: false } })
  expect(JSON.parse(createTarget(defaults.packager, defaults.projectDir, "nsis").appPackageCacheKey).blockSize).toBeNull()
  expect(JSON.parse(createTarget(defaults.packager, defaults.projectDir, "portable").appPackageCacheKey).blockSize).toBeNull()
})

test("the configuration schema knows differentialPackageBlockSize for nsis and nsisWeb, not for portable", async ({ expect }) => {
  const validate = (config: Configuration) => validateConfiguration(config, new DebugLogger(false))
  await expect(validate({ nsis: { differentialPackageBlockSize: 64 }, nsisWeb: { differentialPackageBlockSize: 4096 } })).resolves.toBeUndefined()
  await expect(validate({ nsis: { differentialPackageBlockSize: 4 as any } })).rejects.toThrow(/differentialPackageBlockSize/)
  await expect(validate({ portable: { differentialPackageBlockSize: 256 } as any })).rejects.toThrow(/differentialPackageBlockSize/)
})
