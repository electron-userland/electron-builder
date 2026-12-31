import { CancellationToken } from "builder-util-runtime"
import { MacUpdater } from "electron-updater/src/MacUpdater"
import { ElectronHttpExecutor } from "electron-updater/src/electronHttpExecutor"
import { downloadMacZip, getMacZipCheckpoint } from "electron-updater/src/macZipDownload"
import { createHash } from "crypto"
import { EventEmitter } from "events"
import { mkdir, readFile, readdir, utimes, writeFile } from "fs/promises"
import type { RequestOptions } from "http"
import * as path from "path"
import { PassThrough } from "stream"
import { describe, test, vi } from "vitest"
import { mockForNodeRequire } from "vitest-mock-commonjs"
import { TestAppAdapter } from "../helpers/TestAppAdapter.js"

const prefix = Buffer.alloc(8192, 1)
const suffix = Buffer.alloc(8192, 2)
const zip = Buffer.concat([prefix, suffix])

class StalledZipExecutor extends ElectronHttpExecutor {
  readonly ranges: Array<unknown> = []
  online = false

  constructor(private readonly behavior: string) {
    super(undefined, { crossOriginHeaderPolicy: () => ({}) })
  }

  override addErrorAndTimeoutHandlers(request: Electron.ClientRequest, reject: (error: Error) => void): void {
    super.addErrorAndTimeoutHandlers(request, reject, 250)
  }

  protected override createNetRequest(options: RequestOptions, callback: (response: unknown) => void): Electron.ClientRequest {
    const range = options.headers && "Range" in options.headers ? options.headers.Range : undefined
    this.ranges.push(range)
    const request = new EventEmitter()
    const abort = () => request.emit("abort")
    const online = this.online
    const behavior = this.behavior
    request.on("response", callback)
    const end = () => {
      setImmediate(() => {
        const partial = range === "bytes=8192-" && behavior !== "ignored"
        const body = !partial
          ? zip
          : behavior === "corrupt"
            ? Buffer.alloc(suffix.length, 3)
            : behavior === "oversized"
              ? Buffer.concat([suffix, Buffer.from([0])])
              : behavior === "short"
                ? suffix.subarray(0, -1)
                : suffix
        const response = Object.assign(new PassThrough(), {
          statusCode: partial ? (behavior === "rejected" ? 416 : 206) : 200,
          headers: {
            "content-length": String(body.length),
            ...(partial && behavior === "wrong sha2" ? { "X-Checksum-Sha2": "incorrect" } : {}),
            ...(partial ? { "content-range": behavior === "wrong range" ? "bytes 8193-16383/16384" : "bytes 8192-16383/16384" } : {}),
          },
        })
        request.once("abort", () => response.destroy())
        request.emit("response", response)
        if (behavior === "reset") {
          response.write(prefix)
          setImmediate(() => request.emit("error", Object.assign(new Error("Connection reset"), { code: "ECONNRESET" })))
        } else if (online) {
          response.end(body)
        } else {
          response.write(prefix)
        }
      })
    }
    return Object.assign(request, { end, abort }) as unknown as Electron.ClientRequest
  }
}

describe.each(["valid", "ignored", "rejected", "wrong range", "oversized", "short", "corrupt"])("macOS ZIP retry with %s range response", behavior => {
  test("keeps the ZIP prefix on timeout and verifies the finished file on retry", async ({ tmpDir, expect }) => {
    const cache = await tmpDir.getTempDir({ prefix: "mac-zip-retry" })
    const destination = path.join(cache, "Orca.zip")
    const sha512 = createHash("sha512")
      .update(zip)
      .digest(behavior === "valid" ? "hex" : "base64")
    const asset = { url: new URL("https://example.com/Orca.zip"), info: { url: "Orca.zip", size: zip.length, sha512 } }
    const executor = new StalledZipExecutor(behavior)
    const options = { cancellationToken: new CancellationToken(), sha512, maxSize: zip.length }
    const checkpoint = await getMacZipCheckpoint(cache, asset.info)
    if (checkpoint == null) {
      throw new Error("Expected a checkpoint path")
    }

    await expect(downloadMacZip(executor, asset, destination, options, checkpoint)).rejects.toMatchObject({ code: "ERR_UPDATER_REQUEST_TIMEOUT" })
    expect(executor.ranges).toEqual([undefined])
    expect(await readFile(checkpoint)).toEqual(prefix)
    expect(await readdir(path.dirname(checkpoint))).toEqual([path.basename(checkpoint)])
    await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" })

    executor.online = true
    await downloadMacZip(executor, asset, destination, options, checkpoint)
    expect(executor.ranges).toEqual(behavior === "valid" ? [undefined, "bytes=8192-"] : [undefined, "bytes=8192-", undefined])
    expect(await readFile(destination)).toEqual(zip)
    expect(await readdir(path.dirname(checkpoint))).toEqual([])
  })
})

test("removes expired checkpoints before selecting a download", async ({ tmpDir, expect }) => {
  const cache = await tmpDir.getTempDir({ prefix: "mac-zip-expired" })
  const sha512 = createHash("sha512").update(zip).digest("base64")
  const info = { url: "Orca.zip", sha512, size: zip.length }
  const checkpoint = await getMacZipCheckpoint(cache, info)
  if (checkpoint == null) {
    throw new Error("Expected a checkpoint path")
  }
  const directory = path.dirname(checkpoint)
  const fresh = path.join(directory, `${"f".repeat(64)}.part`)
  await mkdir(directory, { recursive: true })
  await writeFile(checkpoint, prefix)
  await writeFile(fresh, suffix)
  const expired = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
  await utimes(checkpoint, expired, expired)

  expect(await getMacZipCheckpoint(cache, info)).toBe(checkpoint)
  expect(await readdir(directory)).toEqual([path.basename(fresh)])
})

test("rejects a fresh ZIP with a correct digest but an inconsistent published size", async ({ tmpDir, expect }) => {
  const cache = await tmpDir.getTempDir({ prefix: "mac-zip-size" })
  const destination = path.join(cache, "Orca.zip")
  const sha512 = createHash("sha512").update(zip).digest("base64")
  const size = zip.length + 1
  const asset = { url: new URL("https://example.com/Orca.zip"), info: { url: "Orca.zip", size, sha512 } }
  const executor = new StalledZipExecutor("valid")
  executor.online = true
  const options = { cancellationToken: new CancellationToken(), sha512, maxSize: size }
  const checkpoint = await getMacZipCheckpoint(cache, asset.info)
  if (checkpoint == null) {
    throw new Error("Expected a checkpoint path")
  }

  await expect(downloadMacZip(executor, asset, destination, options, checkpoint)).rejects.toMatchObject({ code: "ERR_UPDATER_DOWNLOAD_SIZE_MISMATCH" })
  await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" })
  expect(await readdir(path.dirname(checkpoint))).toEqual([])
})

test("removes abandoned ZIP work directories but keeps recent downloads and unrelated entries", async ({ tmpDir, expect }) => {
  const cache = await tmpDir.getTempDir({ prefix: "mac-zip-abandoned" })
  const directory = path.join(cache, "mac-zip-partials")
  const expired = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
  for (const name of ["download-Ab1234", "download-Active", "download-Recent", "download-unrelated", "download-Empty1"]) {
    const work = path.join(directory, name)
    await mkdir(work, { recursive: true })
    if (name !== "download-Empty1") {
      const partial = path.join(work, "update.zip")
      await writeFile(partial, prefix)
      if (name !== "download-Active") {
        await utimes(partial, expired, expired)
      }
    }
    if (name !== "download-Recent") {
      await utimes(work, expired, expired)
    }
  }

  await getMacZipCheckpoint(cache, { url: "Orca.zip", size: zip.length, sha512: createHash("sha512").update(zip).digest("base64") })
  expect((await readdir(directory)).sort()).toEqual(["download-Active", "download-Recent", "download-unrelated"])
  expect(await readFile(path.join(directory, "download-Active", "update.zip"))).toEqual(prefix)
})

test("MacUpdater retries the timed-out full ZIP without fetching a second blockmap", async ({ tmpDir, expect }) => {
  const root = await tmpDir.getTempDir({ prefix: "mac-zip-blockmap" })
  const cache = path.join(root, "cache")
  await mkdir(cache, { recursive: true })
  await writeFile(path.join(cache, "update.zip"), "previous ZIP")
  const config = path.join(root, "app-update.yml")
  await writeFile(config, JSON.stringify({ provider: "generic", url: "https://example.com/", updaterCacheDirName: "cache" }))
  const executor = new StalledZipExecutor("valid")
  const sha512 = createHash("sha512").update(zip).digest("base64")
  vi.spyOn(executor, "request").mockResolvedValue(JSON.stringify({ version: "2.0.0", files: [{ url: "Orca-2.0.0.zip", size: zip.length, sha512 }] }))
  const blockmaps = vi.spyOn(executor, "downloadToBuffer").mockRejectedValue(new Error("Blockmap unavailable"))
  mockForNodeRequire("electron", { autoUpdater: Object.assign(new EventEmitter(), { setFeedURL: vi.fn() }) })
  const updater = new MacUpdater(undefined, new TestAppAdapter("1.0.0", root))
  Object.assign(updater, { httpExecutor: executor })
  updater.updateConfigPath = config
  updater.crossOriginHeaders = () => []
  updater.logger = null
  updater.autoDownload = false
  updater.autoInstallEvent = "manual"
  try {
    await updater.checkForUpdates()
    await expect(updater.downloadUpdate()).rejects.toMatchObject({ code: "ERR_UPDATER_REQUEST_TIMEOUT" })
    expect(blockmaps).toHaveBeenCalledTimes(1)
    expect(blockmaps.mock.calls[0][0].pathname).toMatch(/\.blockmap$/)
    expect(await readFile(path.join(cache, "update.zip"), "utf8")).toBe("previous ZIP")

    executor.online = true
    const result = await updater.downloadUpdate()
    expect(blockmaps).toHaveBeenCalledTimes(1)
    expect(executor.ranges).toEqual([undefined, "bytes=8192-"])
    expect(await readFile(result.updateFile)).toEqual(zip)
  } finally {
    ;(updater as any).closeServerIfExists()
  }
})

describe.each(["valid", "wrong sha2"])("macOS ZIP retry with sha512, sha2 and a %s range response", behavior => {
  test("checks the header and verifies the assembled ZIP", async ({ tmpDir, expect }) => {
    const cache = await tmpDir.getTempDir({ prefix: "mac-zip-legacy" })
    const destination = path.join(cache, "Orca.zip")
    const sha512 = createHash("sha512").update(zip).digest("base64")
    const sha2 = createHash("sha256").update(zip).digest("hex")
    const asset = { url: new URL("https://example.com/Orca.zip"), info: { url: "Orca.zip", size: zip.length, sha512, sha2 } }
    const options = { cancellationToken: new CancellationToken(), sha512, sha2, maxSize: zip.length }
    const checkpoint = await getMacZipCheckpoint(cache, asset.info)
    if (checkpoint == null) {
      throw new Error("Expected a checkpoint path")
    }
    await mkdir(path.dirname(checkpoint), { recursive: true })
    await writeFile(checkpoint, prefix)
    const executor = new StalledZipExecutor(behavior)
    executor.online = true
    const download = downloadMacZip(executor, asset, destination, options, checkpoint)
    if (behavior === "valid") {
      await download
      expect(await readFile(destination)).toEqual(zip)
    } else {
      await expect(download).rejects.toThrow("X-Checksum-Sha2")
      await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" })
    }
    expect(executor.ranges).toEqual(["bytes=8192-"])
  })
})

test("does not checkpoint a connection reset", async ({ tmpDir, expect }) => {
  const cache = await tmpDir.getTempDir({ prefix: "mac-zip-reset" })
  const sha512 = createHash("sha512").update(zip).digest("base64")
  const asset = { url: new URL("https://example.com/Orca.zip"), info: { url: "Orca.zip", size: zip.length, sha512 } }
  const checkpoint = await getMacZipCheckpoint(cache, asset.info)
  const executor = new StalledZipExecutor("reset")
  const options = { cancellationToken: new CancellationToken(), sha512, maxSize: zip.length }
  await expect(downloadMacZip(executor, asset, path.join(cache, "Orca.zip"), options, checkpoint)).rejects.toMatchObject({ code: "ECONNRESET" })
  expect(await readdir(path.join(cache, "mac-zip-partials"))).toEqual([])
})
