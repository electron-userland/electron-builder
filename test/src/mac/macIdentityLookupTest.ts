import { exec } from "builder-util"
import { afterEach, beforeEach, describe, test, vi } from "vitest"
import { findIdentity, IDENTITY_NOT_CONFIGURED_REASON, reportError, resolveIdentityLookup } from "app-builder-lib/src/codeSign/mac/macCodeSign.js"

vi.mock("builder-util", async () => {
  const actual = await vi.importActual<typeof import("builder-util")>("builder-util")
  return { ...actual, exec: vi.fn() }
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

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv("CSC_NAME", undefined)
  vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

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

  test("a named Apple Development identity is still used for a Developer ID build", async ({ expect }) => {
    mockIdentities([APPLE_DEVELOPMENT])
    expect((await findIdentity("Developer ID Application", "Jane Doe (DEV1234567)", KEYCHAIN))?.name).toBe(APPLE_DEVELOPMENT)
  })
})

describe("reportError", { concurrent: false }, () => {
  async function failure(run: () => Promise<void>): Promise<string> {
    return run().then(
      () => "",
      (e: unknown) => (e as Error).message
    )
  }

  test("without an identity lookup configured, the error says how to opt in and lists no keychain", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    for (const [isMas, isForceCodeSigning] of [
      [true, false],
      [false, true],
    ]) {
      const message = await failure(() => reportError(isMas, ["Developer ID Application"], undefined, null, isForceCodeSigning))
      expect(message).toContain(IDENTITY_NOT_CONFIGURED_REASON)
      expect(message).toContain("CSC_IDENTITY_AUTO_DISCOVERY=true")
      expect(message).toContain("https://www.electron.build/docs/migration/v27-build-changes#csc-identity-auto-discovery")
      expect(message).not.toContain(DEVELOPER_ID)
    }
    expect(vi.mocked(exec)).not.toHaveBeenCalled()
  })

  test("CSC_IDENTITY_AUTO_DISCOVERY=false lists no keychain", async ({ expect }) => {
    mockIdentities([DEVELOPER_ID])
    vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", "false")
    const message = await failure(() => reportError(true, ["Developer ID Application"], undefined, KEYCHAIN, false))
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

  test("CSC_NAME counts as a named identity", async ({ expect }) => {
    mockIdentities([APPLE_DEVELOPMENT])
    vi.stubEnv("CSC_NAME", "Foo Inc (TEAM123456)")
    const message = await failure(() => reportError(true, ["Developer ID Application"], undefined, null, false))
    expect(message).toContain("Identity name is specified")
    expect(message).toContain("Foo Inc (TEAM123456)")
  })
})
