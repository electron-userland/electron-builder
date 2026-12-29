import { describe, test, expect, vi, beforeEach, afterEach } from "vitest"
import { Arch, exec, Executables, InvalidConfigurationError, spawn } from "builder-util"
import type { LinuxPackager } from "app-builder-lib/src/linuxPackager"
import { buildSnap, snapArchStringToArch } from "app-builder-lib/src/targets/linux/snap/snapcraftBuilder"

vi.mock("builder-util", async () => {
  const actual = await vi.importActual<typeof import("builder-util")>("builder-util")
  return { ...actual, exec: vi.fn(), spawn: vi.fn() }
})

describe("snapArchStringToArch", () => {
  test.each([
    ["amd64", Arch.x64],
    ["arm64", Arch.arm64],
    ["armhf", Arch.armv7l],
    ["i386", Arch.ia32],
    ["i686", Arch.ia32],
  ])("%s → Arch.%s", (snapArch, expected) => {
    expect(snapArchStringToArch(snapArch)).toBe(expected)
  })

  test("unknown arch defaults to x64", () => {
    expect(snapArchStringToArch("riscv64")).toBe(Arch.x64)
  })
})

describe("buildSnap remote-build credentials", { concurrent: false }, () => {
  const CREDS = "snapcraft-login-token-content"

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(Executables, "resolve").mockReturnValue("/snap/bin/snapcraft")
    vi.mocked(exec).mockResolvedValue("snapcraft 8.14.4\n")
    vi.mocked(spawn).mockResolvedValue(undefined)
    vi.stubEnv("SNAP_CSC_LINK", undefined)
    vi.stubEnv("SNAPCRAFT_STORE_CREDENTIALS", undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  // Resolves with the error buildSnap fails with. The stage directory has no app directory, so a build that gets past the
  // credentials stops right after them, at "expected app directory not found".
  async function remoteBuildError(stageDir: string, cscLink?: string): Promise<unknown> {
    return buildSnap({
      snapcraftConfig: { name: "test-app", base: "core24", confinement: "strict", parts: { app: { plugin: "nil" } } } as any,
      stageDir,
      remoteBuild: { enabled: true },
      artifactPath: `${stageDir}/test-app.snap`,
      packager: { buildResourcesDir: stageDir } as unknown as LinuxPackager,
      cscLink,
    }).then(
      () => null,
      (e: unknown) => e
    )
  }

  function ranWhoami(): boolean {
    return vi.mocked(exec).mock.calls.some(([, args]) => args?.includes("whoami") === true)
  }

  test("no credential source → InvalidConfigurationError naming the three, no snapcraft login session check", async ({ tmpDir }) => {
    const error = await remoteBuildError(await tmpDir.getTempDir({ prefix: "snap-remote-build" }))
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    const message = (error as Error).message
    expect(message).toMatch(/^A snap remote-build requires Snap Store credentials/)
    expect(message).toContain("snapcraft.cscLink")
    expect(message).toContain("SNAP_CSC_LINK")
    expect(message).toContain("SNAPCRAFT_STORE_CREDENTIALS")
    expect(message).toContain("https://www.electron.build/docs/migration/v27-build-changes#snap-store-credentials")
    expect(ranWhoami()).toBe(false)
    expect(vi.mocked(spawn)).not.toHaveBeenCalled()
  })

  test.for<[string, () => string | undefined]>([
    ["snapcraft.cscLink", () => Buffer.from(CREDS).toString("base64")],
    [
      "SNAP_CSC_LINK",
      () => {
        vi.stubEnv("SNAP_CSC_LINK", Buffer.from(CREDS).toString("base64"))
        return undefined
      },
    ],
    [
      "SNAPCRAFT_STORE_CREDENTIALS",
      () => {
        vi.stubEnv("SNAPCRAFT_STORE_CREDENTIALS", CREDS)
        return undefined
      },
    ],
  ])("%s alone gets past the credentials", async ([, setUp], { tmpDir }) => {
    const cscLink = setUp()
    const error = await remoteBuildError(await tmpDir.getTempDir({ prefix: "snap-remote-build" }), cscLink)
    expect((error as Error).message).toMatch(/expected app directory not found/)
    expect(ranWhoami()).toBe(false)
  })
})
