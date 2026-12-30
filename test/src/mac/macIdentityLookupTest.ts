import { MacPackager, Platform } from "app-builder-lib"
import { MacTargetHelper } from "app-builder-lib/internal"
import {
  APPLE_DEVELOPMENT_SKIPPED_WARNING,
  appleDevelopmentSkippedReason,
  findIdentity,
  IDENTITY_NOT_CONFIGURED_REASON,
  IDENTITY_NOT_CONFIGURED_WARNING,
  reportError,
  resolveIdentityLookup,
  warnIdentityNotConfigured,
} from "app-builder-lib/src/codeSign/mac/macCodeSign.js"
import { PkgTarget } from "app-builder-lib/src/targets/mac/pkg.js"
import { Arch, exec, Executables, InvalidConfigurationError, log } from "builder-util"
import { DmgTarget } from "dmg-builder"
import { mkdir, writeFile } from "fs/promises"
import { afterEach, beforeEach, describe, test, vi } from "vitest"

vi.mock("builder-util", async () => {
  const actual = await vi.importActual<typeof import("builder-util")>("builder-util")
  return { ...actual, exec: vi.fn() }
})

// MacPackager.sign requires macOS 10.13.6, which a test host other than macOS does not report
vi.mock("app-builder-lib/src/util/mac/macosVersion.js", async importOriginal => {
  const actual = await importOriginal<typeof import("app-builder-lib/src/util/mac/macosVersion.js")>()
  return { ...actual, isMacOsHighSierra: () => true }
})

const KEYCHAIN = "/tmp/build.keychain"
const DEVELOPER_ID = "Developer ID Application: Foo Inc (TEAM123456)"
const APPLE_DEVELOPMENT = "Apple Development: Jane Doe (DEV1234567)"
const CUSTOM = "Foo Inc Code Signing"

// what `security find-identity -v [-p codesigning] [keychain]` prints for these identities
function securityOutput(names: Array<string>): string {
  return [...names.map((name, i) => `  ${i + 1}) ${String(i).repeat(40).slice(0, 40)} "${name}"`), `     ${names.length} valid identities found`].join("\n")
}

function mockIdentities(names: Array<string>) {
  vi.mocked(exec).mockResolvedValue(securityOutput(names))
}

function securityKeychainArgs(): Array<string | undefined> {
  return vi.mocked(exec).mock.calls.map(([, args]) => args?.find(it => it.endsWith(".keychain")))
}

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!

beforeEach(() => {
  vi.clearAllMocks()
  for (const name of ["CSC_NAME", "CSC_IDENTITY_AUTO_DISCOVERY", "CSC_LINK", "CSC_KEYCHAIN"]) {
    vi.stubEnv(name, undefined)
  }
  log.resetLimits(IDENTITY_NOT_CONFIGURED_WARNING)
  log.resetLimits(APPLE_DEVELOPMENT_SKIPPED_WARNING)
})

afterEach(() => {
  Object.defineProperty(process, "platform", originalPlatform)
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  log.resetLimits(IDENTITY_NOT_CONFIGURED_WARNING)
  log.resetLimits(APPLE_DEVELOPMENT_SKIPPED_WARNING)
})

// whether a once-per-process warning was logged is read from its limit, not from a spy on log
const warned = (key: string) => log.once(key).isExhausted

const errorOf = async (promise: Promise<unknown>): Promise<any> =>
  promise.then(
    () => null,
    (e: unknown) => e
  )

describe("resolveIdentityLookup", () => {
  test.for<[string | undefined, string]>([
    [undefined, "notConfigured"],
    ["", "notConfigured"],
    ["1", "notConfigured"],
    ["false", "off"],
    [" false ", "off"],
    ["true", "searchList"],
    [" true\n", "searchList"],
  ])("no identity or keychain, CSC_IDENTITY_AUTO_DISCOVERY=%j → %s", ([autoDiscovery, expected], { expect }) => {
    expect(resolveIdentityLookup(undefined, undefined, autoDiscovery)).toBe(expected)
    expect(resolveIdentityLookup("  ", null, autoDiscovery)).toBe(expected)
  })

  test.for<[string | undefined, string]>([
    [undefined, "keychain"],
    ["true", "keychain"],
    ["false", "off"],
  ])("a keychain (CSC_LINK or CSC_KEYCHAIN), CSC_IDENTITY_AUTO_DISCOVERY=%j → %s", ([autoDiscovery, expected], { expect }) => {
    expect(resolveIdentityLookup(undefined, KEYCHAIN, autoDiscovery)).toBe(expected)
  })

  test.for<[string | undefined]>([[undefined], ["true"], ["false"]])(
    "a named identity is looked up whatever CSC_IDENTITY_AUTO_DISCOVERY=%j says",
    ([autoDiscovery], { expect }) => {
      expect(resolveIdentityLookup("Foo Inc (TEAM123456)", undefined, autoDiscovery)).toBe("named")
      expect(resolveIdentityLookup("Foo Inc (TEAM123456)", KEYCHAIN, autoDiscovery)).toBe("named")
    }
  )

  test("reads CSC_IDENTITY_AUTO_DISCOVERY by default", ({ expect }) => {
    expect(resolveIdentityLookup(undefined, undefined)).toBe("notConfigured")
    vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", "true")
    expect(resolveIdentityLookup(undefined, undefined)).toBe("searchList")
    vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", "false")
    expect(resolveIdentityLookup(undefined, undefined)).toBe("off")
  })
})

describe("findIdentity", { concurrent: false }, () => {
  test("without a named identity, a keychain or CSC_IDENTITY_AUTO_DISCOVERY=true, no keychain is searched", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    expect(await findIdentity("Developer ID Application", undefined, null)).toBeNull()
    vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", "")
    expect(await findIdentity("Developer ID Application", null, null)).toBeNull()
    expect(vi.mocked(exec)).not.toHaveBeenCalled()
  })

  test("CSC_IDENTITY_AUTO_DISCOVERY=false searches no keychain, also with a keychain", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", "false")
    expect(await findIdentity("Developer ID Application", undefined, null)).toBeNull()
    expect(await findIdentity("Developer ID Application", undefined, KEYCHAIN)).toBeNull()
    expect(vi.mocked(exec)).not.toHaveBeenCalled()
  })

  test("a keychain (CSC_LINK or CSC_KEYCHAIN) is searched, and only it", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    const identity = await findIdentity("Developer ID Application", undefined, KEYCHAIN)
    expect(identity?.name).toBe(DEVELOPER_ID)
    expect(securityKeychainArgs().length).toBeGreaterThan(0)
    expect(securityKeychainArgs().every(it => it === KEYCHAIN)).toBe(true)
  })

  test("CSC_IDENTITY_AUTO_DISCOVERY=true searches the keychain search list; a named identity is searched there too", async ({ expect }) => {
    // the only test of this file that searches the search list: its result is cached for the process
    mockIdentities([DEVELOPER_ID])
    vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", "true")
    expect((await findIdentity("Developer ID Application", undefined, null))?.name).toBe(DEVELOPER_ID)
    expect(vi.mocked(exec)).toHaveBeenCalled()
    expect(securityKeychainArgs().every(it => it === undefined)).toBe(true)

    vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", undefined)
    expect((await findIdentity("Developer ID Application", "Foo Inc (TEAM123456)", null))?.name).toBe(DEVELOPER_ID)
    vi.stubEnv("CSC_NAME", "Foo Inc (TEAM123456)")
    expect((await findIdentity("Developer ID Application", undefined, null))?.name).toBe(DEVELOPER_ID)
  })

  test("a named identity is looked up in the keychain whatever CSC_IDENTITY_AUTO_DISCOVERY says", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    for (const value of [undefined, "false", "true"]) {
      vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", value)
      expect((await findIdentity("Developer ID Application", "Foo Inc (TEAM123456)", KEYCHAIN))?.name, String(value)).toBe(DEVELOPER_ID)
    }
  })

  test("a Developer ID build without a named identity does not fall back to an Apple Development identity", async ({ expect }) => {
    mockIdentities([APPLE_DEVELOPMENT])
    expect(await findIdentity("Developer ID Application", undefined, KEYCHAIN)).toBeNull()
    // a custom non-Apple certificate is still the fallback
    mockIdentities([APPLE_DEVELOPMENT, CUSTOM])
    expect((await findIdentity("Developer ID Application", undefined, KEYCHAIN))?.name).toBe(CUSTOM)
  })

  test("skipping an Apple Development identity warns once, saying how to name it", async ({ expect }) => {
    mockIdentities([APPLE_DEVELOPMENT])
    expect(warned(APPLE_DEVELOPMENT_SKIPPED_WARNING)).toBe(false)
    expect(await findIdentity("Developer ID Application", undefined, KEYCHAIN)).toBeNull()
    expect(warned(APPLE_DEVELOPMENT_SKIPPED_WARNING)).toBe(true)

    const reason = appleDevelopmentSkippedReason(APPLE_DEVELOPMENT)
    expect(reason).toContain(`"${APPLE_DEVELOPMENT}" identity was skipped`)
    expect(reason).toContain("mac.sign.identity or CSC_NAME")
    expect(reason).toContain("https://www.electron.build/docs/migration/v27-build-changes#csc-identity-auto-discovery")
    // no version label outside the link
    expect(reason.replace(/https:\/\/\S+/g, "")).not.toMatch(/\bv2\d\b|electron-builder 2\d/)
  })

  test("a named Apple Development identity is still used for a Developer ID build, without the skip warning", async ({ expect }) => {
    mockIdentities([APPLE_DEVELOPMENT])
    expect((await findIdentity("Developer ID Application", "Jane Doe (DEV1234567)", KEYCHAIN))?.name).toBe(APPLE_DEVELOPMENT)
    expect(warned(APPLE_DEVELOPMENT_SKIPPED_WARNING)).toBe(false)
  })
})

describe("the warning that no identity is configured", { concurrent: false }, () => {
  test("is logged once by the first lookup that selects no identity", async ({ expect }) => {
    expect(await findIdentity("Developer ID Application", undefined, null)).toBeNull()
    expect(warned(IDENTITY_NOT_CONFIGURED_WARNING)).toBe(true)
    // the next caller (reportError of the app, the DMG, the pkg) does not log it again
    expect(warnIdentityNotConfigured()).toBe(false)
  })

  test("is not logged when the configuration selects a lookup or turns it off", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    await findIdentity("Developer ID Application", undefined, KEYCHAIN)
    await findIdentity("Developer ID Application", "Foo Inc (TEAM123456)", KEYCHAIN)
    vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", "false")
    await findIdentity("Developer ID Application", undefined, null)
    expect(warned(IDENTITY_NOT_CONFIGURED_WARNING)).toBe(false)
  })

  describe("is logged where the build does not call reportError", () => {
    function setPlatform(platform: NodeJS.Platform) {
      Object.defineProperty(process, "platform", { value: platform, configurable: true })
    }

    beforeEach(() => {
      for (const name of ["GITHUB_BASE_REF", "TRAVIS_PULL_REQUEST", "CIRCLE_PULL_REQUEST", "BITRISE_PULL_REQUEST", "APPVEYOR_PULL_REQUEST_NUMBER", "CSC_FOR_PULL_REQUEST"]) {
        vi.stubEnv(name, undefined)
      }
      setPlatform("darwin")
      vi.mocked(exec).mockResolvedValue("")
      vi.spyOn(Executables, "resolve").mockImplementation(name => `/usr/bin/${name}`)
    })

    test("a custom mac.sign signer, which is called without an identity", async ({ expect }) => {
      const customSign = vi.fn()
      const packager: any = Object.create(MacPackager.prototype)
      packager.platform = Platform.MAC
      packager.platformSpecificBuildOptions = { sign: customSign, notarize: false }
      packager.info = { config: {}, options: {}, getWorkspaceRoot: () => Promise.resolve("/project") }
      packager.appInfo = { type: "module", productFilename: "My" }
      packager.helper = new MacTargetHelper(packager)
      packager.codeSigningInfo = { value: Promise.resolve({ keychainFile: null }) }
      Object.defineProperty(packager, "forceCodeSigning", { value: false })
      packager.helper.buildSignOptions = vi.fn(() => Promise.resolve({ app: "/out/mac/My.app" }))
      packager.doSign = vi.fn(() => Promise.resolve())

      await expect(packager.sign("/out/mac/My.app", Arch.x64, "mac")).resolves.toBe("signed:custom")
      expect(packager.doSign).toHaveBeenCalledWith({ app: "/out/mac/My.app" }, customSign, null)
      expect(warned(IDENTITY_NOT_CONFIGURED_WARNING)).toBe(true)
    })

    test("the DMG (dmg.sign: true, also of a prepackaged app)", async ({ expect }) => {
      const packager = { forceCodeSigning: false, platform: Platform.MAC, platformOptions: {}, codeSigningInfo: { value: Promise.resolve({ keychainFile: null }) } }
      // signDmg only touches `this.packager`
      await expect((DmgTarget.prototype as any).signDmg.call({ packager }, "/out/My-1.0.0.dmg")).resolves.toBeUndefined()
      expect(vi.mocked(exec)).not.toHaveBeenCalled()
      expect(warned(IDENTITY_NOT_CONFIGURED_WARNING)).toBe(true)
    })

    test("the pkg installer", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.getTempDir({ prefix: "mac-identity-not-configured-pkg" })
      await mkdir(outDir, { recursive: true })
      const packager: any = {
        forceCodeSigning: false,
        forceCodeSigningFor: () => false,
        appInfo: { id: "com.example.my" },
        platformOptions: { notarize: false },
        getOptionsForTarget: () => ({}),
        expandArtifactNamePattern: () => "My-1.0.0.pkg",
        emitArtifactBuildStarted: vi.fn(() => Promise.resolve()),
        emitArtifactBuildCompleted: vi.fn(() => Promise.resolve()),
        computeSafeArtifactName: () => null,
        codeSigningInfo: { value: Promise.resolve({ keychainFile: null }) },
      }
      packager.helper = new MacTargetHelper(packager)
      const target: any = new PkgTarget(packager, outDir)
      // the distribution and the component package are built with Apple's tools; they only have to exist here
      target.customizeDistributionConfiguration = vi.fn((distInfoFile: string) => writeFile(distInfoFile, "<installer-gui-script/>"))
      target.buildComponentPackage = vi.fn((_appPath: string, _plist: string, packageFile: string) => writeFile(packageFile, "component"))

      await target.build("/out/mac/My.app", Arch.x64)
      expect(packager.emitArtifactBuildCompleted).toHaveBeenCalledTimes(1)
      // productbuild is run without --sign
      const productbuild = vi.mocked(exec).mock.calls.find(([file]) => file === "/usr/bin/productbuild")
      expect(productbuild?.[1]).not.toContain("--sign")
      expect(warned(IDENTITY_NOT_CONFIGURED_WARNING)).toBe(true)
    })
  })
})

describe("reportError", { concurrent: false }, () => {
  async function failure(run: () => Promise<void>): Promise<string> {
    return run().then(
      () => "",
      (e: unknown) => (e as Error).message
    )
  }

  test("without an identity lookup configured, the configuration error says how to opt in and lists no keychain", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    for (const [isMas, isForceCodeSigning] of [
      [true, false],
      [false, true],
    ]) {
      const error = await errorOf(reportError(isMas, ["Developer ID Application"], undefined, null, isForceCodeSigning))
      expect(error).toBeInstanceOf(InvalidConfigurationError)
      const message = error.message
      expect(message).toContain(IDENTITY_NOT_CONFIGURED_REASON)
      expect(message).toContain("CSC_IDENTITY_AUTO_DISCOVERY=true")
      expect(message).toContain("https://www.electron.build/docs/migration/v27-build-changes#csc-identity-auto-discovery")
      expect(message).not.toContain(DEVELOPER_ID)
    }
    expect(vi.mocked(exec)).not.toHaveBeenCalled()
  })

  test("CSC_IDENTITY_AUTO_DISCOVERY=false is a configuration error that lists no keychain", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", "false")
    const error = await errorOf(reportError(true, ["Developer ID Application"], undefined, KEYCHAIN, false))
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    const message = error.message
    expect(message).toContain("CSC_IDENTITY_AUTO_DISCOVERY")
    expect(message).not.toContain(IDENTITY_NOT_CONFIGURED_REASON)
    expect(vi.mocked(exec)).not.toHaveBeenCalled()
  })

  test("with a keychain, the error lists its identities", async ({ expect }) => {
    mockIdentities([APPLE_DEVELOPMENT])
    const message = await failure(() => reportError(true, ["Developer ID Application"], undefined, KEYCHAIN, false))
    expect(message).toContain(APPLE_DEVELOPMENT)
    expect(message).not.toContain(IDENTITY_NOT_CONFIGURED_REASON)
    expect(securityKeychainArgs()).toEqual([KEYCHAIN])
  })

  test("under forceCodeSigning, the error says that an Apple Development identity of the keychain was skipped", async ({ expect }) => {
    mockIdentities([APPLE_DEVELOPMENT])
    const message = await failure(() => reportError(false, ["Developer ID Application"], undefined, KEYCHAIN, true))
    expect(message).toContain(appleDevelopmentSkippedReason(APPLE_DEVELOPMENT))

    mockIdentities([CUSTOM])
    expect(await failure(() => reportError(false, ["Developer ID Application"], undefined, KEYCHAIN, true))).not.toContain("was skipped")
  })

  test("CSC_NAME counts as a named identity", async ({ expect }) => {
    mockIdentities([APPLE_DEVELOPMENT])
    vi.stubEnv("CSC_NAME", "Foo Inc (TEAM123456)")
    const message = await failure(() => reportError(true, ["Developer ID Application"], undefined, null, false))
    expect(message).toContain("Identity name is specified")
    expect(message).toContain("Foo Inc (TEAM123456)")
  })
})
