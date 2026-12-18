import { MacTargetHelper } from "app-builder-lib/internal"
import { findIdentity } from "app-builder-lib/src/codeSign/mac/macCodeSign.js"
import { PkgTarget } from "app-builder-lib/src/targets/mac/pkg.js"
import { Arch, exec, Executables, log } from "builder-util"
import { writeFile } from "fs/promises"
import { existsSync } from "fs"
import * as path from "path"
import { afterEach, beforeEach, vi } from "vitest"

// productbuild and keychain lookups are stubbed: these tests run on every host
vi.mock("builder-util", async importOriginal => {
  const actual = await importOriginal<typeof import("builder-util")>()
  return { ...actual, exec: vi.fn() }
})

vi.mock("app-builder-lib/src/codeSign/mac/macCodeSign.js", async importOriginal => {
  const actual = await importOriginal<typeof import("app-builder-lib/src/codeSign/mac/macCodeSign.js")>()
  return { ...actual, findIdentity: vi.fn() }
})

const NOTARIZE_ENV = [
  "APPLE_ID",
  "APPLE_APP_SPECIFIC_PASSWORD",
  "APPLE_TEAM_ID",
  "APPLE_API_KEY",
  "APPLE_API_KEY_ID",
  "APPLE_API_ISSUER",
  "APPLE_KEYCHAIN",
  "APPLE_KEYCHAIN_PROFILE",
]
const SECRET = "app-specific-secret-value"

let notarizeIfProvided: ReturnType<typeof vi.spyOn>
let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  for (const name of NOTARIZE_ENV) {
    vi.stubEnv(name, undefined)
  }
  vi.mocked(exec).mockReset().mockResolvedValue("")
  vi.spyOn(Executables, "resolve").mockImplementation(name => `/usr/bin/${name}`)
  vi.mocked(findIdentity).mockReset().mockResolvedValue(null)
  // notarization itself has its own tests; only the build-time warning is under test here
  notarizeIfProvided = vi.spyOn(MacTargetHelper.prototype, "notarizeIfProvided").mockResolvedValue(undefined)
  warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function stubAppleIdCredentials() {
  vi.stubEnv("APPLE_ID", "dev@example.com")
  vi.stubEnv("APPLE_APP_SPECIFIC_PASSWORD", SECRET)
  vi.stubEnv("APPLE_TEAM_ID", "TEAM123456")
}

function makePkgTarget(outDir: string, notarize: boolean | undefined): any {
  const packager: any = {
    forceCodeSigning: false,
    forceCodeSigningFor: () => false,
    appInfo: { id: "com.example.my" },
    platformOptions: notarize === undefined ? {} : { notarize },
    getOptionsForTarget: () => ({}),
    expandArtifactNamePattern: () => "My-1.0.0.pkg",
    emitArtifactBuildStarted: vi.fn(() => Promise.resolve()),
    emitArtifactBuildCompleted: vi.fn(() => Promise.resolve()),
    computeSafeArtifactName: () => null,
    codeSigningInfo: { value: Promise.resolve({ keychainFile: null }) },
  }
  packager.helper = new MacTargetHelper(packager)
  const target: any = new PkgTarget(packager, outDir)
  target.customizeDistributionConfiguration = vi.fn((distInfoFile: string) => writeFile(distInfoFile, "<installer-gui-script/>"))
  target.buildComponentPackage = vi.fn((_appPath: string, _plist: string, packageFile: string) => writeFile(packageFile, "component"))
  return target
}

function unsignedWarnings() {
  return warn.mock.calls.filter(([, message]: any[]) => typeof message === "string" && message.includes("the pkg is built unsigned"))
}

describe("pkg without a Developer ID Installer identity", () => {
  test("warns at build time when notarization credentials are set, without logging them", async ({ expect, tmpDir }) => {
    stubAppleIdCredentials()
    const target = makePkgTarget(await tmpDir.createTempDir({ prefix: "pkg-unsigned" }), undefined)
    await target.build("/out/mac/My.app", Arch.x64)

    const warnings = unsignedWarnings()
    expect(warnings).toHaveLength(1)
    const [fields, message] = warnings[0] as [any, string]
    expect(fields.certificateType).toBe("Developer ID Installer")
    expect(message).toContain('no "Developer ID Installer" identity was found')
    expect(message).toContain("notarization, which is configured, will be rejected")
    expect(message).toContain("pkg.identity or CSC_NAME")
    expect(message).toContain("CSC_INSTALLER_LINK")
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET)
    // a warning, not a failure: the package is still built and handed to notarization
    expect(notarizeIfProvided).toHaveBeenCalledTimes(1)
    expect(target.packager.emitArtifactBuildCompleted).toHaveBeenCalledTimes(1)
  })

  test("does not warn when no notarization credentials are set", async ({ expect, tmpDir }) => {
    const target = makePkgTarget(await tmpDir.createTempDir({ prefix: "pkg-unsigned" }), undefined)
    await target.build("/out/mac/My.app", Arch.x64)
    expect(unsignedWarnings()).toHaveLength(0)
  })

  test("does not warn when notarization is turned off with mac.notarize: false", async ({ expect, tmpDir }) => {
    stubAppleIdCredentials()
    const target = makePkgTarget(await tmpDir.createTempDir({ prefix: "pkg-unsigned" }), false)
    await target.build("/out/mac/My.app", Arch.x64)
    expect(unsignedWarnings()).toHaveLength(0)
  })

  test("does not warn when the installer identity is found", async ({ expect, tmpDir }) => {
    stubAppleIdCredentials()
    vi.mocked(findIdentity).mockResolvedValue({ name: "Developer ID Installer: Example (TEAM123456)", hash: "0123456789ABCDEF0123456789ABCDEF01234567" })
    const target = makePkgTarget(await tmpDir.createTempDir({ prefix: "pkg-unsigned" }), undefined)
    await target.build("/out/mac/My.app", Arch.x64)
    expect(unsignedWarnings()).toHaveLength(0)
    expect(vi.mocked(exec).mock.calls[0][1]).toContain("--sign")
  })
  test("warns once per packager when the pkg is built for several archs", async ({ expect, tmpDir }) => {
    stubAppleIdCredentials()
    const target = makePkgTarget(await tmpDir.createTempDir({ prefix: "pkg-unsigned" }), undefined)
    await target.build("/out/mac/My.app", Arch.x64)
    await target.build("/out/mac-arm64/My.app", Arch.arm64)
    expect(unsignedWarnings()).toHaveLength(1)
    expect(notarizeIfProvided).toHaveBeenCalledTimes(2)
  })

  test("partially set credentials still reject after the intermediate files are removed", async ({ expect, tmpDir }) => {
    vi.stubEnv("APPLE_ID", "dev@example.com")
    const outDir = await tmpDir.createTempDir({ prefix: "pkg-unsigned" })
    const target = makePkgTarget(outDir, undefined)
    await expect(target.build("/out/mac/My.app", Arch.x64)).rejects.toThrow(/APPLE_APP_SPECIFIC_PASSWORD/)
    expect(existsSync(path.join(outDir, "com.example.my.pkg"))).toBe(false)
    expect(existsSync(path.join(outDir, "distribution.xml"))).toBe(false)
    expect(unsignedWarnings()).toHaveLength(0)
  })
})
