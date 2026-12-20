import { CancellationToken } from "builder-util-runtime"
import { ElectronHttpExecutor } from "electron-updater/src/electronHttpExecutor"
import { downloadMacZip, getMacZipCheckpoint } from "electron-updater/src/macZipDownload"
import { createHash } from "crypto"
import { EventEmitter } from "events"
import { mkdir, readFile, readdir, utimes, writeFile } from "fs/promises"
import type { RequestOptions } from "http"
import * as path from "path"
import { PassThrough } from "stream"
import { describe, test } from "vitest"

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
            ...(partial ? { "content-range": behavior === "wrong range" ? "bytes 8193-16383/16384" : "bytes 8192-16383/16384" } : {}),
          },
        })
        request.once("abort", () => response.destroy())
        request.emit("response", response)
        if (online) {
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
    const checkpoint = await getMacZipCheckpoint(cache, asset.info, options)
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
  const options = { cancellationToken: new CancellationToken(), sha512 }
  const checkpoint = await getMacZipCheckpoint(cache, info, options)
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

  expect(await getMacZipCheckpoint(cache, info, options)).toBe(checkpoint)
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
  const checkpoint = await getMacZipCheckpoint(cache, asset.info, options)
  if (checkpoint == null) {
    throw new Error("Expected a checkpoint path")
  }

  await expect(downloadMacZip(executor, asset, destination, options, checkpoint)).rejects.toMatchObject({ code: "ERR_UPDATER_DOWNLOAD_SIZE_MISMATCH" })
  await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" })
  expect(await readdir(path.dirname(checkpoint))).toEqual([])
})
