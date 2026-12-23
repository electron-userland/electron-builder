import { CancellationToken, DownloadOptions, GenericServerOptions, GithubOptions, PublishConfiguration, UpdateInfo } from "builder-util-runtime"
import { serializeToYaml } from "builder-util"
import { AppImageUpdater, AppUpdater } from "electron-updater"
import type { DownloadUpdateOptions } from "electron-updater/src/AppUpdater"
import { DownloadedUpdateHelper } from "electron-updater/src/DownloadedUpdateHelper"
import { FileWithEmbeddedBlockMapDifferentialDownloader } from "electron-updater/src/differentialDownloader/FileWithEmbeddedBlockMapDifferentialDownloader"
import { GenericDifferentialDownloader } from "electron-updater/src/differentialDownloader/GenericDifferentialDownloader"
import { createClient } from "electron-updater/src/providerFactory"
import { Provider } from "electron-updater/src/providers/Provider"
import { NsisUpdater } from "electron-updater/src/NsisUpdater"
import { createHash } from "crypto"
import { EventEmitter } from "events"
import fsExtra from "fs-extra"
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, RequestOptions, Server } from "http"
import Module from "node:module"
import * as path from "path"
import type { TmpDir } from "temp-file"
import { afterEach, describe, test, vi } from "vitest"
import { gzipSync } from "zlib"
import { createLocalServer } from "../helpers/launchAppCrossPlatform.js"
import {
  createNsisUpdater,
  createTestAppAdapter,
  FakeElectronHttpExecutor,
  trackEvents,
  tuneTestUpdater,
  windowsExecutable,
  writeUpdateConfig,
} from "../helpers/updaterTestUtil.js"

// The app's request headers (requestHeaders / addAuthHeader) other than the ones its crossOriginHeaders keeps, and the feed URL's query, are
// only sent to download URLs on the feed's origin. The test updaters set crossOriginHeaders to () => [] (see tuneTestUpdater).

const sha512 = (data: Buffer) => createHash("sha512").update(data).digest("base64")

describe("download URLs chosen by the update manifest", () => {
  const INSTALLER_NAME = "TestApp-Setup-1.1.0.exe"
  // the installer of the update version: its signature is checked (stubbed), so is its ProductVersion
  const INSTALLER = windowsExecutable(["1.1.0"])
  const PACKAGE_NAME = "TestApp-1.1.0.nsis.7z"
  const PACKAGE = Buffer.from("manifest download origin test web package — not a real 7z archive")

  const servers: Array<Server> = []
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.close()
    }
  })

  // a local static server that records every request; two servers on different ports are different origins
  async function serve(tmpDir: TmpDir) {
    const root = await tmpDir.getTempDir({ prefix: "manifest-origin-server" })
    const { server, port } = await createLocalServer(root)
    servers.push(server)
    const requests: Array<{ pathname: string; search: string; headers: IncomingHttpHeaders }> = []
    server.on("request", (request: IncomingMessage) => {
      const url = new URL(request.url!, "http://localhost")
      requests.push({ pathname: url.pathname, search: url.search, headers: request.headers })
    })
    return { url: `http://127.0.0.1:${port}`, requests, write: (name: string, content: string | Buffer) => fsExtra.outputFile(path.join(root, name), content) }
  }

  function channelYml(installerUrl: string, packages?: object) {
    return serializeToYaml({
      version: "1.1.0",
      files: [{ url: installerUrl, sha512: sha512(INSTALLER), size: INSTALLER.length }],
      releaseDate: "2024-01-01T00:00:00.000Z",
      ...(packages == null ? {} : { packages }),
    })
  }

  async function createUpdater(feedUrl: string) {
    const updater = await createNsisUpdater("1.0.0")
    // a publisherName, so the (stubbed) Authenticode check runs
    updater.updateConfigPath = await writeUpdateConfig({ provider: "generic", url: `${feedUrl}/?token=feed-secret`, publisherName: ["CN=Test"] })
    updater.verifyUpdateFileAuthenticodeSignature = () => Promise.resolve({ response: "success" })
    updater.requestHeaders = { "X-Tenant": "acme" }
    updater.addAuthHeader("Bearer feed-secret")
    return updater
  }

  test("a download on another origin gets no credential headers or feed query", async ({ tmpDir, expect }) => {
    const feed = await serve(tmpDir)
    const foreign = await serve(tmpDir)
    await feed.write("latest.yml", channelYml(`${foreign.url}/${INSTALLER_NAME}`))
    await foreign.write(INSTALLER_NAME, INSTALLER)
    const updater = await createUpdater(feed.url)
    const events = trackEvents(updater)

    const { updateFile } = (await (await updater.checkForUpdates())!.downloadPromise)!
    expect(await fsExtra.readFile(updateFile)).toEqual(INSTALLER)
    expect(events).not.toContain("error")

    // positive control: the feed request carries the configured credentials
    expect(feed.requests).toHaveLength(1)
    expect(feed.requests[0]).toMatchObject({ pathname: "/latest.yml", search: "?token=feed-secret" })
    expect(feed.requests[0].headers).toMatchObject({ authorization: "Bearer feed-secret", "x-tenant": "acme" })

    expect(foreign.requests).toHaveLength(1)
    expect(foreign.requests[0]).toMatchObject({ pathname: `/${INSTALLER_NAME}`, search: "" })
    expect(foreign.requests[0].headers.authorization).toBeUndefined()
    expect(foreign.requests[0].headers).toMatchObject({ accept: "*/*", "user-agent": "electron-builder" })
  })

  test("a download and a channel file on another origin get the headers crossOriginHeaders keeps", async ({ tmpDir, expect }) => {
    const feed = await serve(tmpDir)
    const foreign = await serve(tmpDir)
    await foreign.write("x.yml", channelYml(`${foreign.url}/${INSTALLER_NAME}`))
    await foreign.write(INSTALLER_NAME, INSTALLER)
    const updater = await createUpdater(feed.url)
    updater.channel = `${foreign.url}/x`

    updater.crossOriginHeaders = headerNames => headerNames.filter(it => it === "x-tenant")
    await (await updater.checkForUpdates())!.downloadPromise
    expect(foreign.requests.map(it => it.pathname)).toEqual(["/x.yml", `/${INSTALLER_NAME}`])
    for (const { headers } of foreign.requests) {
      expect(headers).toMatchObject({ "x-tenant": "acme" })
      expect(headers.authorization).toBeUndefined()
    }

    // the update is downloaded already: the channel file shows the headers
    updater.autoDownload = false
    updater.crossOriginHeaders = headerNames => headerNames
    await updater.checkForUpdates()
    expect(foreign.requests).toHaveLength(3)
    expect(foreign.requests[2].headers).toMatchObject({ "x-tenant": "acme", authorization: "Bearer feed-secret" })
  })

  test("the web package on another origin gets no credentials; the same-origin installer keeps them", async ({ tmpDir, expect }) => {
    const feed = await serve(tmpDir)
    const foreign = await serve(tmpDir)
    await feed.write("latest.yml", channelYml(INSTALLER_NAME, { [process.arch]: { path: `${foreign.url}/${PACKAGE_NAME}`, sha512: sha512(PACKAGE), size: PACKAGE.length } }))
    await feed.write(INSTALLER_NAME, INSTALLER)
    await foreign.write(PACKAGE_NAME, PACKAGE)
    const updater = await createUpdater(feed.url)
    updater.disableWebInstaller = false
    const events = trackEvents(updater)

    const { packageFile } = (await (await updater.checkForUpdates())!.downloadPromise)!
    expect(await fsExtra.readFile(packageFile!)).toEqual(PACKAGE)
    expect(events).not.toContain("error")

    const installerRequests = feed.requests.filter(it => it.pathname === `/${INSTALLER_NAME}`)
    expect(installerRequests).toHaveLength(1)
    expect(installerRequests[0].search).toBe("?token=feed-secret")
    expect(installerRequests[0].headers).toMatchObject({ authorization: "Bearer feed-secret" })

    expect(foreign.requests).toHaveLength(1)
    expect(foreign.requests[0]).toMatchObject({ pathname: `/${PACKAGE_NAME}`, search: "" })
    expect(foreign.requests[0].headers.authorization).toBeUndefined()
    expect(foreign.requests[0].headers).toMatchObject({ accept: "*/*", "user-agent": "electron-builder" })
  })

  test("a channel file on another origin gets none of the app's headers by default and no feed query; a channel on the feed keeps them", async ({ tmpDir, expect }) => {
    const feed = await serve(tmpDir)
    const foreign = await serve(tmpDir)
    await feed.write("beta.yml", channelYml(INSTALLER_NAME))
    await foreign.write("x.yml", channelYml(INSTALLER_NAME))
    const updater = await createUpdater(feed.url)
    updater.autoDownload = false
    updater.requestHeaders = { ...updater.requestHeaders, "Accept-Language": "de" }

    updater.channel = "beta"
    expect((await updater.checkForUpdates())!.isUpdateAvailable).toBe(true)
    expect(feed.requests).toHaveLength(1)
    expect(feed.requests[0]).toMatchObject({ pathname: "/beta.yml", search: "?token=feed-secret" })
    expect(feed.requests[0].headers).toMatchObject({ authorization: "Bearer feed-secret", "x-tenant": "acme" })

    // a channel name that is a URL resolves against the feed URL to another origin
    updater.channel = `${foreign.url}/x`
    expect((await updater.checkForUpdates())!.isUpdateAvailable).toBe(true)
    expect(feed.requests).toHaveLength(1)
    expect(foreign.requests).toHaveLength(1)
    expect(foreign.requests[0]).toMatchObject({ pathname: "/x.yml", search: "" })
    // the app's crossOriginHeaders, as on a redirect or a download: a custom header such as X-Tenant stays on the feed origin too
    expect(foreign.requests[0].headers.authorization).toBeUndefined()
    expect(foreign.requests[0].headers["x-tenant"]).toBeUndefined()
    expect(foreign.requests[0].headers["accept-language"]).toBeUndefined()
    // the updater's own User-Agent is sent whatever crossOriginHeaders returns
    expect(foreign.requests[0].headers).toMatchObject({ "user-agent": "electron-builder" })
  })

  // electron-updater adds x-user-staging-id to update info requests itself: like the app's headers, it goes to another origin only when kept
  test("a channel file on another origin gets the staging id only when crossOriginHeaders keeps it", async ({ tmpDir, expect }) => {
    const feed = await serve(tmpDir)
    const foreign = await serve(tmpDir)
    await feed.write("beta.yml", channelYml(INSTALLER_NAME))
    await foreign.write("x.yml", channelYml(INSTALLER_NAME))
    const updater = await createNsisUpdater("1.0.0")
    updater.updateConfigPath = await writeUpdateConfig({ provider: "generic", url: feed.url })
    updater.autoDownload = false

    updater.channel = "beta"
    expect((await updater.checkForUpdates())!.isUpdateAvailable).toBe(true)
    expect(feed.requests[0].headers["x-user-staging-id"]).toEqual(expect.any(String))

    updater.channel = `${foreign.url}/x`
    expect((await updater.checkForUpdates())!.isUpdateAvailable).toBe(true)
    expect(foreign.requests).toHaveLength(1)
    expect(foreign.requests[0].headers["x-user-staging-id"]).toBeUndefined()

    updater.crossOriginHeaders = headerNames => headerNames.filter(it => it === "x-user-staging-id")
    expect((await updater.checkForUpdates())!.isUpdateAvailable).toBe(true)
    expect(foreign.requests).toHaveLength(2)
    expect(foreign.requests[1].headers["x-user-staging-id"]).toBe(feed.requests[0].headers["x-user-staging-id"])
  })
})

// The differential paths swallow errors (or fall back to a full download), so each test asserts that the spied request
// was made before checking its headers.
describe("differential downloads use the per-download headers", () => {
  const FEED_URL = "https://feed.example.com/updates/?token=s"

  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function setUpUpdater<T extends AppUpdater>(updater: T, tmpDir: TmpDir): Promise<T> {
    tuneTestUpdater(updater, { platform: "win32", isUseDifferentialDownload: true })
    updater.requestHeaders = { "X-Tenant": "acme" }
    updater.addAuthHeader("Bearer s")
    ;(updater as any).downloadedUpdateHelper = new DownloadedUpdateHelper(await tmpDir.getTempDir({ prefix: "manifest-origin-cache" }), updater.log)
    return updater
  }

  function createProvider(updater: AppUpdater, options: PublishConfiguration): Provider<any> {
    return createClient(options, updater, {
      isUseMultipleRangeRequest: false,
      platform: "win32",
      executor: {} as any,
      crossOriginHeaderPolicy: (updater as any).crossOriginHeaderPolicy,
    })
  }

  const ONE_BLOCK_MAP = { version: "2", files: [{ name: "file", offset: 0, checksums: ["a"], sizes: [10] }] }

  function updateInfo(fileUrl: string, extra: object = {}): UpdateInfo {
    return { version: "1.1.0", files: [{ url: fileUrl, sha512: "x", size: 10 }], releaseDate: "2024-01-01T00:00:00.000Z", ...extra }
  }

  // the headers the updater computes for a real download (accept, requestHeaders, addAuthHeader)
  function downloadUpdateOptions(updater: AppUpdater, provider: Provider<any>, info: UpdateInfo): DownloadUpdateOptions {
    return { updateInfoAndProvider: { info, provider }, requestHeaders: (updater as any).computeRequestHeaders(provider), cancellationToken: new CancellationToken() }
  }

  function captureBlockMapRequests(updater: AppUpdater) {
    const requests: Array<{ url: string; headers: OutgoingHttpHeaders }> = []
    ;(updater as any).httpExecutor = {
      downloadToBuffer: (url: URL, options: DownloadOptions) => {
        requests.push({ url: url.href, headers: options.headers! })
        // one block covering the 10-byte update of `updateInfo` (a map without blocks is rejected before planning)
        return Promise.resolve(gzipSync(JSON.stringify(ONE_BLOCK_MAP)))
      },
    }
    return requests
  }

  function captureRangeRequestHeaders(downloaderClass: typeof GenericDifferentialDownloader | typeof FileWithEmbeddedBlockMapDifferentialDownloader) {
    const captured: Array<OutgoingHttpHeaders | null> = []
    vi.spyOn(downloaderClass.prototype, "download").mockImplementation(function (this: GenericDifferentialDownloader) {
      captured.push(this.options.requestHeaders)
      return Promise.resolve()
    })
    return captured
  }

  async function differentialDownloadInstaller(updater: AppUpdater, provider: Provider<any>, info: UpdateInfo, tmpDir: TmpDir) {
    const fileInfo = provider.resolveFiles(info)[0]
    const installerPath = path.join(await tmpDir.getTempDir({ prefix: "manifest-origin-installer" }), "installer.exe")
    return (updater as any).differentialDownloadInstaller(fileInfo, downloadUpdateOptions(updater, provider, info), installerPath, provider, "installer.exe")
  }

  // another host, and the feed's host over plain http
  test.for(["https://cdn.example.net/", "http://feed.example.com/updates/"])(
    "blockmaps and range requests of a file on another origin (%s) get no credentials or feed query",
    async (base, { tmpDir, expect }) => {
      const updater = await setUpUpdater(await createNsisUpdater("1.0.0"), tmpDir)
      const provider = createProvider(updater, { provider: "generic", url: FEED_URL } as GenericServerOptions)
      const blockMapRequests = captureBlockMapRequests(updater)
      const rangeRequestHeaders = captureRangeRequestHeaders(GenericDifferentialDownloader)

      await expect(differentialDownloadInstaller(updater, provider, updateInfo(`${base}app-1.1.0.exe`), tmpDir)).resolves.toBe(false)

      expect(blockMapRequests.map(it => it.url)).toEqual([`${base}app-1.1.0.exe.blockmap`, `${base}app-1.0.0.exe.blockmap`])
      expect(rangeRequestHeaders).toHaveLength(1)
      for (const headers of [...blockMapRequests.map(it => it.headers), rangeRequestHeaders[0]]) {
        expect(headers).not.toHaveProperty("authorization")
        expect(headers).toHaveProperty("accept", "*/*")
      }
    }
  )

  test("same-origin blockmaps and range requests keep credentials and feed query", async ({ tmpDir, expect }) => {
    const updater = await setUpUpdater(await createNsisUpdater("1.0.0"), tmpDir)
    const provider = createProvider(updater, { provider: "generic", url: FEED_URL } as GenericServerOptions)
    const blockMapRequests = captureBlockMapRequests(updater)
    const rangeRequestHeaders = captureRangeRequestHeaders(GenericDifferentialDownloader)

    await expect(differentialDownloadInstaller(updater, provider, updateInfo("app-1.1.0.exe"), tmpDir)).resolves.toBe(false)

    expect(blockMapRequests.map(it => it.url)).toEqual([
      "https://feed.example.com/updates/app-1.1.0.exe.blockmap?token=s",
      "https://feed.example.com/updates/app-1.0.0.exe.blockmap?token=s",
    ])
    expect(rangeRequestHeaders).toHaveLength(1)
    for (const headers of [...blockMapRequests.map(it => it.headers), rangeRequestHeaders[0]]) {
      expect(headers).toHaveProperty("authorization", "Bearer s")
    }
  })

  // `..//host/…` yields a same-origin file URL whose pathname starts with `//`; the blockmap URL derived from it is on `host`
  test.for([
    { name: "generic", options: { provider: "generic", url: FEED_URL } as GenericServerOptions, fileUrl: "..//cdn.example.net/app-1.1.0.exe", extra: {}, override: null },
    {
      name: "github",
      options: { provider: "github", owner: "owner", repo: "repo" } as GithubOptions,
      fileUrl: "../../../../..//cdn.example.net/app-1.1.0.exe",
      extra: { tag: "v1.1.0" },
      override: null,
    },
    // the old blockmap URL resolves against the override, and to another host the same way
    {
      name: "generic with previousBlockmapBaseUrlOverride",
      options: { provider: "generic", url: FEED_URL } as GenericServerOptions,
      fileUrl: "..//cdn.example.net/app-1.1.0.exe",
      extra: {},
      override: "https://blockmaps.example.org/old/",
    },
  ])("$name: blockmaps derived from a same-origin file URL that resolve to another host get no credentials", async ({ options, fileUrl, extra, override }, { tmpDir, expect }) => {
    const updater = await setUpUpdater(await createNsisUpdater("1.0.0"), tmpDir)
    updater.previousBlockmapBaseUrlOverride = override
    const provider = createProvider(updater, options)
    const info = updateInfo(fileUrl, extra)
    expect(provider.resolveFiles(info)[0].url.origin).toBe(provider.feedBaseUrl.origin)
    const blockMapRequests = captureBlockMapRequests(updater)
    const rangeRequestHeaders = captureRangeRequestHeaders(GenericDifferentialDownloader)

    await expect(differentialDownloadInstaller(updater, provider, info, tmpDir)).resolves.toBe(false)

    expect(blockMapRequests.map(it => it.url)).toEqual(["https://cdn.example.net/app-1.1.0.exe.blockmap", "https://cdn.example.net/app-1.0.0.exe.blockmap"])
    for (const { headers } of blockMapRequests) {
      expect(headers).not.toHaveProperty("authorization")
      expect(headers).toHaveProperty("accept", "*/*")
    }
    // the range requests go to the file URL itself, which is on the feed origin
    expect(rangeRequestHeaders).toHaveLength(1)
    expect(rangeRequestHeaders[0]).toHaveProperty("authorization", "Bearer s")
  })

  test("the old blockmap from an app-set previousBlockmapBaseUrlOverride keeps credentials", async ({ tmpDir, expect }) => {
    const updater = await setUpUpdater(await createNsisUpdater("1.0.0"), tmpDir)
    updater.previousBlockmapBaseUrlOverride = "https://blockmaps.example.org/old/"
    const provider = createProvider(updater, { provider: "generic", url: FEED_URL } as GenericServerOptions)
    const blockMapRequests = captureBlockMapRequests(updater)
    captureRangeRequestHeaders(GenericDifferentialDownloader)

    await expect(differentialDownloadInstaller(updater, provider, updateInfo("app-1.1.0.exe"), tmpDir)).resolves.toBe(false)

    // the new blockmap is still compared against the feed
    expect(blockMapRequests.map(it => it.url)).toEqual([
      "https://feed.example.com/updates/app-1.1.0.exe.blockmap?token=s",
      "https://blockmaps.example.org/updates/app-1.0.0.exe.blockmap",
    ])
    for (const { headers } of blockMapRequests) {
      expect(headers).toHaveProperty("authorization", "Bearer s")
    }
  })

  test("the NSIS web-package differential download strips credentials for another origin", async ({ tmpDir, expect }) => {
    const updater = await setUpUpdater(await createNsisUpdater("1.0.0"), tmpDir)
    const provider = createProvider(updater, { provider: "generic", url: FEED_URL } as GenericServerOptions)
    const rangeRequestHeaders = captureRangeRequestHeaders(FileWithEmbeddedBlockMapDifferentialDownloader)
    const options = downloadUpdateOptions(updater, provider, updateInfo("app-1.1.0.exe"))
    const packagePath = path.join(await tmpDir.getTempDir({ prefix: "manifest-origin-package" }), "package.7z")
    const differentialDownloadWebPackage = (packageUrl: string): Promise<boolean> =>
      (updater as any).differentialDownloadWebPackage(options, { path: packageUrl, sha512: "x", size: 10, blockMapSize: 4 }, packagePath, provider)

    await expect(differentialDownloadWebPackage("https://cdn.example.net/app-1.1.0.nsis.7z")).resolves.toBe(false)
    await expect(differentialDownloadWebPackage("https://feed.example.com/updates/app-1.1.0.nsis.7z")).resolves.toBe(false)

    expect(rangeRequestHeaders).toHaveLength(2)
    expect(rangeRequestHeaders[0]).not.toHaveProperty("authorization")
    // `accept` is only in the per-download headers, not in the raw app request headers
    expect(rangeRequestHeaders[0]).toHaveProperty("accept", "*/*")
    expect(rangeRequestHeaders[1]).toHaveProperty("authorization", "Bearer s")
  })

  test("the AppImage differential download strips credentials for another origin", async ({ tmpDir, expect }) => {
    const updater = await setUpUpdater(new AppImageUpdater(null, await createTestAppAdapter("1.0.0")), tmpDir)
    const provider = createProvider(updater, { provider: "generic", url: FEED_URL } as GenericServerOptions)
    const rangeRequestHeaders = captureRangeRequestHeaders(FileWithEmbeddedBlockMapDifferentialDownloader)
    const info = updateInfo("https://cdn.example.net/app-1.1.0.AppImage")
    const updateFile = path.join(await tmpDir.getTempDir({ prefix: "manifest-origin-appimage" }), "app.AppImage")

    await expect(
      (updater as any).downloadDifferential(provider.resolveFiles(info)[0], "/old/app.AppImage", updateFile, provider, downloadUpdateOptions(updater, provider, info))
    ).resolves.toBe(false)

    expect(rangeRequestHeaders).toHaveLength(1)
    expect(rangeRequestHeaders[0]).not.toHaveProperty("authorization")
    expect(rangeRequestHeaders[0]).toHaveProperty("accept", "*/*")
  })

  test("a download snapshot omits every spelling of a removed header and copies the remaining values", async ({ expect }) => {
    const updater = await createNsisUpdater("1.0.0")
    const provider = createProvider(updater, { provider: "generic", url: FEED_URL } as GenericServerOptions)
    Object.defineProperty(provider, "fileExtraDownloadHeaders", { value: Object.freeze({ "x-tenant": undefined }) })
    const values = ["a", "b"]
    const headers = Object.freeze({ Foo: "v", foo: null, bar: null, Bar: "v", "X-Tenant": "acme", Empty: "", Zero: 0, List: values })
    updater.requestHeaders = headers
    const options = downloadUpdateOptions(updater, provider, updateInfo("app-1.1.0.exe"))
    values.push("c")

    expect(updater.requestHeaders).toBe(headers)
    expect(options.requestHeaders).toStrictEqual({ "X-Tenant": "acme", Empty: "", Zero: 0, List: ["a", "b"] })
  })

  test("filters reserved header names without changing the result prototype", async ({ expect }) => {
    const updater = await createNsisUpdater("1.0.0")
    const provider = createProvider(updater, { provider: "generic", url: FEED_URL } as GenericServerOptions)
    const reservedValues = [{ polluted: true }, ["proto"], null]

    for (const reservedValue of reservedValues) {
      updater.requestHeaders = Object.fromEntries([
        ["__proto__", reservedValue],
        ["constructor", ["c"]],
        ["prototype", ["p"]],
        ["toString", "string"],
        ["hasOwnProperty", "method"],
        ["X-Tenant", "acme"],
      ]) as AppUpdater["requestHeaders"]
      const headers = downloadUpdateOptions(updater, provider, updateInfo("app-1.1.0.exe")).requestHeaders

      expect(Object.hasOwn(headers, "__proto__")).toBe(false)
      expect(Object.hasOwn(headers, "constructor")).toBe(false)
      expect(Object.hasOwn(headers, "prototype")).toBe(false)
      expect(Object.getPrototypeOf(headers)).toBe(Object.prototype)
      expect("polluted" in {}).toBe(false)
      expect(headers["X-Tenant"]).toBe("acme")
      expect((headers as Record<string, unknown>).toString).toBe("string")
      expect((headers as Record<string, unknown>).hasOwnProperty).toBe("method")
    }
  })

  test("replaces same-name arrays and omits an undefined application override", async ({ expect }) => {
    const updater = await createNsisUpdater("1.0.0")
    const provider = createProvider(updater, { provider: "generic", url: FEED_URL } as GenericServerOptions)
    const providerValues = ["old"]
    Object.defineProperty(provider, "fileExtraDownloadHeaders", { value: { "x-list": providerValues, "x-remove": "provider" } })
    const applicationValues = ["a", "a"]
    updater.requestHeaders = { "x-list": applicationValues, "x-remove": undefined }

    const options = downloadUpdateOptions(updater, provider, updateInfo("app-1.1.0.exe"))
    applicationValues.push("later")
    providerValues.push("provider-later")

    expect(options.requestHeaders["x-list"]).toEqual(["a", "a"])
    expect(options.requestHeaders["x-list"]).not.toBe(applicationValues)
    expect(options.requestHeaders).not.toHaveProperty("x-remove")
  })

  test("private GitHub: omitted download headers stay omitted on another origin even after requestHeaders changes", async ({ expect }) => {
    const updater = await createNsisUpdater("1.0.0")
    const provider = createProvider(updater, { provider: "github", owner: "owner", repo: "repo", token: "t" } as GithubOptions)
    updater.requestHeaders = { Accept: null, Authorization: undefined }
    const options = downloadUpdateOptions(updater, provider, updateInfo("app-1.1.0.exe"))
    updater.requestHeaders = null

    expect(options.requestHeaders).toStrictEqual({})
    expect((updater as any).downloadRequestHeaders(new URL("https://objects.example.net/app.exe"), options)).toStrictEqual({})
  })

  // its feed is the GitHub API, whose asset URLs need the token
  test("private GitHub: the request headers go to the API's asset URLs, only the download's own Accept elsewhere", async ({ tmpDir, expect }) => {
    const updater = await setUpUpdater(await createNsisUpdater("1.0.0"), tmpDir)
    const provider = createProvider(updater, { provider: "github", owner: "owner", repo: "repo", token: "t" } as GithubOptions)
    const options = downloadUpdateOptions(updater, provider, updateInfo("app-1.1.0.exe"))
    const headersFor = (url: string): OutgoingHttpHeaders => (updater as any).downloadRequestHeaders(new URL(url), options)

    expect(provider.feedBaseUrl.href).toBe("https://api.github.com/")
    expect(headersFor("https://api.github.com/repos/owner/repo/releases/assets/1")).toEqual(options.requestHeaders)
    expect(options.requestHeaders).toMatchObject({ authorization: "Bearer s", "X-Tenant": "acme" })
    expect(headersFor("https://objects.example.net/app-1.1.0.exe")).toEqual({ accept: "application/octet-stream" })
  })

  // the API redirects a download to its storage: the redirect gets what the app's crossOriginHeaders keeps, like any other origin
  test("private GitHub: the token reaches the API's asset URL, not the storage it redirects to", async ({ tmpDir, expect }) => {
    const updater = await setUpUpdater(await createNsisUpdater("1.0.0"), tmpDir)
    updater.crossOriginHeaders = headerNames => headerNames.filter(it => it === "x-tenant")
    const provider = createProvider(updater, { provider: "github", owner: "owner", repo: "repo", token: "t" } as GithubOptions)
    const options = downloadUpdateOptions(updater, provider, updateInfo("app-1.1.0.exe"))
    const assetUrl = "https://api.github.com/repos/owner/repo/releases/assets/1"
    const storageUrl = "https://objects.example.net/app-1.1.0.exe"
    // the updater's own executor has the updater's policy (see the real-constructor test below)
    const executor = new FakeElectronHttpExecutor(url => (url === assetUrl ? { location: storageUrl } : { statusCode: 200, body: Buffer.from("update") }), {
      crossOriginHeaderPolicy: (updater as any).crossOriginHeaderPolicy,
    })
    const destination = path.join(await tmpDir.createTempDir({ prefix: "manifest-origin-private-github" }), "app.exe")

    await executor.download(new URL(assetUrl), destination, {
      headers: (updater as any).downloadRequestHeaders(new URL(assetUrl), options),
      ownHeaders: (updater as any).downloadOwnHeaders(options),
      cancellationToken: new CancellationToken(),
    })

    expect(executor.sent.map(it => it.url)).toEqual([assetUrl, storageUrl])
    expect(executor.sent[0].headers).toMatchObject({ authorization: "Bearer s", "X-Tenant": "acme", accept: "application/octet-stream" })
    expect(executor.sent[1].headers).toEqual({ "X-Tenant": "acme", accept: "application/octet-stream", "User-Agent": "electron-builder", "Cache-Control": "no-cache" })
  })

  // e.g. a custom provider written in plain JavaScript: no download is sent without the feed's origin to tell another origin from
  test("a provider whose feedBaseUrl is not a URL fails each download with ERR_UPDATER_FEED_BASE_URL_NOT_DECLARED", async ({ tmpDir, expect }) => {
    const updater = await setUpUpdater(await createNsisUpdater("1.0.0"), tmpDir)
    const provider = createProvider(updater, { provider: "generic", url: FEED_URL } as GenericServerOptions)
    Object.defineProperty(provider, "feedBaseUrl", { value: null })
    const options = downloadUpdateOptions(updater, provider, updateInfo("app-1.1.0.exe"))

    expect(() => (updater as any).downloadRequestHeaders(new URL("https://feed.example.com/updates/app-1.1.0.exe"), options)).toThrow(
      expect.objectContaining({ code: "ERR_UPDATER_FEED_BASE_URL_NOT_DECLARED" })
    )
  })

  // ── blockMapUrl: the update manifest names the file's blockmap (e.g. separately pre-signed) ──

  test("resolveFiles: a relative blockMapUrl resolves against the feed (feed query), an absolute one keeps only its own query", async ({ tmpDir, expect }) => {
    const updater = await setUpUpdater(await createNsisUpdater("1.0.0"), tmpDir)
    const provider = createProvider(updater, { provider: "generic", url: FEED_URL } as GenericServerOptions)
    const resolve = (blockMapUrl: string | undefined) =>
      provider.resolveFiles({ ...updateInfo("https://cdn.example.net/app-1.1.0.exe?X-Amz-Signature=installer"), files: [{ url: "app-1.1.0.exe", sha512: "x", blockMapUrl }] })[0]

    expect(resolve("maps/app-1.1.0.exe.blockmap").blockMapUrl?.href).toBe("https://feed.example.com/updates/maps/app-1.1.0.exe.blockmap?token=s")
    expect(resolve("https://cdn.example.net/app-1.1.0.exe.blockmap?X-Amz-Signature=blockmap").blockMapUrl?.href).toBe(
      "https://cdn.example.net/app-1.1.0.exe.blockmap?X-Amz-Signature=blockmap"
    )
    expect(resolve(undefined)).not.toHaveProperty("blockMapUrl")
  })

  test("resolveFiles: GitHub resolves a relative blockMapUrl to the release download like the file url", async ({ tmpDir, expect }) => {
    const updater = await setUpUpdater(await createNsisUpdater("1.0.0"), tmpDir)
    const provider = createProvider(updater, { provider: "github", owner: "owner", repo: "repo" } as GithubOptions)
    const [resolved] = provider.resolveFiles(updateInfo("app 1.1.0.exe", { tag: "v1.1.0", files: [{ url: "app 1.1.0.exe", sha512: "x", blockMapUrl: "app 1.1.0.exe.blockmap" }] }))

    expect(resolved.url.href).toBe("https://github.com/owner/repo/releases/download/v1.1.0/app-1.1.0.exe")
    expect(resolved.blockMapUrl?.href).toBe("https://github.com/owner/repo/releases/download/v1.1.0/app-1.1.0.exe.blockmap")
  })

  test("resolveFiles: GitHub keeps an absolute blockMapUrl as-is, with its own host and query", async ({ tmpDir, expect }) => {
    const updater = await setUpUpdater(await createNsisUpdater("1.0.0"), tmpDir)
    const provider = createProvider(updater, { provider: "github", owner: "owner", repo: "repo" } as GithubOptions)
    const blockMapUrl = "https://cdn.example.net/app%201.1.0.exe.blockmap?X-Amz-Signature=blockmap&X-Amz-Expires=600"
    const [resolved] = provider.resolveFiles(updateInfo("app 1.1.0.exe", { tag: "v1.1.0", files: [{ url: "app 1.1.0.exe", sha512: "x", blockMapUrl }] }))

    expect(resolved.url.href).toBe("https://github.com/owner/repo/releases/download/v1.1.0/app-1.1.0.exe")
    expect(resolved.blockMapUrl?.href).toBe(blockMapUrl)
  })

  async function writeCachedOldBlockMap(updater: AppUpdater) {
    const cacheDir = (updater as any).downloadedUpdateHelper.cacheDir
    await fsExtra.outputFile(path.join(cacheDir, "current.blockmap"), gzipSync(JSON.stringify(ONE_BLOCK_MAP)))
  }

  const PRE_SIGNED = {
    url: "https://cdn.example.net/app-1.1.0.exe?X-Amz-Signature=installer",
    blockMapUrl: "https://cdn.example.net/app-1.1.0.exe.blockmap?X-Amz-Signature=blockmap",
  }

  test("blockMapUrl is used for the new blockmap; the old one comes from the cache", async ({ tmpDir, expect }) => {
    const updater = await setUpUpdater(await createNsisUpdater("1.0.0"), tmpDir)
    await writeCachedOldBlockMap(updater)
    const provider = createProvider(updater, { provider: "generic", url: FEED_URL } as GenericServerOptions)
    const blockMapRequests = captureBlockMapRequests(updater)
    const rangeRequestHeaders = captureRangeRequestHeaders(GenericDifferentialDownloader)
    const info = { ...updateInfo(""), files: [{ ...PRE_SIGNED, sha512: "x", size: 10 }] }

    await expect(differentialDownloadInstaller(updater, provider, info, tmpDir)).resolves.toBe(false)

    // the installer's signature is not reused on a derived blockmap URL, and the other origin gets no credentials
    expect(blockMapRequests.map(it => it.url)).toEqual([PRE_SIGNED.blockMapUrl])
    expect(blockMapRequests[0].headers).not.toHaveProperty("authorization")
    expect(rangeRequestHeaders).toHaveLength(1)
  })

  test("a same-origin blockMapUrl keeps the credentials", async ({ tmpDir, expect }) => {
    const updater = await setUpUpdater(await createNsisUpdater("1.0.0"), tmpDir)
    await writeCachedOldBlockMap(updater)
    const provider = createProvider(updater, { provider: "generic", url: FEED_URL } as GenericServerOptions)
    const blockMapRequests = captureBlockMapRequests(updater)
    captureRangeRequestHeaders(GenericDifferentialDownloader)
    const info = { ...updateInfo(""), files: [{ url: "app-1.1.0.exe", blockMapUrl: "maps/app-1.1.0.exe.blockmap", sha512: "x", size: 10 }] }

    await expect(differentialDownloadInstaller(updater, provider, info, tmpDir)).resolves.toBe(false)

    expect(blockMapRequests.map(it => it.url)).toEqual(["https://feed.example.com/updates/maps/app-1.1.0.exe.blockmap?token=s"])
    expect(blockMapRequests[0].headers).toHaveProperty("authorization", "Bearer s")
  })

  test("blockMapUrl without a cached old blockmap: no derived old URL, a full download that caches the new blockmap", async ({ tmpDir, expect }) => {
    const updater = await setUpUpdater(await createNsisUpdater("1.0.0"), tmpDir)
    const provider = createProvider(updater, { provider: "generic", url: FEED_URL } as GenericServerOptions)
    const blockMapRequests = captureBlockMapRequests(updater)
    const rangeRequestHeaders = captureRangeRequestHeaders(GenericDifferentialDownloader)
    const info = { ...updateInfo(""), files: [{ ...PRE_SIGNED, sha512: "x", size: 10 }] }

    // true: fall back to the full download
    await expect(differentialDownloadInstaller(updater, provider, info, tmpDir)).resolves.toBe(true)

    expect(blockMapRequests.map(it => it.url)).toEqual([PRE_SIGNED.blockMapUrl])
    expect(rangeRequestHeaders).toHaveLength(0)
    // promoted to the cache when the full download is done, for the next update
    const pendingDir = (updater as any).downloadedUpdateHelper.cacheDirForPendingUpdate
    expect(await fsExtra.pathExists(path.join(pendingDir, "current.blockmap"))).toBe(true)
  })

  test("blockMapUrl without a cached old blockmap: the old one comes from previousBlockmapBaseUrlOverride when set", async ({ tmpDir, expect }) => {
    const updater = await setUpUpdater(await createNsisUpdater("1.0.0"), tmpDir)
    updater.previousBlockmapBaseUrlOverride = "https://blockmaps.example.org/old/"
    const provider = createProvider(updater, { provider: "generic", url: FEED_URL } as GenericServerOptions)
    const blockMapRequests = captureBlockMapRequests(updater)
    const rangeRequestHeaders = captureRangeRequestHeaders(GenericDifferentialDownloader)
    const info = { ...updateInfo(""), files: [{ ...PRE_SIGNED, sha512: "x", size: 10 }] }

    await expect(differentialDownloadInstaller(updater, provider, info, tmpDir)).resolves.toBe(false)

    expect(blockMapRequests.map(it => it.url)).toEqual([PRE_SIGNED.blockMapUrl, "https://blockmaps.example.org/app-1.0.0.exe.blockmap"])
    // the override's origin gets the credentials, as without blockMapUrl
    expect(blockMapRequests[1].headers).toHaveProperty("authorization", "Bearer s")
    expect(rangeRequestHeaders).toHaveLength(1)
  })

  // ── v27 behaviour changes announce themselves (plain-JavaScript apps get no type error) ──

  describe("cross-origin download notices", () => {
    const SECRET_FEED_URL = "https://feed.example.com/updates/?token=feed-secret-value&tenant=tenant-secret-value"
    const DOCS = "https://www.electron.build/docs/migration/v27-runtime-changes#update-credentials-stay-on-the-feeds-origin"

    async function setUp(tmpDir: TmpDir, options: { feedUrl?: string; auth?: boolean } = {}) {
      const updater = await setUpUpdater(await createNsisUpdater("1.0.0"), tmpDir)
      if (options.auth === false) {
        updater.requestHeaders = { "Accept-Language": "en" }
      }
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
      updater.logger = logger
      const provider = createProvider(updater, { provider: "generic", url: options.feedUrl ?? SECRET_FEED_URL } as GenericServerOptions)
      const downloadOptions = downloadUpdateOptions(updater, provider, updateInfo("app-1.1.0.exe"))
      const headersFor = (url: string, originUrl?: string) =>
        (updater as any).downloadRequestHeaders(new URL(url), downloadOptions, originUrl == null ? undefined : new URL(originUrl)) as OutgoingHttpHeaders
      const warnings = () => logger.warn.mock.calls.map(it => String(it[0]))
      return { updater, headersFor, warnings }
    }

    // the feed query once per updater, and the headers crossOriginHeaders leaves out once per origin (see crossOriginHeadersTest)
    test("a cross-origin download announces the feed query once, and the headers left off once per origin, by name only", async ({ tmpDir, expect }) => {
      const { headersFor, warnings } = await setUp(tmpDir)

      expect(headersFor("https://cdn.example.net/app-1.1.0.exe")).not.toHaveProperty("authorization")
      headersFor("https://cdn.example.net/app-1.1.0.exe.blockmap")
      headersFor("https://other.example.org/app-1.0.0.exe.blockmap")

      expect(warnings()).toHaveLength(3)
      const queryNotices = warnings().filter(it => it.includes("query string"))
      expect(queryNotices).toHaveLength(1)
      const headerNotices = warnings().filter(it => it.startsWith("autoUpdater.crossOriginHeaders left out"))
      expect(headerNotices.map(it => /to (\S+), another origin/.exec(it)?.[1])).toEqual(["https://cdn.example.net", "https://other.example.org"])
      for (const notice of headerNotices) {
        for (const secret of ["Bearer s", "feed-secret-value", "tenant-secret-value", "acme"]) {
          expect(notice).not.toContain(secret)
        }
      }
      const [queryNotice] = queryNotices
      expect(queryNotice).toContain("adds the feed URL's query string (token, tenant) only to URLs on the update feed's origin (https://feed.example.com)")
      expect(queryNotice).toContain("not added to the download from https://cdn.example.net")
      expect(queryNotice).toContain(DOCS)
      for (const secret of ["Bearer s", "feed-secret-value", "tenant-secret-value", "acme"]) {
        expect(queryNotice).not.toContain(secret)
      }
    })

    test("same-origin downloads and the http → https upgrade announce nothing", async ({ tmpDir, expect }) => {
      const { headersFor, warnings } = await setUp(tmpDir, { feedUrl: "http://feed.example.com/updates/?token=t" })

      headersFor("http://feed.example.com/updates/app-1.1.0.exe")
      headersFor("https://feed.example.com/updates/app-1.1.0.exe")

      expect(warnings()).toEqual([])
    })

    test("no feed query, and every header kept: a cross-origin download announces nothing", async ({ tmpDir, expect }) => {
      const { updater, headersFor, warnings } = await setUp(tmpDir, { feedUrl: "https://feed.example.com/updates/", auth: false })
      updater.crossOriginHeaders = headerNames => headerNames

      headersFor("https://cdn.example.net/app-1.1.0.exe")

      expect(warnings()).toEqual([])
    })

    test("the old blockmap on the previousBlockmapBaseUrlOverride origin announces nothing", async ({ tmpDir, expect }) => {
      const { headersFor, warnings } = await setUp(tmpDir)

      headersFor("https://blockmaps.example.org/updates/app-1.0.0.exe.blockmap", "https://blockmaps.example.org/old/")

      expect(warnings()).toEqual([])
    })

    test("a blockmap off the override origin announces nothing: it never had the feed query", async ({ tmpDir, expect }) => {
      const { headersFor, warnings } = await setUp(tmpDir)

      expect(headersFor("https://cdn.example.net/app-1.0.0.exe.blockmap", "https://blockmaps.example.org/old/")).not.toHaveProperty("authorization")

      expect(warnings().filter(it => it.includes("query string"))).toEqual([])
    })
  })
})

// The updater's own executor (built when no app adapter is passed) follows a cross-origin redirect with the headers the app's
// crossOriginHeaders keeps, read at each hop, and its providers' requests to another origin get the same choice.
describe("the updater's own executor and providers send on what crossOriginHeaders keeps to another origin", () => {
  test("a redirect, and a channel file, on another origin through Electron's net send on the headers crossOriginHeaders keeps", async ({ expect }) => {
    const requests: Array<EventEmitter> = []
    const requestOptions: Array<RequestOptions> = []
    const electron = {
      app: Object.assign(new EventEmitter(), {
        whenReady: () => new Promise<void>(() => undefined),
        getVersion: () => "1.0.0",
        getName: () => "cross-origin-redirect-app",
        getAppPath: () => __dirname,
        getPath: () => __dirname,
        isPackaged: false,
      }),
      session: { fromPartition: () => ({}) },
      net: {
        request: (options: RequestOptions) => {
          requestOptions.push(options)
          const request: EventEmitter = Object.assign(new EventEmitter(), {
            end: () => undefined,
            abort: () => request.emit("abort"),
          })
          requests.push(request)
          return request
        },
      },
    }
    const moduleInternals = Module as unknown as { _load: (request: string, ...rest: Array<unknown>) => unknown }
    const load = moduleInternals._load
    moduleInternals._load = function (this: unknown, request: string, ...rest: Array<unknown>) {
      return request === "electron" ? electron : load.call(this, request, ...rest)
    }
    try {
      const updater = new NsisUpdater()
      updater.logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

      // a channel file on another origin than the feed, without crossOriginHeaders: not sent
      updater.setFeedURL({ provider: "generic", url: "https://feed.example.com/updates/", channel: "https://cdn.example.net/x" })
      const provider: Provider<any> = await (updater as any).clientPromise
      provider.setRequestHeaders({ "X-Tenant": "acme", Authorization: "Bearer s", accept: "*/*" })
      await expect(provider.getLatestVersion()).rejects.toMatchObject({
        code: "ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED",
        message: expect.stringMatching(/^The request to https:\/\/cdn\.example\.net, another origin than https:\/\/feed\.example\.com, requires autoUpdater\.crossOriginHeaders/),
      })
      expect(requests).toEqual([])

      updater.crossOriginHeaders = headerNames => headerNames.filter(it => it === "x-tenant" || it === "accept")
      const redirect = async (headers: OutgoingHttpHeaders) => {
        const done = updater.httpExecutor.request({ protocol: "https:", hostname: "feed.example.com", path: "/updates/latest.yml", headers }).catch((e: unknown) => e)
        requests[requests.length - 1].emit("redirect", 302, "GET", "https://cdn.example.net/latest.yml")
        requests[requests.length - 1].emit("error", new Error("end of test"))
        await done
        return requestOptions[requestOptions.length - 1]
      }

      const redirected = await redirect({ "X-Tenant": "acme", Authorization: "Bearer s", accept: "*/*" })
      expect(redirected.hostname).toBe("cdn.example.net")
      expect(redirected.headers).toMatchObject({ "X-Tenant": "acme", accept: "*/*" })
      expect(redirected.headers).not.toHaveProperty("Authorization")

      // the property is read at each hop: a new function takes effect on the next redirect
      updater.crossOriginHeaders = headerNames => headerNames
      expect((await redirect({ "X-Tenant": "acme", Authorization: "Bearer s" })).headers).toMatchObject({ "X-Tenant": "acme", Authorization: "Bearer s" })

      updater.crossOriginHeaders = headerNames => headerNames.filter(it => it === "x-tenant")
      const kept = await redirect({ "X-Tenant": "acme", Authorization: "Bearer s", accept: "*/*" })
      expect(kept.headers).toMatchObject({ "X-Tenant": "acme" })
      expect(kept.headers).not.toHaveProperty("Authorization")
      expect(kept.headers).not.toHaveProperty("accept")

      // the provider's channel file on another origin: the same choice
      const sent = requests.length
      const channelFile = provider.getLatestVersion().catch((e: unknown) => e)
      expect(requests).toHaveLength(sent + 1)
      requests[sent].emit("error", new Error("end of test"))
      await channelFile
      expect(requestOptions[sent].hostname).toBe("cdn.example.net")
      expect(requestOptions[sent].headers).toMatchObject({ "X-Tenant": "acme" })
      expect(requestOptions[sent].headers).not.toHaveProperty("Authorization")
      expect(requestOptions[sent].headers).not.toHaveProperty("accept")
    } finally {
      moduleInternals._load = load
    }
  })
})
