import { NsisUpdater } from "electron-updater"
import { ElectronHttpExecutor, type LoginCallback } from "electron-updater/src/electronHttpExecutor"
import type { AuthInfo } from "electron"
import { EventEmitter } from "events"
import Module from "node:module"
import * as path from "path"
import type { TmpDir } from "temp-file"
import { describe, test, vi } from "vitest"
import { FakeElectronHttpExecutor, makeLogger, tuneTestUpdater } from "../helpers/updaterTestUtil.js"
import { TestAppAdapter } from "../helpers/TestAppAdapter.js"

// Electron emits `login` on an update request for any authentication challenge: a proxy's (407) or a server's (401). The updater emits it
// as its own `login` event with the URL of that request, so a handler answers only the proxy or the origin its credentials are meant for.
// A challenge nothing answers is cancelled: the callback is called without credentials. A handler that does not take the URL cannot tell
// the feed from another server: it still gets a server's challenge from another origin than the update feed, with a warning.

const DOWNLOAD_URL = new URL("https://downloads.example.net/TestApp-Setup-1.1.0.exe")
const LOGIN_DOCS = "https://www.electron.build/docs/migration/v27-runtime-changes#update-credentials-stay-on-the-feeds-origin"
const FEED = "https://feed.example.com/updates"
const FEED_FILE_URL = new URL(`${FEED}/TestApp-Setup-1.1.0.exe`)
const OTHER_FEED = "https://other-feed.example.org/updates"

function challenge(host: string, port: number, isProxy = false): AuthInfo {
  return { isProxy, scheme: "basic", host, port, realm: "updates" }
}

async function createUpdater(tmpDir: TmpDir) {
  const updater = new NsisUpdater(null, new TestAppAdapter("1.0.0", await tmpDir.getTempDir({ prefix: "login-challenge-app" })))
  // the feed comes from setFeedURL, and the app has no app-update.yml
  updater.updateConfigPath = path.join(await tmpDir.getTempDir({ prefix: "login-challenge-config" }), "app-update.yml")
  tuneTestUpdater(updater)
  updater.logger = makeLogger()
  return updater
}

// Electron's `login` event of a request to `requestUrl`, as the updater's executor reports it
function emitChallenge(updater: NsisUpdater, authInfo: AuthInfo, requestUrl: URL | null) {
  const callback = vi.fn()
  ;(updater as any).handleLoginChallenge(authInfo, callback, requestUrl)
  return callback
}

// a latest.yml that names `version`
function channelFile(version: string): Buffer {
  return Buffer.from(`version: ${version}\nfiles:\n  - url: TestApp-Setup-${version}.exe\n    sha512: c2hhNTEy\n    size: 1\nreleaseDate: "2024-01-01T00:00:00.000Z"\n`)
}

// an update check, without the download, of the generic feed `url`, whose latest.yml names `version`: the check sets the update feed
async function checkFeed(updater: NsisUpdater, url: string, version = "1.1.0") {
  updater.autoDownload = false
  ;(updater as any).httpExecutor = new FakeElectronHttpExecutor(() => ({ statusCode: 200, body: channelFile(version) }))
  updater.setFeedURL({ provider: "generic", url })
  await updater.checkForUpdates()
}

// an updater that found an update on FEED, and its logger from after that check
async function createCheckedUpdater(tmpDir: TmpDir) {
  const updater = await createUpdater(tmpDir)
  await checkFeed(updater, FEED)
  const logger = makeLogger()
  updater.logger = logger
  return { updater, logger }
}

// a handler that does not take url and answers every challenge with credentials; the returned mock gets the challenges it answered
function onLoginWithoutUrl(updater: NsisUpdater) {
  const onLogin = vi.fn()
  updater.on("login", (authInfo: AuthInfo, callback: LoginCallback) => {
    onLogin(authInfo)
    callback("user", "secret")
  })
  return onLogin
}

describe("electron-updater login event", () => {
  test("a handler that takes url gets every challenge, a proxy's or a server's, with the URL of the request that got it", async ({ tmpDir, expect }) => {
    const updater = await createUpdater(tmpDir)
    const onLogin = vi.fn()
    updater.on("login", (authInfo, callback, url) => onLogin(authInfo, callback, url))
    const server = challenge("downloads.example.net", 443)
    const proxy = challenge("proxy.corp.example", 3128, true)
    const feedUrl = new URL("https://feed.example.com/updates/latest.yml")

    const serverCallback = emitChallenge(updater, server, DOWNLOAD_URL)
    const proxyCallback = emitChallenge(updater, proxy, feedUrl)

    expect(onLogin.mock.calls).toEqual([
      [server, expect.any(Function), DOWNLOAD_URL.href],
      [proxy, expect.any(Function), feedUrl.href],
    ])
    // left to the handler, which did not answer
    expect(serverCallback).not.toHaveBeenCalled()
    expect(proxyCallback).not.toHaveBeenCalled()
  })

  test("a handler answers by the request's origin: credentials for the feed, a cancel for another origin", async ({ tmpDir, expect }) => {
    const updater = await createUpdater(tmpDir)
    updater.on("login", (authInfo, callback, url) => {
      if (authInfo.isProxy || new URL(url).origin === "https://feed.example.com") {
        callback("user", "secret")
      } else {
        callback()
      }
    })

    // same host and port as the feed in authInfo, but over http: another origin
    expect(emitChallenge(updater, challenge("feed.example.com", 443), new URL("http://feed.example.com:443/updates/latest.yml")).mock.calls).toEqual([[]])
    expect(emitChallenge(updater, challenge("downloads.example.net", 443), DOWNLOAD_URL).mock.calls).toEqual([[]])
    expect(emitChallenge(updater, challenge("feed.example.com", 443), new URL("https://feed.example.com/updates/latest.yml")).mock.calls).toEqual([["user", "secret"]])
  })

  test("a challenge on a request whose URL is unknown is cancelled once, without emitting login", async ({ tmpDir, expect }) => {
    const updater = await createUpdater(tmpDir)
    const onLogin = vi.fn()
    updater.on("login", (authInfo, callback, url) => onLogin(authInfo, callback, url))

    expect(emitChallenge(updater, challenge("downloads.example.net", 443), null).mock.calls).toEqual([[]])
    expect(onLogin).not.toHaveBeenCalled()
  })

  test("without a login listener a challenge is cancelled once, without credentials", async ({ tmpDir, expect }) => {
    const updater = await createUpdater(tmpDir)

    expect(emitChallenge(updater, challenge("feed.example.com", 443), new URL("https://feed.example.com/updates/latest.yml")).mock.calls).toEqual([[]])
    expect(emitChallenge(updater, challenge("proxy.corp.example", 3128, true), DOWNLOAD_URL).mock.calls).toEqual([[]])
  })

  // the warning is the feature: a cancelled challenge would otherwise only show as a 401 or 407
  test("without a login listener the first cancelled challenge is announced, with the challenger's host and port, not its realm", async ({ tmpDir, expect }) => {
    const updater = await createUpdater(tmpDir)
    const logger = makeLogger()
    updater.logger = logger

    emitChallenge(updater, challenge("proxy.corp.example", 3128, true), DOWNLOAD_URL)
    emitChallenge(updater, challenge("feed.example.com", 443), new URL("https://feed.example.com/updates/latest.yml"))

    expect(logger.warns).toEqual([
      "the proxy proxy.corp.example:3128 asked for credentials on an update request, and the challenge was cancelled: autoUpdater has no login listener. " +
        `Add one that answers it, or serve the updates without authentication. ${LOGIN_DOCS}`,
    ])
    expect(logger.warns.join("\n")).not.toContain('updates"')
  })

  describe("a handler without the url argument", () => {
    // the warning of a challenge from another origin than the feed, before the challenger and origins
    const OTHER_ORIGIN_WARNING =
      "was passed to a login handler that does not take the url argument, so the handler cannot tell which origin it is answering. " +
      "electron-updater 8, the next major version, will cancel such a challenge when no login handler takes the url argument. " +
      "Take (authInfo, callback, url) in your login handler and call callback(username, password) only when new URL(url).origin is the origin your credentials are meant for. " +
      LOGIN_DOCS

    test("gets a server's challenge from another origin than the feed, with a warning", async ({ tmpDir, expect }) => {
      const { updater, logger } = await createCheckedUpdater(tmpDir)
      const onLogin = onLoginWithoutUrl(updater)
      const server = { ...challenge("downloads.example.net", 443), realm: "corp-realm" }

      expect(emitChallenge(updater, server, DOWNLOAD_URL).mock.calls).toEqual([["user", "secret"]])
      expect(onLogin.mock.calls).toEqual([[server]])
      expect(logger.warns).toEqual([
        `A login challenge from the server downloads.example.net:443 on https://downloads.example.net, outside the update feed (https://feed.example.com), ${OTHER_ORIGIN_WARNING}`,
      ])
      // the challenger's host and port, never its realm
      expect(logger.warns.join("\n")).not.toContain("corp-realm")
    })

    test("is announced once per updater", async ({ tmpDir, expect }) => {
      const first = await createCheckedUpdater(tmpDir)
      const second = await createCheckedUpdater(tmpDir)
      for (const { updater } of [first, second]) {
        onLoginWithoutUrl(updater)
        emitChallenge(updater, challenge("downloads.example.net", 443), DOWNLOAD_URL)
        emitChallenge(updater, challenge("other.example.org", 443), new URL("https://other.example.org/TestApp-Setup-1.1.0.exe"))
      }

      expect(first.logger.warns).toEqual([expect.stringContaining("A login challenge from the server downloads.example.net:443 on https://downloads.example.net, ")])
      expect(second.logger.warns).toEqual(first.logger.warns)
    })

    test("gets a proxy's challenge, whatever its host, without a warning", async ({ tmpDir, expect }) => {
      const { updater, logger } = await createCheckedUpdater(tmpDir)
      const onLogin = onLoginWithoutUrl(updater)
      const proxy = challenge("proxy.corp.example", 3128, true)

      expect(emitChallenge(updater, proxy, DOWNLOAD_URL).mock.calls).toEqual([["user", "secret"]])
      expect(onLogin.mock.calls).toEqual([[proxy]])
      expect(logger.warns).toEqual([])
    })

    test("gets a server's challenge on the feed's origin, an http → https upgrade of its host included, without a warning", async ({ tmpDir, expect }) => {
      const { updater, logger } = await createCheckedUpdater(tmpDir)
      const onLogin = onLoginWithoutUrl(updater)

      // any path on the feed's origin: the channel file, a download, the feed's root
      expect(emitChallenge(updater, challenge("feed.example.com", 443), new URL(`${FEED}/latest.yml`)).mock.calls).toEqual([["user", "secret"]])
      expect(emitChallenge(updater, challenge("feed.example.com", 443), FEED_FILE_URL).mock.calls).toEqual([["user", "secret"]])
      expect(emitChallenge(updater, challenge("feed.example.com", 443), new URL("https://feed.example.com/")).mock.calls).toEqual([["user", "secret"]])
      expect(onLogin).toHaveBeenCalledTimes(3)
      expect(logger.warns).toEqual([])

      // compared like the request headers: an http feed (here on a loopback host) upgraded to https on the default ports is the same origin
      const local = await createUpdater(tmpDir)
      await checkFeed(local, "http://localhost/updates")
      const localLogger = makeLogger()
      local.logger = localLogger
      onLoginWithoutUrl(local)
      expect(emitChallenge(local, challenge("localhost", 443), new URL("https://localhost/updates/TestApp-Setup-1.1.0.exe")).mock.calls).toEqual([["user", "secret"]])
      expect(localLogger.warns).toEqual([])
    })

    test("before any update check, gets a server's challenge, with a warning", async ({ tmpDir, expect }) => {
      const updater = await createUpdater(tmpDir)
      const logger = makeLogger()
      updater.logger = logger
      const onLogin = onLoginWithoutUrl(updater)

      expect(emitChallenge(updater, challenge("feed.example.com", 443), FEED_FILE_URL).mock.calls).toEqual([["user", "secret"]])
      expect(onLogin).toHaveBeenCalledTimes(1)
      expect(logger.warns).toEqual([`A login challenge from the server feed.example.com:443 on https://feed.example.com, before any update check, ${OTHER_ORIGIN_WARNING}`])
    })

    test("gets a server's challenge on the origin of previousBlockmapBaseUrlOverride, which gets every request header for the old blockmap, without a warning", async ({
      tmpDir,
      expect,
    }) => {
      const { updater, logger } = await createCheckedUpdater(tmpDir)
      const onLogin = onLoginWithoutUrl(updater)
      const blockMapServer = challenge("blockmaps.example.org", 443)
      const blockMapUrl = new URL("https://blockmaps.example.org/releases/1.0.0/TestApp-Setup-1.0.0.exe.blockmap")

      updater.previousBlockmapBaseUrlOverride = "https://blockmaps.example.org/releases/1.0.0"
      expect(emitChallenge(updater, blockMapServer, blockMapUrl).mock.calls).toEqual([["user", "secret"]])
      expect(logger.warns).toEqual([])

      // not a URL, so no blockmap is downloaded from it: no feed origin, and the login event listener does not throw
      updater.previousBlockmapBaseUrlOverride = "releases/1.0.0"
      expect(emitChallenge(updater, blockMapServer, blockMapUrl).mock.calls).toEqual([["user", "secret"]])
      expect(onLogin).toHaveBeenCalledTimes(2)
      expect(logger.warns).toEqual([expect.stringContaining("A login challenge from the server blockmaps.example.org:443 on https://blockmaps.example.org, ")])
    })

    test("gets a server's challenge on the origin of the feed an update is downloaded from without a warning, while a check of another feed has run", async ({
      tmpDir,
      expect,
    }) => {
      const { updater } = await createCheckedUpdater(tmpDir)
      const onLogin = onLoginWithoutUrl(updater)
      let finishDownload = (): void => undefined
      ;(updater as any).doDownloadUpdate = () =>
        new Promise(resolve => {
          finishDownload = () => resolve({ updateFile: "TestApp-Setup-1.1.0.exe" })
        })
      const download = updater.downloadUpdate()
      // e.g. after setFeedURL: the check's requests go to the other feed, the download's still to the feed of its update
      await checkFeed(updater, OTHER_FEED)
      const logger = makeLogger()
      updater.logger = logger

      expect(emitChallenge(updater, challenge("feed.example.com", 443), FEED_FILE_URL).mock.calls).toEqual([["user", "secret"]])
      expect(emitChallenge(updater, challenge("other-feed.example.org", 443), new URL(`${OTHER_FEED}/latest.yml`)).mock.calls).toEqual([["user", "secret"]])
      expect(logger.warns).toEqual([])

      finishDownload()
      await download
      // with the download over, only the feed of the last check is left
      expect(emitChallenge(updater, challenge("feed.example.com", 443), FEED_FILE_URL).mock.calls).toEqual([["user", "secret"]])
      expect(onLogin).toHaveBeenCalledTimes(3)
      expect(logger.warns).toEqual([
        `A login challenge from the server feed.example.com:443 on https://feed.example.com, outside the update feed (https://other-feed.example.org), ${OTHER_ORIGIN_WARNING}`,
      ])
    })

    test("gets a server's challenge on the feed of a download that did not start, with a warning", async ({ tmpDir, expect }) => {
      const { updater } = await createCheckedUpdater(tmpDir)
      // a check of another feed without an update keeps the update found on FEED
      await checkFeed(updater, OTHER_FEED, "1.0.0")
      const logger = makeLogger()
      updater.logger = logger
      const onLogin = onLoginWithoutUrl(updater)
      ;(updater as any).doDownloadUpdate = () => {
        throw new Error("the update files cannot be resolved")
      }

      expect(() => updater.downloadUpdate()).toThrow("the update files cannot be resolved")
      expect(emitChallenge(updater, challenge("feed.example.com", 443), FEED_FILE_URL).mock.calls).toEqual([["user", "secret"]])
      expect(onLogin).toHaveBeenCalledTimes(1)
      expect(logger.warns).toEqual([
        expect.stringContaining("A login challenge from the server feed.example.com:443 on https://feed.example.com, outside the update feed (https://other-feed.example.org), "),
      ])
    })

    // a plain-JavaScript provider can change its feedBaseUrl after the check that validated it
    test.for<[string, PropertyDescriptor]>([
      ["returns a string", { get: () => FEED }],
      [
        "throws",
        {
          get: () => {
            throw new Error("no feed")
          },
        },
      ],
    ])("a download whose provider's feedBaseUrl %s starts, and adds no feed origin", async ([_what, feedBaseUrl], { tmpDir, expect }) => {
      const { updater, logger } = await createCheckedUpdater(tmpDir)
      const onLogin = onLoginWithoutUrl(updater)
      Object.defineProperty((updater as any).updateInfoAndProvider.provider, "feedBaseUrl", { ...feedBaseUrl, configurable: true })
      let finishDownload = (): void => undefined
      ;(updater as any).doDownloadUpdate = () =>
        new Promise(resolve => {
          finishDownload = () => resolve({ updateFile: "TestApp-Setup-1.1.0.exe" })
        })

      const download = updater.downloadUpdate()
      // the feed of the last check is the only feed origin
      expect(emitChallenge(updater, challenge("feed.example.com", 443), FEED_FILE_URL).mock.calls).toEqual([["user", "secret"]])
      expect(logger.warns).toEqual([])
      // another origin: emitted with a warning naming that feed alone, and the login event listener does not throw
      expect(emitChallenge(updater, challenge("downloads.example.net", 443), DOWNLOAD_URL).mock.calls).toEqual([["user", "secret"]])
      expect(onLogin).toHaveBeenCalledTimes(2)
      expect(logger.warns).toEqual([
        `A login challenge from the server downloads.example.net:443 on https://downloads.example.net, outside the update feed (https://feed.example.com), ${OTHER_ORIGIN_WARNING}`,
      ])

      finishDownload()
      await expect(download).resolves.toEqual({ updateFile: "TestApp-Setup-1.1.0.exe" })
    })

    test("next to a handler that takes url, gets every challenge, as that handler does", async ({ tmpDir, expect }) => {
      const { updater, logger } = await createCheckedUpdater(tmpDir)
      const withUrl = vi.fn()
      updater.on("login", (_authInfo, _callback, url) => withUrl(url))
      const onLogin = onLoginWithoutUrl(updater)
      const server = challenge("downloads.example.net", 443)

      expect(emitChallenge(updater, server, DOWNLOAD_URL).mock.calls).toEqual([["user", "secret"]])
      expect(withUrl.mock.calls).toEqual([[DOWNLOAD_URL.href]])
      expect(onLogin.mock.calls).toEqual([[server]])
      expect(logger.warns).toEqual([])
    })
  })

  describe("a throwing handler", () => {
    test("cancels the challenge instead of stalling the request", async ({ tmpDir, expect }) => {
      const updater = await createUpdater(tmpDir)
      updater.on("login", (_authInfo, _callback, _url) => {
        throw new Error("Bearer value-secret")
      })

      expect(emitChallenge(updater, challenge("feed.example.com", 443), new URL("https://feed.example.com/updates/latest.yml")).mock.calls).toEqual([[]])
    })

    test("that answered first keeps its answer: the callback is called once", async ({ tmpDir, expect }) => {
      const updater = await createUpdater(tmpDir)
      const logger = makeLogger()
      updater.logger = logger
      updater.on("login", (_authInfo, callback, _url) => {
        callback("user", "secret")
        throw new Error("Bearer value-secret")
      })

      expect(emitChallenge(updater, challenge("feed.example.com", 443), new URL("https://feed.example.com/updates/latest.yml")).mock.calls).toEqual([["user", "secret"]])
      expect(logger.warns.join("\n")).not.toContain("value-secret")
    })
  })
})

// With allowInsecureFeed, a server's challenge on a request that is not https cannot be told from one by anyone on the network path.
describe("login event with allowInsecureFeed", () => {
  const HTTP_URL = new URL("http://downloads.example.net/TestApp-Setup-1.1.0.exe")

  async function createInsecureFeedUpdater(tmpDir: TmpDir, allowInsecureFeed = true) {
    const updater = await createUpdater(tmpDir)
    const logger = makeLogger()
    updater.logger = logger
    updater.allowInsecureFeed = allowInsecureFeed
    const onLogin = vi.fn()
    updater.on("login", (authInfo, callback, url) => onLogin(authInfo, callback, url))
    return { updater, logger, onLogin }
  }

  test("a server's challenge on an http request is cancelled without emitting login, and announced once", async ({ tmpDir, expect }) => {
    const { updater, logger, onLogin } = await createInsecureFeedUpdater(tmpDir)
    expect(emitChallenge(updater, challenge("downloads.example.net", 80), HTTP_URL).mock.calls).toEqual([[]])
    expect(emitChallenge(updater, challenge("cdn.example.org", 80), new URL("http://cdn.example.org/a.exe")).mock.calls).toEqual([[]])
    expect(onLogin).not.toHaveBeenCalled()
    const warnings = logger.warns.filter(it => it.includes("login event"))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain("downloads.example.net:80")
    expect(warnings[0]).toContain("Serve the update feed and files over https")
    expect(warnings[0]).toContain("https://www.electron.build/docs/migration/v27-runtime-changes#update-requests-require-https")
  })

  test("a server's challenge on an https request and a proxy's challenge on an http request are emitted", async ({ tmpDir, expect }) => {
    const { updater, logger, onLogin } = await createInsecureFeedUpdater(tmpDir)
    expect(emitChallenge(updater, challenge("downloads.example.net", 443), DOWNLOAD_URL)).not.toHaveBeenCalled()
    expect(emitChallenge(updater, challenge("proxy.corp.example", 3128, true), HTTP_URL)).not.toHaveBeenCalled()
    expect(onLogin.mock.calls.map(it => it[2])).toEqual([DOWNLOAD_URL.href, HTTP_URL.href])
    expect(logger.warns.filter(it => it.includes("login event"))).toEqual([])
  })

  test("a server's challenge on an http request to a loopback host is emitted", async ({ tmpDir, expect }) => {
    const { updater, logger, onLogin } = await createInsecureFeedUpdater(tmpDir)
    emitChallenge(updater, challenge("127.0.0.1", 8080), new URL("http://127.0.0.1:8080/TestApp-Setup-1.1.0.exe"))
    emitChallenge(updater, challenge("localhost", 8080), new URL("http://localhost:8080/TestApp-Setup-1.1.0.exe"))
    emitChallenge(updater, challenge("::1", 8080), new URL("http://[::1]:8080/TestApp-Setup-1.1.0.exe"))
    expect(onLogin).toHaveBeenCalledTimes(3)
    expect(logger.warns.filter(it => it.includes("login event"))).toEqual([])
  })

  test("without allowInsecureFeed, a server's challenge on an http request (to a loopback host) is emitted", async ({ tmpDir, expect }) => {
    const { updater, onLogin } = await createInsecureFeedUpdater(tmpDir, false)
    emitChallenge(updater, challenge("127.0.0.1", 8080), new URL("http://127.0.0.1:8080/TestApp-Setup-1.1.0.exe"))
    expect(onLogin).toHaveBeenCalledTimes(1)
  })
})

// a stand-in for the "electron" module while `run` runs: its net.request returns an EventEmitter, pushed to `requests`
function withElectron(requests: Array<EventEmitter>, run: () => void): void {
  const electron = {
    app: Object.assign(new EventEmitter(), {
      whenReady: () => new Promise<void>(() => undefined),
      getVersion: () => "1.0.0",
      getName: () => "login-challenge-app",
      getAppPath: () => __dirname,
      getPath: () => __dirname,
      isPackaged: false,
    }),
    session: { fromPartition: () => ({}) },
    net: {
      request: () => {
        // what the executor calls on a ClientRequest besides its events: end() sends it, abort() ends it on a redirect
        const request = Object.assign(new EventEmitter(), { end: () => undefined, abort: () => undefined })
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
    run()
  } finally {
    moduleInternals._load = load
  }
}

describe("ElectronHttpExecutor login event", () => {
  test.for<[string, Record<string, unknown>, string | null]>([
    [
      "hostname and path",
      { protocol: "https:", hostname: "downloads.example.net", path: "/TestApp-Setup-1.1.0.exe?token=1" },
      "https://downloads.example.net/TestApp-Setup-1.1.0.exe?token=1",
    ],
    ["a port", { protocol: "http:", hostname: "downloads.example.net", port: "8080", path: "/a.exe" }, "http://downloads.example.net:8080/a.exe"],
    ["an IPv6 host and no path", { protocol: "https:", hostname: "[::1]", port: "9443" }, "https://[::1]:9443/"],
    [
      "a Host header, which wins",
      { protocol: "https:", hostname: "bucket.s3.amazonaws.com", path: "/a.exe", headers: { Host: "cdn.example.org" } },
      "https://cdn.example.org/a.exe",
    ],
    ["no hostname", { protocol: "https:", path: "/a.exe" }, null],
    ["an empty hostname", { protocol: "https:", hostname: "", path: "/a.exe" }, null],
    ["an empty host", { protocol: "https:", host: "", hostname: "downloads.example.net", path: "/a.exe" }, "https://downloads.example.net/a.exe"],
    ["no protocol", { hostname: "downloads.example.net", path: "/a.exe" }, null],
    ["a hostname that is no URL host", { protocol: "https:", hostname: "downloads example net", path: "/a.exe" }, null],
  ])("passes the request URL from options with %s", ([_what, options, expected], { expect }) => {
    const requests: Array<EventEmitter> = []
    const listener = vi.fn<(authInfo: AuthInfo, callback: LoginCallback, requestUrl: URL | null) => void>()
    withElectron(requests, () => {
      // the URL is built for any protocol: the insecure feed check is not what this covers
      new ElectronHttpExecutor(listener, { crossOriginHeaderPolicy: () => ({}), isInsecureFeedAllowed: () => true }).createRequest(options, () => undefined)
    })
    const authInfo = challenge("downloads.example.net", 443)
    const callback = vi.fn()
    requests[0].emit("login", authInfo, callback)
    expect(listener).toHaveBeenCalledTimes(1)
    const [actualAuthInfo, actualCallback, requestUrl] = listener.mock.calls[0]
    expect(actualAuthInfo).toBe(authInfo)
    expect(actualCallback).toBe(callback)
    expect(requestUrl == null ? null : requestUrl.href).toBe(expected)
  })
})

// Without an app adapter, the updater builds its own ElectronHttpExecutor: Electron's `login` event on its requests goes to the updater's
// `login` event, with the request URL.
describe("the updater's own executor", () => {
  test("emits Electron's login event with the request URL, and a handler cancels by calling the callback without credentials", ({ expect }) => {
    const requests: Array<EventEmitter> = []
    withElectron(requests, () => {
      const updater = new NsisUpdater()
      updater.logger = makeLogger()
      const onLogin = vi.fn()
      // the documented handler: a proxy, or a server on the feed's origin, gets the credentials
      updater.on("login", (authInfo, callback, url) => {
        onLogin(authInfo, callback, url)
        if (authInfo.isProxy || new URL(url).origin === "https://feed.example.com") {
          callback("user", "secret")
        } else {
          callback()
        }
      })
      updater.httpExecutor.createRequest({ protocol: "https:", hostname: "downloads.example.net", path: "/TestApp-Setup-1.1.0.exe" }, () => undefined)

      const server = challenge("downloads.example.net", 443)
      const serverCallback = vi.fn()
      requests[0].emit("login", server, serverCallback)
      expect(serverCallback.mock.calls).toEqual([[]])

      const proxy = challenge("proxy.corp.example", 3128, true)
      const proxyCallback = vi.fn()
      requests[0].emit("login", proxy, proxyCallback)
      expect(proxyCallback.mock.calls).toEqual([["user", "secret"]])

      // the callback each handler gets answers the challenge once (see "a throwing handler")
      expect(onLogin.mock.calls).toEqual([
        [server, expect.any(Function), DOWNLOAD_URL.href],
        [proxy, expect.any(Function), DOWNLOAD_URL.href],
      ])
    })
  })

  // a redirect is a new request (see ElectronHttpExecutor.addRedirectHandlers), whose challenge is the target's
  test("after a redirect, a handler without url gets a server's challenge, with a warning only when the target is not on the feed's origin", async ({ tmpDir, expect }) => {
    const { updater, logger } = await createCheckedUpdater(tmpDir)
    const onLogin = onLoginWithoutUrl(updater)
    // wired like the updater's own executor: the checked updater's executor is a fake that emits no login event
    const executor = new ElectronHttpExecutor((authInfo, callback, requestUrl) => (updater as any).handleLoginChallenge(authInfo, callback, requestUrl), {
      crossOriginHeaderPolicy: () => ({}),
    })
    const requests: Array<EventEmitter> = []
    const offOriginCallback = vi.fn()
    const feedCallback = vi.fn()
    withElectron(requests, () => {
      // a download from the feed, redirected to another origin and from there back to the feed; no timeout, so no idle timer is left
      void executor.request({ protocol: "https:", hostname: "feed.example.com", path: "/updates/TestApp-Setup-1.1.0.exe", timeout: 0 }).catch(() => undefined)
      requests[0].emit("redirect", 302, "GET", DOWNLOAD_URL.href, {})
      requests[1].emit("login", challenge("downloads.example.net", 443), offOriginCallback)
      requests[1].emit("redirect", 302, "GET", `${FEED}/mirror/TestApp-Setup-1.1.0.exe`, {})
      requests[2].emit("login", challenge("feed.example.com", 443), feedCallback)
    })

    expect(requests).toHaveLength(3)
    expect(offOriginCallback.mock.calls).toEqual([["user", "secret"]])
    expect(feedCallback.mock.calls).toEqual([["user", "secret"]])
    expect(onLogin).toHaveBeenCalledTimes(2)
    expect(logger.warns).toEqual([
      expect.stringContaining("A login challenge from the server downloads.example.net:443 on https://downloads.example.net, outside the update feed "),
    ])
  })
})
