import { blake2b } from "@noble/hashes/blake2.js"
import { CancellationError, CancellationToken } from "builder-util-runtime"
import {
  blockMapV3Size,
  decodeBlockMapV3,
  GROUP_SIZE,
  groupEntryRanges,
  groupTableStart,
  isBlockMapV3,
  RECORD_SIZE,
  recordRangeOfGroup,
  recordsStart,
  SUPER_SIZE,
  superHashOfGroups,
} from "builder-util-runtime/out/blockMapV3"
import {
  coalesce,
  COALESCE_GAP_BYTES,
  fetchBlockMapV3,
  FIRST_RANGE_SIZE,
  firstRangeSize,
  GROUP_TABLE_PREFETCH_LIMIT,
  MAX_RANGES_PER_REQUEST,
  MIN_FIRST_RANGE_SIZE,
  parseMultipartByteRanges,
  SINGLE_RANGE_COALESCE_GAP_BYTES,
  SINGLE_RANGE_CONCURRENCY,
  verifyBlockMapV3,
} from "electron-updater/src/differentialDownloader/blockMapV3Fetcher"
import { ElectronHttpExecutor } from "electron-updater/src/electronHttpExecutor"
import { EventEmitter } from "events"
import * as http from "http"
import { AddressInfo } from "net"
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest"
import { gzipSync } from "zlib"
import { BlockInput, encodeBlockMapV3 } from "../helpers/blockMapV3Encoder"
import { httpExecutor, TestNodeHttpExecutor } from "../helpers/updaterTestUtil"

// Deterministic synthetic blocks: content-derived digests, sizes around a mean (same generator as blockMapV3Test).
function makeBlocks(count: number, seed: number, avgSize = 4096, startOffset = 0): Array<BlockInput> {
  const blocks: Array<BlockInput> = []
  let x = seed >>> 0
  let offset = startOffset
  for (let i = 0; i < count; i++) {
    x = (x * 1664525 + 1013904223) >>> 0
    const size = Math.max(64, Math.min(0xffff, avgSize + ((x % (avgSize * 2)) - avgSize) / 2))
    const digest = blake2b(Buffer.from(`block-${seed}-${i}-${x}`), { dkLen: 18 })
    blocks.push({ digest, size: Math.floor(size), offset })
    offset += Math.floor(size)
  }
  return blocks
}

function encode(blocks: Array<BlockInput>): Buffer {
  const fileSize = blocks.reduce((sum, b) => sum + b.size, 0)
  return encodeBlockMapV3(blocks, { fileSize, defaultChunker: { min: 8192, avg: 16384, max: 32768 } })
}

/** Re-offsets blocks after an edit so the group boundary logic sees a consistent stream. */
function reoffset(blocks: Array<BlockInput>): Array<BlockInput> {
  let offset = 0
  return blocks.map(b => {
    const result = { ...b, offset }
    offset += b.size
    return result
  })
}

interface RequestLog {
  method: string
  range: string | null
  status: number
}

interface TestServer {
  url: URL
  requests: Array<RequestLog>
  /** request headers, in the order of `requests` */
  headers: Array<http.IncomingHttpHeaders>
  rangeSupport: boolean
  files: Map<string, Buffer>
  /** name → Location of a 302 answer */
  redirects: Map<string, string>
  /** answers the request instead of the file server when it returns true */
  override: ((req: http.IncomingMessage, res: http.ServerResponse) => boolean) | null
  /** delay of every answer of the file server, so requests sent together are in flight together */
  latencyMs: number
  /** the most requests in flight at the same time since the last reset */
  maxInFlight: number
  close(): Promise<void>
}

function parseRanges(header: string, size: number): Array<[number, number]> | null {
  const m = /^bytes=(.+)$/.exec(header)
  if (m == null) {
    return null
  }
  const ranges: Array<[number, number]> = []
  for (const r of m[1].split(",")) {
    const [s, e] = r.trim().split("-")
    const start = s === "" ? size - parseInt(e, 10) : parseInt(s, 10)
    const end = e === "" ? size - 1 : Math.min(parseInt(e, 10), size - 1)
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end) {
      return null
    }
    ranges.push([start, end])
  }
  return ranges
}

/** Node's client accepts response headers of 16 KB by default, Electron's net about 256 KB. */
class LargeHeaderHttpExecutor extends TestNodeHttpExecutor {
  createRequest(options: any, callback: (response: any) => void): http.ClientRequest {
    return super.createRequest({ ...options, maxHeaderSize: 1024 * 1024 }, callback)
  }
}

/**
 * Stands in for Electron's net ClientRequest with `redirect: "manual"`: the request is sent with Node's http, a 3xx answer is
 * reported as a "redirect" event with the resolved URL (and nothing else happens until the executor aborts the request and
 * sends a new one), any other answer as a "response" event.
 */
class NetLikeRequest extends EventEmitter {
  private real: http.ClientRequest | null = null

  constructor(
    private readonly options: http.RequestOptions,
    private readonly onRedirect: (url: string) => void
  ) {
    super()
  }

  end(): void {
    const { protocol, hostname, port, path: requestPath, headers } = this.options
    this.real = http.request({ protocol, hostname, port, path: requestPath, headers }, response => {
      const status = response.statusCode ?? 0
      const location = response.headers.location
      if (status >= 300 && status < 400 && location != null) {
        response.resume()
        const target = new URL(location, `${protocol}//${hostname}:${port}${requestPath}`).href
        this.onRedirect(target)
        this.emit("redirect", status, "GET", target)
        return
      }
      this.emit("response", response)
    })
    this.real.on("error", e => this.emit("error", e))
    this.real.end()
  }

  abort(): void {
    this.real?.destroy()
    this.emit("abort")
  }
}

/** ElectronHttpExecutor over NetLikeRequest: its own `addRedirectHandlers` follows the redirects, as in an app. */
class NetLikeHttpExecutor extends ElectronHttpExecutor {
  readonly redirects: Array<string> = []

  createRequest(options: http.RequestOptions, callback: (response: any) => void): any {
    const request = new NetLikeRequest(options, url => this.redirects.push(url))
    request.on("response", callback)
    return request
  }
}

/** In-memory file server with single- and multi-range support (206 + Content-Range, 416 when unsatisfiable) and a switch to disable Range support. */
function startServer(): Promise<TestServer> {
  const state: TestServer = {
    url: null as any,
    requests: [],
    headers: [],
    rangeSupport: true,
    files: new Map(),
    redirects: new Map(),
    override: null,
    latencyMs: 0,
    maxInFlight: 0,
    close: null as any,
  }
  let inFlight = 0
  const server = http.createServer((req, res) => {
    inFlight++
    state.maxInFlight = Math.max(state.maxInFlight, inFlight)
    res.on("close", () => inFlight--)
    const name = new URL(req.url!, "http://localhost").pathname.replace(/^\/+/, "")
    const file = state.files.get(name)
    const rangeHeader = req.headers["range"] ?? null
    const log: RequestLog = { method: req.method!, range: rangeHeader, status: 0 }
    state.requests.push(log)
    state.headers.push(req.headers)
    const send = (status: number, headers: http.OutgoingHttpHeaders, body?: Buffer) => {
      log.status = status
      if (state.latencyMs > 0) {
        setTimeout(() => {
          res.writeHead(status, headers)
          res.end(body)
        }, state.latencyMs)
        return
      }
      res.writeHead(status, headers)
      res.end(body)
    }
    if (state.override?.(req, res) === true) {
      log.status = res.statusCode
      return
    }
    const location = state.redirects.get(name)
    if (location != null) {
      send(302, { Location: location })
      return
    }
    if (file == null) {
      send(404, {}, Buffer.from("Not found"))
      return
    }
    if (rangeHeader == null || !state.rangeSupport) {
      send(200, { "Content-Length": file.length, "Content-Type": "application/octet-stream", ...(state.rangeSupport ? { "Accept-Ranges": "bytes" } : {}) }, file)
      return
    }
    const ranges = parseRanges(rangeHeader, file.length)
    if (ranges == null) {
      send(416, { "Content-Range": `bytes */${file.length}` })
      return
    }
    if (ranges.length === 1) {
      const [start, end] = ranges[0]
      send(206, { "Accept-Ranges": "bytes", "Content-Range": `bytes ${start}-${end}/${file.length}`, "Content-Type": "application/octet-stream" }, file.subarray(start, end + 1))
      return
    }
    const boundary = "gc0p4Jq0M2Yt08jU534c0p"
    const parts: Array<Buffer> = []
    ranges.forEach(([start, end], i) => {
      parts.push(Buffer.from(`${i === 0 ? "" : "\r\n"}--${boundary}\r\nContent-Type: application/octet-stream\r\nContent-Range: bytes ${start}-${end}/${file.length}\r\n\r\n`))
      parts.push(file.subarray(start, end + 1))
    })
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`))
    send(206, { "Accept-Ranges": "bytes", "Content-Type": `multipart/byteranges; boundary=${boundary}` }, Buffer.concat(parts))
  })
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      state.url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)
      state.close = () => new Promise<void>(r => server.close(() => r()))
      resolve(state)
    })
  })
}

// a request that is never settled (a redirect nobody follows, an abort that is lost) must fail its test, not wait for the suite's timeout
const GUARD_TIMEOUT = 10_000

describe("blockMapV3Fetcher", () => {
  let server: TestServer
  /** a second origin (another port), e.g. the CDN a feed redirects to */
  let cdn: TestServer
  beforeAll(async () => {
    server = await startServer()
    cdn = await startServer()
  })
  afterAll(async () => {
    await server.close()
    await cdn.close()
  })

  // ~400 groups of ~32 blocks in ~25 super-groups
  const OLD_BLOCKS = makeBlocks(400 * 32, 1)
  const OLD = encode(OLD_BLOCKS)
  const oldMap = decodeBlockMapV3(OLD)

  function fetchWith(
    name: string,
    old: Buffer | null,
    isUseMultipleRangeRequest?: boolean,
    extra: {
      expectedFileSize?: number
      requestHeaders?: http.OutgoingHttpHeaders
      httpExecutor?: TestNodeHttpExecutor | ElectronHttpExecutor
      cancellationToken?: CancellationToken
      setUp?: () => void
    } = {}
  ) {
    for (const it of [server, cdn]) {
      it.requests.length = 0
      it.headers.length = 0
      it.redirects.clear()
      it.override = null
      it.latencyMs = 0
      it.maxInFlight = 0
    }
    const { setUp, ...options } = extra
    setUp?.()
    return fetchBlockMapV3({
      url: new URL(name, server.url),
      oldMap: old,
      httpExecutor,
      cancellationToken: new CancellationToken(),
      isUseMultipleRangeRequest,
      ...options,
    })
  }

  /** NEW map with a few edited groups, so a fetch against OLD issues several Range requests */
  function editedMap(tag: string): Buffer {
    return editGroups([40, 200], tag)
  }

  /** NEW map whose groups `groupIndexes` changed (their second block: the grouping stays put) */
  function editGroups(groupIndexes: Array<number>, tag: string): Buffer {
    const blocks = OLD_BLOCKS.map(b => ({ ...b }))
    for (const groupIndex of groupIndexes) {
      edit(blocks, firstBlockOf(groupIndex) + 1, tag)
    }
    return encode(reoffset(blocks))
  }

  /** bytes between the records of consecutive groups of `groupIndexes` in `map` */
  function recordGaps(map: Buffer, groupIndexes: Array<number>): Array<number> {
    const decoded = decodeBlockMapV3(map)
    const ranges = groupIndexes.map(it => recordRangeOfGroup(decoded.header, decoded.groups, it))
    return ranges.slice(1).map((it, i) => it.start - ranges[i].end)
  }

  /** first block index of group `groupIndex` */
  function firstBlockOf(groupIndex: number): number {
    let blockIndex = 0
    for (let i = 0; i < groupIndex; i++) {
      blockIndex += oldMap.groups[i].blockCount
    }
    return blockIndex
  }

  function edit(blocks: Array<BlockInput>, blockIndex: number, tag: string) {
    blocks[blockIndex] = { ...blocks[blockIndex], digest: blake2b(Buffer.from(`${tag}-${blockIndex}`), { dkLen: 18 }) }
  }

  test("map fixture has ~400 groups in ~25 super-groups and does not fit into the first range", () => {
    expect(oldMap.groups.length).toBeGreaterThan(300)
    expect(oldMap.groups.length).toBeLessThan(520)
    expect(oldMap.supers.length).toBeGreaterThan(12)
    expect(oldMap.supers.length).toBeLessThan(50)
    expect(OLD.length).toBeGreaterThan(FIRST_RANGE_SIZE)
    // the first range is sized from the old super-group table: covers it with margin, far from the whole map
    const first = firstRangeSize(oldMap.header)
    expect(first).toBeGreaterThan(oldMap.header.headerLen + oldMap.supers.length * SUPER_SIZE)
    expect(first).toBeLessThan(OLD.length / 10)
    expect(firstRangeSize({ ...oldMap.header, superCount: 1, groupCount: 1 })).toBe(MIN_FIRST_RANGE_SIZE)
    expect(firstRangeSize({ ...oldMap.header, superCount: 100000 })).toBe(FIRST_RANGE_SIZE)
  })

  test("the first range covers the whole group table when it is small enough, else the super-group table and the first group entries", () => {
    const header = oldMap.header
    const groupTableEnd = header.headerLen + header.superCount * SUPER_SIZE + header.groupCount * GROUP_SIZE
    expect(firstRangeSize(header)).toBeGreaterThan(groupTableEnd)
    expect(firstRangeSize(header)).toBeLessThanOrEqual(GROUP_TABLE_PREFETCH_LIMIT)
    // ~4000 groups (a ~2 GB file at 16 KiB blocks) do not fit: header + super-group table + 8 group entries
    const large = { ...header, groupCount: 4000 }
    expect(firstRangeSize(large)).toBe(Math.max(MIN_FIRST_RANGE_SIZE, header.headerLen + Math.ceil(header.superCount * 1.25 + 16) * SUPER_SIZE + 8 * GROUP_SIZE))
  })

  test("a changed map is fetched in two round trips: the first range holds the group table, so only records follow", async () => {
    const NEW = editGroups([30, 200], "prefetch")
    server.files.set("new.blockmap", NEW)
    for (const multipart of [false, true]) {
      const result = await fetchWith("new.blockmap", OLD, multipart)
      expect(result.buffer.equals(NEW)).toBe(true)
      expect(result.fetchedGroups).toBe(2)
      expect(server.requests[0].range).toBe(`bytes=0-${firstRangeSize(oldMap.header) - 1}`)
      // every later range is a record range: no request for group entries
      const recordStart = recordsStart(decodeBlockMapV3(NEW).header)
      for (const request of server.requests.slice(1)) {
        for (const range of request.range!.slice("bytes=".length).split(",")) {
          expect(parseInt(range, 10)).toBeGreaterThanOrEqual(recordStart)
        }
      }
      expect(result.requests).toBe(multipart ? 2 : 3)
    }
  })

  test("single-range host: record ranges up to SINGLE_RANGE_COALESCE_GAP_BYTES apart are fetched as one; a multipart host keeps them apart", async () => {
    const groups = [100, 109]
    const NEW = editGroups(groups, "gap")
    const [gap] = recordGaps(NEW, groups)
    expect(gap).toBeGreaterThan(COALESCE_GAP_BYTES)
    expect(gap).toBeLessThanOrEqual(SINGLE_RANGE_COALESCE_GAP_BYTES)
    server.files.set("new.blockmap", NEW)

    const single = await fetchWith("new.blockmap", OLD, false)
    expect(single.buffer.equals(NEW)).toBe(true)
    expect(single.requests).toBe(2)
    const decoded = decodeBlockMapV3(NEW)
    const [first, last] = groups.map(it => recordRangeOfGroup(decoded.header, decoded.groups, it))
    expect(server.requests[1].range).toBe(`bytes=${first.start}-${last.end - 1}`)

    const multipart = await fetchWith("new.blockmap", OLD, true)
    expect(multipart.buffer.equals(NEW)).toBe(true)
    expect(multipart.requests).toBe(2)
    expect(server.requests[1].range).toBe(`bytes=${first.start}-${first.end - 1}, ${last.start}-${last.end - 1}`)
  })

  describe("single-range host: concurrent range requests", () => {
    // changed groups whose records are too far apart to be coalesced
    const GROUPS: Array<number> = [10]
    for (let g = 11; g < oldMap.groups.length && GROUPS.length < 10; g++) {
      const previous = recordRangeOfGroup(oldMap.header, oldMap.groups, GROUPS[GROUPS.length - 1])
      if (recordRangeOfGroup(oldMap.header, oldMap.groups, g).start - previous.end > SINGLE_RANGE_COALESCE_GAP_BYTES * 1.5) {
        GROUPS.push(g)
      }
    }
    const NEW = editGroups(GROUPS, "concurrent")

    test("the record ranges are fetched SINGLE_RANGE_CONCURRENCY at a time and reassembled in place", async () => {
      expect(Math.min(...recordGaps(NEW, GROUPS))).toBeGreaterThan(SINGLE_RANGE_COALESCE_GAP_BYTES)
      server.files.set("new.blockmap", NEW)
      const result = await fetchWith("new.blockmap", OLD, false, { setUp: () => (server.latencyMs = 30) })
      expect(GROUPS.length).toBeGreaterThan(2 * SINGLE_RANGE_CONCURRENCY)
      expect(result.buffer.equals(NEW)).toBe(true)
      expect(result.fetchedGroups).toBe(GROUPS.length)
      expect(result.requests).toBe(1 + GROUPS.length)
      expect(server.requests.every(it => it.status === 206 && !it.range!.includes(","))).toBe(true)
      expect(server.maxInFlight).toBe(SINGLE_RANGE_CONCURRENCY)
    })

    test("a failed range request fails the fetch at once, aborts the requests in flight and requests no further range", async () => {
      server.files.set("new.blockmap", NEW)
      let count = 0
      let isHungClosed = false
      const failThirdHangFourth = (_req: http.IncomingMessage, res: http.ServerResponse) => {
        count++
        if (count === 3) {
          // while the other requests of the wave are in flight
          setTimeout(() => {
            res.writeHead(500)
            res.end("boom")
          }, 50)
          return true
        }
        if (count === 4) {
          // never answered: only an abort ends it
          res.on("close", () => (isHungClosed = true))
          return true
        }
        return false
      }
      await expect(
        fetchWith("new.blockmap", OLD, false, {
          setUp: () => {
            server.latencyMs = 300
            server.override = failThirdHangFourth
          },
        })
      ).rejects.toThrow(/500/)
      // the first range, then one wave of SINGLE_RANGE_CONCURRENCY record ranges: nothing after the failure
      expect(server.requests).toHaveLength(1 + SINGLE_RANGE_CONCURRENCY)
      await vi.waitFor(() => expect(isHungClosed).toBe(true))
    })

    test("a 200 answer (the whole file) to one of the concurrent range requests is the result", async () => {
      server.files.set("new.blockmap", NEW)
      let count = 0
      const wholeFileOnThird = (_req: http.IncomingMessage, res: http.ServerResponse) => {
        if (++count !== 3) {
          return false
        }
        setTimeout(() => {
          res.writeHead(200, { "Content-Length": NEW.length })
          res.end(NEW)
        }, 50)
        return true
      }
      const result = await fetchWith("new.blockmap", OLD, false, {
        setUp: () => {
          server.latencyMs = 300
          server.override = wholeFileOnThird
        },
      })
      expect(result.buffer.equals(NEW)).toBe(true)
      expect(server.requests).toHaveLength(1 + SINGLE_RANGE_CONCURRENCY)
    })
  })

  test("no old map → one plain GET of the whole file", async () => {
    server.files.set("new.blockmap", OLD)
    const result = await fetchWith("new.blockmap", null)
    expect(result.buffer.equals(OLD)).toBe(true)
    expect(result.requests).toBe(1)
    expect(result.wireBytes).toBe(OLD.length)
    expect(server.requests).toEqual([{ method: "GET", range: null, status: 200 }])
    expect(result.matchedGroups).toBe(0)
    expect(result.fetchedGroups).toBe(oldMap.groups.length)
    expect(result.fetchedSupers).toBe(oldMap.supers.length)
  })

  test("old map sharing most groups → byte-identical reconstruction with wireBytes < 15 % of the file (3-group change)", async () => {
    // change one block in each of three groups spread over the map
    const blocks = OLD_BLOCKS.map(b => ({ ...b }))
    for (const groupIndex of [20, 100, oldMap.groups.length - 20]) {
      // the second block of a group can never be a group boundary (GROUP_MIN), so the grouping stays put
      edit(blocks, firstBlockOf(groupIndex) + 1, "edited")
    }
    const NEW = encode(reoffset(blocks))
    const newMap = decodeBlockMapV3(NEW)
    server.files.set("new.blockmap", NEW)

    const result = await fetchWith("new.blockmap", OLD, false)
    expect(result.buffer.equals(NEW)).toBe(true)
    expect(result.fetchedGroups).toBe(3)
    expect(result.matchedGroups).toBe(newMap.groups.length - 3)
    // the super-group of every edited group changed (a changed group hash can also move a content-defined
    // super-group boundary, which costs one more); every other super-group was reused whole
    expect(result.fetchedSupers).toBeGreaterThanOrEqual(3)
    expect(result.fetchedSupers).toBeLessThanOrEqual(6)
    expect(result.matchedSupers).toBe(newMap.supers.length - result.fetchedSupers)
    // first range (header + super-groups + first group entries) + group entries of ≤ 3 super-groups + 3 groups' records
    expect(result.wireBytes).toBeLessThan(NEW.length * 0.15)
    expect(result.wireBytes).toBeGreaterThanOrEqual(firstRangeSize(oldMap.header))
    // single-range host: 1 + up to 6 group entry ranges (fewer when the first range already covered them) + 3 record ranges
    expect(result.requests).toBeGreaterThanOrEqual(4)
    expect(result.requests).toBeLessThanOrEqual(10)
    expect(server.requests.every(it => it.status === 206)).toBe(true)
    console.log(
      `blockMapV3Fetcher: partial fetch ${result.wireBytes} of ${NEW.length} bytes (${((100 * result.wireBytes) / NEW.length).toFixed(1)} %) in ${result.requests} requests`
    )
    expect(server.requests[0].range).toBe(`bytes=0-${firstRangeSize(oldMap.header) - 1}`)
  })

  test("multipart host: unmatched groups fetched in one multipart/byteranges request", async () => {
    const blocks = OLD_BLOCKS.map(b => ({ ...b }))
    for (const groupIndex of [30, 90, 150]) {
      edit(blocks, firstBlockOf(groupIndex) + 1, "multipart")
    }
    const NEW = encode(reoffset(blocks))
    server.files.set("new.blockmap", NEW)

    const result = await fetchWith("new.blockmap", OLD, true)
    expect(result.buffer.equals(NEW)).toBe(true)
    expect(result.fetchedGroups).toBe(3)
    // first range + (one multipart request for the group entries, unless the first range covered them) + one for the records
    expect(result.requests).toBeGreaterThanOrEqual(2)
    expect(result.requests).toBeLessThanOrEqual(3)
    expect(server.requests[server.requests.length - 1].range!.split(",").length).toBe(3)
    expect(result.wireBytes).toBeLessThan(NEW.length * 0.15)
  })

  test("adjacent unmatched groups are coalesced into one request", async () => {
    // edit one block in each of four consecutive groups
    const blocks = OLD_BLOCKS.map(b => ({ ...b }))
    for (let g = 50; g < 54; g++) {
      edit(blocks, firstBlockOf(g) + 1, "adjacent")
    }
    const NEW = encode(reoffset(blocks))
    server.files.set("new.blockmap", NEW)

    const result = await fetchWith("new.blockmap", OLD, false)
    expect(result.buffer.equals(NEW)).toBe(true)
    expect(result.fetchedGroups).toBe(4)
    // the four groups sit in one or two adjacent super-groups: at most one group entry range and exactly one record range
    expect(result.fetchedSupers).toBeLessThanOrEqual(2)
    expect(result.requests).toBeLessThanOrEqual(3)
    const rangeRequests = server.requests.filter(it => it.range != null)
    expect(rangeRequests[rangeRequests.length - 1].range!.includes(",")).toBe(false)
  })

  test("server without Range support → whole file from the (ignored) Range request, no extra GET", async () => {
    server.files.set("new.blockmap", OLD)
    server.rangeSupport = false
    try {
      const result = await fetchWith("new.blockmap", OLD, false)
      expect(result.buffer.equals(OLD)).toBe(true)
      expect(result.requests).toBe(1)
      expect(result.wireBytes).toBe(OLD.length)
      expect(server.requests[0].status).toBe(200)
    } finally {
      server.rangeSupport = true
    }
  })

  test("small map fits into the first range → one request, no record fetch", async () => {
    const small = encode(makeBlocks(120, 5))
    expect(small.length).toBeLessThan(MIN_FIRST_RANGE_SIZE)
    server.files.set("small.blockmap", small)
    const result = await fetchWith("small.blockmap", OLD, false)
    expect(result.buffer.equals(small)).toBe(true)
    expect(result.requests).toBe(1)
  })

  test("a file without the v3 magic is not treated as a broken v3 map: it is downloaded whole and returned for the caller to decode", async () => {
    // AppUpdater then reads it as a v2 (gzipped JSON) map: here that fails too, so the update falls back to a full download
    const corrupt = Buffer.from(OLD)
    corrupt.write("XXXX", 0, 4, "latin1")
    server.files.set("corrupt.blockmap", corrupt)
    for (const old of [OLD, null]) {
      const result = await fetchWith("corrupt.blockmap", old, false)
      expect(result.buffer.equals(corrupt)).toBe(true)
      expect(isBlockMapV3(result.buffer)).toBe(false)
    }
  })

  describe('a v2 map (gzipped JSON) published under the URL, e.g. by a release built with blockmap: "v2"', () => {
    // incompressible, so the gzipped file is larger than the first Range request
    const V2 = gzipSync(
      Buffer.from(
        makeBlocks(4000, 77)
          .map(b => Buffer.from(b.digest).toString("base64"))
          .join(",")
      ),
      { level: 0 }
    )

    test("the first Range response is not a v3 map → the rest of the file is fetched, and the v2 map is returned unverified", async () => {
      expect(V2.length).toBeGreaterThan(firstRangeSize(oldMap.header))
      server.files.set("v2.blockmap", V2)
      const result = await fetchWith("v2.blockmap", OLD, false)
      expect(result.buffer.equals(V2)).toBe(true)
      expect(isBlockMapV3(result.buffer)).toBe(false)
      const first = firstRangeSize(oldMap.header)
      expect(server.requests).toEqual([
        { method: "GET", range: `bytes=0-${first - 1}`, status: 206 },
        { method: "GET", range: `bytes=${first}-${V2.length - 1}`, status: 206 },
      ])
      expect(result.wireBytes).toBe(V2.length)
    })

    test("a v2 map smaller than the first Range request arrives in one response", async () => {
      const small = gzipSync(Buffer.from("[]"))
      server.files.set("v2-small.blockmap", small)
      const result = await fetchWith("v2-small.blockmap", OLD, false)
      expect(result.buffer.equals(small)).toBe(true)
      expect(server.requests).toHaveLength(1)
    })

    test("a server that ignores Range returns the v2 map whole in one response", async () => {
      server.files.set("v2.blockmap", V2)
      server.rangeSupport = false
      try {
        const result = await fetchWith("v2.blockmap", OLD, false)
        expect(result.buffer.equals(V2)).toBe(true)
        expect(server.requests).toEqual([{ method: "GET", range: expect.stringMatching(/^bytes=0-/), status: 200 }])
      } finally {
        server.rangeSupport = true
      }
    })

    test("no old map → one plain GET, and the v2 map is returned as is", async () => {
      server.files.set("v2.blockmap", V2)
      const result = await fetchWith("v2.blockmap", null, false)
      expect(result.buffer.equals(V2)).toBe(true)
      expect(server.requests).toEqual([{ method: "GET", range: null, status: 200 }])
    })
  })

  test("an error names the block map without the query of its URL, which can hold a signature", async () => {
    server.files.set("empty.blockmap", Buffer.alloc(0))
    await expect(fetchWith("empty.blockmap?sig=secret", null, false)).rejects.toThrow(`Blockmap "${new URL("empty.blockmap", server.url).href}" is empty`)
  })

  test("corrupted records (group hash mismatch) → throws", async () => {
    // full download path: verification catches a flipped byte in the last record
    const corrupt = Buffer.from(OLD)
    corrupt[corrupt.length - RECORD_SIZE] ^= 0xff
    server.files.set("corrupt.blockmap", corrupt)
    await expect(fetchWith("corrupt.blockmap", null, false)).rejects.toThrow(/hash mismatch/)

    // partial path: the last group is unmatched (its second block changed) and its records come from the server, corrupted there
    const blocks = OLD_BLOCKS.map(b => ({ ...b }))
    edit(blocks, firstBlockOf(oldMap.groups.length - 1) + 1, "last")
    const corruptNew = encode(reoffset(blocks))
    corruptNew[corruptNew.length - RECORD_SIZE] ^= 0xff
    server.files.set("corrupt.blockmap", corruptNew)
    await expect(fetchWith("corrupt.blockmap", OLD, false)).rejects.toThrow(/hash mismatch/)

    // a matched group's records come from the old map, so corruption there is never fetched and the result is the valid map
    server.files.set("corrupt.blockmap", corrupt)
    const result = await fetchWith("corrupt.blockmap", OLD, false)
    expect(result.buffer.equals(OLD)).toBe(true)
  })

  test("404 → throws", async () => {
    await expect(fetchWith("missing.blockmap", OLD, false)).rejects.toThrow(/404/)
    await expect(fetchWith("missing.blockmap", null, false)).rejects.toThrow(/404/)
  })

  test("coalesce merges adjacent and near ranges only", () => {
    expect(
      coalesce(
        [
          { start: 0, end: 10 },
          { start: 10, end: 20 },
          { start: 25, end: 30 },
          { start: 5000, end: 5010 },
        ],
        8
      )
    ).toEqual([
      { start: 0, end: 30 },
      { start: 5000, end: 5010 },
    ])
  })

  test("parseMultipartByteRanges locates parts by Content-Range", () => {
    const boundary = "b"
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Range: bytes 10-12/100\r\n\r\n`),
      Buffer.from("abc"),
      Buffer.from(`\r\n--${boundary}\r\nContent-Type: x\r\nContent-Range: bytes 50-50/100\r\n\r\n`),
      Buffer.from("z"),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ])
    const parts = parseMultipartByteRanges(body, boundary, [
      { start: 10, end: 13 },
      { start: 50, end: 51 },
    ])
    expect(parts.map(it => [it.start, it.end, it.data.toString()])).toEqual([
      [10, 13, "abc"],
      [50, 51, "z"],
    ])
  })
  test("parseMultipartByteRanges rejects a part that ends before it starts, an unexpected part and a repeated part", () => {
    const part = (range: string, data: string) => Buffer.from(`--b\r\nContent-Range: bytes ${range}/2000\r\n\r\n${data}\r\n`)
    const end = Buffer.from("--b--\r\n")
    // `bytes 1000-10` once made the parser find the same delimiter again and loop forever
    expect(() => parseMultipartByteRanges(Buffer.concat([part("1000-10", ""), end]), "b", [{ start: 1000, end: 1011 }])).toThrow(/unexpected part 1000-10/)
    expect(() => parseMultipartByteRanges(Buffer.concat([part("0-2", "abc"), end]), "b", [{ start: 0, end: 2 }])).toThrow(/unexpected part 0-2/)
    expect(() => parseMultipartByteRanges(Buffer.concat([part("0-2", "abc"), part("0-2", "abc"), end]), "b", [{ start: 0, end: 3 }])).toThrow(/unexpected part 0-2/)
  })

  test("a cross-origin redirect drops the credential headers for that and every later request; a relative Location resolves against the current URL", async () => {
    const NEW = editedMap("redirect")
    cdn.files.set("cdn/new.blockmap", NEW)
    const result = await fetchWith("new.blockmap", OLD, false, {
      requestHeaders: { authorization: "token secret", "x-custom": "kept" },
      setUp: () => {
        server.redirects.set("new.blockmap", new URL("redirect/hop.blockmap", cdn.url).href)
        cdn.redirects.set("redirect/hop.blockmap", "../cdn/new.blockmap")
      },
    })
    expect(result.buffer.equals(NEW)).toBe(true)

    // the feed's origin got the credentials once, then every range went to the CDN without them
    expect(server.requests).toHaveLength(1)
    expect(server.headers[0].authorization).toBe("token secret")
    expect(cdn.requests.length).toBeGreaterThan(2)
    expect(cdn.requests.filter(it => it.status === 302)).toHaveLength(1)
    for (const headers of cdn.headers) {
      expect(headers.authorization).toBeUndefined()
      expect(headers["x-custom"]).toBe("kept")
    }
  })

  test("a malformed Location rejects the fetch instead of throwing from the response listener", async () => {
    const pending = fetchWith("new.blockmap", OLD, false, { setUp: () => server.redirects.set("new.blockmap", "http://[::1") })
    await expect(pending).rejects.toThrow(/Invalid URL/)
  })

  test("a redirect to another protocol is rejected", async () => {
    const pending = fetchWith("new.blockmap", OLD, false, { setUp: () => server.redirects.set("new.blockmap", "file:///etc/passwd") })
    await expect(pending).rejects.toThrow(/"file:" protocol/)
  })

  test("a map for a file of another size than the update is rejected before anything else is requested", async () => {
    server.files.set("new.blockmap", OLD)
    await expect(fetchWith("new.blockmap", OLD, false, { expectedFileSize: oldMap.header.fileSize + 1 })).rejects.toThrow(/describes a \d+-byte file, the update is/)
    expect(server.requests).toHaveLength(1)
    await expect(fetchWith("new.blockmap", null, false, { expectedFileSize: oldMap.header.fileSize + 1 })).rejects.toThrow(/describes a/)
    await expect(fetchWith("new.blockmap", OLD, false, { expectedFileSize: oldMap.header.fileSize })).resolves.toMatchObject({ requests: 1 })
  })

  test("a header whose counts cannot fit the file is rejected before its tables are requested or allocated", async () => {
    const corrupt = Buffer.from(OLD)
    // 2^32 - 1 blocks would make the map ~40 GB
    corrupt.writeUInt32LE(0xffffffff, 20)
    server.files.set("corrupt.blockmap", corrupt)
    await expect(fetchWith("corrupt.blockmap", OLD, false)).rejects.toThrow(/inconsistent counts/)
    expect(server.requests).toHaveLength(1)
  })

  /** [start, end] (inclusive) of every range the server was asked for */
  function requestedRanges(): Array<[number, number]> {
    return server.requests.flatMap(it => [...(it.range ?? "").matchAll(/(\d+)-(\d+)/g)].map((m): [number, number] => [parseInt(m[1], 10), parseInt(m[2], 10)]))
  }

  test("super-group counts that do not sum to the header are rejected before any group entry is requested", async () => {
    const corrupt = Buffer.from(OLD)
    // super-group 0 claims 65535 groups (~1 MB of group entries); its key changes, so it is unmatched and its entries would be fetched
    corrupt.writeUInt16LE(0xffff, oldMap.header.headerLen + 12)
    server.files.set("corrupt.blockmap", corrupt)
    await expect(fetchWith("corrupt.blockmap", OLD, false)).rejects.toThrow(/super-group counts do not sum/)
    // the super-group table fits into the first range
    expect(server.requests).toHaveLength(1)
    expect(requestedRanges().every(([, end]) => end < corrupt.length)).toBe(true)
  })

  test("group block counts that do not sum to the header are rejected before any record is requested", async () => {
    const corrupt = Buffer.from(OLD)
    // super-group 0's hash changes, so its group entries are taken from the server rather than copied from OLD
    corrupt[oldMap.header.headerLen] ^= 0xff
    // group 0 claims 65535 blocks (~640 KB of records)
    corrupt.writeUInt16LE(0xffff, groupTableStart(oldMap.header) + 12)
    server.files.set("corrupt.blockmap", corrupt)
    await expect(fetchWith("corrupt.blockmap", OLD, false)).rejects.toThrow(/group block counts do not sum to blockCount/)
    expect(requestedRanges().every(([start, end]) => start < recordsStart(oldMap.header) && end < corrupt.length)).toBe(true)
  })

  test("a Range request larger than the size limit is refused before it is sent", async () => {
    // the first request is sized from the old map, before the new header is checked: a limit below it is how this check is reached
    server.files.set("new.blockmap", editedMap("over-limit-request"))
    const limit = firstRangeSize(oldMap.header) - 1
    const requestsBefore = server.requests.length
    const fetching = fetchBlockMapV3({ url: new URL("new.blockmap", server.url), oldMap: OLD, maxBlockMapSize: limit, httpExecutor, cancellationToken: new CancellationToken() })
    await expect(fetching).rejects.toThrow(`bytes requested, more than the ${limit}-byte limit`)
    expect(server.requests).toHaveLength(requestsBefore)
  })

  test("a single-range answer must name the requested range in Content-Range", async () => {
    const NEW = editedMap("content-range")
    server.files.set("new.blockmap", NEW)
    let count = 0
    // answer the second range request with the right length from the wrong offset
    const wrongOffset = (req: http.IncomingMessage, res: http.ServerResponse) => {
      if (++count !== 2) {
        return false
      }
      const [start, end] = /bytes=(\d+)-(\d+)/
        .exec(req.headers.range!)!
        .slice(1)
        .map(it => parseInt(it, 10))
      const shifted = start + 10
      res.writeHead(206, { "Content-Range": `bytes ${shifted}-${end + 10}/${NEW.length}` })
      res.end(NEW.subarray(shifted, end + 11))
      return true
    }
    await expect(fetchWith("new.blockmap", OLD, false, { setUp: () => (server.override = wrongOffset) })).rejects.toThrow(/Content-Range of the answer is/)
  })

  test("a 206 body larger than the requested range is cut off at the limit", async () => {
    server.files.set("big.blockmap", OLD)
    // claims the requested range, then streams far more
    const oversized = (_req: http.IncomingMessage, res: http.ServerResponse) => {
      res.writeHead(206, { "Content-Range": `bytes 0-${firstRangeSize(oldMap.header) - 1}/${OLD.length}` })
      res.end(Buffer.alloc(4 * 1024 * 1024))
      return true
    }
    await expect(fetchWith("big.blockmap", OLD, false, { setUp: () => (server.override = oversized) })).rejects.toThrow(/response exceeds \d+ bytes/)
  })

  test("a multipart answer whose long Content-Type names no boundary is rejected without backtracking over it", async () => {
    server.files.set("new.blockmap", editedMap("long-content-type"))
    // a whitespace run followed by a non-space character (Electron trims only trailing whitespace)
    const longContentType = (req: http.IncomingMessage, res: http.ServerResponse) => {
      if (req.headers.range?.includes(",") !== true) {
        return false
      }
      res.writeHead(206, { "Content-Type": `multipart/x${" ".repeat(100_000)}x` })
      res.end()
      return true
    }
    const start = performance.now()
    // the error message quotes only the first 200 characters of the header
    await expect(fetchWith("new.blockmap", OLD, true, { httpExecutor: new LargeHeaderHttpExecutor(), setUp: () => (server.override = longContentType) })).rejects.toThrow(
      /^Content-Type "multipart\/byteranges" is expected, but got "multipart\/x {189}"$/
    )
    expect(performance.now() - start).toBeLessThan(3000)
  })

  describe("verification of a map assembled from the cached map and Range answers", () => {
    /** index of the super-group of `map` that holds its group `groupIndex` (an edited group hash can move super-group boundaries) */
    function superOf(map: Buffer, groupIndex: number): number {
      let end = 0
      return decodeBlockMapV3(map).supers.findIndex(it => (end += it.groupCount) > groupIndex)
    }

    test("group entries that agree with their records but are not the ones the super-group hash covers → super-group hash mismatch", async () => {
      const corrupt = editGroups([40, 200], "super-hash")
      const superIndex = superOf(corrupt, 40)
      // a reserved byte of group 40's entry: no parsed field changes, so only the super-group hash can tell
      corrupt[groupTableStart(oldMap.header) + 40 * GROUP_SIZE + 14] ^= 0xff
      server.files.set("corrupt.blockmap", corrupt)
      await expect(fetchWith("corrupt.blockmap", OLD, false)).rejects.toThrow(`super-group ${superIndex} hash mismatch`)
      expect(server.requests.every(it => it.status === 206)).toBe(true)
    })

    test("a group byte length other than the sum of its block sizes is rejected, even when the super-group hash covers it", async () => {
      const corrupt = editGroups([40, 200], "byte-length")
      const { header, supers } = decodeBlockMapV3(corrupt)
      const superIndex = superOf(corrupt, 40)
      const entry = groupTableStart(header) + 40 * GROUP_SIZE
      corrupt.writeUInt32LE(corrupt.readUInt32LE(entry + 8) + 1, entry + 8)
      // the super-group entry is re-hashed over the changed group entry, so only the byte length check can tell
      const entries = groupEntryRanges(header, supers)[superIndex]
      corrupt.write(superHashOfGroups(corrupt.subarray(entries.start, entries.end)), header.headerLen + superIndex * SUPER_SIZE, 8, "hex")
      server.files.set("corrupt.blockmap", corrupt)
      await expect(fetchWith("corrupt.blockmap", OLD, false)).rejects.toThrow(/group 40 byte length \d+ does not match \d+/)
    })

    test("super-group block counts that sum to the header's but not to their groups' are rejected", async () => {
      const corrupt = Buffer.from(OLD)
      // one block moved from super-group 1 to super-group 0: the table still sums to the header's blockCount
      const first = oldMap.header.headerLen
      corrupt.writeUInt32LE(oldMap.supers[0].blockCount + 1, first + 8)
      corrupt.writeUInt32LE(oldMap.supers[1].blockCount - 1, first + SUPER_SIZE + 8)
      server.files.set("corrupt.blockmap", corrupt)
      await expect(fetchWith("corrupt.blockmap", OLD, false)).rejects.toThrow(
        `super-group 0 block count ${oldMap.supers[0].blockCount} does not match ${oldMap.supers[0].blockCount + 1}`
      )
    })

    test.for([
      { name: "range-fetched against the cached map", old: true },
      { name: "downloaded whole", old: false },
    ])("blocks that do not cover the file size the header declares are rejected ($name)", async ({ old }) => {
      const corrupt = Buffer.from(OLD)
      corrupt.writeBigUInt64LE(BigInt(oldMap.header.fileSize + 1), 8)
      server.files.set("corrupt.blockmap", corrupt)
      await expect(fetchWith("corrupt.blockmap", old ? OLD : null, false)).rejects.toThrow(
        `blocks cover ${oldMap.header.fileSize} bytes, file size is ${oldMap.header.fileSize + 1}`
      )
    })

    test("a whole map with a trailing byte is rejected", async () => {
      server.files.set("long.blockmap", Buffer.concat([OLD, Buffer.alloc(1)]))
      await expect(fetchWith("long.blockmap", null, false)).rejects.toThrow(`file size ${OLD.length + 1} does not match header (expected ${OLD.length})`)
      // against a cached map, the Content-Range total of the first answer already tells
      await expect(fetchWith("long.blockmap", OLD, false)).rejects.toThrow(`remote size ${OLD.length + 1} does not match header (expected ${OLD.length})`)
      expect(server.requests).toHaveLength(1)
    })
  })

  test("a self-consistent header that declares a map over the size limit is rejected after one request, before anything is allocated", async () => {
    // a 100 MB file in 100,000,000 one-byte blocks, 1526 groups and 1 super-group: a ~1 GB map
    const header = Buffer.from(OLD.subarray(0, firstRangeSize(oldMap.header)))
    header.writeBigUInt64LE(BigInt(100_000_000), 8)
    header.writeUInt32LE(1526, 16)
    header.writeUInt32LE(100_000_000, 20)
    header.writeUInt32LE(1, 42)
    const declared = blockMapV3Size({ ...oldMap.header, superCount: 1, groupCount: 1526, blockCount: 100_000_000 })
    expect(declared).toBe(1_000_024_478)
    // the server agrees with the header about the size of the map
    const hostile = (_req: http.IncomingMessage, res: http.ServerResponse) => {
      res.writeHead(206, { "Content-Range": `bytes 0-${header.length - 1}/${declared}` })
      res.end(header)
      return true
    }
    await expect(fetchWith("huge.blockmap", OLD, false, { setUp: () => (server.override = hostile) })).rejects.toThrow(
      `the header declares a ${declared}-byte map, more than the 134217728-byte limit`
    )
    expect(server.requests).toHaveLength(1)
  })

  test("a redirect loop ends at the redirect limit", { timeout: GUARD_TIMEOUT }, async () => {
    await expect(
      fetchWith("a.blockmap", OLD, false, {
        setUp: () => {
          server.redirects.set("a.blockmap", new URL("b.blockmap", server.url).href)
          server.redirects.set("b.blockmap", new URL("a.blockmap", server.url).href)
        },
      })
    ).rejects.toThrow("Too many redirects (> 10)")
    // the request and the 10 redirects followed
    expect(server.requests).toHaveLength(11)
    expect(server.requests.every(it => it.status === 302)).toBe(true)
  })

  describe("a map with more super-groups and changed ranges than one request holds", () => {
    // ~4000 groups in ~170 super-groups: the super-group table alone is larger than the first range of a small cached map,
    // and the group table is larger than GROUP_TABLE_PREFETCH_LIMIT
    const LARGE_BLOCKS = makeBlocks(4000 * 32, 5)
    const LARGE = encode(LARGE_BLOCKS)
    const largeMap = decodeBlockMapV3(LARGE)
    const SMALL = encode(makeBlocks(64, 6))
    const smallMap = decodeBlockMapV3(SMALL)

    test("a super-group table that ends past the first range is completed with one more request", async () => {
      const first = firstRangeSize(smallMap.header)
      const supersEnd = groupTableStart(largeMap.header)
      expect(supersEnd).toBeGreaterThan(first)
      server.files.set("large.blockmap", LARGE)
      const result = await fetchWith("large.blockmap", SMALL, false)
      expect(result.buffer.equals(LARGE)).toBe(true)
      expect(result.matchedSupers).toBe(0)
      // the first range, the rest of the super-group table, every group entry, every record
      expect(server.requests.map(it => it.range)).toEqual([
        `bytes=0-${first - 1}`,
        `bytes=${first}-${supersEnd - 1}`,
        `bytes=${supersEnd}-${recordsStart(largeMap.header) - 1}`,
        `bytes=${recordsStart(largeMap.header)}-${LARGE.length - 1}`,
      ])
    })

    test("a 200 answer (the whole file) to the request for the rest of the super-group table is the result", async () => {
      server.files.set("large.blockmap", LARGE)
      let count = 0
      const wholeFileOnSecond = (_req: http.IncomingMessage, res: http.ServerResponse) => {
        if (++count !== 2) {
          return false
        }
        res.writeHead(200, { "Content-Length": LARGE.length })
        res.end(LARGE)
        return true
      }
      const result = await fetchWith("large.blockmap", SMALL, false, { setUp: () => (server.override = wholeFileOnSecond) })
      expect(result.buffer.equals(LARGE)).toBe(true)
      expect(server.requests.map(it => it.status)).toEqual([206, 200])
    })

    test("more than MAX_RANGES_PER_REQUEST record ranges are fetched in several multipart requests, a last single range in a plain one", async () => {
      // changed groups whose records are too far apart to be coalesced on a multipart host
      const groups: Array<number> = [10]
      for (let g = 11; g < largeMap.groups.length && groups.length < MAX_RANGES_PER_REQUEST + 1; g++) {
        const previous = recordRangeOfGroup(largeMap.header, largeMap.groups, groups[groups.length - 1])
        if (recordRangeOfGroup(largeMap.header, largeMap.groups, g).start - previous.end > COALESCE_GAP_BYTES * 1.5) {
          groups.push(g)
        }
      }
      expect(groups).toHaveLength(MAX_RANGES_PER_REQUEST + 1)
      const blocks = LARGE_BLOCKS.map(b => ({ ...b }))
      const firstBlocks: Array<number> = []
      largeMap.groups.reduce((blockIndex, group) => (firstBlocks.push(blockIndex), blockIndex + group.blockCount), 0)
      for (const groupIndex of groups) {
        // the second block of the group: the grouping stays put
        edit(blocks, firstBlocks[groupIndex] + 1, "many-ranges")
      }
      const NEW = encode(reoffset(blocks))
      expect(decodeBlockMapV3(NEW).groups.map(it => it.blockCount)).toEqual(largeMap.groups.map(it => it.blockCount))
      server.files.set("new.blockmap", NEW)

      const result = await fetchWith("new.blockmap", LARGE, true)
      expect(result.buffer.equals(NEW)).toBe(true)
      expect(result.fetchedGroups).toBe(groups.length)
      const recordRequests = server.requests.map(it => it.range ?? "").filter(it => parseInt(it.slice("bytes=".length), 10) >= recordsStart(largeMap.header))
      expect(recordRequests.map(it => it.split(",").length)).toEqual([MAX_RANGES_PER_REQUEST, 1])
    })
  })

  describe("multipart answers that cannot be used", () => {
    /** answers a multi-range request with `answer` */
    const onMultiRange = (answer: (ranges: Array<[number, number]>, res: http.ServerResponse) => void) => (req: http.IncomingMessage, res: http.ServerResponse) => {
      if (req.headers.range?.includes(",") !== true) {
        return false
      }
      answer(parseRanges(req.headers.range, Number.MAX_SAFE_INTEGER) ?? [], res)
      return true
    }
    const boundary = "test-boundary"
    const part = (map: Buffer, [start, end]: [number, number]) =>
      Buffer.concat([Buffer.from(`\r\n--${boundary}\r\nContent-Range: bytes ${start}-${end}/${map.length}\r\n\r\n`), map.subarray(start, end + 1)])

    test("a 200 answer (the whole file) to a multi-range request is the result", async () => {
      const NEW = editedMap("multipart-200")
      server.files.set("new.blockmap", NEW)
      const wholeFile = onMultiRange((_ranges, res) => {
        res.writeHead(200, { "Content-Length": NEW.length })
        res.end(NEW)
      })
      const result = await fetchWith("new.blockmap", OLD, true, { setUp: () => (server.override = wholeFile) })
      expect(result.buffer.equals(NEW)).toBe(true)
      expect(server.requests.map(it => it.status)).toEqual([206, 200])
    })

    test("a multipart answer without one of the requested ranges is rejected", async () => {
      const NEW = editedMap("multipart-missing")
      server.files.set("new.blockmap", NEW)
      const firstPartOnly = onMultiRange((ranges, res) => {
        res.writeHead(206, { "Content-Type": `multipart/byteranges; boundary=${boundary}` })
        res.end(Buffer.concat([part(NEW, ranges[0]), Buffer.from(`\r\n--${boundary}--\r\n`)]))
      })
      await expect(fetchWith("new.blockmap", OLD, true, { setUp: () => (server.override = firstPartOnly) })).rejects.toThrow(
        "multipart response is missing 1 of 2 requested ranges"
      )
    })

    test("a multipart answer that ends inside a part is rejected", async () => {
      const NEW = editedMap("multipart-truncated")
      server.files.set("new.blockmap", NEW)
      const cutShort = onMultiRange((ranges, res) => {
        const body = Buffer.concat(ranges.map(it => part(NEW, it)))
        res.writeHead(206, { "Content-Type": `multipart/byteranges; boundary=${boundary}` })
        res.end(body.subarray(0, body.length - 1))
      })
      await expect(fetchWith("new.blockmap", OLD, true, { setUp: () => (server.override = cutShort) })).rejects.toThrow("truncated multipart part")
    })
  })

  test("cancelling during a Range request aborts the request in flight and rejects with a CancellationError", { timeout: GUARD_TIMEOUT }, async () => {
    server.files.set("new.blockmap", editedMap("cancel"))
    const cancellationToken = new CancellationToken()
    let count = 0
    let isHeldRequestClosed = false
    // the second request is never answered: only an abort ends it
    const holdSecond = (_req: http.IncomingMessage, res: http.ServerResponse) => {
      if (++count !== 2) {
        return false
      }
      res.on("close", () => (isHeldRequestClosed = true))
      setImmediate(() => cancellationToken.cancel())
      return true
    }
    await expect(fetchWith("new.blockmap", OLD, true, { cancellationToken, setUp: () => (server.override = holdSecond) })).rejects.toBeInstanceOf(CancellationError)
    expect(server.requests).toHaveLength(2)
    await vi.waitFor(() => expect(isHeldRequestClosed).toBe(true))
  })

  test("Electron's net: a redirect arrives as an event and is followed by the executor, without the credentials on another origin", { timeout: GUARD_TIMEOUT }, async () => {
    const NEW = editedMap("net-redirect")
    cdn.files.set("cdn/new.blockmap", NEW)
    const netExecutor = new NetLikeHttpExecutor()
    const result = await fetchWith("new.blockmap", OLD, false, {
      requestHeaders: { authorization: "token secret", "x-custom": "kept" },
      httpExecutor: netExecutor,
      setUp: () => server.redirects.set("new.blockmap", new URL("cdn/new.blockmap", cdn.url).href),
    })
    expect(result.buffer.equals(NEW)).toBe(true)

    // only the first request went to the feed's origin, with the credentials; the redirect was reported once, as an event
    expect(netExecutor.redirects).toEqual([new URL("cdn/new.blockmap", cdn.url).href])
    expect(server.requests.map(it => it.status)).toEqual([302])
    expect(server.headers[0].authorization).toBe("token secret")
    expect(cdn.requests.length).toBeGreaterThan(1)
    expect(cdn.requests.every(it => it.status === 206)).toBe(true)
    for (const headers of cdn.headers) {
      expect(headers.authorization).toBeUndefined()
      expect(headers["x-custom"]).toBe("kept")
      expect(headers.range).toBeDefined()
    }
  })

  test("verification rejects empty super-groups, groups and blocks", () => {
    const map = decodeBlockMapV3(OLD)
    const zeroSize = Buffer.from(OLD)
    zeroSize.writeUInt16LE(0, recordsStart(map.header) + 8)
    expect(() => verifyBlockMapV3(zeroSize, map.header, map.supers, map.groups)).toThrow(/empty block/)
    expect(() => decodeBlockMapV3(zeroSize)).toThrow(/empty block/)

    const groups = map.groups.map((it, i) => (i === 0 ? { ...it, blockCount: 0 } : it))
    expect(() => verifyBlockMapV3(OLD, map.header, map.supers, groups)).toThrow(/group 0 is empty/)
    const supers = map.supers.map((it, i) => (i === 0 ? { ...it, groupCount: 0 } : it))
    expect(() => verifyBlockMapV3(OLD, map.header, supers, map.groups)).toThrow(/super-group 0 is empty/)
  })
})
