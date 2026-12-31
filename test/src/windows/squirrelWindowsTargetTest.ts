import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { Platform } from "app-builder-lib"
import { ArchiveTarget } from "app-builder-lib/src/targets/ArchiveTarget"
import { Arch, InvalidConfigurationError, log } from "builder-util"
import SquirrelWindowsTarget from "electron-builder-squirrel-windows/src/SquirrelWindowsTarget"
import { convertVersion, createWindowsInstaller, InstallerOptions } from "electron-builder-squirrel-windows/src/windowsInstaller"
import { existsSync } from "fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "fs/promises"
import { arch as osArch } from "os"
import * as path from "path"
import { tmpdir } from "os"

// runs the Squirrel.Windows tools (Mono on macOS and Linux)
vi.mock("electron-builder-squirrel-windows/src/windowsInstaller", async importOriginal => ({
  ...(await importOriginal<typeof import("electron-builder-squirrel-windows/src/windowsInstaller")>()),
  createWindowsInstaller: vi.fn(),
}))

describe("SquirrelWindowsTarget.select7zipArch", () => {
  let tmpDir: string
  let t: any

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), "eb-7z-test-"))
    t = Object.create(SquirrelWindowsTarget.prototype)
  })

  afterEach(() => rm(tmpDir, { recursive: true, force: true }).catch(() => {}))

  test("copies arch-specific 7z.exe and 7z.dll when both are present", async () => {
    await writeFile(path.join(tmpDir, "7z-x64.exe"), "exe-content")
    await writeFile(path.join(tmpDir, "7z-x64.dll"), "dll-content")

    t.select7zipArch(tmpDir, "win32", "x64")

    expect(await readFile(path.join(tmpDir, "7z.exe"), "utf8")).toBe("exe-content")
    expect(await readFile(path.join(tmpDir, "7z.dll"), "utf8")).toBe("dll-content")
  })

  test("defaults to the current host platform and arch", async () => {
    const arch = process.platform === "win32" ? osArch() : "x64"
    await writeFile(path.join(tmpDir, `7z-${arch}.exe`), "exe-content")
    await writeFile(path.join(tmpDir, `7z-${arch}.dll`), "dll-content")

    t.select7zipArch(tmpDir)

    expect(await readFile(path.join(tmpDir, "7z.exe"), "utf8")).toBe("exe-content")
    expect(await readFile(path.join(tmpDir, "7z.dll"), "utf8")).toBe("dll-content")
  })

  test("skips copy and leaves existing 7z.exe unchanged when arch-specific exe is absent", async () => {
    await writeFile(path.join(tmpDir, "7z.exe"), "original-exe")

    t.select7zipArch(tmpDir, "win32", "x64")

    expect(await readFile(path.join(tmpDir, "7z.exe"), "utf8")).toBe("original-exe")
  })

  test("copies exe but skips dll when only arch-specific exe is present", async () => {
    await writeFile(path.join(tmpDir, "7z-x64.exe"), "exe-only")
    await writeFile(path.join(tmpDir, "7z.exe"), "original-exe")

    t.select7zipArch(tmpDir, "win32", "x64")

    expect(await readFile(path.join(tmpDir, "7z.exe"), "utf8")).toBe("exe-only")
    // 7z.dll was never created — should still not exist
    await expect(readFile(path.join(tmpDir, "7z.dll"), "utf8")).rejects.toThrow()
  })

  // squirrel.windows@1.2.1 ships both 7z-x64 and 7z-arm64 next to the default (x64) 7z.exe/7z.dll
  async function writeBundle7zip() {
    for (const arch of ["x64", "arm64"]) {
      await writeFile(path.join(tmpDir, `7z-${arch}.exe`), `${arch}-exe`)
      await writeFile(path.join(tmpDir, `7z-${arch}.dll`), `${arch}-dll`)
    }
    await writeFile(path.join(tmpDir, "7z.exe"), "x64-exe")
    await writeFile(path.join(tmpDir, "7z.dll"), "x64-dll")
  }

  test("picks the native arm64 7-Zip on arm64 Windows", async () => {
    await writeBundle7zip()

    t.select7zipArch(tmpDir, "win32", "arm64")

    expect(await readFile(path.join(tmpDir, "7z.exe"), "utf8")).toBe("arm64-exe")
    expect(await readFile(path.join(tmpDir, "7z.dll"), "utf8")).toBe("arm64-dll")
  })

  // 7z.exe runs under Wine there: Wine on Apple Silicon only runs x64 code (via Rosetta), and the other vendor exes
  // already need an x86-capable Wine on arm64 Linux
  test.each(["darwin", "linux"] as const)("keeps the x64 7-Zip on %s arm64 hosts", async platform => {
    await writeBundle7zip()

    t.select7zipArch(tmpDir, platform, "arm64")

    expect(await readFile(path.join(tmpDir, "7z.exe"), "utf8")).toBe("x64-exe")
    expect(await readFile(path.join(tmpDir, "7z.dll"), "utf8")).toBe("x64-dll")
  })
})

describe("SquirrelWindowsTarget.build", () => {
  // the zip/7z archive of a pack is still reading appOutDir when Squirrel.Windows (a sync target) starts building it
  async function createBuild(root: string, appOutDir: string) {
    const vendorDirectory = path.join(root, "vendor")
    await mkdir(vendorDirectory)
    await mkdir(appOutDir)
    await writeFile(path.join(vendorDirectory, "Squirrel.exe"), "Squirrel.exe")

    const events: Array<string> = []
    let finishZip: () => void = () => {}
    const zipDone = new Promise<void>(resolve => (finishZip = resolve))
    const packager: any = {
      config: {},
      platform: Platform.WINDOWS,
      platformOptions: {},
      pendingPackWork: new Map(),
      appInfo: { version: "1.0.0", name: "app" },
      expandArtifactNamePattern: () => "artifact",
      // stands in for the archiving: the queued zip task stops here (by throwing) once released
      emitArtifactBuildStarted: async ({ targetPresentableName, arch }: { targetPresentableName: string; arch: Arch }) => {
        if (targetPresentableName === "zip" && arch === Arch.x64) {
          await zipDone
          events.push("zip done")
          throw new Error("archive stub")
        }
      },
    }
    const zip = new ArchiveTarget("zip", root, packager)

    const squirrel: any = Object.create(SquirrelWindowsTarget.prototype)
    squirrel.options = {}
    squirrel.outDir = root
    squirrel.packager = packager
    // the queued installer work must find every file Squirrel adds to appOutDir already there
    squirrel.buildQueueManager = {
      add: vi.fn(() => events.push(existsSync(path.join(appOutDir, "Squirrel.exe")) ? "installer queued (Squirrel.exe in appOutDir)" : "installer queued")),
    }
    squirrel.computeEffectiveDistOptions = async () => ({ vendorDirectory })
    squirrel.generateStubExecutableExe = vi.fn(async () => events.push("stub written"))
    return { events, finishZip, zip, squirrel }
  }

  test("waits for the archive of the same pack before writing into appOutDir, even once finishBuild() drained it", async ({ tmpDir }) => {
    const root = await tmpDir.createTempDir()
    const appOutDir = path.join(root, "win-unpacked")
    const { events, finishZip, zip, squirrel } = await createBuild(root, appOutDir)
    await zip.build(appOutDir, Arch.x64)
    // packager.ts calls finishBuild() of the async targets right after pack(), before Squirrel reaches its wait
    const zipFinished = expect(zip.finishBuild()).rejects.toThrow("archive stub")

    const build = squirrel.build(appOutDir, Arch.x64)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(squirrel.generateStubExecutableExe).not.toHaveBeenCalled()
    expect(existsSync(path.join(appOutDir, "Squirrel.exe"))).toBe(false)

    finishZip()
    await build
    expect(events).toEqual(["zip done", "stub written", "installer queued (Squirrel.exe in appOutDir)"])
    await zipFinished
  })

  test("fails before anything is built when msi: true meets forceCodeSigning", async ({ tmpDir }) => {
    const root = await tmpDir.createTempDir()
    const appOutDir = path.join(root, "win-unpacked")
    const { squirrel } = await createBuild(root, appOutDir)
    squirrel.options = { msi: true }
    squirrel.packager.forceCodeSigning = true
    await expect(squirrel.build(appOutDir, Arch.x64)).rejects.toThrow("squirrelWindows.msi is true")
    expect(squirrel.generateStubExecutableExe).not.toHaveBeenCalled()
    expect(squirrel.buildQueueManager.add).not.toHaveBeenCalled()
  })

  test("waits for the archive of another arch when the app dir is shared (prepackaged)", async ({ tmpDir }) => {
    const root = await tmpDir.createTempDir()
    const appOutDir = path.join(root, "prepackaged")
    const { events, finishZip, zip, squirrel } = await createBuild(root, appOutDir)
    await zip.build(appOutDir, Arch.x64)

    const build = squirrel.build(appOutDir, Arch.ia32)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(squirrel.generateStubExecutableExe).not.toHaveBeenCalled()

    finishZip()
    await build
    expect(events).toEqual(["zip done", "stub written", "installer queued (Squirrel.exe in appOutDir)"])
    await expect(zip.finishBuild()).rejects.toThrow("archive stub")
  })

  test("does not wait for the archive of another arch in its own app dir", async ({ tmpDir }) => {
    const root = await tmpDir.createTempDir()
    const appOutDir = path.join(root, "win-ia32-unpacked")
    const { events, zip, squirrel } = await createBuild(root, appOutDir)
    // the x64 archive never finishes
    await zip.build(path.join(root, "win-unpacked"), Arch.x64)
    await squirrel.build(appOutDir, Arch.ia32)
    expect(events).toEqual(["stub written", "installer queued (Squirrel.exe in appOutDir)"])
  }, 5000)

  // Squirrel.Windows names the packages after the NuGet package id, which is `name` of the options passed to createWindowsInstaller
  test.for([
    { title: "package name", options: {}, id: "app" },
    { title: "squirrelWindows.name", options: { name: "CustomName" }, id: "CustomName" },
    { title: "appId (useAppIdAsId)", options: { useAppIdAsId: true }, id: "org.example.app" },
    { title: "appId (useAppIdAsId and squirrelWindows.name)", options: { name: "CustomName", useAppIdAsId: true }, id: "org.example.app" },
  ])("the published nupkg files are the ones Squirrel.Windows wrote: $title", async ({ options, id }, { tmpDir }) => {
    const root = await tmpDir.createTempDir()
    const appOutDir = path.join(root, "win-unpacked")
    const { squirrel } = await createBuild(root, appOutDir)
    const artifacts: Array<string> = []
    const onArtifact = async ({ file }: { file: string }) => {
      artifacts.push(file)
    }
    Object.assign(squirrel.packager, {
      appInfo: {
        version: "1.0.0-beta.1",
        name: "app",
        id: "org.example.app",
        productName: "App",
        productFilename: "App",
        companyName: "Example",
        computePackageUrl: async () => null,
      },
      tempDirManager: tmpDir,
      getResource: async () => null,
      getExternalLinkPolicy: async () => null,
      signAndEditResources: async () => {},
      emitArtifactCreated: onArtifact,
      emitArtifactBuildCompleted: onArtifact,
    })
    squirrel.options = { iconUrl: "https://example.com/icon.ico", remoteReleases: "https://example.com/releases", ...options }
    delete squirrel.computeEffectiveDistOptions
    squirrel.prepareSignedVendorDirectory = async () => path.join(root, "vendor")
    let installerTask: () => Promise<void> = () => Promise.reject(new Error("not queued"))
    squirrel.buildQueueManager = { add: (task: () => Promise<void>) => (installerTask = task) }
    vi.mocked(createWindowsInstaller).mockImplementationOnce(async ({ name, version, outputDirectory, setupExe }: InstallerOptions) => {
      await mkdir(outputDirectory, { recursive: true })
      for (const file of [setupExe!, "RELEASES", ...["full", "delta"].map(it => `${name}-${convertVersion(version)}-${it}.nupkg`)]) {
        await writeFile(path.join(outputDirectory, file), "")
      }
    })

    await squirrel.build(appOutDir, Arch.x64)
    await installerTask()

    expect(artifacts.map(it => path.basename(it))).toEqual(["artifact", `${id}-1.0.0-beta1-full.nupkg`, `${id}-1.0.0-beta1-delta.nupkg`, "RELEASES"])
    expect(artifacts.filter(it => !existsSync(it))).toEqual([])
  })
})

// Squirrel.Windows builds the MSI around Setup.exe before electron-builder signs it
describe("SquirrelWindowsTarget.checkMsiSigning", () => {
  function target(msi: boolean | undefined, forceCodeSigning: boolean, platformOptions: any = {}): any {
    const t: any = Object.create(SquirrelWindowsTarget.prototype)
    t.options = { msi }
    // a fresh packager per test: the warning is once per packager
    t.packager = { forceCodeSigning, platformOptions, platform: { buildConfigurationKey: "win" } }
    return t
  }

  afterEach(() => vi.restoreAllMocks())

  test("msi: true warns that the MSI embeds an unsigned Setup.exe, once per build", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
    const t = target(true, false)
    t.checkMsiSigning()
    t.checkMsiSigning()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: expect.stringContaining("embeds Setup.exe before electron-builder signs it") }),
      expect.stringContaining("add the msi target")
    )
  })

  test("msi: true fails under forceCodeSigning, pointing at the msi target and the override", () => {
    expect(() => target(true, true).checkMsiSigning()).toThrow(InvalidConfigurationError)
    expect(() => target(true, true).checkMsiSigning()).toThrow(/forceCodeSigning is enabled, but squirrelWindows\.msi is true.*add the msi target.*-c\.forceCodeSigning=false/)
    expect(() => target(true, true, { forceCodeSigning: true }).checkMsiSigning()).toThrow("-c.win.forceCodeSigning=false")
  })

  test("without msi: true there is nothing to check", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
    for (const msi of [undefined, false]) {
      expect(() => target(msi, true).checkMsiSigning()).not.toThrow()
    }
    expect(warn).not.toHaveBeenCalled()
  })
})
