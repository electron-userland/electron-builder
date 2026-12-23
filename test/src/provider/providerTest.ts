import { serializeToYaml } from "builder-util"
import { CancellationToken, UpdateInfo } from "builder-util-runtime"
import { Provider, ProviderRuntimeOptions } from "electron-updater"
import { feedBaseUrlOf, findFile, parseUpdateInfo, resolveFiles } from "electron-updater/src/providers/Provider"
import type { ResolvedUpdateFileInfo } from "electron-updater/src/types"
import { readFileSync } from "fs"
import { OutgoingHttpHeaders } from "http"
import * as path from "path"
import * as semver from "semver"
import { URL } from "url"
import { MockInstance, afterEach, beforeEach, vi } from "vitest"
import { mockAliasChainYaml, mockComplexKeyYaml, mockYaml } from "../helpers/providerTestUtil.js"
import { httpExecutor } from "../helpers/updaterTestUtil.js"

let requestSpy: MockInstance

beforeEach(() => {
  vi.restoreAllMocks()
  // Block every real HTTP call by default; tests opt-in via mockResolvedValueOnce
  requestSpy = vi.spyOn(httpExecutor, "request").mockRejectedValue(new Error("Unexpected HTTP request – mock it with mockResolvedValueOnce"))
})
afterEach(() => vi.restoreAllMocks())

class TestProvider extends Provider<UpdateInfo> {
  constructor(opts: ProviderRuntimeOptions) {
    super(opts)
  }

  get feedBaseUrl(): URL {
    return new URL("https://api.example.com/")
  }

  getLatestVersion(): Promise<UpdateInfo> {
    return Promise.resolve({ version: "1.0.0", files: [], path: "", sha512: "", releaseDate: "" })
  }

  resolveFiles(_updateInfo: UpdateInfo): ResolvedUpdateFileInfo[] {
    return []
  }

  // Expose protected methods for testing
  callHttpRequest(url: URL, headers?: OutgoingHttpHeaders | null, token?: CancellationToken) {
    return this.httpRequest(url, headers, token)
  }

  callCreateRequestOptions(url: URL, headers?: OutgoingHttpHeaders | null) {
    return this.createRequestOptions(url, headers)
  }

  callGetDefaultChannelName() {
    return this.getDefaultChannelName()
  }

  callGetCustomChannelName(channel: string) {
    return this.getCustomChannelName(channel)
  }
}

function makeProvider(platform: ProviderRuntimeOptions["platform"] = "win32", isUseMultipleRangeRequest = true): TestProvider {
  return new TestProvider({ isUseMultipleRangeRequest, platform, executor: httpExecutor as any, crossOriginHeaderPolicy: () => ({}) })
}

test("isUseMultipleRangeRequest - true when runtimeOptions flag is true", ({ expect }) => {
  const provider = makeProvider("win32", true)
  expect(provider.isUseMultipleRangeRequest).toBe(true)
})

test("isUseMultipleRangeRequest - false when runtimeOptions flag is false", ({ expect }) => {
  const provider = makeProvider("win32", false)
  expect(provider.isUseMultipleRangeRequest).toBe(false)
})

test("fileExtraDownloadHeaders - returns null by default", ({ expect }) => {
  const provider = makeProvider()
  expect(provider.fileExtraDownloadHeaders).toBeNull()
})

// a custom provider written in plain JavaScript, or built on another copy of electron-updater, may return anything from feedBaseUrl
test.for([
  ["null", null, "null, which does not send the request headers to every origin"],
  ["undefined", undefined, "undefined"],
  ["a string", "https://api.example.com/", "a string"],
] as const)("feedBaseUrlOf - a feedBaseUrl that is %s fails with ERR_UPDATER_FEED_BASE_URL_NOT_DECLARED", ([, value, description], { expect }) => {
  const provider = makeProvider()
  Object.defineProperty(provider, "feedBaseUrl", { value })

  expect(() => feedBaseUrlOf(provider)).toThrow(
    expect.objectContaining({
      code: "ERR_UPDATER_FEED_BASE_URL_NOT_DECLARED",
      message:
        `The feedBaseUrl of the update provider TestProvider is ${description}: every provider returns the URL of its update feed there, the only origin that gets every request header. ` +
        "Return the base URL of the update files, e.g. of the channel file. https://www.electron.build/docs/migration/v27-developer-changes#custom-provider-feed-base-url",
    })
  )
})

test("createRequestOptions - with request headers, fails with ERR_UPDATER_FEED_BASE_URL_NOT_DECLARED for a feedBaseUrl that is not a URL", ({ expect }) => {
  const provider = makeProvider()
  Object.defineProperty(provider, "feedBaseUrl", { value: null })
  provider.setRequestHeaders({ authorization: "Bearer secret" })

  expect(() => provider.callCreateRequestOptions(new URL("https://api.example.com/v1/releases"))).toThrow(
    expect.objectContaining({ code: "ERR_UPDATER_FEED_BASE_URL_NOT_DECLARED" })
  )
})

test("getDefaultChannelName - win32 returns latest (no suffix)", ({ expect }) => {
  const provider = makeProvider("win32")
  expect(provider.callGetDefaultChannelName()).toBe("latest")
})

test("getDefaultChannelName - darwin returns latest-mac", ({ expect }) => {
  const provider = makeProvider("darwin")
  expect(provider.callGetDefaultChannelName()).toBe("latest-mac")
})

test("getDefaultChannelName - linux returns latest-linux (x64 arch)", ({ expect }) => {
  const orig = process.env["TEST_UPDATER_ARCH"]
  process.env["TEST_UPDATER_ARCH"] = "x64"
  try {
    const provider = makeProvider("linux")
    expect(provider.callGetDefaultChannelName()).toBe("latest-linux")
  } finally {
    if (orig === undefined) {
      delete process.env["TEST_UPDATER_ARCH"]
    } else {
      process.env["TEST_UPDATER_ARCH"] = orig
    }
  }
})

test("getCustomChannelName - win32 returns channel with no suffix", ({ expect }) => {
  const provider = makeProvider("win32")
  expect(provider.callGetCustomChannelName("beta")).toBe("beta")
})

test("getCustomChannelName - darwin appends -mac suffix", ({ expect }) => {
  const provider = makeProvider("darwin")
  expect(provider.callGetCustomChannelName("beta")).toBe("beta-mac")
})

test("getCustomChannelName - linux appends -linux suffix (x64)", ({ expect }) => {
  const orig = process.env["TEST_UPDATER_ARCH"]
  process.env["TEST_UPDATER_ARCH"] = "x64"
  try {
    const provider = makeProvider("linux")
    expect(provider.callGetCustomChannelName("nightly")).toBe("nightly-linux")
  } finally {
    if (orig === undefined) {
      delete process.env["TEST_UPDATER_ARCH"]
    } else {
      process.env["TEST_UPDATER_ARCH"] = orig
    }
  }
})

test("httpRequest - delegates to executor.request with correct options", async ({ expect }) => {
  const provider = makeProvider()
  requestSpy.mockResolvedValueOnce("ok")

  const url = new URL("https://example.com/latest.yml")
  const result = await provider.callHttpRequest(url)

  expect(result).toBe("ok")
  expect(requestSpy).toHaveBeenCalledOnce()
  const opts = requestSpy.mock.calls[0][0]
  expect(opts.hostname).toBe("example.com")
  expect(opts.path).toBe("/latest.yml")
})

test("createRequestOptions - populates hostname and path from URL", ({ expect }) => {
  const provider = makeProvider()
  const url = new URL("https://api.example.com/v1/releases?foo=bar")
  const opts = provider.callCreateRequestOptions(url)

  expect(opts.hostname).toBe("api.example.com")
  expect(opts.path).toBe("/v1/releases?foo=bar")
})

test("createRequestOptions - merges setRequestHeaders with per-call headers", ({ expect }) => {
  const provider = makeProvider()
  provider.setRequestHeaders({ "x-base": "base-value" })

  const url = new URL("https://api.example.com/v1/releases")
  const opts = provider.callCreateRequestOptions(url, { "x-extra": "extra-value" })

  expect((opts.headers as any)["x-base"]).toBe("base-value")
  expect((opts.headers as any)["x-extra"]).toBe("extra-value")
})

test("createRequestOptions - per-call headers used alone when no base headers set", ({ expect }) => {
  const provider = makeProvider()
  const url = new URL("https://api.example.com/v1/releases")
  const opts = provider.callCreateRequestOptions(url, { authorization: "token abc" })

  expect((opts.headers as any)["authorization"]).toBe("token abc")
})

test("createRequestOptions - no headers set when both are null", ({ expect }) => {
  const provider = makeProvider()
  const url = new URL("https://api.example.com/v1/releases")
  const opts = provider.callCreateRequestOptions(url)

  expect(opts.headers).toBeUndefined()
})

const CHANNEL_FILE_URL = new URL("https://example.com/latest.yml")

test.for([
  ["a 40-level alias chain", mockAliasChainYaml("1.0.1", 40)],
  ["a 5000x5000 alias fan-out", `${mockYaml("1.0.1")}big: &b [${Array(5000).fill("x").join(", ")}]\nrefs: [${Array(5000).fill("*b").join(", ")}]\n`],
  ["a self-referencing alias", `${mockYaml("1.0.1")}releaseNotes: &l [*l]\n`],
  ["a 100000-character string aliased 20 times", `${mockYaml("1.0.1")}s: &s ${"A".repeat(100_000)}\nreleaseNotes: [${Array(20).fill("*s").join(", ")}]\n`],
  [
    "a mapping with a 100000-character key referenced through an alias chain",
    `${mockYaml("1.0.1")}k0: &k0 { ${"K".repeat(100_000)}: 1 }\nk1: &k1 [*k0, *k0]\nreleaseNotes: [*k1, *k1]\n`,
  ],
])("parseUpdateInfo - rejects YAML aliases that expand to too many values or characters: %s", ([_name, yaml], { expect }) => {
  const start = performance.now()
  expect(() => parseUpdateInfo(yaml, "latest.yml", CHANNEL_FILE_URL)).toThrow(
    expect.objectContaining({ code: "ERR_UPDATER_INVALID_UPDATE_INFO", message: expect.stringMatching(/the update info expands to more than/) })
  )
  expect(performance.now() - start).toBeLessThan(1000)
})

test.for([
  ["rawData null", null],
  ["invalid YAML", `${mockYaml("1.0.1")}releaseNotes: [unclosed\n`],
  ["aliases past the budget", mockAliasChainYaml("1.0.1", 40)],
])("parseUpdateInfo - the error for %s names the channel file URL without its query", ([_name, rawData], { expect }) => {
  let error: unknown
  try {
    parseUpdateInfo(rawData, "latest.yml", new URL("https://example.com/feed/latest.yml?token=secret#fragment"))
  } catch (e: unknown) {
    error = e
  }
  expect(error).toMatchObject({ code: "ERR_UPDATER_INVALID_UPDATE_INFO", message: expect.stringContaining("(https://example.com/feed/latest.yml)") })
  expect(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)).not.toContain("secret")
})

test("parseUpdateInfo - the budget error names the limit, the replacement and the migration guide", ({ expect }) => {
  let error: unknown
  try {
    parseUpdateInfo(mockAliasChainYaml("1.0.1", 40), "latest.yml", CHANNEL_FILE_URL)
  } catch (e: unknown) {
    error = e
  }
  expect(error).toMatchObject({
    code: "ERR_UPDATER_INVALID_UPDATE_INFO",
    message:
      "Cannot parse update info from latest.yml in the latest release artifacts (https://example.com/latest.yml): the update info expands to more than 100000 values and string characters. " +
      "Such a manifest is rejected: publish it without YAML aliases (js-yaml `dump` with `noRefs: true`, as electron-builder writes it) " +
      "or with the shared values repeated inline. https://www.electron.build/docs/migration/v27-runtime-changes#update-manifest-yaml-aliases-are-limited",
  })
})

test("parseUpdateInfo - accepts aliases as serializeToYaml writes them up to the budget", ({ expect }) => {
  // each reference to the notes is charged about 43000 keys, values and string characters, and the file stays under 100000 characters
  const notes = Array.from({ length: 200 }, (_, i) => ({ version: `0.${i}.0`, note: "n".repeat(200) }))
  const info = { version: "1.0.1", files: [{ url: "TestApp-Setup-1.0.1.exe", sha512: "sha512abc", size: 1024 }], path: "TestApp-Setup-1.0.1.exe", sha512: "sha512abc" }

  const twice = serializeToYaml({ ...info, releaseNotes: notes, previousReleaseNotes: notes })
  expect(twice).toContain("*ref_0")
  expect(parseUpdateInfo(twice, "latest.yml", CHANNEL_FILE_URL)).toEqual({ ...info, releaseNotes: notes, previousReleaseNotes: notes })

  const threeTimes = serializeToYaml({ ...info, releaseNotes: notes, previousReleaseNotes: notes, olderReleaseNotes: notes })
  expect(() => parseUpdateInfo(threeTimes, "latest.yml", CHANNEL_FILE_URL)).toThrow(expect.objectContaining({ code: "ERR_UPDATER_INVALID_UPDATE_INFO" }))
})

test("parseUpdateInfo - accepts large alias-free channel files and a benign alias", ({ expect }) => {
  const channelFile = [
    "version: 1.0.1",
    "files:",
    "  - url: TestApp-Setup-1.0.1.exe",
    "    sha512: sha512abc",
    "    size: 1024",
    "    blockMapSize: 128",
    "path: TestApp-Setup-1.0.1.exe",
    "sha512: sha512abc",
    "releaseDate: '2026-01-01T00:00:00.000Z'",
    "releaseNotes:",
    "  - version: 1.0.1",
    "    note: fixes",
    "  - version: 1.0.0",
    "    note: null",
    "",
  ].join("\n")
  expect(parseUpdateInfo(channelFile, "latest.yml", CHANNEL_FILE_URL).releaseNotes).toHaveLength(2)

  // about 1 MB of release notes
  const notes = Array.from({ length: 5000 }, (_, i) => `  - version: 0.${i}.0\n    note: "${"n".repeat(200)}"\n`).join("")
  expect(parseUpdateInfo(`${mockYaml("1.0.1")}releaseNotes:\n${notes}`, "latest.yml", CHANNEL_FILE_URL).releaseNotes).toHaveLength(5000)

  // more than 100000 values without aliases: the budget grows with the size of the file
  const many = Array(150_000).fill("x").join(",")
  expect(parseUpdateInfo(`${mockYaml("1.0.1")}releaseNotes: [${many}]\n`, "latest.yml", CHANNEL_FILE_URL).releaseNotes).toHaveLength(150_000)

  // a string longer than 100000 characters without aliases: it is never longer than the text it was parsed from
  const note = "z".repeat(300_000)
  expect(parseUpdateInfo(`${mockYaml("1.0.1")}releaseNotes: ${note}\n`, "latest.yml", CHANNEL_FILE_URL).releaseNotes).toBe(note)
  const block = `${mockYaml("1.0.1")}releaseNotes: |\n${"  line of the release notes\n".repeat(20_000)}`
  expect(parseUpdateInfo(block, "latest.yml", CHANNEL_FILE_URL).releaseNotes).toBe("line of the release notes\n".repeat(20_000))

  const withAlias = parseUpdateInfo(`${mockYaml("1.0.1")}other: &f [a, b]\nreleaseNotes: *f\n`, "latest.yml", CHANNEL_FILE_URL) as any
  expect(withAlias.releaseNotes).toEqual(["a", "b"])
})

// js-yaml converts a complex mapping key to a string inside load, so its aliases must be charged before load returns:
// without that, these fail as a duplicated mapping key, or a key longer than a string can be, after the keys are built
test.for([
  ["two explicit sequence keys", mockComplexKeyYaml("1.0.1")],
  ["two implicit flow sequence keys", `${mockYaml("1.0.1")}s: &s ${"A".repeat(10_000)}\n${`[${Array(200).fill("*s").join(", ")}]: 0\n`.repeat(2)}`],
  [
    "two sequence keys in a flow mapping",
    `${mockYaml("1.0.1")}s: &s ${"A".repeat(10_000)}\nm: { [${Array(200).fill("*s").join(", ")}]: 0, [${Array(200).fill("*s").join(", ")}]: 1 }\n`,
  ],
  ["a 600M-character key", `${mockYaml("1.0.1")}s: &s ${"A".repeat(100_000)}\n? [${Array(6000).fill("*s").join(", ")}]\n: 0\n`],
])("parseUpdateInfo - rejects YAML aliases in complex mapping keys while loading: %s", ([_name, yaml], { expect }) => {
  const start = performance.now()
  // the error thrown from the listener reaches the caller as is, not wrapped with the stack and the whole rawData
  expect(() => parseUpdateInfo(yaml, "latest.yml", CHANNEL_FILE_URL)).toThrow(
    expect.objectContaining({
      code: "ERR_UPDATER_INVALID_UPDATE_INFO",
      message: expect.stringMatching(
        /^Cannot parse update info from latest\.yml in the latest release artifacts \(https:\/\/example\.com\/latest\.yml\): the update info expands to more than \d+ values and string characters\. Such a manifest is rejected: [^\n]* https:\/\/www\.electron\.build\/docs\/migration\/v27-runtime-changes#update-manifest-yaml-aliases-are-limited$/
      ),
    })
  )
  expect(performance.now() - start).toBeLessThan(1000)
})

// js-yaml's String() turns an aliased timestamp into about 60 characters of key text and a number into up to 24, so each such alias is charged that much:
// charged as one value each, these build keys of about 60 times the budget, and fail as a duplicated mapping key once they are built
test.for([
  ["timestamps", `${mockYaml("1.0.1")}d: &d 2001-12-14\n${`? [${Array(4000).fill("*d").join(", ")}]\n: 0\n`.repeat(2)}`],
  ["numbers", `${mockYaml("1.0.1")}n: &n -1.2345678901234567e+300\n${`? [${Array(8000).fill("*n").join(", ")}]\n: 0\n`.repeat(2)}`],
  ["empty mappings", `${mockYaml("1.0.1")}o: &o {}\n${`? [${Array(8000).fill("*o").join(", ")}]\n: 0\n`.repeat(2)}`],
  ["a sequence of timestamps", `${mockYaml("1.0.1")}d: &d 2001-12-14\ns: &s [${Array(1000).fill("*d").join(", ")}]\n${"? *s\n: 0\n".repeat(2)}`],
])("parseUpdateInfo - charges aliases in complex mapping keys by the text they become: %s", ([_name, yaml], { expect }) => {
  const start = performance.now()
  expect(() => parseUpdateInfo(yaml, "latest.yml", CHANNEL_FILE_URL)).toThrow(
    expect.objectContaining({
      code: "ERR_UPDATER_INVALID_UPDATE_INFO",
      message: expect.stringMatching(/^[^\n]*: the update info expands to more than 100000 values and string characters\. /),
    })
  )
  expect(performance.now() - start).toBeLessThan(1000)
})

test("parseUpdateInfo - accepts timestamps without aliases, and aliased timestamps and numbers within the budget", ({ expect }) => {
  const info = {
    version: "1.0.1",
    files: [{ url: "TestApp-Setup-1.0.1.exe", sha512: "sha512abc", size: 1024 }],
    path: "TestApp-Setup-1.0.1.exe",
    sha512: "sha512abc",
    releaseDate: "2026-01-01T00:00:00.000Z",
  }
  // serializeToYaml quotes releaseDate; a hand-written file may leave it a YAML timestamp, which js-yaml loads as a Date
  const written = serializeToYaml(info)
  expect(parseUpdateInfo(written, "latest.yml", CHANNEL_FILE_URL)).toEqual(info)
  const unquoted = written.replace("'2026-01-01T00:00:00.000Z'", "2026-01-01T00:00:00.000Z")
  expect(unquoted).not.toBe(written)
  expect(parseUpdateInfo(unquoted, "latest.yml", CHANNEL_FILE_URL).releaseDate).toEqual(new Date("2026-01-01T00:00:00.000Z"))

  // the whole document is still charged one per timestamp: 300000 characters of timestamps without aliases are not rejected
  const dates = Array(25_000).fill("2001-12-14").join(", ")
  expect(parseUpdateInfo(`${mockYaml("1.0.1")}releaseNotes: [${dates}]\n`, "latest.yml", CHANNEL_FILE_URL).releaseNotes).toHaveLength(25_000)

  const withKeys = parseUpdateInfo(`${mockYaml("1.0.1")}d: &d 2001-12-14\nn: &n 42\n? [*d, *d, *n, *n]\n: 0\n`, "latest.yml", CHANNEL_FILE_URL) as any
  const date = String(new Date("2001-12-14T00:00:00.000Z"))
  expect(withKeys[`${date},${date},42,42`]).toBe(0)
})

// js-yaml loads some content without aliases into more than its text: a plain timestamp key becomes the String() of a Date (about 60 characters),
// and a !!binary value a Uint8Array whose bytes are walked as entries. Such a file is rejected with the same error.
test.for([
  ["4000 timestamp keys", `${mockYaml("1.0.1")}m:\n${Array.from({ length: 4000 }, (_, i) => `  ${new Date(Date.UTC(2000, 0, 1 + i)).toISOString().slice(0, 10)}: 1\n`).join("")}`],
  ["a 40000-byte !!binary value", `${mockYaml("1.0.1")}b: !!binary ${Buffer.alloc(40_000, 7).toString("base64")}\n`],
])("parseUpdateInfo - rejects a channel file without aliases whose update info expands past the budget: %s", ([_name, yaml], { expect }) => {
  expect(() => parseUpdateInfo(yaml, "latest.yml", CHANNEL_FILE_URL)).toThrow(
    expect.objectContaining({
      code: "ERR_UPDATER_INVALID_UPDATE_INFO",
      message: expect.stringMatching(/^[^\n]*: the update info expands to more than 100000 values and string characters\. Such a manifest is rejected: /),
    })
  )
})

test("parseUpdateInfo - accepts a channel file as electron-builder writes it, and aliases in a key within the budget", ({ expect }) => {
  const info = {
    version: "1.0.1",
    files: [
      { url: "TestApp-Setup-1.0.1.exe", sha512: "sha512abc", size: 1024 },
      { url: "TestApp-1.0.1-arm64.exe", sha512: "sha512def", size: 2048 },
    ],
    path: "TestApp-Setup-1.0.1.exe",
    sha512: "sha512abc",
    releaseDate: "2026-01-01T00:00:00.000Z",
    releaseNotes: "Fixes and improvements",
  }
  expect(parseUpdateInfo(serializeToYaml(info), "latest.yml", CHANNEL_FILE_URL)).toEqual(info)

  const withKey = parseUpdateInfo(`${mockYaml("1.0.1")}n: &n note\n? [*n, *n]\n: 0\n`, "latest.yml", CHANNEL_FILE_URL) as any
  expect(withKey["note,note"]).toBe(0)
})

// js-yaml before 4.3.2 spends seconds of CPU on a few hundred KB of YAML merge keys, and the channel file is parsed before its signature is checked
test("electron-updater requires a js-yaml that bounds YAML merge keys", ({ expect }) => {
  const { dependencies } = JSON.parse(readFileSync(path.join(import.meta.dirname, "../../../packages/electron-updater/package.json"), "utf8"))
  expect(dependencies["js-yaml"]).toSatisfy((range: string) => semver.subset(range, ">=4.3.2"))
})

test.for([
  ["20000 empty merge sources", `${mockYaml("1.0.1")}arr: &arr [${Array(20_000).fill("{}").join(", ")}]\ntargets:\n${"  - <<: *arr\n".repeat(20_000)}`],
  [
    "a chain of 8000 merge keys",
    `${mockYaml("1.0.1")}a0: &a0 { k0: 0 }\n${Array.from({ length: 7999 }, (_, i) => `a${i + 1}: &a${i + 1} { <<: *a${i}, k${i + 1}: 0 }\n`).join("")}`,
  ],
])("parseUpdateInfo - rejects YAML merge keys that would take seconds to parse: %s", ([_name, yaml], { expect }) => {
  const start = performance.now()
  // the message embeds the whole channel file, so only the code is checked
  expect(() => parseUpdateInfo(yaml, "latest.yml", CHANNEL_FILE_URL)).toThrow(expect.objectContaining({ code: "ERR_UPDATER_INVALID_UPDATE_INFO" }))
  expect(performance.now() - start).toBeLessThan(1000)
})

// findFile also reads each file's own name (its url in the channel file), which is parsed without a schema: a file whose url is missing,
// or not a string (YAML reads `url: 1.1` as a number), is told by the path of its resolved URL alone, so the installer after it is still found
test.for([
  ["missing", "  - sha512: abc\n"],
  ["a number", "  - url: 1.1\n    sha512: abc\n"],
])("findFile - skips a file whose url in the channel file is %s", ([_name, entry], { expect }) => {
  const yaml = `version: 1.1.0\nfiles:\n${entry}  - url: TestApp Setup 1.1.0.exe\n    sha512: abc\npath: TestApp Setup 1.1.0.exe\nsha512: abc\nreleaseDate: '2024-01-01T00:00:00.000Z'\n`
  const files = resolveFiles(parseUpdateInfo(yaml, "latest.yml", CHANNEL_FILE_URL), new URL("https://example.com/"))
  expect(findFile(files, "exe")?.info.url).toBe("TestApp Setup 1.1.0.exe")
})

// An updater takes only a file of its own type: an update whose files all have another extension, or none, has no file for it
test.for([
  { extension: "AppImage", names: ["TestApp Setup 1.1.0.exe", "TestApp-1.1.0-mac.zip", "TestApp-1.1.0.deb", "TestApp-1.1.0"] },
  { extension: "deb", names: ["TestApp-1.1.0.AppImage", "TestApp Setup 1.1.0.exe", "TestApp-1.1.0.snap"] },
  { extension: "exe", names: ["TestApp-1.1.0.msi", "TestApp-1.1.0.AppImage", "TestApp-1.1.0-win.zip"] },
  { extension: "zip", names: ["TestApp-1.1.0.dmg", "TestApp-1.1.0.pkg", "TestApp-1.1.0-mac.tar.gz"] },
])("findFile - finds no .$extension file among files of other types", ({ extension, names }, { expect }) => {
  const updateInfo = { version: "1.1.0", files: names.map(url => ({ url, sha512: "abc" })), path: names[0], sha512: "abc", releaseDate: "2024-01-01T00:00:00.000Z" }
  expect(findFile(resolveFiles(updateInfo, new URL("https://example.com/")), extension)).toBeUndefined()
})

function withProcessArch<T>(arch: string, run: () => T): T {
  const realArch = Object.getOwnPropertyDescriptor(process, "arch")
  Object.defineProperty(process, "arch", { ...realArch, value: arch })
  try {
    return run()
  } finally {
    if (realArch != null) {
      Object.defineProperty(process, "arch", realArch)
    }
  }
}

// A file's arch is told by its name, not by a directory that every file's URL has: a feed whose base path is named for an arch (as a private GitHub
// repository can be, see privateGithubProviderTest) would otherwise name every file of the feed, and the first one listed would be picked
test.for([
  { arch: "x64", names: ["TestApp Setup 1.1.0-arm64.exe", "TestApp Setup 1.1.0.exe"], expected: "TestApp Setup 1.1.0.exe" },
  { arch: "arm64", names: ["TestApp Setup 1.1.0.exe", "TestApp Setup 1.1.0-arm64.exe"], expected: "TestApp Setup 1.1.0-arm64.exe" },
])("findFile - an $arch app gets its installer from a feed whose base path names x64 and arm64", ({ arch, names, expected }, { expect }) => {
  const updateInfo = { version: "1.1.0", files: names.map(url => ({ url, sha512: "abc" })), path: names[0], sha512: "abc", releaseDate: "2024-01-01T00:00:00.000Z" }
  const files = resolveFiles(updateInfo, new URL("https://cdn.example.com/x64-and-arm64/"))
  expect(withProcessArch(arch, () => findFile(files, "exe"))?.info.url).toBe(expected)
})

// A custom provider may resolve its files without a url in their update info, or with one that is not a string: findFile, and namesArchOf, which
// MacUpdater.filterFilesForArch shares with it, tell such a file by its URL alone, instead of failing with a TypeError
test.for([
  { name: "without a url", info: {} },
  { name: "with a url that is not a string", info: { url: 1.1 } },
])("findFile - tells a file of a custom provider $name in its update info by its URL", ({ info }, { expect }) => {
  const files: Array<ResolvedUpdateFileInfo> = ["TestApp Setup 1.1.0.exe", `TestApp Setup 1.1.0-${process.arch}.exe`].map(name => ({
    url: new URL(name, "https://cdn.example.com/"),
    info: { ...info, sha512: "abc" } as any,
  }))
  expect(findFile(files, "exe")).toBe(files[1])
})

// A directory that differs between files names their arch: a custom provider may resolve the files of one name in its update info to per-arch directories
test.for([
  { arch: "x64", directories: ["arm64", "x64"] },
  { arch: "arm64", directories: ["x64", "arm64"] },
])("findFile - an $arch app gets its installer from the per-arch directories of a custom provider", ({ arch, directories }, { expect }) => {
  const files: Array<ResolvedUpdateFileInfo> = directories.map(directory => ({
    url: new URL(`https://cdn.example.com/releases/${directory}/TestApp Setup 1.1.0.exe`),
    info: { url: "TestApp Setup 1.1.0.exe", sha512: "abc" },
  }))
  expect(withProcessArch(arch, () => findFile(files, "exe"))?.url.pathname).toBe(`/releases/${arch}/TestApp%20Setup%201.1.0.exe`)
})

// A channel file may list absolute URLs: a directory that all of them have, here one named for arm64, names the arch of none of the files
test.for([
  { arch: "x64", names: ["TestApp Setup 1.1.0-arm64.exe", "TestApp Setup 1.1.0.exe"], expected: "TestApp Setup 1.1.0.exe" },
  { arch: "arm64", names: ["TestApp Setup 1.1.0.exe", "TestApp Setup 1.1.0-arm64.exe"], expected: "TestApp Setup 1.1.0-arm64.exe" },
])("findFile - an $arch app gets its installer from absolute URLs in a directory named for arm64", ({ arch, names, expected }, { expect }) => {
  const urls = names.map(name => `https://cdn.example.com/acme-arm64/${name}`)
  const updateInfo = { version: "1.1.0", files: urls.map(url => ({ url, sha512: "abc" })), path: urls[0], sha512: "abc", releaseDate: "2024-01-01T00:00:00.000Z" }
  const files = resolveFiles(updateInfo, new URL("https://updates.example.com/"))
  expect(withProcessArch(arch, () => findFile(files, "exe"))?.info.url).toBe(`https://cdn.example.com/acme-arm64/${expected}`)
})
