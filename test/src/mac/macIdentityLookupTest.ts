import { Configuration, MacPackager, Platform } from "app-builder-lib"
import { doMergeConfigs, MacTargetHelper } from "app-builder-lib/internal"
import {
  APPLE_DEVELOPMENT_SKIPPED_WARNING,
  appleDevelopmentSkippedReason,
  AUTO_DISCOVERY_IGNORED_WARNING,
  findIdentity,
  IDENTITY_NOT_CONFIGURED_REASON,
  IDENTITY_NOT_CONFIGURED_WARNING,
  reportError,
  resolveIdentityLookup,
  resolveMacAllowedCredentials,
  validateMacAllowedCredentials,
  warnAutoDiscoveryIgnored,
  warnIdentityNotConfigured,
} from "app-builder-lib/src/codeSign/mac/macCodeSign.js"
import type { MacSigningCredentialType } from "app-builder-lib/src/options/macOptions.js"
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

const DOCS = "https://www.electron.build/docs/migration/v27-build-changes#csc-identity-auto-discovery"
const KEYCHAINS: Array<MacSigningCredentialType> = ["CSC_LINK", "CSC_KEYCHAIN"]
const SEARCH_LIST: Array<MacSigningCredentialType> = ["keychainSearchList"]

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!

beforeEach(() => {
  vi.clearAllMocks()
  for (const name of ["CSC_NAME", "CSC_IDENTITY_AUTO_DISCOVERY", "CSC_LINK", "CSC_KEYCHAIN"]) {
    vi.stubEnv(name, undefined)
  }
  resetWarnings()
})

afterEach(() => {
  Object.defineProperty(process, "platform", originalPlatform)
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  resetWarnings()
})

function resetWarnings() {
  for (const key of [IDENTITY_NOT_CONFIGURED_WARNING, APPLE_DEVELOPMENT_SKIPPED_WARNING, AUTO_DISCOVERY_IGNORED_WARNING]) {
    log.resetLimits(key)
  }
}

// whether a once-per-process warning was logged is read from its limit, not from a spy on log
const warned = (key: string) => log.once(key).isExhausted

const errorOf = async (promise: Promise<unknown>): Promise<any> =>
  promise.then(
    () => null,
    (e: unknown) => e
  )

describe("resolveIdentityLookup", () => {
  test("without allowedCredentials, nothing is looked up, whatever the configuration names", ({ expect }) => {
    expect(resolveIdentityLookup(undefined, undefined, undefined)).toBe("notConfigured")
    expect(resolveIdentityLookup("Foo Inc (TEAM123456)", KEYCHAIN, null)).toBe("notConfigured")
  })

  test("the ad hoc identity is no lookup", ({ expect }) => {
    expect(resolveIdentityLookup(" - ", undefined, undefined)).toBe("adHoc")
    expect(resolveIdentityLookup("-", KEYCHAIN, SEARCH_LIST)).toBe("adHoc")
  })

  test("a listed keychain that is set is searched, for a named identity too", ({ expect }) => {
    expect(resolveIdentityLookup(undefined, KEYCHAIN, KEYCHAINS)).toBe("keychain")
    expect(resolveIdentityLookup("Foo Inc (TEAM123456)", KEYCHAIN, KEYCHAINS)).toBe("named")
  })

  test("the keychain search list is searched only when listed", ({ expect }) => {
    expect(resolveIdentityLookup("  ", null, SEARCH_LIST)).toBe("searchList")
    expect(resolveIdentityLookup("Foo Inc (TEAM123456)", null, SEARCH_LIST)).toBe("named")
    expect(resolveIdentityLookup(undefined, null, KEYCHAINS)).toBe("unavailable")
    expect(resolveIdentityLookup("Foo Inc (TEAM123456)", null, KEYCHAINS)).toBe("unavailable")
  })

  test("CSC_IDENTITY_AUTO_DISCOVERY changes nothing", ({ expect }) => {
    for (const value of ["true", "false"]) {
      vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", value)
      expect(resolveIdentityLookup(undefined, null, undefined)).toBe("notConfigured")
      expect(resolveIdentityLookup(undefined, KEYCHAIN, KEYCHAINS)).toBe("keychain")
      expect(resolveIdentityLookup(undefined, null, KEYCHAINS)).toBe("unavailable")
    }
  })
})

describe("mac.sign.allowedCredentials validation", { concurrent: false }, () => {
  const none = { cscLink: null, cscKeychain: null, identity: null, requiredBy: null }

  test("an unset list is null, and a valid one is returned", ({ expect }) => {
    expect(validateMacAllowedCredentials(undefined)).toBeNull()
    expect(validateMacAllowedCredentials(null)).toBeNull()
    expect(validateMacAllowedCredentials(["CSC_LINK", "keychainSearchList"])).toEqual(["CSC_LINK", "keychainSearchList"])
  })

  test.for<[string, Array<string>]>([
    ["empty", []],
    ["an unknown source", ["CSC_LINK", "CSC_NAME"]],
  ])("a list that is %s is a configuration error naming the sources", ([, list], { expect }) => {
    let error: any = null
    try {
      validateMacAllowedCredentials(list as Array<MacSigningCredentialType>)
    } catch (e: unknown) {
      error = e
    }
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect(error.message).toBe(`mac.sign.allowedCredentials must list one or more of CSC_LINK, CSC_KEYCHAIN, keychainSearchList, got ${JSON.stringify(list)}. See ${DOCS}`)
  })

  test("without the list and without any signing input, the build is unsigned (null), also for the ad hoc identity", ({ expect }) => {
    expect(resolveMacAllowedCredentials(undefined, none)).toBeNull()
    expect(resolveMacAllowedCredentials(null, { ...none, identity: " - " })).toBeNull()
  })

  test("the ad hoc identity needs no list for a mas-dev build or under forceCodeSigning, which use no identity source", ({ expect }) => {
    expect(resolveMacAllowedCredentials(undefined, { ...none, identity: "-", requiredBy: "forceCodeSigning is set" })).toBeNull()
    expect(resolveMacAllowedCredentials(undefined, { ...none, identity: " - ", requiredBy: "a mas-dev build is signed" })).toBeNull()
    // a keychain set for it still needs the list
    expect(() => resolveMacAllowedCredentials(undefined, { ...none, identity: "-", cscLink: "/certs/app.p12", requiredBy: "forceCodeSigning is set" })).toThrow(
      InvalidConfigurationError
    )
  })

  test("the list beside a custom signer is named in the errors", ({ expect }) => {
    expect(() => resolveMacAllowedCredentials(undefined, { ...none, cscLink: "/certs/app.p12" }, "mac.allowedCredentials")).toThrow(
      /^macOS code signing needs mac\.allowedCredentials/
    )
    expect(() => validateMacAllowedCredentials([], "mac.allowedCredentials")).toThrow(/^mac\.allowedCredentials must list one or more of/)
  })

  test.for<[string, object, string]>([
    ["CSC_LINK", { cscLink: "/certs/app.p12" }, "CSC_LINK (cscLink) is set"],
    ["CSC_KEYCHAIN", { cscKeychain: KEYCHAIN }, "CSC_KEYCHAIN is set"],
    ["a named identity", { identity: "Foo Inc (TEAM123456)" }, 'the configuration names the identity "Foo Inc (TEAM123456)"'],
    ["a mas build", { requiredBy: "a mas build is signed" }, "a mas build is signed"],
    ["forceCodeSigning", { requiredBy: "forceCodeSigning is set" }, "forceCodeSigning is set"],
  ])("%s without the list is a configuration error naming the field, its sources and the input", ([, input, reason], { expect }) => {
    let error: any = null
    try {
      resolveMacAllowedCredentials(undefined, { ...none, ...input })
    } catch (e: unknown) {
      error = e
    }
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect(error.message).toMatch(/^macOS code signing needs mac\.sign\.allowedCredentials listing the sources to look up the signing identity in/)
    expect(error.message).toContain("out of CSC_LINK, CSC_KEYCHAIN, keychainSearchList")
    expect(error.message).toContain(`because ${reason}. See ${DOCS}`)
  })

  test.for<[string, object, Array<MacSigningCredentialType>]>([
    ["CSC_LINK", { cscLink: "/certs/app.p12" }, ["CSC_KEYCHAIN", "keychainSearchList"]],
    ["CSC_KEYCHAIN", { cscKeychain: KEYCHAIN }, ["CSC_LINK"]],
  ])("%s set but not listed is a configuration error", ([name, input, list], { expect }) => {
    expect(() => resolveMacAllowedCredentials(list, { ...none, ...input })).toThrow(
      `${name} is set, but mac.sign.allowedCredentials (${JSON.stringify(list)}) does not list "${name}": list the source to sign with an identity of it, or unset it. See ${DOCS}`
    )
  })

  test("a listed source that is set is accepted, and so is a listed one that is not set", ({ expect }) => {
    expect(resolveMacAllowedCredentials(["CSC_LINK"], { ...none, cscLink: "/certs/app.p12", identity: "Foo Inc (TEAM123456)", requiredBy: "forceCodeSigning is set" })).toEqual([
      "CSC_LINK",
    ])
    expect(resolveMacAllowedCredentials(["CSC_KEYCHAIN"], { ...none, cscKeychain: KEYCHAIN })).toEqual(["CSC_KEYCHAIN"])
    expect(resolveMacAllowedCredentials(KEYCHAINS, none)).toEqual(KEYCHAINS)
    expect(resolveMacAllowedCredentials(SEARCH_LIST, { ...none, requiredBy: "a mas build is signed" })).toEqual(SEARCH_LIST)
  })
})

describe("CSC_IDENTITY_AUTO_DISCOVERY", { concurrent: false }, () => {
  test("unset, nothing is logged", ({ expect }) => {
    expect(warnAutoDiscoveryIgnored()).toBe(false)
    expect(warned(AUTO_DISCOVERY_IGNORED_WARNING)).toBe(false)
  })

  test.for(["true", "false", ""])("set to %j, warns once that mac.sign.allowedCredentials selects the identity sources", (value, { expect }) => {
    vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", value)
    expect(resolveMacAllowedCredentials(undefined, { cscLink: null, cscKeychain: null, identity: null, requiredBy: null })).toBeNull()
    expect(warned(AUTO_DISCOVERY_IGNORED_WARNING)).toBe(true)
    expect(warnAutoDiscoveryIgnored()).toBe(false)
  })

  test("true does not search the keychain search list without the list, and false does not stop a listed keychain", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", "true")
    expect(await findIdentity("Developer ID Application", undefined, null, undefined)).toBeNull()
    expect(vi.mocked(exec)).not.toHaveBeenCalled()
    vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", "false")
    expect((await findIdentity("Developer ID Application", undefined, KEYCHAIN, KEYCHAINS))?.name).toBe(DEVELOPER_ID)
  })
})

describe("findIdentity", { concurrent: false }, () => {
  test("without allowedCredentials or a signing input, no keychain is searched", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    expect(await findIdentity("Developer ID Application", undefined, null, undefined)).toBeNull()
    expect(await findIdentity("Developer ID Application", null, null, null)).toBeNull()
    expect(vi.mocked(exec)).not.toHaveBeenCalled()
  })

  test("without allowedCredentials, a named identity or a keychain is a configuration error", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    for (const [qualifier, keychain] of [
      ["Foo Inc (TEAM123456)", null],
      [undefined, KEYCHAIN],
    ]) {
      const error = await errorOf(findIdentity("Developer ID Application", qualifier, keychain, undefined))
      expect(error).toBeInstanceOf(InvalidConfigurationError)
      expect(error.message).toContain("needs mac.sign.allowedCredentials")
    }
    vi.stubEnv("CSC_NAME", "Foo Inc (TEAM123456)")
    expect(await errorOf(findIdentity("Developer ID Application", undefined, null, undefined))).toBeInstanceOf(InvalidConfigurationError)
    expect(vi.mocked(exec)).not.toHaveBeenCalled()
  })

  test("an invalid allowedCredentials list is a configuration error", async ({ expect }) => {
    expect(await errorOf(findIdentity("Developer ID Application", undefined, KEYCHAIN, []))).toBeInstanceOf(InvalidConfigurationError)
  })

  test("the ad hoc identity is not looked up", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    expect(await findIdentity("Developer ID Application", "-", null, undefined)).toBeNull()
    expect(await findIdentity("Developer ID Application", "-", KEYCHAIN, KEYCHAINS)).toBeNull()
    expect(vi.mocked(exec)).not.toHaveBeenCalled()
    expect(warned(IDENTITY_NOT_CONFIGURED_WARNING)).toBe(false)
  })

  test("a listed keychain (CSC_LINK or CSC_KEYCHAIN) is searched, and only it, also for a named identity with the search list listed", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    expect((await findIdentity("Developer ID Application", undefined, KEYCHAIN, ["CSC_LINK"]))?.name).toBe(DEVELOPER_ID)
    expect((await findIdentity("Developer ID Application", "Foo Inc (TEAM123456)", KEYCHAIN, ["CSC_KEYCHAIN", "keychainSearchList"]))?.name).toBe(DEVELOPER_ID)
    expect(securityKeychainArgs().length).toBeGreaterThan(0)
    expect(securityKeychainArgs().every(it => it === KEYCHAIN)).toBe(true)
  })

  test("with only keychains listed and none set, nothing is searched, a named identity neither", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    expect(await findIdentity("Developer ID Application", undefined, null, KEYCHAINS)).toBeNull()
    expect(await findIdentity("Developer ID Application", "Foo Inc (TEAM123456)", null, ["CSC_LINK"])).toBeNull()
    expect(vi.mocked(exec)).not.toHaveBeenCalled()
    expect(warned(IDENTITY_NOT_CONFIGURED_WARNING)).toBe(false)
  })

  test("keychainSearchList listed searches the keychain search list; a named identity is searched there too", async ({ expect }) => {
    // the only test of this file that searches the search list: its result is cached for the process
    mockIdentities([DEVELOPER_ID])
    expect((await findIdentity("Developer ID Application", undefined, null, SEARCH_LIST))?.name).toBe(DEVELOPER_ID)
    expect(vi.mocked(exec)).toHaveBeenCalled()
    expect(securityKeychainArgs().every(it => it === undefined)).toBe(true)

    expect((await findIdentity("Developer ID Application", "Foo Inc (TEAM123456)", null, SEARCH_LIST))?.name).toBe(DEVELOPER_ID)
    vi.stubEnv("CSC_NAME", "Foo Inc (TEAM123456)")
    expect((await findIdentity("Developer ID Application", undefined, null, SEARCH_LIST))?.name).toBe(DEVELOPER_ID)
  })

  test("a Developer ID build without a named identity does not fall back to an Apple Development identity", async ({ expect }) => {
    mockIdentities([APPLE_DEVELOPMENT])
    expect(await findIdentity("Developer ID Application", undefined, KEYCHAIN, KEYCHAINS)).toBeNull()
    // a custom non-Apple certificate is still the fallback
    mockIdentities([APPLE_DEVELOPMENT, CUSTOM])
    expect((await findIdentity("Developer ID Application", undefined, KEYCHAIN, KEYCHAINS))?.name).toBe(CUSTOM)
  })

  test("skipping an Apple Development identity warns once, saying how to name it", async ({ expect }) => {
    mockIdentities([APPLE_DEVELOPMENT])
    expect(warned(APPLE_DEVELOPMENT_SKIPPED_WARNING)).toBe(false)
    expect(await findIdentity("Developer ID Application", undefined, KEYCHAIN, KEYCHAINS)).toBeNull()
    expect(warned(APPLE_DEVELOPMENT_SKIPPED_WARNING)).toBe(true)

    const reason = appleDevelopmentSkippedReason(APPLE_DEVELOPMENT)
    expect(reason).toContain(`"${APPLE_DEVELOPMENT}" identity was skipped`)
    expect(reason).toContain("mac.sign.identity or CSC_NAME")
    expect(reason).toContain(DOCS)
    // no version label outside the link
    expect(reason.replace(/https:\/\/\S+/g, "")).not.toMatch(/\bv2\d\b|electron-builder 2\d/)
  })

  test("a named Apple Development identity is still used for a Developer ID build, without the skip warning", async ({ expect }) => {
    mockIdentities([APPLE_DEVELOPMENT])
    expect((await findIdentity("Developer ID Application", "Jane Doe (DEV1234567)", KEYCHAIN, KEYCHAINS))?.name).toBe(APPLE_DEVELOPMENT)
    expect(warned(APPLE_DEVELOPMENT_SKIPPED_WARNING)).toBe(false)
  })
})

// just enough of a MacPackager for sign(), getSigningSources and the installers; codeSigningInfo records whether the keychain was created
function makeMacPackager(
  macConfig: any,
  { config = {}, forceCodeSigning = false, keychainFile = null }: { config?: any; forceCodeSigning?: boolean; keychainFile?: string | null } = {}
): any {
  const packager: any = Object.create(MacPackager.prototype)
  packager.platform = Platform.MAC
  packager.platformSpecificBuildOptions = macConfig
  packager.info = { config, options: {}, getWorkspaceRoot: () => Promise.resolve("/project") }
  packager.appInfo = { type: "module", productFilename: "My", id: "com.example.my" }
  packager.helper = new MacTargetHelper(packager)
  packager.keychainCreated = false
  packager.codeSigningInfo = {
    get value() {
      packager.keychainCreated = true
      return Promise.resolve({ keychainFile })
    },
  }
  Object.defineProperty(packager, "forceCodeSigning", { value: forceCodeSigning })
  return packager
}

describe("MacPackager.getSigningSources", { concurrent: false }, () => {
  test("a CSC_LINK without the list, or not listed, fails before its keychain is created", async ({ expect }) => {
    vi.stubEnv("CSC_LINK", "/certs/app.p12")
    for (const sign of [undefined, {}, { allowedCredentials: SEARCH_LIST }]) {
      const packager = makeMacPackager({ sign })
      const error = await errorOf(packager.getSigningSources("mac", undefined, null))
      expect(error, JSON.stringify(sign)).toBeInstanceOf(InvalidConfigurationError)
      expect(packager.keychainCreated).toBe(false)
    }
  })

  test("cscLink of the configuration counts as CSC_LINK", async ({ expect }) => {
    const error = await errorOf(
      makeMacPackager({ sign: { allowedCredentials: ["CSC_KEYCHAIN"] } }, { config: { cscLink: "/certs/app.p12" } }).getSigningSources("mac", undefined, null)
    )
    expect(error.message).toContain('does not list "CSC_LINK"')
  })

  test("a listed CSC_LINK returns its keychain and the list", async ({ expect }) => {
    vi.stubEnv("CSC_LINK", "/certs/app.p12")
    const packager = makeMacPackager({ sign: { allowedCredentials: ["CSC_LINK"] } }, { keychainFile: KEYCHAIN })
    expect(await packager.getSigningSources("mac", undefined, null)).toEqual({ keychainFile: KEYCHAIN, allowedCredentials: ["CSC_LINK"] })
    expect(packager.keychainCreated).toBe(true)
  })

  test("a listed CSC_KEYCHAIN returns that keychain", async ({ expect }) => {
    vi.stubEnv("CSC_KEYCHAIN", KEYCHAIN)
    expect(await makeMacPackager({ sign: { allowedCredentials: ["CSC_KEYCHAIN"] } }, { keychainFile: KEYCHAIN }).getSigningSources("mac", undefined, null)).toEqual({
      keychainFile: KEYCHAIN,
      allowedCredentials: ["CSC_KEYCHAIN"],
    })
  })

  test("a mas build reads mas.sign, whose list replaces the one of mac.sign", async ({ expect }) => {
    vi.stubEnv("CSC_KEYCHAIN", KEYCHAIN)
    const packager = makeMacPackager(
      { sign: { allowedCredentials: ["CSC_KEYCHAIN", "keychainSearchList"] } },
      { config: { mas: { sign: { allowedCredentials: ["CSC_KEYCHAIN"] } } } }
    )
    expect((await packager.getSigningSources("mas", undefined, packager.signingRequiredBy("mas"))).allowedCredentials).toEqual(["CSC_KEYCHAIN"])
    expect((await packager.getSigningSources("mac", undefined, null)).allowedCredentials).toEqual(["CSC_KEYCHAIN", "keychainSearchList"])
  })

  test("an ad hoc mas-dev build and an ad hoc build under forceCodeSigning need no list", async ({ expect }) => {
    const packager = makeMacPackager({})
    expect(await packager.getSigningSources("mas-dev", "-", packager.signingRequiredBy("mas-dev"))).toEqual({ keychainFile: null, allowedCredentials: null })
    const forced = makeMacPackager({}, { forceCodeSigning: true })
    expect(await forced.getSigningSources("mac", " - ", forced.signingRequiredBy("mac"))).toEqual({ keychainFile: null, allowedCredentials: null })
  })

  test("a mas.sign list replaces mac.allowedCredentials of a custom mac signer, and mas.allowedCredentials replaces a mac.sign list", async ({ expect }) => {
    vi.stubEnv("CSC_KEYCHAIN", KEYCHAIN)
    const customMac = makeMacPackager(
      { sign: "./sign.js", allowedCredentials: ["CSC_KEYCHAIN", "keychainSearchList"] },
      { config: { mas: { sign: { allowedCredentials: ["CSC_KEYCHAIN"] } } } }
    )
    expect(customMac.allowedSigningCredentials("mas")).toEqual({ allowedCredentials: ["CSC_KEYCHAIN"], field: "mac.sign.allowedCredentials" })
    expect((await customMac.getSigningSources("mas", undefined, customMac.signingRequiredBy("mas"))).allowedCredentials).toEqual(["CSC_KEYCHAIN"])
    expect(customMac.allowedSigningCredentials("mac")).toEqual({ allowedCredentials: ["CSC_KEYCHAIN", "keychainSearchList"], field: "mac.allowedCredentials" })

    const customMas = makeMacPackager({ sign: { allowedCredentials: SEARCH_LIST } }, { config: { mas: { sign: "./sign.js", allowedCredentials: ["CSC_KEYCHAIN"] } } })
    expect(customMas.allowedSigningCredentials("mas")).toEqual({ allowedCredentials: ["CSC_KEYCHAIN"], field: "mac.allowedCredentials" })
    // a mas.sign object that inherits the mac.sign list, next to mas.allowedCredentials
    const objectMas = makeMacPackager({ sign: { allowedCredentials: SEARCH_LIST } }, { config: { mas: { sign: { identity: "Foo" }, allowedCredentials: ["CSC_KEYCHAIN"] } } })
    expect(objectMas.allowedSigningCredentials("mas")).toEqual({ allowedCredentials: ["CSC_KEYCHAIN"], field: "mac.allowedCredentials" })
  })

  test("a null list is not set: it clears an inherited list without colliding with the other field", async ({ expect }) => {
    const cleared = makeMacPackager({ sign: { allowedCredentials: null }, allowedCredentials: SEARCH_LIST })
    expect(cleared.allowedSigningCredentials("mac")).toEqual({ allowedCredentials: SEARCH_LIST, field: "mac.allowedCredentials" })
    const clearedBlock = makeMacPackager({ sign: { allowedCredentials: SEARCH_LIST }, allowedCredentials: null })
    expect(clearedBlock.allowedSigningCredentials("mac")).toEqual({ allowedCredentials: SEARCH_LIST, field: "mac.sign.allowedCredentials" })
    // mas.allowedCredentials: null clears the list of a custom mac signer
    const masCleared = makeMacPackager({ sign: "./sign.js", allowedCredentials: SEARCH_LIST }, { config: { mas: { allowedCredentials: null } } })
    expect(masCleared.allowedSigningCredentials("mas").allowedCredentials).toBeNull()
  })

  test("mas.allowedCredentials replaces mac.allowedCredentials", async ({ expect }) => {
    vi.stubEnv("CSC_KEYCHAIN", KEYCHAIN)
    const packager = makeMacPackager({ sign: vi.fn(), allowedCredentials: ["CSC_KEYCHAIN", "keychainSearchList"] }, { config: { mas: { allowedCredentials: ["CSC_KEYCHAIN"] } } })
    expect((await packager.getSigningSources("mas", undefined, null)).allowedCredentials).toEqual(["CSC_KEYCHAIN"])
    expect((await packager.getSigningSources("mac", undefined, null)).allowedCredentials).toEqual(["CSC_KEYCHAIN", "keychainSearchList"])
  })

  test("a mas build and forceCodeSigning need the list", async ({ expect }) => {
    const packager = makeMacPackager({})
    expect(packager.signingRequiredBy("mac")).toBeNull()
    expect((await errorOf(packager.getSigningSources("mas", undefined, packager.signingRequiredBy("mas")))).message).toContain("because a mas build is signed")
    const forced = makeMacPackager({}, { forceCodeSigning: true })
    expect((await errorOf(forced.getSigningSources("mac", undefined, forced.signingRequiredBy("mac")))).message).toContain("because forceCodeSigning is set")
  })

  test("without the list and any signing input, there is no keychain and no list", async ({ expect }) => {
    expect(await makeMacPackager({}).getSigningSources("mac", undefined, null)).toEqual({ keychainFile: null, allowedCredentials: null })
  })
})

describe("mac.sign.allowedCredentials configuration layers", () => {
  const allowedOf = (sign: unknown) => (typeof sign === "object" && sign !== null && "allowedCredentials" in sign ? sign.allowedCredentials : undefined)

  test("an extends child narrows the list of its parent, for mac, mas and masDev", ({ expect }) => {
    const parent: Configuration = {
      mac: { sign: { allowedCredentials: ["CSC_LINK", "keychainSearchList"] } },
      mas: { sign: { allowedCredentials: ["CSC_LINK", "keychainSearchList"] } },
      masDev: { sign: { allowedCredentials: ["CSC_LINK", "keychainSearchList"] } },
    }
    const merged = doMergeConfigs([
      parent,
      { mac: { sign: { allowedCredentials: ["CSC_LINK"] } }, mas: { sign: { allowedCredentials: ["CSC_LINK"] } }, masDev: { sign: { allowedCredentials: null } } },
    ])
    expect(allowedOf(merged.mac?.sign)).toEqual(["CSC_LINK"])
    expect(allowedOf(merged.mas?.sign)).toEqual(["CSC_LINK"])
    expect(allowedOf(merged.masDev?.sign)).toBeNull()
    expect(allowedOf(parent.mac?.sign)).toEqual(["CSC_LINK", "keychainSearchList"])
    expect(allowedOf(doMergeConfigs([parent, { mac: { sign: { identity: "Foo" } } }]).mac?.sign)).toEqual(["CSC_LINK", "keychainSearchList"])
  })

  test("an extends child narrows mac.allowedCredentials (the list beside a custom signer) of its parent", ({ expect }) => {
    const parent: Configuration = { mac: { sign: "./sign.js", allowedCredentials: ["CSC_LINK", "keychainSearchList"] } }
    expect(doMergeConfigs([parent, { mac: { allowedCredentials: ["CSC_LINK"] } }]).mac?.allowedCredentials).toEqual(["CSC_LINK"])
    expect(parent.mac?.allowedCredentials).toEqual(["CSC_LINK", "keychainSearchList"])
    expect(doMergeConfigs([parent, { mac: { category: "x" } }]).mac?.allowedCredentials).toEqual(["CSC_LINK", "keychainSearchList"])
  })
})

describe("the warning that no identity is configured", { concurrent: false }, () => {
  test("is logged once by the first lookup that selects no identity", async ({ expect }) => {
    expect(await findIdentity("Developer ID Application", undefined, null, undefined)).toBeNull()
    expect(warned(IDENTITY_NOT_CONFIGURED_WARNING)).toBe(true)
    // the next caller (reportError of the app, the DMG, the pkg) does not log it again
    expect(warnIdentityNotConfigured()).toBe(false)
  })

  test("is not logged when the configuration lists the identity sources", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    await findIdentity("Developer ID Application", undefined, KEYCHAIN, KEYCHAINS)
    await findIdentity("Developer ID Application", "Foo Inc (TEAM123456)", KEYCHAIN, KEYCHAINS)
    await findIdentity("Developer ID Application", undefined, null, KEYCHAINS)
    expect(warned(IDENTITY_NOT_CONFIGURED_WARNING)).toBe(false)
  })

  describe("every findIdentity caller follows mac.sign.allowedCredentials", () => {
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

    function prepareSign(packager: any) {
      packager.helper.buildSignOptions = vi.fn(() => Promise.resolve({ app: "/out/mac/My.app" }))
      packager.doSign = vi.fn(() => Promise.resolve())
      packager.helper.notarizeIfProvided = vi.fn(() => Promise.resolve())
      packager.helper.warnAboutForeignSignedBinaries = vi.fn(() => Promise.resolve())
      return packager
    }

    test("a custom mac.sign signer is called without an identity, and warns", async ({ expect }) => {
      const customSign = vi.fn()
      const packager = prepareSign(makeMacPackager({ sign: customSign, notarize: false }))
      await expect(packager.sign("/out/mac/My.app", Arch.x64, "mac")).resolves.toBe("signed:custom")
      expect(packager.doSign).toHaveBeenCalledWith({ app: "/out/mac/My.app" }, customSign, null)
      expect(warned(IDENTITY_NOT_CONFIGURED_WARNING)).toBe(true)
    })

    test.for<[string, string]>([
      ["CSC_LINK", "/certs/app.p12"],
      ["CSC_KEYCHAIN", KEYCHAIN],
      ["CSC_NAME", "Foo Inc (TEAM123456)"],
    ])("a custom mac.sign signer with %s set and no mac.allowedCredentials fails, naming mac.allowedCredentials", async ([name, value], { expect }) => {
      vi.stubEnv(name, value)
      for (const sign of [vi.fn(), "./sign.js"]) {
        const packager = prepareSign(makeMacPackager({ sign, notarize: false }))
        const error = await errorOf(packager.sign("/out/mac/My.app", Arch.x64, "mac"))
        expect(error).toBeInstanceOf(InvalidConfigurationError)
        expect(error.message).toMatch(/^macOS code signing needs mac\.allowedCredentials listing/)
        expect(packager.doSign).not.toHaveBeenCalled()
        expect(packager.keychainCreated).toBe(false)
      }
    })

    test("a custom mac.sign signer gets the identity of the sources mac.allowedCredentials lists", async ({ expect }) => {
      mockIdentities([DEVELOPER_ID])
      vi.stubEnv("CSC_LINK", "/certs/app.p12")
      const customSign = vi.fn()
      const packager = prepareSign(makeMacPackager({ sign: customSign, allowedCredentials: ["CSC_LINK"], notarize: false }, { keychainFile: KEYCHAIN }))
      await expect(packager.sign("/out/mac/My.app", Arch.x64, "mac")).resolves.toBe("signed:custom")
      expect(vi.mocked(packager.helper.buildSignOptions).mock.calls[0][1]?.name).toBe(DEVELOPER_ID)
      expect(vi.mocked(packager.doSign).mock.calls[0][1]).toBe(customSign)
    })

    test("a custom mac.sign signer: a CSC_KEYCHAIN not in mac.allowedCredentials fails, naming mac.allowedCredentials", async ({ expect }) => {
      vi.stubEnv("CSC_KEYCHAIN", KEYCHAIN)
      const packager = prepareSign(makeMacPackager({ sign: vi.fn(), allowedCredentials: ["CSC_LINK"], notarize: false }))
      expect((await errorOf(packager.sign("/out/mac/My.app", Arch.x64, "mac"))).message).toContain(
        'CSC_KEYCHAIN is set, but mac.allowedCredentials (["CSC_LINK"]) does not list "CSC_KEYCHAIN"'
      )
    })

    test("mac.allowedCredentials and mac.sign.allowedCredentials together fail", async ({ expect }) => {
      const packager = prepareSign(makeMacPackager({ sign: { allowedCredentials: SEARCH_LIST }, allowedCredentials: SEARCH_LIST, notarize: false }))
      const error = await errorOf(packager.sign("/out/mac/My.app", Arch.x64, "mac"))
      expect(error).toBeInstanceOf(InvalidConfigurationError)
      expect(error.message).toContain("mac.sign.allowedCredentials and mac.allowedCredentials both list the macOS identity sources: set only one")
      expect(error.message).toContain(DOCS)
    })

    test("the app: an identity of the listed keychain is signed with, a named one without the list fails", async ({ expect }) => {
      mockIdentities([DEVELOPER_ID])
      vi.stubEnv("CSC_KEYCHAIN", KEYCHAIN)
      const packager = prepareSign(makeMacPackager({ sign: { allowedCredentials: ["CSC_KEYCHAIN"] }, notarize: false }, { keychainFile: KEYCHAIN }))
      await expect(packager.sign("/out/mac/My.app", Arch.x64, "mac")).resolves.toBe("signed")
      expect(vi.mocked(packager.helper.buildSignOptions).mock.calls[0][1]?.name).toBe(DEVELOPER_ID)

      vi.stubEnv("CSC_KEYCHAIN", undefined)
      const named = prepareSign(makeMacPackager({ sign: { identity: "Foo Inc (TEAM123456)" }, notarize: false }))
      expect(await errorOf(named.sign("/out/mac/My.app", Arch.x64, "mac"))).toBeInstanceOf(InvalidConfigurationError)
      expect(named.doSign).not.toHaveBeenCalled()
    })

    test("the app under forceCodeSigning without the list fails with a configuration error", async ({ expect }) => {
      vi.stubEnv("CSC_FOR_PULL_REQUEST", undefined)
      const packager = prepareSign(makeMacPackager({ notarize: false }, { forceCodeSigning: true }))
      const error = await errorOf(packager.sign("/out/mac/My.app", Arch.x64, "mac"))
      expect(error).toBeInstanceOf(InvalidConfigurationError)
      expect(error.message).toContain("because forceCodeSigning is set")
    })

    test("the MAS installer looks up its identity in the listed sources", async ({ expect }) => {
      mockIdentities(["3rd Party Mac Developer Installer: Foo Inc (TEAM123456)"])
      vi.stubEnv("CSC_KEYCHAIN", KEYCHAIN)
      const packager = makeMacPackager({}, { config: { mas: { sign: { allowedCredentials: ["CSC_LINK"] } } }, keychainFile: KEYCHAIN })
      // CSC_KEYCHAIN is set, but the mas list does not name it
      expect((await errorOf(packager.createMasInstaller("/out/mas/My.app", "/out", Arch.x64, "mas"))).message).toContain('does not list "CSC_KEYCHAIN"')
      const listed = makeMacPackager({}, { config: { mas: { sign: { allowedCredentials: ["CSC_KEYCHAIN"] } } }, keychainFile: KEYCHAIN })
      listed.helper.createMasInstaller = vi.fn(() => Promise.resolve())
      await listed.createMasInstaller("/out/mas/My.app", "/out", Arch.x64, "mas")
      expect(vi.mocked(listed.helper.createMasInstaller).mock.calls[0]).toEqual([
        "/out/mas/My.app",
        "/out",
        expect.anything(),
        KEYCHAIN,
        "mas",
        Arch.x64,
        undefined,
        ["CSC_KEYCHAIN"],
      ])
    })

    test("the DMG (dmg.sign: true, also of a prepackaged app): unsigned with the warning without the list, signed from a listed keychain", async ({ expect }) => {
      const signDmg = (packager: any) => (DmgTarget.prototype as any).signDmg.call({ packager }, "/out/My-1.0.0.dmg")
      await expect(signDmg(makeMacPackager({}))).resolves.toBeUndefined()
      expect(vi.mocked(exec)).not.toHaveBeenCalled()
      expect(warned(IDENTITY_NOT_CONFIGURED_WARNING)).toBe(true)

      vi.stubEnv("CSC_KEYCHAIN", KEYCHAIN)
      expect(await errorOf(signDmg(makeMacPackager({})))).toBeInstanceOf(InvalidConfigurationError)

      mockIdentities([DEVELOPER_ID])
      await signDmg(makeMacPackager({ sign: { allowedCredentials: ["CSC_KEYCHAIN"] } }, { keychainFile: KEYCHAIN }))
      const codesign = vi.mocked(exec).mock.calls.find(([file]) => file === "/usr/bin/codesign")
      expect(codesign?.[1]).toEqual(["--sign", "0".repeat(40), "--keychain", KEYCHAIN, "/out/My-1.0.0.dmg"])
    })

    async function buildPkg(packager: any, outDir: string) {
      await mkdir(outDir, { recursive: true })
      packager.platformSpecificBuildOptions.notarize = false
      packager.getOptionsForTarget = () => ({})
      packager.expandArtifactNamePattern = () => "My-1.0.0.pkg"
      packager.emitArtifactBuildStarted = vi.fn(() => Promise.resolve())
      packager.emitArtifactBuildCompleted = vi.fn(() => Promise.resolve())
      packager.computeSafeArtifactName = () => null
      const target: any = new PkgTarget(packager, outDir)
      // the distribution and the component package are built with Apple's tools; they only have to exist here
      target.customizeDistributionConfiguration = vi.fn((distInfoFile: string) => writeFile(distInfoFile, "<installer-gui-script/>"))
      target.buildComponentPackage = vi.fn((_appPath: string, _plist: string, packageFile: string) => writeFile(packageFile, "component"))
      await target.build("/out/mac/My.app", Arch.x64)
      return vi.mocked(exec).mock.calls.find(([file]) => file === "/usr/bin/productbuild")?.[1]
    }

    test("the pkg installer: unsigned with the warning without the list, signed from the listed keychain search list", async ({ expect, tmpDir }) => {
      expect(await buildPkg(makeMacPackager({}), await tmpDir.getTempDir({ prefix: "mac-identity-pkg-unsigned" }))).not.toContain("--sign")
      expect(warned(IDENTITY_NOT_CONFIGURED_WARNING)).toBe(true)

      vi.mocked(exec).mockClear()
      mockIdentities(["Developer ID Installer: Foo Inc (TEAM123456)"])
      vi.stubEnv("CSC_KEYCHAIN", KEYCHAIN)
      const args = await buildPkg(
        makeMacPackager({ sign: { allowedCredentials: ["CSC_KEYCHAIN"] } }, { keychainFile: KEYCHAIN }),
        await tmpDir.getTempDir({ prefix: "mac-identity-pkg-signed" })
      )
      expect(args).toContain("--sign")
      expect(args).toContain(KEYCHAIN)
    })

    test("the pkg installer: pkg.identity without the list fails", async ({ expect, tmpDir }) => {
      const packager = makeMacPackager({})
      packager.getOptionsForTarget = () => ({ identity: "Foo Inc (TEAM123456)" })
      const outDir = await tmpDir.getTempDir({ prefix: "mac-identity-pkg-named" })
      await mkdir(outDir, { recursive: true })
      packager.expandArtifactNamePattern = () => "My-1.0.0.pkg"
      packager.emitArtifactBuildStarted = vi.fn(() => Promise.resolve())
      const target: any = new PkgTarget(packager, outDir)
      expect(await errorOf(target.build("/out/mac/My.app", Arch.x64))).toBeInstanceOf(InvalidConfigurationError)
    })

    test("the DMG and the pkg installer of a custom-signer build look up their identity in the sources mac.allowedCredentials lists", async ({ expect, tmpDir }) => {
      mockIdentities([DEVELOPER_ID])
      vi.stubEnv("CSC_KEYCHAIN", KEYCHAIN)
      const signDmg = (packager: any) => (DmgTarget.prototype as any).signDmg.call({ packager }, "/out/My-1.0.0.dmg")
      expect((await errorOf(signDmg(makeMacPackager({ sign: vi.fn() })))).message).toMatch(/^macOS code signing needs mac\.allowedCredentials/)
      await signDmg(makeMacPackager({ sign: vi.fn(), allowedCredentials: ["CSC_KEYCHAIN"] }, { keychainFile: KEYCHAIN }))
      expect(vi.mocked(exec).mock.calls.find(([file]) => file === "/usr/bin/codesign")?.[1]).toContain(KEYCHAIN)

      vi.mocked(exec).mockClear()
      mockIdentities(["Developer ID Installer: Foo Inc (TEAM123456)"])
      const args = await buildPkg(
        makeMacPackager({ sign: "./sign.js", allowedCredentials: ["CSC_KEYCHAIN"] }, { keychainFile: KEYCHAIN }),
        await tmpDir.getTempDir({ prefix: "mac-identity-pkg-custom-signer" })
      )
      expect(args).toContain("--sign")
    })

    test("the notarize preflight treats the app as unsigned without the list, or with no listed source set", ({ expect }) => {
      const skipped = (macConfig: any) => makeMacPackager(macConfig).isMacSigningSkippedByConfiguration()
      expect(skipped({})).toBe(true)
      expect(skipped({ sign: { allowedCredentials: KEYCHAINS } })).toBe(true)
      expect(skipped({ sign: { allowedCredentials: SEARCH_LIST } })).toBe(false)
      vi.stubEnv("CSC_KEYCHAIN", KEYCHAIN)
      expect(skipped({ sign: { allowedCredentials: KEYCHAINS } })).toBe(false)
      expect(skipped({ sign: { allowedCredentials: KEYCHAINS, identity: null } })).toBe(true)
      // the list beside a custom signer, which is called in any case
      expect(skipped({ allowedCredentials: KEYCHAINS })).toBe(false)
      vi.stubEnv("CSC_KEYCHAIN", undefined)
      expect(skipped({ allowedCredentials: KEYCHAINS })).toBe(true)
      expect(skipped({ sign: vi.fn(), allowedCredentials: KEYCHAINS })).toBe(false)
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

  test("without allowedCredentials, the configuration error says how to list the sources and lists no keychain", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    for (const [isMas, isForceCodeSigning] of [
      [true, false],
      [false, true],
    ]) {
      const error = await errorOf(reportError(isMas, ["Developer ID Application"], undefined, null, isForceCodeSigning, undefined))
      expect(error).toBeInstanceOf(InvalidConfigurationError)
      const message = error.message
      expect(message).toContain(IDENTITY_NOT_CONFIGURED_REASON)
      expect(message).toContain("mac.sign.allowedCredentials, or mac.allowedCredentials with a custom signer (CSC_LINK, CSC_KEYCHAIN, keychainSearchList)")
      expect(message).toContain(DOCS)
      expect(message).not.toContain(DEVELOPER_ID)
    }
    expect(vi.mocked(exec)).not.toHaveBeenCalled()
  })

  test("without allowedCredentials and without forceCodeSigning or mas, it warns once", async ({ expect }) => {
    await reportError(false, ["Developer ID Application"], undefined, null, false, undefined)
    expect(warned(IDENTITY_NOT_CONFIGURED_WARNING)).toBe(true)
  })

  test("with no listed source set, the configuration error names the unset keychains and lists no keychain", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    const error = await errorOf(reportError(true, ["Developer ID Application"], undefined, null, false, KEYCHAINS))
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect(error.message).toContain('none of the sources mac.sign.allowedCredentials lists (["CSC_LINK","CSC_KEYCHAIN"]) is available: CSC_LINK and CSC_KEYCHAIN are not set')
    expect(vi.mocked(exec)).not.toHaveBeenCalled()
  })

  test("with a listed keychain, the error lists its identities", async ({ expect }) => {
    mockIdentities([APPLE_DEVELOPMENT])
    const message = await failure(() => reportError(true, ["Developer ID Application"], undefined, KEYCHAIN, false, KEYCHAINS))
    expect(message).toContain(APPLE_DEVELOPMENT)
    expect(message).not.toContain(IDENTITY_NOT_CONFIGURED_REASON)
    expect(securityKeychainArgs()).toEqual([KEYCHAIN])
  })

  test("under forceCodeSigning, the error says that an Apple Development identity of the keychain was skipped", async ({ expect }) => {
    mockIdentities([APPLE_DEVELOPMENT])
    const message = await failure(() => reportError(false, ["Developer ID Application"], undefined, KEYCHAIN, true, KEYCHAINS))
    expect(message).toContain(appleDevelopmentSkippedReason(APPLE_DEVELOPMENT))

    mockIdentities([CUSTOM])
    expect(await failure(() => reportError(false, ["Developer ID Application"], undefined, KEYCHAIN, true, KEYCHAINS))).not.toContain("was skipped")
  })

  test("CSC_NAME counts as a named identity", async ({ expect }) => {
    mockIdentities([APPLE_DEVELOPMENT])
    vi.stubEnv("CSC_NAME", "Foo Inc (TEAM123456)")
    const message = await failure(() => reportError(true, ["Developer ID Application"], undefined, KEYCHAIN, false, KEYCHAINS))
    expect(message).toContain("Identity name is specified")
    expect(message).toContain("Foo Inc (TEAM123456)")
  })
})
