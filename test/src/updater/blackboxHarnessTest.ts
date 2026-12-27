import { VmManager } from "app-builder-lib/internal"
import { serializeToYaml } from "builder-util"
import { execFile, execFileSync, execSync } from "child_process"
import { existsSync, outputFile, outputFileSync, pathExists } from "fs-extra"
import * as http from "http"
import path from "path"
import type { TmpDir } from "temp-file"
import { promisify } from "util"
import { afterEach, describe, ExpectStatic, test, vi } from "vitest"
import { createLocalServer, launchAndWaitForQuit, LocalServer } from "../helpers/launchAppCrossPlatform"
import { trustSigningIdentityInMachineRoot } from "../helpers/windowsSignedFixture"
import { authenticodeStubCalls, countOf, fixtureEnv, leftoverPartialDownloads, pendingUpdateDir } from "./blackboxFixtureEnv"
import {
  cleanupWindowsNative,
  ELEVATE_IMAGE_NAME,
  installWindowsNative,
  NSIS_INSTALLER_IMAGE_NAME,
  OLD_UNINSTALLER_IMAGE_NAME,
  resetWindowsNativeInstall,
  UNINSTALLER_IMAGE_NAME,
  UPDATER_STORE_DIR_NAME,
  waitForWindowsProcessExit,
} from "./blackboxInstallWindows"
import {
  BlackboxServers,
  expectRejectedUpdate,
  MANIFEST_VERIFICATION_DISABLED_MARKER,
  pollUntilNewVersionInstalled,
  runTestWithinServer,
  ScenarioContext,
  withEmptyUpdaterCaches,
} from "./blackboxUpdateHelpers"

// The pieces of the blackbox update harness that need no packaged app: the local update server, the env of a launch, the updater
// knobs of the test app fixture, the checks of a refused update launch, and the wait for the update installer and the installs on native
// Windows, whose programs (tasklist, the installers, the app) the tests stand in for on any host.

// the real ones, unless a test stands in for them
vi.mock("child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("child_process")>()
  return { ...actual, execFileSync: vi.fn(actual.execFileSync), execSync: vi.fn(actual.execSync) }
})
vi.mock("../helpers/launchAppCrossPlatform", async importOriginal => {
  const actual = await importOriginal<typeof import("../helpers/launchAppCrossPlatform")>()
  return { ...actual, launchAndWaitForQuit: vi.fn(actual.launchAndWaitForQuit) }
})

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")
const localServers: Array<LocalServer> = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const { server } of localServers.splice(0)) {
    server.closeAllConnections()
    server.close()
  }
  if (realPlatform != null) {
    Object.defineProperty(process, "platform", realPlatform)
  }
  vi.useRealTimers()
  vi.mocked(execFileSync).mockReset()
  vi.mocked(execSync).mockReset()
  vi.mocked(launchAndWaitForQuit).mockReset()
})

async function serve(tmpDir: TmpDir, files: Record<string, string | Buffer> = {}): Promise<LocalServer> {
  const root = await tmpDir.getTempDir({ prefix: "local-server" })
  for (const [name, content] of Object.entries(files)) {
    await outputFile(path.join(root, name), content)
  }
  const server = await createLocalServer(root)
  localServers.push(server)
  return server
}

// one connection per request, closed after it
function get(url: string, headers: http.OutgoingHttpHeaders = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, { headers, agent: false }, response => {
        const chunks: Array<Buffer> = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }))
        response.on("error", reject)
      })
      .on("error", reject)
  })
}

async function servedUpdateConfig(tmpDir: TmpDir, url: string): Promise<string> {
  const file = path.join(await tmpDir.getTempDir({ prefix: "served-update-config" }), "app-update.yml")
  await outputFile(file, serializeToYaml({ provider: "generic", url }))
  return file
}

// A Windows VM whose launches record their PowerShell command and print what `answer` returns for it, the installed version by default
class ScriptedVm extends VmManager {
  readonly commands: Array<string> = []
  private readonly answer: (command: string) => Promise<string>

  constructor(answer: (command: string) => Promise<string> = () => Promise.resolve("APP_VERSION: 1.0.0")) {
    super()
    this.answer = answer
  }

  override exec(_file: string, args: Array<string>): Promise<string> {
    const command = args[args.length - 1]
    this.commands.push(command)
    return this.answer(command)
  }
}

describe("createLocalServer", () => {
  test("records each request by its decoded pathname, header names and status, never by a header value", async ({ expect, tmpDir }) => {
    const server = await serve(tmpDir, { "TestApp Setup.exe": "installer" })
    const response = await get(`${server.url}/TestApp%20Setup.exe?noCache=1`, { Authorization: "Bearer e2e-secret", "X-Tenant": "acme" })
    expect(response.status).toBe(200)
    expect(response.body.toString()).toBe("installer")

    await server.settled()
    expect(server.requests).toEqual([{ pathname: "/TestApp Setup.exe", headerNames: expect.arrayContaining(["authorization", "host", "x-tenant"]), status: 200, aborted: false }])
    const [{ headerNames }] = server.requests
    expect(headerNames).toEqual([...headerNames].sort())
    expect(JSON.stringify(server.requests)).not.toMatch(/e2e-secret|acme/)

    server.clearRequests()
    expect(server.requests).toEqual([])
  })

  test("a router redirects a request or appends bytes to the file, from the next request on", async ({ expect, tmpDir }) => {
    const installer = Buffer.from("installer")
    const server = await serve(tmpDir, { "latest.yml": "version: 1.0.1", "TestApp Setup.exe": installer })
    server.setRouter(pathname => {
      if (pathname === "/latest.yml") {
        return { redirectTo: "http://127.0.0.1:1/latest.yml" }
      }
      return pathname === "/TestApp Setup.exe" ? { extraBytes: 3 } : null
    })

    expect(await get(`${server.url}/latest.yml?noCache=1`)).toMatchObject({ status: 302, headers: { location: "http://127.0.0.1:1/latest.yml", "content-length": "0" } })
    const extended = await get(`${server.url}/TestApp%20Setup.exe`)
    expect(extended.headers["content-length"]).toBe(String(installer.length + 3))
    expect(extended.body).toEqual(Buffer.concat([installer, Buffer.alloc(3)]))
    // a range request is served from the file alone
    const range = await get(`${server.url}/TestApp%20Setup.exe`, { Range: "bytes=0-3" })
    expect(range.status).toBe(206)
    expect(range.body).toEqual(installer.subarray(0, 4))

    server.setRouter(null)
    expect((await get(`${server.url}/latest.yml`)).body.toString()).toBe("version: 1.0.1")
    await server.settled()
    expect(server.requests.map(it => it.status)).toEqual([302, 200, 206, 200])
  })

  test("settled() waits until every response closed, and a client that went away mid-body is recorded as aborted", async ({ expect, tmpDir }) => {
    // far more than the socket buffers hold (auto-tuned up to 16 MB on Windows), so that the server cannot write all of it to a client that
    // does not read
    const server = await serve(tmpDir, { "TestApp.zip": Buffer.alloc(64 * 1024 * 1024) })
    const request = http.get(`${server.url}/TestApp.zip`, { agent: false })
    await new Promise<void>((resolve, reject) => {
      request.once("response", response => {
        response.pause()
        resolve()
      })
      request.once("error", reject)
    })
    let isSettled = false
    const settled = server.settled().then(() => {
      isSettled = true
    })
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(isSettled).toBe(false)

    request.destroy()
    await settled
    expect(server.requests).toEqual([{ pathname: "/TestApp.zip", headerNames: expect.any(Array), status: 200, aborted: true }])
  })
})

describe("runTestWithinServer", () => {
  test("serves the root directory from the feed and from every origin a scenario creates, and closes all of them", async ({ expect }) => {
    const scenarioServers: Array<BlackboxServers> = []
    await runTestWithinServer(async (rootDirectory, _updateConfigPath, serverConfig, servers) => {
      scenarioServers.push(servers)
      await outputFile(path.join(rootDirectory, "latest.yml"), "version: 1.0.1")
      const origin = await servers.createOrigin()
      expect(servers.origins).toEqual([origin])
      expect(servers.feed.url).toBe(serverConfig.url)
      // another port of the same host: another origin
      expect(new URL(origin.url).hostname).toBe(new URL(serverConfig.url).hostname)
      expect(origin.url).not.toBe(serverConfig.url)
      for (const url of [serverConfig.url, origin.url]) {
        expect((await get(`${url}/latest.yml`)).body.toString()).toBe("version: 1.0.1")
      }
    })
    const [{ feed, origins }] = scenarioServers
    expect([feed, ...origins].map(it => it.server.listening)).toEqual([false, false])
  })

  // a short timeout: without the error listener, the scenario never settles
  test("an error of an origin server fails the scenario", { timeout: 10_000 }, async ({ expect }) => {
    const scenario = runTestWithinServer(async (_rootDirectory, _updateConfigPath, _serverConfig, servers) => {
      const origin = await servers.createOrigin()
      // outside the scenario's own promise chain, like an error of the listening socket
      setImmediate(() => origin.server.emit("error", new Error("origin failed")))
      await new Promise(() => undefined)
    })
    await expect(scenario).rejects.toThrow("origin failed")
  })
})

describe("launchAndWaitForQuit in the Parallels VM", () => {
  test("allows the insecure feed on the host IP, under the launch's own env", async ({ expect, tmpDir }) => {
    const vm = new ScriptedVm()
    const updateConfigPath = await servedUpdateConfig(tmpDir, "http://10.211.55.2:8080")
    const launch = async (env?: Record<string, string>): Promise<string> => {
      await launchAndWaitForQuit({ appPath: "C:\\TestApp\\TestApp.exe", vm, updateConfigPath, packageManagerToTest: "", env })
      return vm.commands[vm.commands.length - 1]
    }

    expect(await launch()).toContain("$env:AUTO_UPDATER_TEST_ALLOW_INSECURE_FEED='true'")
    const refused = await launch(fixtureEnv({ allowInsecureFeed: false }))
    expect(refused).toContain("$env:AUTO_UPDATER_TEST_ALLOW_INSECURE_FEED='false'")
    expect(refused).not.toContain("AUTO_UPDATER_TEST_ALLOW_INSECURE_FEED='true'")
  })

  test("reads the version with its prerelease components", async ({ expect, tmpDir }) => {
    const vm = new ScriptedVm(() => Promise.resolve("APP_VERSION: 1.0.2-beta.1"))
    const updateConfigPath = await servedUpdateConfig(tmpDir, "http://10.211.55.2:8080")
    const result = await launchAndWaitForQuit({ appPath: "C:\\TestApp\\TestApp.exe", vm, updateConfigPath, expectedVersion: "1.0.2-beta.1", packageManagerToTest: "" })
    expect(result.version).toBe("1.0.2-beta.1")
  })
})

describe("expectRejectedUpdate", () => {
  const REFUSED_LAUNCH = "APP_VERSION: 1.0.0\nError in auto-updater: Error: The download is larger than declared { code: 'ERR_UPDATER_DOWNLOAD_SIZE_EXCEEDED' }"
  const REFUSAL = { installedVersion: "1.0.0", expectedErrorCode: "ERR_UPDATER_DOWNLOAD_SIZE_EXCEEDED" }

  // a scenario through a VM whose app prints `updateLaunch()` for the launch that checks for the update, and the installed version for
  // the probe after it
  async function scenario(expect: ExpectStatic, tmpDir: TmpDir, updateLaunch: () => Promise<string>): Promise<{ ctx: ScenarioContext; vm: ScriptedVm }> {
    const feed = await serve(tmpDir)
    const origin = await serve(tmpDir)
    const vm = new ScriptedVm(command => (command.includes("$env:AUTO_UPDATER_TEST='1'") ? updateLaunch() : Promise.resolve("APP_VERSION: 1.0.0")))
    const ctx: ScenarioContext = {
      expect,
      vm,
      appPath: "C:\\TestApp\\TestApp.exe",
      outDirs: [],
      packageManager: "",
      rootDirectory: "",
      updateConfigPath: await servedUpdateConfig(tmpDir, feed.url),
      serverConfig: { provider: "generic", url: feed.url },
      servers: { feed, origins: [origin], createOrigin: () => Promise.reject(new Error("not used")) },
    }
    return { ctx, vm }
  }

  test("only unsigned manifests may be logged as unverified", async ({ expect, tmpDir }) => {
    const { ctx } = await scenario(expect, tmpDir, () => Promise.resolve(`${REFUSED_LAUNCH}\n[updater warn] Update manifest signature verification is disabled`))
    await expectRejectedUpdate(ctx, { ...REFUSAL, manifests: "unsigned" })
    await expect(expectRejectedUpdate(ctx, REFUSAL)).rejects.toThrow(`not to contain '${MANIFEST_VERIFICATION_DISABLED_MARKER}'`)
  })

  test("expectNoRequests fails on a request of the refused launch to the feed or an origin, not on one before it", async ({ expect, tmpDir }) => {
    const launchRequests: Array<string> = []
    const { ctx, vm } = await scenario(expect, tmpDir, async () => {
      for (const url of launchRequests) {
        await get(url)
      }
      return REFUSED_LAUNCH
    })
    const options = { ...REFUSAL, expectNoRequests: true, env: fixtureEnv({ unsetCrossOriginHeaders: true }) }
    await get(`${ctx.servers.feed.url}/latest.yml`)
    await expectRejectedUpdate(ctx, options)
    expect(vm.commands[0]).toContain("$env:AUTO_UPDATER_TEST_UNSET_CROSS_ORIGIN_HEADERS='true'")

    launchRequests.push(`${ctx.servers.origins[0].url}/TestApp.zip`)
    await expect(expectRejectedUpdate(ctx, options)).rejects.toThrow("/TestApp.zip")
  })
})

describe("updater knobs of the test app fixture", () => {
  const FIXTURE_INDEX = path.join(__dirname, "../../fixtures/test-app/app/index.js")
  const FIXTURE_STUBS = path.join(__dirname, "fixtureAppStubs.cjs")
  const UPDATER_MARKER = "FIXTURE_UPDATER: "

  // what the fixture configured on autoUpdater when the install at launch reads it, as fixtureAppStubs.cjs reports it
  interface FixtureUpdater {
    crossOriginHeaders: Array<string> | null
    requestHeaders: Record<string, string> | null
    allowInsecureFeed: boolean | null
    publisherName: string | null
    autoInstallEvent: string | null
    channel: string | null
    allowDowngrade: boolean | null
    authenticodeStub: { response: string } | null
    checkedForUpdates: boolean
    waitUntilNextLaunch: boolean | null
  }

  const DEFAULT_UPDATER: FixtureUpdater = {
    crossOriginHeaders: [],
    requestHeaders: null,
    allowInsecureFeed: null,
    publisherName: null,
    autoInstallEvent: "onQuit",
    channel: null,
    allowDowngrade: null,
    authenticodeStub: null,
    checkedForUpdates: true,
    waitUntilNextLaunch: false,
  }

  // runs the fixture's update launch under plain node, with electron, sqlite3 and electron-updater stubbed
  async function runFixture(env: Record<string, string>): Promise<{ stdout: string; updater: FixtureUpdater | null }> {
    const { stdout } = await promisify(execFile)(process.execPath, ["--require", FIXTURE_STUBS, FIXTURE_INDEX], {
      env: { ...process.env, AUTO_UPDATER_TEST: "1", AUTO_UPDATER_TEST_CONFIG_PATH: "app-update.yml", ...env },
      timeout: 30 * 1000,
    })
    const line = stdout.split(/\r?\n/).find(it => it.startsWith(UPDATER_MARKER))
    return { stdout, updater: line == null ? null : (JSON.parse(line.slice(UPDATER_MARKER.length)) as FixtureUpdater) }
  }

  test("left out, they keep the fixture's own configuration", async ({ expect }) => {
    for (const knobs of [{}, { allowInsecureFeed: false }]) {
      const { stdout, updater } = await runFixture(fixtureEnv(knobs))
      expect(updater, JSON.stringify(knobs)).toEqual(DEFAULT_UPDATER)
      expect(stdout).not.toContain("[updater debug]")
    }
  })

  test("are all in place when the install at launch reads the updater", async ({ expect }) => {
    const { stdout, updater } = await runFixture(
      fixtureEnv({
        unsetCrossOriginHeaders: true,
        requestHeaders: { "X-Tenant": "acme" },
        authHeader: "Bearer e2e-secret",
        allowInsecureFeed: true,
        publisherName: "CN=EB Test Code Signing",
        authenticodeStub: true,
        autoInstallEvent: "manual",
        nextLaunch: true,
        debugLog: true,
        channel: "beta",
      })
    )
    expect(updater).toEqual({
      crossOriginHeaders: null,
      requestHeaders: { "X-Tenant": "acme", authorization: "Bearer e2e-secret" },
      allowInsecureFeed: true,
      publisherName: "CN=EB Test Code Signing",
      autoInstallEvent: "manual",
      channel: "beta",
      // turned on by the channel
      allowDowngrade: true,
      authenticodeStub: { response: "success" },
      checkedForUpdates: true,
      waitUntilNextLaunch: true,
    })
    expect(authenticodeStubCalls(stdout)).toEqual([{ publisherNames: ["CN=Stub"] }])
    expect(countOf(stdout, "[updater debug] stub debug line")).toBe(1)
  })

  test("allowDowngrade is assigned after the channel, so false refuses the downgrade that the channel allows", async ({ expect }) => {
    expect((await runFixture(fixtureEnv({ allowDowngrade: true }))).updater).toEqual({ ...DEFAULT_UPDATER, allowDowngrade: true })
    expect((await runFixture(fixtureEnv({ channel: "latest", allowDowngrade: false }))).updater).toEqual({ ...DEFAULT_UPDATER, channel: "latest", allowDowngrade: false })
  })

  test("pendingOnlyQuitAfterMs checks for no update and quits after its timeout, with the default autoInstallEvent", async ({ expect }) => {
    const { stdout, updater } = await runFixture(fixtureEnv({ pendingOnlyQuitAfterMs: 1 }))
    expect(updater).toEqual({ ...DEFAULT_UPDATER, checkedForUpdates: false })
    expect(stdout).toContain("AUTO_INSTALL_ON_NEXT_LAUNCH_TIMEOUT: automatic install did not quit the app\nFIXTURE_QUIT")
  })

  test.for([
    { knob: "AUTO_UPDATER_TEST_UNSET_CROSS_ORIGIN_HEADERS", value: "unset" },
    { knob: "AUTO_UPDATER_TEST_REQUEST_HEADERS", value: "{" },
    { knob: "AUTO_UPDATER_TEST_REQUEST_HEADERS", value: '["X-Tenant"]' },
    { knob: "AUTO_UPDATER_TEST_REQUEST_HEADERS", value: '{"X-Tenant":1}' },
    { knob: "AUTO_UPDATER_TEST_ALLOW_INSECURE_FEED", value: "yes" },
    { knob: "AUTO_UPDATER_TEST_AUTHENTICODE_STUB", value: "accept" },
    { knob: "AUTO_UPDATER_TEST_AUTO_INSTALL_EVENT", value: "never" },
    { knob: "AUTO_UPDATER_TEST_PENDING_ONLY_QUIT_AFTER_MS", value: "15s" },
    { knob: "AUTO_UPDATER_TEST_DEBUG_LOG", value: "false" },
    { knob: "AUTO_UPDATER_TEST_ALLOW_DOWNGRADE", value: "yes" },
  ])("$knob=$value quits before electron-updater is loaded", async ({ knob, value }, { expect }) => {
    const { stdout, updater } = await runFixture({ [knob]: value })
    expect(stdout).toContain(`INVALID_FIXTURE_KNOB: ${knob} is ${JSON.stringify(value)}, not `)
    expect(stdout).toContain("FIXTURE_QUIT")
    expect(updater).toBeNull()
  })
})

describe("leftoverPartialDownloads", () => {
  test("names the partly written downloads alone, and none without the directory", async ({ expect, tmpDir }) => {
    const pendingDir = await tmpDir.getTempDir({ prefix: "pending" })
    for (const name of ["temp-TestApp.zip", "0-temp-TestApp Setup.exe", "update-info.json", "TestApp Setup.exe"]) {
      await outputFile(path.join(pendingDir, name), "")
    }
    expect((await leftoverPartialDownloads(pendingDir)).sort()).toEqual(["0-temp-TestApp Setup.exe", "temp-TestApp.zip"])
    expect(await leftoverPartialDownloads(path.join(pendingDir, "missing"))).toEqual([])
  })

  test("fails when the pending directory cannot be read for another reason than its absence", async ({ expect, tmpDir }) => {
    const notADirectory = path.join(await tmpDir.getTempDir({ prefix: "pending" }), "update-info.json")
    await outputFile(notADirectory, "")
    await expect(leftoverPartialDownloads(notADirectory)).rejects.toMatchObject({ code: "ENOTDIR" })
  })
})

describe("withEmptyUpdaterCaches", () => {
  // on Windows it ends the app's processes and empties %LOCALAPPDATA% (clearWindowsUpdaterCaches), which the e2e cases cover
  test.skipIf(process.platform === "win32")("empties the updater cache before and after the test", async ({ expect, tmpDir }) => {
    const home = await tmpDir.getTempDir({ prefix: "home" })
    vi.stubEnv("HOME", home)
    vi.stubEnv("XDG_CACHE_HOME", path.join(home, ".cache"))
    const pendingDir = pendingUpdateDir(UPDATER_STORE_DIR_NAME)
    expect(pendingDir.startsWith(home + path.sep)).toBe(true)
    await outputFile(path.join(pendingDir, "temp-TestApp.zip"), "left by an earlier test")

    await withEmptyUpdaterCaches(async () => {
      expect(await pathExists(path.dirname(pendingDir))).toBe(false)
      await outputFile(path.join(pendingDir, "update-info.json"), "{}")
    })
    expect(await pathExists(path.dirname(pendingDir))).toBe(false)
  })
})

describe("trustSigningIdentityInMachineRoot", () => {
  test.skipIf(process.platform === "win32")("trusts nothing off Windows", async ({ expect, tmpDir }) => {
    // the PKCS#12 is never read off Windows
    expect(await trustSigningIdentityInMachineRoot({ commonName: "EB Test Code Signing", p12Base64: "", password: "" }, tmpDir)).toBeNull()
  })
})

describe("pollUntilNewVersionInstalled and its wait for the update installer", () => {
  const LAUNCH_STDOUT = "Executing: C:\\Users\\runner\\AppData\\Local\\testapp-updater\\pending\\TestApp Setup.exe with args: --updated,/S"
  const APP_PATH = "C:\\Users\\runner\\AppData\\Local\\Programs\\TestApp\\TestApp.exe"
  /** How long a probe launch of the app takes on the clock of the fake timers. */
  const PROBE_MS = 3000

  const tasklistCall = (imageNames: Array<string>) => `tasklist: ${imageNames.join(", ") || "-"}`

  /**
   * A host on `platform` where the n-th tasklist call lists the image names `snapshots[n]` (the last one from then on) next to the app
   * (which the installer starts again with --force-run) and some others, and the n-th probe of the app (the last one from then on) takes
   * PROBE_MS and fails with `probes[n]` when it is an error, else exits and reports it as its version (exits with code 1 and no version when
   * it is undefined). Returns the record of the tasklist calls and the probes, in order.
   */
  function fakeHost(platform: NodeJS.Platform, snapshots: Array<Array<string>>, probes: Array<string | undefined | Error>): Array<string> {
    Object.defineProperty(process, "platform", { ...realPlatform, value: platform })
    // the sleeps between the tasklist calls and between the probes, and the clock that times them
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] })
    const record: Array<string> = []
    let tasklistCalls = 0
    vi.mocked(execFileSync).mockImplementation((file: string) => {
      if (file !== "tasklist") {
        throw new Error(`Unexpected execFileSync of ${file}`)
      }
      const imageNames = snapshots[Math.min(tasklistCalls++, snapshots.length - 1)]
      record.push(tasklistCall(imageNames))
      return ["System Idle Process", "explorer.exe", "TestApp.exe", ...imageNames].map((imageName, pid) => `"${imageName}","${pid}","Console","1","1,024 K"\r\n`).join("")
    })
    let probeCalls = 0
    vi.mocked(launchAndWaitForQuit).mockImplementation(async () => {
      record.push("probe")
      vi.setSystemTime(Date.now() + PROBE_MS)
      const probe = probes[Math.min(probeCalls++, probes.length - 1)]
      if (probe instanceof Error) {
        throw probe
      }
      return probe == null
        ? { version: undefined, exitCode: 1, stdout: "", stderr: "the app crashed", assert: async fn => fn() }
        : { version: probe, exitCode: 0, stdout: `APP_VERSION: ${probe}`, stderr: "", assert: async fn => fn() }
    })
    return record
  }

  /** Polls for 1.0.1, with the clock of the fake timers run until the poll is done; resolves with its error, null when it passed. */
  async function poll(expect: ExpectStatic, appPath: string, vm?: VmManager): Promise<Error | null> {
    const polled = pollUntilNewVersionInstalled(expect, {
      appPath,
      vm,
      updateConfigPath: "",
      packageManagerToTest: "",
      expectedVersion: "1.0.1",
      launchStdout: LAUNCH_STDOUT,
    }).then(
      () => null,
      (error: Error) => error
    )
    await vi.runAllTimersAsync()
    return await polled
  }

  /** The install directory of a test, with an app in it and, with `installLog`, the install.log of a log-enabled installer. */
  async function installDirWithApp(tmpDir: TmpDir, installLog: string | null): Promise<string> {
    const installDir = await tmpDir.getTempDir({ prefix: "TestApp" })
    await outputFile(path.join(installDir, "TestApp.exe"), "")
    if (installLog != null) {
      // as a Unicode NSIS (the default) writes it: UTF-16LE without a BOM
      await outputFile(path.join(installDir, "install.log"), Buffer.from(installLog, "utf16le"))
    }
    return installDir
  }

  /** What the failure of a poll names about the install directory `installDir` and the update launch after `installLog`. */
  const describedUpdate = (installDir: string, installLog: Array<string>) => [
    `Install directory ${installDir}:`,
    "  TestApp.exe: present",
    "  Uninstall TestApp.exe: absent",
    "  resources\\package-type: absent",
    ...installLog,
    "Stdout of the update launch:",
    LAUNCH_STDOUT,
  ]

  test.for([
    { name: "the update installer runs", snapshots: [[NSIS_INSTALLER_IMAGE_NAME], [NSIS_INSTALLER_IMAGE_NAME], []] },
    // an update that needs administrator rights: elevate.exe starts its installer and exits
    { name: "elevate.exe or the installer it starts runs", snapshots: [[ELEVATE_IMAGE_NAME], [NSIS_INSTALLER_IMAGE_NAME], []] },
  ])("on native Windows, no probe starts while $name", async ({ snapshots }, { expect }) => {
    const record = fakeHost("win32", snapshots, ["1.0.1"])
    expect(await poll(expect, APP_PATH)).toBeNull()
    expect(record).toEqual([...snapshots.map(tasklistCall), "probe"])
  })

  test.for([
    {
      name: "the installer ran a copy of the old version's uninstaller",
      snapshots: [[NSIS_INSTALLER_IMAGE_NAME], [NSIS_INSTALLER_IMAGE_NAME, OLD_UNINSTALLER_IMAGE_NAME], []],
      waitMs: 2000,
      seen: [
        "  TestApp Setup.exe: last seen running 1000 ms after the wait began",
        "  elevate.exe: not seen running",
        "  old-uninstaller.exe: last seen running 1000 ms after the wait began",
        "  Uninstall TestApp.exe: not seen running",
      ],
      installLog: "Rename failed\r\n",
    },
    {
      // installUtil.nsh runs it in place when its copy does not start
      name: "the installer ran the old version's uninstaller in place",
      snapshots: [[NSIS_INSTALLER_IMAGE_NAME], [NSIS_INSTALLER_IMAGE_NAME, UNINSTALLER_IMAGE_NAME], []],
      waitMs: 2000,
      seen: [
        "  TestApp Setup.exe: last seen running 1000 ms after the wait began",
        "  elevate.exe: not seen running",
        "  old-uninstaller.exe: not seen running",
        "  Uninstall TestApp.exe: last seen running 1000 ms after the wait began",
      ],
      installLog: "Rename failed\r\n",
    },
    {
      name: "no installer was seen running",
      snapshots: [[]],
      waitMs: 0,
      seen: ["  TestApp Setup.exe: not seen running", "  elevate.exe: not seen running", "  old-uninstaller.exe: not seen running", "  Uninstall TestApp.exe: not seen running"],
      // an installer without nsis.installerDebugLogging
      installLog: null,
    },
  ])(
    "on native Windows, the old version fails the poll at once when $name, naming what the installer did and left",
    async ({ snapshots, waitMs, seen, installLog }, { expect, tmpDir }) => {
      const installDir = await installDirWithApp(tmpDir, installLog)
      const record = fakeHost("win32", snapshots, ["1.0.0"])
      const start = Date.now()
      const error = await poll(expect, path.join(installDir, "TestApp.exe"))
      // one probe, once the installer has exited, and no wait after it
      expect(record).toEqual([...snapshots.map(tasklistCall), "probe"])
      expect(Date.now() - start).toBe(waitMs + PROBE_MS)
      expect(error?.message).toContain(
        [
          "The update did not install: TestApp.exe reports 1.0.0 instead of 1.0.1, and no update installer runs anymore.",
          "Last probe of the app: exit code 0, stdout:",
          "APP_VERSION: 1.0.0",
          "stderr:",
          "",
          "Processes that tasklist listed, polled every second from the end of the update launch on:",
          ...seen,
          ...describedUpdate(installDir, installLog == null ? [] : ["  install.log:", "Rename failed\r", ""]),
        ].join("\n")
      )
    }
  )

  test("on native Windows, a probe that exits without a version once the installer has exited fails the poll at once, naming what it printed", async ({ expect, tmpDir }) => {
    const installDir = await installDirWithApp(tmpDir, null)
    const record = fakeHost("win32", [[NSIS_INSTALLER_IMAGE_NAME], []], [undefined])
    const start = Date.now()
    const error = await poll(expect, path.join(installDir, "TestApp.exe"))
    expect(record).toEqual([tasklistCall([NSIS_INSTALLER_IMAGE_NAME]), tasklistCall([]), "probe"])
    expect(Date.now() - start).toBe(1000 + PROBE_MS)
    expect(error?.message).toContain(
      [
        "The update did not install: TestApp.exe reports no version instead of 1.0.1, and no update installer runs anymore.",
        "Last probe of the app: exit code 1, stdout:",
        "",
        "stderr:",
        "the app crashed",
        "Processes that tasklist listed, polled every second from the end of the update launch on:",
      ].join("\n")
    )
  })

  // a probe that cannot start is retried as before, also once the installer has exited
  test("on native Windows, an app that is missing once the installer has exited is probed until the deadline, and the failure names the spawn error and the app absent", async ({
    expect,
    tmpDir,
  }) => {
    const installDir = await tmpDir.getTempDir({ prefix: "TestApp" })
    const appPath = path.join(installDir, "TestApp.exe")
    const record = fakeHost("win32", [[NSIS_INSTALLER_IMAGE_NAME], []], [Object.assign(new Error(`spawn ${appPath} ENOENT`), { code: "ENOENT", syscall: `spawn ${appPath}` })])
    const start = Date.now()
    const error = await poll(expect, appPath)
    expect(record.filter(it => it === "probe").length).toBeGreaterThan(1)
    expect(Date.now() - start).toBeGreaterThanOrEqual(6 * 60 * 1000)
    expect(error?.message).toContain(
      `The update did not install: TestApp.exe reports no version instead of 1.0.1, and no update installer runs anymore.\nLast probe of the app: spawn ${appPath} ENOENT\n`
    )
    expect(error?.message).toContain(`Install directory ${installDir}:\n  TestApp.exe: absent\n`)
  })

  test("on native Windows, an installer that still runs at the deadline fails the poll there, without a probe, naming what still runs and left", async ({ expect, tmpDir }) => {
    const installDir = await installDirWithApp(tmpDir, null)
    const stillRunning = [NSIS_INSTALLER_IMAGE_NAME, OLD_UNINSTALLER_IMAGE_NAME]
    const record = fakeHost("win32", [stillRunning], ["1.0.1"])
    const start = Date.now()
    const error = await poll(expect, path.join(installDir, "TestApp.exe"))
    // tasklist every second, until a second after the 6 minutes
    expect(record).toEqual(Array(362).fill(tasklistCall(stillRunning)))
    expect(Date.now() - start).toBe(361 * 1000)
    expect(error?.message).toBe(
      ["The update did not install: TestApp Setup.exe, old-uninstaller.exe is still running after 360000 ms.", ...describedUpdate(installDir, [])].join("\n")
    )
  })

  test("on native Windows, the app is still probed when the installer exits right after the deadline", async ({ expect }) => {
    // listed until the deadline, 360 s after the wait began, and gone a second later
    const record = fakeHost("win32", [...Array<Array<string>>(361).fill([NSIS_INSTALLER_IMAGE_NAME]), []], ["1.0.1"])
    expect(await poll(expect, APP_PATH)).toBeNull()
    expect(record.slice(-3)).toEqual([tasklistCall([NSIS_INSTALLER_IMAGE_NAME]), tasklistCall([]), "probe"])
  })

  test.for<{ name: string; platform: NodeJS.Platform; vm: VmManager | undefined }>([
    { name: "on macOS and Linux", platform: "linux", vm: undefined },
    { name: "in a Windows VM", platform: "win32", vm: new ScriptedVm() },
  ])("$name, the app is probed every 5 s until it reports the new version, with no wait for an installer", async ({ platform, vm }, { expect }) => {
    const record = fakeHost(platform, [[]], ["1.0.0", "1.0.1"])
    const start = Date.now()
    expect(await poll(expect, APP_PATH, vm)).toBeNull()
    expect(record).toEqual(["probe", "probe"])
    expect(Date.now() - start).toBe(PROBE_MS + 5000 + PROBE_MS)
  })

  test("waitForWindowsProcessExit waits for a single image name, as its other callers pass it", async ({ expect }) => {
    const record = fakeHost("win32", [[NSIS_INSTALLER_IMAGE_NAME], []], [])
    const waited = waitForWindowsProcessExit(NSIS_INSTALLER_IMAGE_NAME)
    await vi.runAllTimersAsync()
    expect(await waited).toEqual(new Map([[NSIS_INSTALLER_IMAGE_NAME, 0]]))
    expect(record).toEqual([tasklistCall([NSIS_INSTALLER_IMAGE_NAME]), tasklistCall([])])
  })
})

describe("installs and uninstalls on native Windows", () => {
  const uninstallerOf = (localAppData: string) => path.join(localAppData, "Programs", "TestApp", "Uninstall TestApp.exe")
  // the errors of execFileSync for a program that exited with code 2, and for one that it ended at its timeout
  const exitedWith2 = () => Object.assign(new Error("Command failed"), { status: 2, signal: null })
  const timedOut = () => Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT", status: null, signal: "SIGTERM" })

  test.for([
    {
      name: "the installer of installWindowsNative",
      error: exitedWith2,
      hasUninstaller: false,
      run: (installerDir: string) => installWindowsNative(installerDir, false),
      failed: (installerDir: string) => `${path.join(installerDir, NSIS_INSTALLER_IMAGE_NAME)} /S failed with status 2`,
    },
    {
      // the message keeps the code that vitest-network-retry-runner.ts retries the test on
      name: "the installer of installWindowsNative at its timeout",
      error: timedOut,
      hasUninstaller: false,
      run: (installerDir: string) => installWindowsNative(installerDir, false),
      failed: (installerDir: string) => `${path.join(installerDir, NSIS_INSTALLER_IMAGE_NAME)} /S failed with status ETIMEDOUT`,
    },
    {
      name: "the uninstaller of the previous install, which installWindowsNative runs first",
      error: exitedWith2,
      hasUninstaller: true,
      run: (installerDir: string) => installWindowsNative(installerDir, false),
      failed: (_installerDir: string, localAppData: string) => `${uninstallerOf(localAppData)} /S /C exit failed with status 2`,
    },
    {
      name: "the uninstaller of resetWindowsNativeInstall",
      error: exitedWith2,
      hasUninstaller: true,
      run: () => resetWindowsNativeInstall(NSIS_INSTALLER_IMAGE_NAME),
      failed: (_installerDir: string, localAppData: string) => `${uninstallerOf(localAppData)} /S /C exit failed with status 2`,
    },
    {
      name: "the uninstaller of cleanupWindowsNative",
      error: exitedWith2,
      hasUninstaller: false,
      run: () => cleanupWindowsNative(false),
      failed: (_installerDir: string, localAppData: string) => `${uninstallerOf(localAppData)} /S /C exit failed with status 2`,
    },
  ])("a failure of $name names it, its exit status and how long it ran", async ({ error, hasUninstaller, run, failed }, { expect, tmpDir }) => {
    const localAppData = await tmpDir.getTempDir({ prefix: "LocalAppData" })
    vi.stubEnv("LOCALAPPDATA", localAppData)
    if (hasUninstaller) {
      await outputFile(uninstallerOf(localAppData), "")
    }
    const installerDir = await tmpDir.getTempDir({ prefix: "installer" })
    const failure = error()
    // no installer to stop (taskkill fails), and the installer or uninstaller fails after 1.5 s
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.mocked(execSync).mockImplementation(() => {
      throw new Error("taskkill: no such process")
    })
    vi.mocked(execFileSync).mockImplementation((file: string) => {
      if (file === "taskkill") {
        throw new Error("taskkill: no such process")
      }
      vi.setSystemTime(Date.now() + 1500)
      throw failure
    })

    await expect(run(installerDir)).rejects.toMatchObject({ message: `${failed(installerDir, localAppData)} after 1500 ms`, cause: failure })
  })

  test("installWindowsNative removes the install.log that a log-enabled uninstaller left, after it ran and before the installer runs", async ({ expect, tmpDir }) => {
    const localAppData = await tmpDir.getTempDir({ prefix: "LocalAppData" })
    vi.stubEnv("LOCALAPPDATA", localAppData)
    const installLog = path.join(localAppData, "Programs", "TestApp", "install.log")
    await outputFile(uninstallerOf(localAppData), "")
    const installerDir = await tmpDir.getTempDir({ prefix: "installer" })
    // the wait after the uninstaller
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    vi.mocked(execSync).mockImplementation(() => {
      throw new Error("taskkill: no such process")
    })
    const installLogAtInstall: Array<boolean> = []
    vi.mocked(execFileSync).mockImplementation((file: string) => {
      if (file === uninstallerOf(localAppData)) {
        // a log-enabled uninstaller logs to it and leaves it in the install directory
        outputFileSync(installLog, "an earlier test's log")
      } else {
        installLogAtInstall.push(existsSync(installLog))
      }
      return Buffer.alloc(0)
    })

    const installed = installWindowsNative(installerDir, false)
    let done = false
    void installed.then(
      () => (done = true),
      () => (done = true)
    )
    // the fake timers, until it is done: a removal of real files can come before or after its wait
    while (!done) {
      await vi.runAllTimersAsync()
      await new Promise(resolve => setImmediate(resolve))
    }
    expect(await installed).toBe(path.join(localAppData, "Programs", "TestApp", "TestApp.exe"))
    expect(installLogAtInstall).toEqual([false])
  })
})
