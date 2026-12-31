import { describe, test, expect, vi, beforeEach, afterEach } from "vitest"
import { Arch, exec, Executables, InvalidConfigurationError, spawn } from "builder-util"
import type { Configuration } from "app-builder-lib"
import { doMergeConfigs, getConfig } from "app-builder-lib/internal"
import type { LinuxPackager } from "app-builder-lib/src/linuxPackager"
import type { SnapStoreCredentialType } from "electron-publish"
import { mkdir, writeFile } from "fs/promises"
import * as path from "path"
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
  async function buildError(stageDir: string, allowedCredentials: ReadonlyArray<SnapStoreCredentialType> | null | undefined, cscLink?: string, remote = true): Promise<unknown> {
    return buildSnap({
      snapcraftConfig: { name: "test-app", base: "core24", confinement: "strict", parts: { app: { plugin: "nil" } } } as any,
      stageDir,
      remoteBuild: remote ? { enabled: true } : undefined,
      // multipass: a local build mode of every host (destructive mode is Linux-only)
      useMultipass: !remote,
      artifactPath: `${stageDir}/test-app.snap`,
      packager: { buildResourcesDir: stageDir } as unknown as LinuxPackager,
      cscLink,
      allowedCredentials,
    }).then(
      () => null,
      (e: unknown) => e
    )
  }

  function ranWhoami(): boolean {
    return vi.mocked(exec).mock.calls.some(([, args]) => args?.includes("whoami") === true)
  }

  const DOCS = "https://www.electron.build/docs/migration/v27-build-changes#snap-store-credentials"

  test("without snapcraft.allowedCredentials → InvalidConfigurationError naming the field, no snapcraft login session check", async ({ tmpDir }) => {
    vi.stubEnv("SNAP_CSC_LINK", Buffer.from(CREDS).toString("base64"))
    const error = await buildError(await tmpDir.getTempDir({ prefix: "snap-remote-build" }), undefined)
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    const message = (error as Error).message
    expect(message).toMatch(/^A snap remote-build needs snapcraft\.allowedCredentials/)
    expect(message).toContain("snapcraftLogin")
    expect(message).toMatch(new RegExp(`See ${DOCS}$`))
    expect(ranWhoami()).toBe(false)
    expect(vi.mocked(spawn)).not.toHaveBeenCalled()
  })

  test.for<[SnapStoreCredentialType, () => string | undefined]>([
    ["cscLink", () => Buffer.from(CREDS).toString("base64")],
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
  ])("%s, listed and set, gets past the credentials without a login session check", async ([source, setUp], { tmpDir }) => {
    const cscLink = setUp()
    const error = await buildError(await tmpDir.getTempDir({ prefix: "snap-remote-build" }), [source], cscLink)
    expect((error as Error).message).toMatch(/expected app directory not found/)
    expect(ranWhoami()).toBe(false)
  })

  test("a credential set but not listed → InvalidConfigurationError", async ({ tmpDir }) => {
    vi.stubEnv("SNAPCRAFT_STORE_CREDENTIALS", CREDS)
    const error = await buildError(await tmpDir.getTempDir({ prefix: "snap-remote-build" }), ["SNAP_CSC_LINK", "snapcraftLogin"])
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect((error as Error).message).toContain(
      'SNAPCRAFT_STORE_CREDENTIALS is set, but snapcraft.allowedCredentials (["SNAP_CSC_LINK","snapcraftLogin"]) does not list "SNAPCRAFT_STORE_CREDENTIALS"'
    )
    expect(ranWhoami()).toBe(false)
  })

  test("snapcraftLogin listed: snapcraft whoami checks the login session, and the build uses it", async ({ tmpDir }) => {
    vi.mocked(exec).mockImplementation((_file, args) => Promise.resolve(args?.includes("whoami") ? "email: dev@example.com\nusername: dev\n" : "snapcraft 8.14.4\n"))
    const error = await buildError(await tmpDir.getTempDir({ prefix: "snap-remote-build" }), ["snapcraftLogin"])
    expect((error as Error).message).toMatch(/expected app directory not found/)
    expect(ranWhoami()).toBe(true)
  })

  test("snapcraftLogin listed without a login session → InvalidConfigurationError", async ({ tmpDir }) => {
    vi.mocked(exec).mockImplementation((_file, args) => (args?.includes("whoami") ? Promise.reject(new Error("not logged in")) : Promise.resolve("snapcraft 8.14.4\n")))
    const error = await buildError(await tmpDir.getTempDir({ prefix: "snap-remote-build" }), ["snapcraftLogin"])
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect((error as Error).message).toContain("`snapcraft whoami` reports no login")
    expect((error as Error).message).toMatch(new RegExp(`See ${DOCS}$`))
  })

  test("no listed source set, and snapcraftLogin not listed → InvalidConfigurationError, no login session check", async ({ tmpDir }) => {
    const error = await buildError(await tmpDir.getTempDir({ prefix: "snap-remote-build" }), ["cscLink", "SNAPCRAFT_STORE_CREDENTIALS"])
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect((error as Error).message).toContain("none of the sources snapcraft.allowedCredentials lists")
    expect(ranWhoami()).toBe(false)
  })

  test("a local build needs no allowedCredentials, even with credentials set", async ({ tmpDir }) => {
    vi.stubEnv("SNAP_CSC_LINK", Buffer.from(CREDS).toString("base64"))
    vi.stubEnv("SNAPCRAFT_STORE_CREDENTIALS", CREDS)
    const error = await buildError(await tmpDir.getTempDir({ prefix: "snap-local-build" }), undefined, undefined, false)
    expect((error as Error).message).toMatch(/expected app directory not found/)
    expect(ranWhoami()).toBe(false)
  })
})

describe("snapcraft.allowedCredentials configuration layers", () => {
  const allowedOf = (config: Configuration) => config.snapcraft?.allowedCredentials

  test("an extends child narrows its parent's list, which stays untouched", () => {
    const parent: Configuration = { snapcraft: { base: "core24", allowedCredentials: ["SNAP_CSC_LINK", "snapcraftLogin"] } }
    expect(allowedOf(doMergeConfigs([parent, { snapcraft: { base: "core24", allowedCredentials: ["SNAP_CSC_LINK"] } }]))).toEqual(["SNAP_CSC_LINK"])
    expect(allowedOf(parent)).toEqual(["SNAP_CSC_LINK", "snapcraftLogin"])
    expect(allowedOf(doMergeConfigs([parent, { snapcraft: { base: "core24" } }]))).toEqual(["SNAP_CSC_LINK", "snapcraftLogin"])
    expect(allowedOf(doMergeConfigs([parent, { snapcraft: { base: "core24", allowedCredentials: null } }]))).toBeNull()
  })

  test("a programmatic (or -c) configuration narrows the config file's list", async ({ tmpDir }) => {
    const projectDir = await tmpDir.getTempDir({ prefix: "snap-allowed-credentials" })
    await mkdir(projectDir, { recursive: true })
    await writeFile(path.join(projectDir, "package.json"), JSON.stringify({ name: "app", version: "1.0.0" }))
    await writeFile(path.join(projectDir, "electron-builder.json"), JSON.stringify({ snapcraft: { base: "core24", allowedCredentials: ["cscLink", "snapcraftLogin"] } }))
    expect(allowedOf(await getConfig(projectDir, null, { snapcraft: { base: "core24", allowedCredentials: ["cscLink"] } }))).toEqual(["cscLink"])
  })
})
