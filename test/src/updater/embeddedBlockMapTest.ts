import { BlockMapDataHolder, CancellationToken } from "builder-util-runtime"
import { blockMapSizeLimit } from "electron-updater/src/differentialDownloader/DifferentialDownloader"
import { FileWithEmbeddedBlockMapDifferentialDownloader } from "electron-updater/src/differentialDownloader/FileWithEmbeddedBlockMapDifferentialDownloader"
import { buildBlockMap } from "app-builder-lib/src/targets/blockmap/blockmap"
import { createHash } from "crypto"
import { EventEmitter } from "events"
import fsExtra from "fs-extra"
import * as path from "path"
import { PassThrough } from "stream"
import type { TmpDir } from "temp-file"
import { deflateRawSync } from "zlib"
import { afterEach, expect, test, vi } from "vitest"

class TestDownloader extends FileWithEmbeddedBlockMapDifferentialDownloader {
  remoteReads = 0

  constructor(
    oldFile: string,
    private readonly remoteMetadata: Buffer,
    info: Partial<BlockMapDataHolder> = {}
  ) {
    super({ size: remoteMetadata.length, blockMapSize: remoteMetadata.length - 4, sha512: "unused", ...info }, {} as any, {
      oldFile,
      newFile: `${oldFile}.new`,
      newUrl: new URL("https://example.com/update"),
      logger: { info() {}, warn() {}, error() {} },
      requestHeaders: null,
      cancellationToken: new CancellationToken(),
    })
  }

  protected override async readRemoteBytes(): Promise<Buffer> {
    this.remoteReads++
    return this.remoteMetadata
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

const MiB = 1024 * 1024
// a valid embedded blockmap and its 4-byte trailer, as the end of a remote file
const REMOTE_METADATA = Buffer.concat([deflateRawSync(JSON.stringify({ version: "2", files: [] })), Buffer.alloc(4)])

test("closes an old file once when its embedded blockmap is invalid", async ({ tmpDir }) => {
  const oldFile = path.join(await tmpDir.getTempDir({ prefix: "embedded-blockmap-test" }), "old.bin")
  const invalidBlockMap = Buffer.alloc(5)
  invalidBlockMap.writeUInt32BE(1, 1)
  await fsExtra.outputFile(oldFile, invalidBlockMap)

  const compressedBlockMap = deflateRawSync(JSON.stringify({ version: "2", files: [] }))
  const remoteMetadata = Buffer.concat([compressedBlockMap, Buffer.alloc(4)])
  const error = await new TestDownloader(oldFile, remoteMetadata)
    .download()
    .then(() => null)
    .catch(error => error)
  expect(error).toBeInstanceOf(Error)
  expect(error.code).not.toBe("EBADF")
})

test("rejects an embedded blockmap that inflates past the size limit for the file", async ({ tmpDir }) => {
  // still a valid map: a few KB of deflate that inflates just past the 8 MiB limit of a small file
  const inflating = deflateRawSync(Buffer.concat([Buffer.from(JSON.stringify({ version: "2", files: [] })), Buffer.alloc(8 * MiB, " ")]))
  const oldFile = path.join(await tmpDir.getTempDir({ prefix: "embedded-blockmap-test" }), "old.bin")
  const downloader = new TestDownloader(oldFile, Buffer.concat([inflating, Buffer.alloc(4)]))
  await expect(downloader.download()).rejects.toMatchObject({ code: "ERR_UPDATER_INVALID_BLOCKMAP", message: expect.stringContaining("more than the 8388608-byte limit") })
})

test("rejects an old file whose embedded blockmap inflates past the size limit for it", async ({ tmpDir }) => {
  // a small old file (limit: the 8 MiB floor) whose trailer declares a few KB of deflate that inflates just past it
  const inflating = deflateRawSync(Buffer.concat([Buffer.from(JSON.stringify({ version: "2", files: [] })), Buffer.alloc(8 * MiB, " ")]))
  const trailer = Buffer.alloc(4)
  trailer.writeUInt32BE(inflating.length)
  const oldFile = path.join(await tmpDir.getTempDir({ prefix: "embedded-blockmap-test" }), "old.bin")
  await fsExtra.outputFile(oldFile, Buffer.concat([inflating, trailer]))

  await expect(new TestDownloader(oldFile, REMOTE_METADATA).download()).rejects.toMatchObject({
    code: "ERR_UPDATER_INVALID_BLOCKMAP",
    message: expect.stringContaining("more than the 8388608-byte limit"),
  })
})

test.for([
  { name: "zero", info: { blockMapSize: 0 } },
  { name: "negative", info: { blockMapSize: -1 } },
  { name: "not an integer", info: { blockMapSize: 1.5 } },
  { name: "missing", info: { blockMapSize: undefined } },
  { name: "given for a file of unknown size", info: { size: undefined } },
  { name: "given for a file size that is not an integer", info: { size: REMOTE_METADATA.length + 0.5 } },
  { name: "given for a file size past the safe integer range", info: { size: 2 ** 53 } },
  { name: "given for an infinite file size", info: { size: Infinity } },
  { name: "larger than the file", info: { blockMapSize: REMOTE_METADATA.length - 3 } },
  { name: "past the size limit for the file", info: { size: 100 * MiB, blockMapSize: 9 * MiB } },
])("rejects a blockMapSize that is $name before requesting it", async ({ info }) => {
  const downloader = new TestDownloader("unused", REMOTE_METADATA, info)
  await expect(downloader.download()).rejects.toMatchObject({ code: "ERR_UPDATER_INVALID_BLOCKMAP", message: expect.stringMatching(/blockMapSize/) })
  expect(downloader.remoteReads).toBe(0)
})

test("rejects an old file whose embedded blockmap length is larger than the file, without allocating it", async ({ tmpDir }) => {
  const oldFile = path.join(await tmpDir.getTempDir({ prefix: "embedded-blockmap-test" }), "old.bin")
  const trailer = Buffer.alloc(5)
  trailer.writeUInt32BE(0xffffffff, 1)
  await fsExtra.outputFile(oldFile, trailer)
  const allocUnsafe = vi.spyOn(Buffer, "allocUnsafe")

  await expect(new TestDownloader(oldFile, REMOTE_METADATA).download()).rejects.toMatchObject({
    code: "ERR_UPDATER_INVALID_BLOCKMAP",
    message: expect.stringContaining("declares a 4294967295-byte block map"),
  })
  expect(allocUnsafe).not.toHaveBeenCalledWith(0xffffffff)
})

test("rejects an old file whose embedded blockmap fits in the file but is past the size limit for it, without allocating it", async ({ tmpDir }) => {
  const oldFile = path.join(await tmpDir.getTempDir({ prefix: "embedded-blockmap-test" }), "old.bin")
  // an 8 MiB + 8 byte file (limit: the 8 MiB floor) whose trailer declares an 8 MiB + 1 byte map, which the file holds
  const fileSize = 8 * MiB + 8
  const blockMapSize = 8 * MiB + 1
  const trailer = Buffer.alloc(4)
  trailer.writeUInt32BE(blockMapSize)
  await fsExtra.outputFile(oldFile, Buffer.alloc(0))
  await fsExtra.truncate(oldFile, fileSize - trailer.length)
  await fsExtra.appendFile(oldFile, trailer)
  const allocUnsafe = vi.spyOn(Buffer, "allocUnsafe")

  await expect(new TestDownloader(oldFile, REMOTE_METADATA).download()).rejects.toMatchObject({
    code: "ERR_UPDATER_INVALID_BLOCKMAP",
    message: expect.stringContaining(`declares a ${blockMapSize}-byte block map`),
  })
  expect(allocUnsafe).not.toHaveBeenCalledWith(blockMapSize)
})

test("rejects an old file whose trailer declares an empty embedded blockmap", async ({ tmpDir }) => {
  const oldFile = path.join(await tmpDir.getTempDir({ prefix: "embedded-blockmap-test" }), "old.bin")
  await fsExtra.outputFile(oldFile, Buffer.alloc(100))

  await expect(new TestDownloader(oldFile, REMOTE_METADATA).download()).rejects.toMatchObject({
    code: "ERR_UPDATER_INVALID_BLOCKMAP",
    message: expect.stringContaining("declares a 0-byte block map"),
  })
})

test.for([
  { name: "the 8 MiB floor for a small file", fileSize: 1, limit: 8 * MiB },
  { name: "the 8 MiB floor up to a 128 MiB file", fileSize: 128 * MiB, limit: 8 * MiB },
  { name: "size / 16 just above the floor", fileSize: 128 * MiB + 16, limit: 8 * MiB + 1 },
  { name: "size / 16 (rounded up) between the floor and the cap", fileSize: 512 * MiB + 1, limit: 32 * MiB + 1 },
  { name: "size / 16 just below the cap", fileSize: 1024 * MiB - 16, limit: 64 * MiB - 1 },
  { name: "the 64 MiB cap for a 1 GiB file", fileSize: 1024 * MiB, limit: 64 * MiB },
  { name: "the 64 MiB cap for a larger file", fileSize: 4096 * MiB, limit: 64 * MiB },
  { name: "the 64 MiB cap for an unknown size (undefined)", fileSize: undefined, limit: 64 * MiB },
  { name: "the 64 MiB cap for an unknown size (null)", fileSize: null, limit: 64 * MiB },
  { name: "the 64 MiB cap for NaN", fileSize: NaN, limit: 64 * MiB },
  { name: "the 64 MiB cap for zero", fileSize: 0, limit: 64 * MiB },
  { name: "the 64 MiB cap for a negative size", fileSize: -1, limit: 64 * MiB },
])("blockMapSizeLimit is $name", ({ fileSize, limit }) => {
  expect(blockMapSizeLimit(fileSize)).toBe(limit)
})

// the file data in front of the embedded block map, in the old file and in the update
const DATA = Buffer.from("0123456789abcdef0123456789ABCDEF")

/** A v2 block map of one file made of blocks of `sizes` bytes (the checksums stand in for the block digests). */
function oneFileBlockMap(sizes: Array<number>, checksums: Array<string> = sizes.map((_size, index) => `block-${index}`)) {
  return { version: "2", files: [{ name: "file", offset: 0, checksums, sizes }] }
}

/** `blockMap` as electron-builder appends it to a file: deflated JSON, then its length in 4 bytes (big endian). */
function embedded(blockMap: unknown): Buffer {
  const compressed = deflateRawSync(JSON.stringify(blockMap))
  const length = Buffer.alloc(4)
  length.writeUInt32BE(compressed.length)
  return Buffer.concat([compressed, length])
}

async function oldFileWith(tmpDir: TmpDir, blockMap: unknown): Promise<string> {
  const oldFile = path.join(await tmpDir.getTempDir({ prefix: "embedded-blockmap-test" }), "old.bin")
  await fsExtra.outputFile(oldFile, Buffer.concat([DATA, embedded(blockMap)]))
  return oldFile
}

/** The downloader of an update made of DATA and `blockMap`, with the size and blockMapSize its manifest declares. */
function updateWith(oldFile: string, blockMap: unknown, sha512 = "unused"): TestDownloader {
  const metadata = embedded(blockMap)
  return new TestDownloader(oldFile, metadata, { size: DATA.length + metadata.length, blockMapSize: metadata.length - 4, sha512 })
}

const oneFile = (fields: object) => ({ version: "2", files: [{ name: "file", offset: 0, ...fields }] })

const MALFORMED_BLOCK_MAPS = [
  { name: "checksums that are an object with a length", blockMap: oneFile({ checksums: { length: 200_000 }, sizes: {} }) },
  { name: "checksums that are a string", blockMap: oneFile({ checksums: "x".repeat(1000), sizes: [DATA.length] }) },
  { name: "checksums that are a string as long as its sizes", blockMap: oneFile({ checksums: "x", sizes: [DATA.length] }) },
  { name: "checksums that are an object with the length of its sizes", blockMap: oneFile({ checksums: { length: 1 }, sizes: [DATA.length] }) },
  { name: "no sizes", blockMap: oneFile({ checksums: ["a"] }) },
  { name: "fewer sizes than checksums", blockMap: oneFile({ checksums: ["a", "b"], sizes: [DATA.length] }) },
  { name: "a size that is a string", blockMap: oneFile({ checksums: ["a"], sizes: [String(DATA.length)] }) },
  { name: "a negative size", blockMap: oneFile({ checksums: ["a", "b"], sizes: [DATA.length + 8, -8] }) },
  { name: "files that are not an array", blockMap: { version: "2", files: { 0: oneFileBlockMap([DATA.length]).files[0] } } },
  { name: "a file that is not an object", blockMap: { version: "2", files: [null] } },
]

test.for(MALFORMED_BLOCK_MAPS)("rejects an update whose embedded block map has $name, before planning", async ({ blockMap }, { tmpDir }) => {
  const oldFile = await oldFileWith(tmpDir, oneFileBlockMap([DATA.length]))
  await expect(updateWith(oldFile, blockMap).download()).rejects.toMatchObject({
    code: "ERR_UPDATER_INVALID_BLOCKMAP",
    message: expect.stringContaining("embedded block map of the update"),
  })
})

test.for(MALFORMED_BLOCK_MAPS)("rejects an old file whose embedded block map has $name, before planning", async ({ blockMap }, { tmpDir }) => {
  const oldFile = await oldFileWith(tmpDir, blockMap)
  await expect(updateWith(oldFile, oneFileBlockMap([DATA.length])).download()).rejects.toMatchObject({
    code: "ERR_UPDATER_INVALID_BLOCKMAP",
    message: expect.stringContaining(`embedded block map of "${oldFile}"`),
  })
})

test.for([
  { name: "before", sizes: [DATA.length - 8] },
  { name: "past", sizes: [DATA.length, 8] },
])("rejects an update whose embedded block map ends $name the start of the block map", async ({ sizes }, { tmpDir }) => {
  const oldFile = await oldFileWith(tmpDir, oneFileBlockMap([DATA.length]))
  await expect(updateWith(oldFile, oneFileBlockMap(sizes)).download()).rejects.toMatchObject({
    code: "ERR_UPDATER_INVALID_BLOCKMAP",
    message: expect.stringContaining(`its blocks end at ${sizes.reduce((sum, size) => sum + size, 0)}`),
  })
})

test.for([
  { name: "before", sizes: [DATA.length - 8] },
  { name: "past", sizes: [DATA.length, 8] },
])("rejects an old file whose embedded block map ends $name the start of the block map", async ({ sizes }, { tmpDir }) => {
  const oldFile = await oldFileWith(tmpDir, oneFileBlockMap(sizes))
  await expect(updateWith(oldFile, oneFileBlockMap([DATA.length])).download()).rejects.toMatchObject({
    code: "ERR_UPDATER_INVALID_BLOCKMAP",
    message: expect.stringContaining(`its blocks end at ${sizes.reduce((sum, size) => sum + size, 0)}`),
  })
})

test("downloads an update whose embedded block map describes its data, copying the blocks the old file has", async ({ tmpDir }) => {
  // the blocks are the same in both files: the plan copies the data from the old file and adds the update's own block map
  const blockMap = oneFileBlockMap([8, 24])
  const oldFile = await oldFileWith(tmpDir, blockMap)
  const update = Buffer.concat([DATA, embedded(blockMap)])
  const downloader = updateWith(oldFile, blockMap, createHash("sha512").update(update).digest("base64"))

  await downloader.download()

  expect((await fsExtra.readFile(`${oldFile}.new`)).equals(update)).toBe(true)
})

/** The outcome of `promise` (its value, or what it rejects with), or "pending" when it has not settled within `ms`. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const pending = new Promise<string>(resolve => (timer = setTimeout(() => resolve("pending"), ms)))
  try {
    return await Promise.race([
      promise.then(
        value => value,
        (error: unknown) => error
      ),
      pending,
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * An HTTP executor that answers every range request with a 206 for the requested range; `respond` writes its body. Records the
 * requested ranges and the aborted requests.
 */
function rangeExecutor(respond: (response: PassThrough, start: number, endInclusive: number) => void) {
  const requests = { ranges: new Array<string>(), aborts: 0 }
  const httpExecutor = {
    createRequest: (options: { headers: Record<string, string> }, callback: (response: unknown) => void) =>
      Object.assign(new EventEmitter(), {
        end: () => {
          const range = options.headers.range
          requests.ranges.push(range)
          const [start, endInclusive] = range.substring("bytes=".length).split("-").map(Number)
          const response = Object.assign(new PassThrough(), { statusCode: 206, headers: { "content-range": `bytes ${start}-${endInclusive}/*` } })
          callback(response)
          respond(response, start, endInclusive)
        },
        abort: () => requests.aborts++,
      }),
    addErrorAndTimeoutHandlers: () => {},
    addRedirectHandlers: () => {},
  }
  return { httpExecutor: httpExecutor as any, requests }
}

function downloaderOf(info: BlockMapDataHolder, httpExecutor: any, oldFile: string, newFile: string): FileWithEmbeddedBlockMapDifferentialDownloader {
  return new FileWithEmbeddedBlockMapDifferentialDownloader(info, httpExecutor, {
    oldFile,
    newFile,
    newUrl: new URL("https://example.com/update"),
    logger: { info() {}, warn() {}, error() {} },
    requestHeaders: null,
    cancellationToken: new CancellationToken(),
  })
}

test("downloads an update built with an embedded block map from the old file and the ranges that changed", async ({ tmpDir }) => {
  const dir = await tmpDir.getTempDir({ prefix: "embedded-blockmap-test" })
  // deterministic content, so that the content-defined chunker cuts the same blocks in both files outside the change
  const oldData = Buffer.alloc(512 * 1024)
  for (let i = 0, x = 1; i < oldData.length; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    oldData[i] = x >> 16
  }
  const newData = Buffer.from(oldData)
  newData.fill(0x55, 200 * 1024, 210 * 1024)
  const oldFile = path.join(dir, "old.bin")
  const builtUpdate = path.join(dir, "update.bin")
  await fsExtra.outputFile(oldFile, oldData)
  await fsExtra.outputFile(builtUpdate, newData)
  await buildBlockMap(oldFile, "deflate")
  const info = await buildBlockMap(builtUpdate, "deflate")
  const update = await fsExtra.readFile(builtUpdate)
  const { httpExecutor, requests } = rangeExecutor((response, start, endInclusive) => response.end(update.subarray(start, endInclusive + 1)))
  const newFile = path.join(dir, "new.bin")

  await downloaderOf(info, httpExecutor, oldFile, newFile).download()

  expect((await fsExtra.readFile(newFile)).equals(update)).toBe(true)
  // the embedded block map of the update, then the changed blocks only
  const requestedBytes = requests.ranges.reduce((sum, range) => {
    const [start, endInclusive] = range.substring("bytes=".length).split("-").map(Number)
    return sum + endInclusive + 1 - start
  }, 0)
  expect(requestedBytes).toBeLessThan(update.length / 4)
})

test("fails reading the embedded block map of the update once the answer carries more than the requested range, and aborts the request", async () => {
  // one byte more than the range, on a response that stays open
  const { httpExecutor, requests } = rangeExecutor((response, start, endInclusive) => response.write(Buffer.alloc(endInclusive - start + 2)))
  const downloader = downloaderOf({ size: 1000, blockMapSize: 100, sha512: "unused" }, httpExecutor, "unused", "unused")

  expect(await settledWithin(downloader.download(), 2000)).toMatchObject({ code: "ERR_UPDATER_DOWNLOAD_SIZE_EXCEEDED" })
  expect(requests.aborts).toBe(1)
})
