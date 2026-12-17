import { Arch, Configuration, WinPackager } from "app-builder-lib"
import { NsisTarget } from "app-builder-lib/src/targets/win/nsis/NsisTarget"
import { log } from "builder-util"
import { CancellationToken } from "builder-util-runtime"
import { mkdir, writeFile } from "fs/promises"
import * as path from "path"
import { TmpDir } from "temp-file"
import { afterEach, beforeEach, MockInstance, vi } from "vitest"

// The v27 warning about the macros of the running-app check that a custom NSIS script can insert, offline: a real NsisTarget over a minimal
// fake Packager (as in nsisUnelevatedPerMachineUpdateTest.ts), whose build stops at effectiveOptionComputed, before makensis.

const WARNING_KEY = "nsis-running-app-check"
const MIGRATION_LINK = "https://www.electron.build/docs/migration/v27-runtime-changes#nsis-running-app-check"

beforeEach(() => {
  log.resetLimits(WARNING_KEY)
})

afterEach(() => {
  vi.restoreAllMocks()
})

// a target of the given name over a project whose build resources directory holds the given (empty) files
async function createTarget(tmpDir: TmpDir, targetName: "nsis" | "portable", config: Configuration, files: Array<string>) {
  const projectDir = await tmpDir.getTempDir({ prefix: "nsis-running-app-check-warning" })
  const buildResourcesDir = path.join(projectDir, "build")
  await mkdir(path.join(projectDir, "win-unpacked", "resources"), { recursive: true })
  await mkdir(buildResourcesDir, { recursive: true })
  for (const file of files) {
    await writeFile(path.join(buildResourcesDir, file), "")
  }
  const fakePackagerInfo = {
    config: { appId: "org.electron-builder.testApp", ...config },
    metadata: { name: "TestApp", productName: "Test App", version: "1.1.0", description: "Test Application", author: { name: "Foo Bar" } },
    devMetadata: null,
    // stop before makensis
    options: { effectiveOptionComputed: () => Promise.resolve(true) },
    projectDir,
    buildResourcesDir,
    relativeBuildResourcesDirname: "build",
    repositoryInfo: Promise.resolve(null),
    tempDirManager: tmpDir,
    framework: { name: "electron", defaultAppIdPrefix: "com.electron." },
    cancellationToken: new CancellationToken(),
  }
  const packager = new WinPackager(fakePackagerInfo as any)
  vi.spyOn(packager, "emitArtifactBuildStarted").mockResolvedValue()
  vi.spyOn(packager, "getIconPath").mockResolvedValue(null)
  const packageHelper: any = {
    refCount: 0,
    packArch: (arch: Arch) => Promise.resolve({ fileInfo: { path: path.join(projectDir, `app-${Arch[arch]}.nsis.7z`), sha512: "" }, unpackedSize: 0, storedMemberFiles: [] }),
  }
  const target = new NsisTarget(packager, projectDir, targetName, packageHelper)
  const build = (): Promise<void> => (target as any).buildInstaller(new Map([[Arch.x64, path.join(projectDir, "win-unpacked")]]))
  return { target, build }
}

const announcements = (warn: MockInstance<typeof log.warn>) => warn.mock.calls.filter(([, message]) => message?.includes(MIGRATION_LINK))

describe("NSIS running-app check v27 warning", () => {
  test("a build with a custom include warns once per process, with the migration link", async ({ expect, tmpDir }) => {
    const warn = vi.spyOn(log, "warn")
    // build/installer.nsh, found without nsis.include
    await (await createTarget(tmpDir, "nsis", {}, ["installer.nsh"])).build()
    const second = await createTarget(tmpDir, "nsis", { nsis: { include: "custom.nsh" } }, ["custom.nsh"])
    const resolveCustomIncludes = vi.spyOn(second.target as any, "resolveCustomIncludes")
    await second.build()

    expect(announcements(warn)).toHaveLength(1)
    const [fields, message] = announcements(warn)[0]
    expect(message).toContain("Since electron-builder v27, KILL_PROCESS of the NSIS running-app check leaves $0, $1 and the stack as it found them")
    expect(message).toContain("$IsPowerShellAvailable is 2 after a PowerShell availability probe that timed out")
    expect(message?.endsWith(MIGRATION_LINK)).toBe(true)
    expect(fields).toEqual({ solution: expect.stringContaining("remove a Pop after !insertmacro KILL_PROCESS") })
    // once the warning is logged, a build does not look for a custom script again
    expect(resolveCustomIncludes).not.toHaveBeenCalled()
  })

  test("a build with a custom script (nsis.script) warns", async ({ expect, tmpDir }) => {
    const warn = vi.spyOn(log, "warn")
    await (await createTarget(tmpDir, "nsis", { nsis: { script: "custom.nsi" } }, ["custom.nsi"])).build()

    expect(announcements(warn)).toHaveLength(1)
  })

  test("a build without a custom script does not warn", async ({ expect, tmpDir }) => {
    const warn = vi.spyOn(log, "warn")
    await (await createTarget(tmpDir, "nsis", {}, [])).build()

    expect(announcements(warn)).toEqual([])
  })

  // portable.nsi does not include allowOnlyOneInstallerInstance.nsh
  test("the portable target does not warn: its template has no running-app check", async ({ expect, tmpDir }) => {
    const warn = vi.spyOn(log, "warn")
    await (await createTarget(tmpDir, "portable", { portable: { include: "custom.nsh" } }, ["custom.nsh"])).build()

    expect(announcements(warn)).toEqual([])
  })
})
