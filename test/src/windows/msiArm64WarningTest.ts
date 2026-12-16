import { Arch, log } from "builder-util"
// load the package entry first: MsiTarget alone hits an import cycle through platformPackager
import "app-builder-lib/src/index"
import MsiTarget from "app-builder-lib/src/targets/MsiTarget"
import * as path from "path"
import { expect, test, vi } from "vitest"

// electron-builder 26 has no WiX bundle with arm64, so an arm64 MSI is an x64 package; MsiTarget.build says so, once per process, before
// anything is built. The fake packager stops the build right after that check, so nothing is downloaded or run.
const STOP = "stop after the arm64 check"

function createTarget() {
  const packager = {
    config: {},
    platformSpecificBuildOptions: {},
    expandArtifactBeautyNamePattern: () => "Test MSI.msi",
    info: { emitArtifactBuildStarted: vi.fn().mockRejectedValue(new Error(STOP)) },
  }
  return new MsiTarget(packager as any, path.join("dist"))
}

function arm64Warnings(warn: { mock: { calls: Array<Array<unknown>> } }): Array<string> {
  return warn.mock.calls.map(it => it[1]).filter((message): message is string => typeof message === "string" && message.includes("builds an x64 MSI for arm64"))
}

// one test: the warning is module state, once per process
test("msi warns once per process that an arm64 MSI is an x64 package, with the v27 migration link; not for x64 or ia32", async () => {
  const warn = vi.spyOn(log, "warn")
  try {
    const target = createTarget()
    await expect(target.build("app", Arch.x64)).rejects.toThrow(STOP)
    await expect(target.build("app", Arch.ia32)).rejects.toThrow(STOP)
    expect(arm64Warnings(warn)).toEqual([])

    await expect(target.build("app", Arch.arm64)).rejects.toThrow(STOP)
    const warnings = arm64Warnings(warn)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain("WiX 3.14.1")
    expect(warnings[0]).toContain("https://www.electron.build/docs/migration/v27-build-changes#msi-arm64-requires-wix-3")

    await expect(createTarget().build("app", Arch.arm64)).rejects.toThrow(STOP)
    expect(arm64Warnings(warn)).toHaveLength(1)
  } finally {
    warn.mockRestore()
  }
})
