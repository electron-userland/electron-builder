import fsExtra from "fs-extra"
import * as path from "path"
import { DebugLogger } from "builder-util"
import { describe, test } from "vitest"
import { app, linuxDirTarget } from "./helpers/packTester.js"
import { Configuration } from "electron-builder"
import { safeStringifyConfig, validateConfiguration } from "app-builder-lib/src/util/config/config"

const effectiveConfigFile = (outDir: string) => path.join(outDir, "builder-effective-config.yaml")

// what hashSensitiveValue writes for a masked string
const FINGERPRINT = /^[0-9a-f]{32} \(redacted fingerprint\)$/

test("writeEffectiveConfig: true writes the file outside a TTY", ({ expect }) =>
  app(
    expect,
    { targets: linuxDirTarget, config: { writeEffectiveConfig: true } },
    {
      packed: async context => {
        const content = await fsExtra.readFile(effectiveConfigFile(context.outDir), "utf8")
        expect(content).toMatch(/^electronVersion: /m)
      },
    }
  ))

test("writeEffectiveConfig: false skips the file", ({ expect }) =>
  app(
    expect,
    { targets: linuxDirTarget, config: { writeEffectiveConfig: false } },
    {
      packed: async context => {
        expect(await fsExtra.pathExists(effectiveConfigFile(context.outDir))).toBe(false)
      },
    }
  ))

test("the effective config masks certificate links, the PKCS#11 key URI, request headers and URL credentials", ({ expect }) => {
  const config: Configuration = {
    writeEffectiveConfig: true,
    cscLink: "ROOT_CSC_LINK_SECRET",
    mac: { cscLink: "MAC_CSC_LINK_SECRET", cscInstallerLink: "MAC_INSTALLER_LINK_SECRET" },
    win: {
      cscLink: "WIN_CSC_LINK_SECRET",
      sign: { type: "pkcs11", pkcs11Module: "/usr/lib/opensc-pkcs11.so", pkcs11KeyUri: "pkcs11:token=MyToken;object=MyKey?pin-value=PKCS11_PIN_SECRET" },
    },
    snapcraft: { base: "core24", cscLink: "SNAP_STORE_LOGIN_SECRET" },
    nsisWeb: { appPackageUrl: "https://web-user:WEB_PASSWORD_SECRET@example.com/packages" },
    publish: {
      provider: "generic",
      url: "https://feed-user:FEED_P@SSWORD_SECRET@example.com/updates?token=FEED_TOKEN_SECRET",
      requestHeaders: { Cookie: "session=COOKIE_SECRET" },
    },
    // user info inside a longer value, and without a scheme
    npmArgs: ["--registry=https://npm-user:NPM_PASSWORD_SECRET@registry.example.com/", "--proxy=//proxy-user:PROXY_PASSWORD_SECRET@proxy.example.com:8080"],
  }
  return app(
    expect,
    { targets: linuxDirTarget, config },
    {
      packed: async context => {
        const content = await fsExtra.readFile(effectiveConfigFile(context.outDir), "utf8")
        expect(content).not.toMatch(/SECRET/)
        expect(content).toMatch(/^cscLink: .*\(redacted fingerprint\)/m)
        expect(content).toMatch(/cscInstallerLink: .*\(redacted fingerprint\)/)
        expect(content).toMatch(/pkcs11KeyUri: .*\(redacted fingerprint\)/)
        expect(content).toMatch(/requestHeaders: <stripped sensitive data>/)
        expect(content).toContain("https://<redacted>@example.com/updates?token=<redacted>")
        expect(content).toContain("https://<redacted>@example.com/packages")
        expect(content).toContain("--registry=https://<redacted>@registry.example.com/")
        expect(content).toContain("--proxy=//<redacted>@proxy.example.com:8080")
        // a URL without credentials (the fixture's squirrelWindows.iconUrl) is written as it is
        expect(content).toContain("https://raw.githubusercontent.com/szwacz/electron-boilerplate/master/resources/windows/icon.ico")
      },
    }
  )
})

describe("safeStringifyConfig", () => {
  const stringified = (value: string): string => JSON.parse(safeStringifyConfig({ value })).value

  test.for([
    ["user info", "https://user:PASSWORD_SECRET@example.com/updates", "https://<redacted>@example.com/updates"],
    ["user info with an @ in the password", "https://user:P@SSWORD_SECRET@example.com/", "https://<redacted>@example.com/"],
    ["a user name alone (a token)", "https://TOKEN_SECRET@github.com/owner/repo.git", "https://<redacted>@github.com/owner/repo.git"],
    ["user info inside a longer value", "--registry=https://user:PASSWORD_SECRET@registry.example.com/", "--registry=https://<redacted>@registry.example.com/"],
    ["user info without a scheme", "--proxy=//user:PASSWORD_SECRET@proxy.example.com:8080", "--proxy=//<redacted>@proxy.example.com:8080"],
    ["a URL after other words", "  mirror at https://user:PASSWORD_SECRET@example.com/ (internal)", "  mirror at https://<redacted>@example.com/ (internal)"],
    [
      "the query parameter values",
      "https://example.com/feed/?token=TOKEN_SECRET&tenant=TENANT_SECRET#latest",
      "https://example.com/feed/?token=<redacted>&tenant=<redacted>#latest",
    ],
    ["a query parameter without a value", "https://example.com/feed?TOKEN_SECRET", "https://example.com/feed?<redacted>"],
    // a value that is only = padding makes the part a bare base64 token, not a name with a value
    ["a bare token with base64 padding", "https://example.com/feed?VE9LRU5fU0VDUkVU==", "https://example.com/feed?<redacted>"],
    ["a bare token whose padding URLSearchParams wrote back", "https://example.com/feed?a=1&VE9LRU5fU0VDUkVU=%3D", "https://example.com/feed?a=<redacted>&<redacted>"],
    ["a bare token whose padding is percent-encoded in lower case", "https://example.com/feed?a=1&VE9LRU5fU0VDUkVU=%3d", "https://example.com/feed?a=<redacted>&<redacted>"],
    // so does an empty value: a bare token with a single = of padding, such as randomBytes(32).toString("base64"), or a name with an empty value,
    // which cannot be told apart from it
    ["a bare token with a single = of padding", "https://example.com/feed?K7ADfTTMbNj7RjctO/fw6ixpsglaJ+/u1HIOjvbJcUY=", "https://example.com/feed?<redacted>"],
    ["a bare token with a single = of padding after a parameter", "https://example.com/feed?a=1&YWI=&b=2", "https://example.com/feed?a=<redacted>&<redacted>&b=<redacted>"],
    ["a name with an empty value", "https://example.com/feed?token=", "https://example.com/feed?<redacted>"],
    // a URL parser ends the user info at a ?, so the text after the @ is read as the rest of a query
    ["user info with a ? in the password", "https://user:PA?SSWORD_SECRET@example.com/", "https://<redacted>@<redacted>"],
    ["user info with a # in the password", "https://user:PA#SSWORD_SECRET@example.com/", "https://<redacted>@example.com/"],
    ["user info with a ? and then a # in the password", "https://user:PA?SS#WORD_SECRET@example.com/", "https://<redacted>@example.com/"],
    ["user info with a / in the password", "https://user:PA/SSWORD_SECRET@example.com/", "https://<redacted>@example.com/"],
    ["user info with a / at the end of the password", "https://user:PASSWORD_SECRET/@example.com/", "https://<redacted>@example.com/"],
    ["a token with a / at its end without a scheme", "--registry=//TOKEN_SECRET/@registry.example.com/", "--registry=//<redacted>@registry.example.com/"],
    // an @ that starts a path segment cannot be told apart from the end of a password that ends in a /: masking more leaks nothing
    ["user info before a scoped npm path", "https://user:PASSWORD_SECRET@registry.example.com/npm/@scope/pkg", "https://<redacted>@scope/pkg"],
    ["the text before a scoped npm path", "https://registry.example.com:4873/npm/@scope/pkg", "https://<redacted>@scope/pkg"],
    // without //, user info with a : (a proxy) is masked too
    ["user info without //", "user:PASSWORD_SECRET@proxy.example.com:8080", "<redacted>@proxy.example.com:8080"],
    ["user info without // after a name=", "--proxy=user:P@SS/WORD_SECRET@proxy.example.com:8080", "--proxy=<redacted>@proxy.example.com:8080"],
    ["user info without // with a = in the password", "user:PASS=WORD_SECRET@proxy.example.com/?token=TOKEN_SECRET", "<redacted>@proxy.example.com/?token=<redacted>"],
    ["an npm alias, which cannot be told apart from user info without //", "npm:package@1.0.0", "<redacted>@1.0.0"],
    // an @ in a query cannot be told apart from the end of user info with a ? in the password: masking more leaks nothing
    ["the text before and after an @ in a query", "https://example.com/?email=EMAIL_SECRET@EMAIL_DOMAIN_SECRET.org", "https://<redacted>@<redacted>"],
    [
      "the parameters after an @ in a query",
      "https://example.com/updates?email=EMAIL_SECRET@example.org&token=TOKEN_SECRET#latest?sig=SIG_SECRET",
      "https://<redacted>@<redacted>&token=<redacted>#latest?sig=<redacted>",
    ],
    [
      "the queries of two URLs in one word",
      "https://a.example.com/?sig=A_SECRET#x,https://b.example.com/?sig=B_SECRET",
      "https://a.example.com/?sig=<redacted>#x,https://b.example.com/?sig=<redacted>",
    ],
  ])("masks %s", ([, value, expected], { expect }) => {
    expect(stringified(value)).toBe(expected)
  })

  test.for([
    "https://example.com/updates/",
    "git+https://github.com/owner/repo.git#v1.0.0",
    "git@github.com:owner/repo.git",
    "--author=foo@example.com",
    "Foo Bar <foo@example.com>",
    "key=value:with:colons",
    "Are you sure? Yes",
    "Questions? See https://example.com/faq?",
    "index.html?page=1",
    "**/*.{js,json}",
    "${productName}-${version}.${ext}",
  ])("keeps %s as it is", (value, { expect }) => {
    expect(stringified(value)).toBe(value)
  })

  test("masks every cscLink, cscInstallerLink, pkcs11KeyUri and requestHeaders at any depth, and the names it is given", ({ expect }) => {
    const json = safeStringifyConfig(
      {
        cscLink: "ROOT_SECRET",
        mac: { cscLink: "SAME_SECRET", cscInstallerLink: "INSTALLER_SECRET" },
        win: { cscLink: "SAME_SECRET", sign: { type: "pkcs11", pkcs11KeyUri: "pkcs11:object=MyKey?pin-value=PIN_SECRET" } },
        publish: { provider: "generic", url: "https://example.com/", requestHeaders: { Cookie: "COOKIE_SECRET", "X-Custom": "CUSTOM_SECRET" } },
        packager: { name: "NOT_SERIALIZED_SECRET" },
      },
      new Set(["packager"])
    )
    expect(json).not.toMatch(/SECRET/)
    const masked = JSON.parse(json)
    for (const value of [masked.cscLink, masked.mac.cscLink, masked.mac.cscInstallerLink, masked.win.sign.pkcs11KeyUri]) {
      expect(value).toMatch(FINGERPRINT)
    }
    // equal values have equal fingerprints
    expect(masked.mac.cscLink).toBe(masked.win.cscLink)
    // an object, whatever its keys
    expect(masked.publish.requestHeaders).toBe("<stripped sensitive data>")
    expect(masked.packager).toBe("<stripped sensitive data>")
  })

  test("masks the HSM keyContainer, which some CSPs take the token PIN in", ({ expect }) => {
    const json = safeStringifyConfig({ win: { sign: { type: "hsm", cryptoServiceProvider: "eToken Base Cryptographic Provider", keyContainer: "[{{PIN_SECRET}}]=c" } } })
    expect(json).not.toMatch(/SECRET/)
    const masked = JSON.parse(json)
    expect(masked.win.sign.keyContainer).toMatch(FINGERPRINT)
    expect(masked.win.sign.cryptoServiceProvider).toBe("eToken Base Cryptographic Provider")
  })

  // safeStringifyJson fingerprints at most 16 values by default; a configuration can hold more
  test("fingerprints every masked value, also past 16", ({ expect }) => {
    const publish = Array.from({ length: 20 }, (_, index) => ({ provider: "github", token: `TOKEN_${index}_SECRET` }))
    const masked = JSON.parse(safeStringifyConfig({ publish }))
    expect(masked.publish.map((it: { token: string }) => FINGERPRINT.test(it.token))).toEqual(publish.map(() => true))
  })
})

test("the invalid configuration entry of the debug logger masks certificate links and URL credentials", async ({ expect }) => {
  const debugLogger = new DebugLogger(true)
  const config = {
    win: {
      cscLink: "WIN_CSC_LINK_SECRET",
      notAnOption: "https://user:PASSWORD_SECRET@example.com/?token=TOKEN_SECRET",
    },
  } as Configuration
  await expect(validateConfiguration(config, debugLogger)).rejects.toThrow(/notAnOption/)
  const entry = debugLogger.data.get("invalidConfig")
  expect(entry).toContain("notAnOption")
  expect(entry).not.toMatch(/SECRET/)
})

// with the verbose option, an error holds the value that failed without its name, so its fields would not be masked
test.for([
  ["a cscLink", { cscLink: { value: "CSC_LINK_SECRET" } }],
  ["a request header", { publish: { provider: "generic", url: "https://example.com/", requestHeaders: { Cookie: { session: "COOKIE_SECRET" } } } }],
])("the invalid configuration entry of the debug logger leaves out the value of %s that failed", async ([, config], { expect }) => {
  const debugLogger = new DebugLogger(true)
  await expect(validateConfiguration(config as unknown as Configuration, debugLogger)).rejects.toThrow()
  const entry = debugLogger.data.get("invalidConfig")
  expect(entry).toMatch(/instancePath/)
  expect(entry).not.toMatch(/SECRET/)
})
