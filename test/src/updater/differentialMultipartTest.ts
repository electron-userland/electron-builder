import { DataSplitter, parseMultipartBoundary, PartListDataTask } from "electron-updater/out/differentialDownloader/DataSplitter"
import { Operation, OperationKind } from "electron-updater/out/differentialDownloader/downloadPlanBuilder"
import { executeTasksUsingMultipleRangeRequests } from "electron-updater/out/differentialDownloader/multipleRangeDownloader"
import { closeSync, openSync, writeFileSync } from "fs"
import { createServer, IncomingMessage, request as httpRequest, RequestOptions, Server, ServerResponse } from "http"
import { AddressInfo } from "net"
import * as path from "path"
import { PassThrough, Writable } from "stream"
import { TmpDir } from "temp-file"
import { afterEach, describe, expect, test, vi } from "vitest"

// Deterministic, non-repeating content so a misaligned part cannot accidentally produce the expected bytes.
function patternBuffer(size: number, seed: number): Buffer {
  const buffer = Buffer.alloc(size)
  let x = seed
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    buffer[i] = x >> 16
  }
  return buffer
}

// Alternating DOWNLOAD / COPY operations covering [0, fileSize); sizes vary so parts do not line up with chunk sizes.
function makeTasks(count: number, fileSize: number): Array<Operation> {
  const tasks: Array<Operation> = []
  const step = Math.floor(fileSize / count)
  for (let i = 0; i < count; i++) {
    const start = i * step
    const end = i === count - 1 ? fileSize : start + step
    tasks.push({ kind: i % 2 === 0 ? OperationKind.DOWNLOAD : OperationKind.COPY, start, end })
  }
  return tasks
}

interface MultipartOptions {
  readonly eol: "\r\n" | "\n"
  readonly boundary: string
  readonly leadingEol: boolean
}

// Builds a multipart/byteranges body the way servers do: every part is "<EOL>--boundary<EOL>headers<EOL><EOL>data".
function multipartBody(ranges: Array<[number, number]>, newFile: Buffer, options: MultipartOptions): Buffer {
  const { eol, boundary } = options
  const chunks: Array<Buffer> = []
  ranges.forEach(([start, endInclusive], index) => {
    const lead = index === 0 && !options.leadingEol ? "" : eol
    chunks.push(Buffer.from(`${lead}--${boundary}${eol}Content-Type: application/octet-stream${eol}Content-Range: bytes ${start}-${endInclusive}/${newFile.length}${eol}${eol}`))
    chunks.push(newFile.subarray(start, endInclusive + 1))
  })
  chunks.push(Buffer.from(`${eol}--${boundary}--${eol}`))
  return Buffer.concat(chunks)
}

function collector(): { out: Writable; data: () => Buffer } {
  const received: Array<Buffer> = []
  const out = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      received.push(Buffer.from(chunk))
      callback()
    },
  })
  return { out, data: () => Buffer.concat(received) }
}

function expectedOutput(tasks: Array<Operation>, oldFile: Buffer, newFile: Buffer): Buffer {
  return Buffer.concat(tasks.map(task => (task.kind === OperationKind.COPY ? oldFile : newFile).subarray(task.start, task.end)))
}

describe("differential multipart download", () => {
  const fileSize = 8 * 1024
  const newFile = patternBuffer(fileSize, 1)
  const oldFile = patternBuffer(fileSize, 2)

  // release/v26 has no per-test `tmpDir` context fixture (added to master's vitest-setup), so manage one here.
  const tmpDir = new TmpDir("differential-multipart-test")
  afterEach(() => tmpDir.cleanup())

  // Writes `content` into the suite's temp dir and opens it read-only; the caller is responsible for closing the fd.
  async function openOldFile(tmpDir: TmpDir, content: Buffer): Promise<number> {
    const oldFilePath = path.join(await tmpDir.createTempDir({ prefix: "differential-multipart" }), "old.bin")
    writeFileSync(oldFilePath, content)
    return openSync(oldFilePath, "r")
  }

  // Feeds `body` in `chunkSize` pieces and resolves once the splitter reports the batch finished.
  async function split(oldFileFd: number, tasks: Array<Operation>, body: Buffer, boundary: string, chunkSize: number): Promise<Buffer> {
    const options: PartListDataTask = { oldFileFd, tasks, start: 0, end: tasks.length }
    const partIndexToTaskIndex = new Map<number, number>()
    const partIndexToLength: Array<number> = []
    tasks.forEach((task, index) => {
      if (task.kind === OperationKind.DOWNLOAD) {
        partIndexToTaskIndex.set(partIndexToLength.length, index)
        partIndexToLength.push(task.end - task.start)
      }
    })

    const { out, data } = collector()
    let finishedCount = 0
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`splitter did not finish (chunk size ${chunkSize})`)), 5000)
      const splitter = new DataSplitter(
        out,
        options,
        partIndexToTaskIndex,
        boundary,
        partIndexToLength,
        () => {
          finishedCount++
          clearTimeout(timer)
          resolve()
        },
        0
      )
      splitter.on("error", error => {
        clearTimeout(timer)
        reject(error)
      })
      // A finished splitter deliberately stops accepting data, so write without waiting for the trailing callbacks.
      const writeFrom = (offset: number): void => {
        if (offset >= body.length || finishedCount > 0) {
          return
        }
        splitter.write(body.subarray(offset, offset + chunkSize), () => writeFrom(offset + chunkSize))
      }
      writeFrom(0)
    })
    expect(finishedCount).toBe(1)
    return data()
  }

  const chunkSizes = [1, 2, 3, 5, 7, 16, 64, 1000, Number.MAX_SAFE_INTEGER]
  const cases: Array<{ name: string; options: MultipartOptions }> = [
    { name: "CRLF without leading line break", options: { eol: "\r\n", boundary: "3d6b6a416f9b5", leadingEol: false } },
    { name: "CRLF with leading line break (nginx)", options: { eol: "\r\n", boundary: "00000000000000000001", leadingEol: true } },
    // Qiniu CDN: bare LF line endings, quoted boundary containing a space and a colon, body starting with a line break
    { name: "bare LF with leading line break (Qiniu)", options: { eol: "\n", boundary: "web cache:4af23fc9de0dc88ebd8552fbafe6f2a1", leadingEol: true } },
    { name: "bare LF without leading line break", options: { eol: "\n", boundary: "lf-boundary", leadingEol: false } },
  ]

  for (const { name, options } of cases) {
    test(`splits every part correctly: ${name}, any chunking`, async ({ expect }) => {
      const tasks = makeTasks(12, fileSize)
      const ranges = tasks.filter(task => task.kind === OperationKind.DOWNLOAD).map(task => [task.start, task.end - 1] as [number, number])
      const body = multipartBody(ranges, newFile, options)
      const expected = expectedOutput(tasks, oldFile, newFile)
      const oldFileFd = await openOldFile(tmpDir, oldFile)
      try {
        for (const chunkSize of chunkSizes) {
          const actual = await split(oldFileFd, tasks, body, options.boundary, chunkSize)
          expect(actual.equals(expected), `${name}, chunk size ${chunkSize}`).toBe(true)
        }
      } finally {
        closeSync(oldFileFd)
      }
    })
  }

  describe("multiple batches", () => {
    let server: Server | null = null

    afterEach(async () => {
      vi.useRealTimers()
      if (server != null) {
        server.closeAllConnections()
        await new Promise<void>(resolve => server!.close(() => resolve()))
        server = null
      }
    })

    // The watchdog armed when a batch response ends must not fail the download while a later batch is still running.
    test("a finished batch does not fail a slower next batch", async ({ expect }) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

      // > 1000 operations => two range requests
      const tasks = makeTasks(1200, 1200 * 6)
      const bigNewFile = patternBuffer(1200 * 6, 3)
      const bigOldFile = patternBuffer(1200 * 6, 4)

      const boundary = "batch-boundary"
      const requests: Array<{ ranges: Array<[number, number]>; response: ServerResponse }> = []
      let onRequest: (() => void) | null = null
      server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const ranges = req.headers
          .range!.slice("bytes=".length)
          .split(", ")
          .map(range => range.split("-").map(Number) as [number, number])
        requests.push({ ranges, response: res })
        onRequest?.()
      })
      await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve))
      const port = (server.address() as AddressInfo).port

      const respond = (index: number): void => {
        const { ranges, response } = requests[index]
        response.writeHead(206, { "Content-Type": `multipart/byteranges; boundary=${boundary}` })
        response.end(multipartBody(ranges, bigNewFile, { eol: "\r\n", boundary, leadingEol: true }))
      }
      const waitForRequest = (count: number): Promise<void> =>
        new Promise(resolve => {
          const check = (): void => {
            if (requests.length >= count) {
              onRequest = null
              resolve()
            }
          }
          onRequest = check
          check()
        })

      const differentialDownloader: any = {
        fileMetadataBuffer: null,
        options: { onProgress: undefined },
        createRequestOptions: (): RequestOptions => ({ hostname: "127.0.0.1", port, path: "/new.bin", method: "GET", headers: {} }),
        httpExecutor: {
          createRequest: (options: RequestOptions, callback: (response: IncomingMessage) => void) => httpRequest(options, callback),
          addErrorAndTimeoutHandlers: (request: any, reject: (error: Error) => void) => request.on("error", reject),
        },
      }

      const bigOldFileFd = await openOldFile(tmpDir, bigOldFile)
      try {
        const { out, data } = collector()
        let failure: Error | null = null
        const finished = new Promise<void>(resolve => out.on("finish", resolve))
        executeTasksUsingMultipleRangeRequests(differentialDownloader, tasks, out, bigOldFileFd, error => {
          failure = error
        })(0)

        await waitForRequest(1)
        respond(0)
        // the second request is only sent after the first batch was fully handled
        await waitForRequest(2)

        // well past the 10s grace period of the first batch, while the second batch is still in flight
        await vi.advanceTimersByTimeAsync(11_000)
        expect(failure).toBeNull()

        respond(1)
        await finished
        expect(failure).toBeNull()
        expect(data().equals(expectedOutput(tasks, bigOldFile, bigNewFile))).toBe(true)
      } finally {
        closeSync(bigOldFileFd)
      }
    })
  })
})

describe("parseMultipartBoundary", () => {
  test("returns the boundary of a multipart Content-Type", () => {
    expect(parseMultipartBoundary("multipart/byteranges; boundary=3d6b6a416f9b5")).toBe("3d6b6a416f9b5")
    expect(parseMultipartBoundary('Multipart/ByteRanges;BOUNDARY="a b"')).toBe("a b")
    expect(parseMultipartBoundary("multipart/byteranges; boundary=abc ")).toBe("abc")
    expect(parseMultipartBoundary("multipart/byteranges; charset=x; boundary=abc")).toBe("abc")
    expect(parseMultipartBoundary("multipart/byteranges; boundary=abc; x=y")).toBe("abc")
    expect(parseMultipartBoundary(`multipart/byteranges; boundary=${"b".repeat(70)}`)).toBe("b".repeat(70))
    expect(parseMultipartBoundary(`multipart/byteranges; boundary="${"b".repeat(70)}"`)).toBe("b".repeat(70))
  })

  test("returns null when the type is not multipart or names no valid boundary", () => {
    for (const contentType of [
      null,
      undefined,
      "",
      "application/zip",
      "application/zip; boundary=abc",
      "multipart/",
      "multipart/; boundary=abc",
      "multipart/byteranges",
      "multipart/byteranges; boundary=",
      'multipart/byteranges; boundary=""',
      "multipart/byteranges; boundary=a b",
      'multipart/byteranges; boundary="abc',
      'multipart/byteranges; boundary="a"b"',
      // RFC 2046 limits a boundary to 70 characters
      `multipart/byteranges; boundary=${"b".repeat(71)}`,
      `multipart/byteranges; boundary="${"b".repeat(71)}"`,
    ]) {
      expect(parseMultipartBoundary(contentType)).toBeNull()
    }
  })

  test("takes linear time on a long whitespace run", () => {
    for (const whitespace of [" ", "\t"]) {
      const start = performance.now()
      expect(parseMultipartBoundary(`multipart/x${whitespace.repeat(250_000)}x`)).toBeNull()
      expect(parseMultipartBoundary(`multipart/x;${whitespace.repeat(250_000)}boundary=${whitespace.repeat(250_000)}x`)).toBe("x")
      expect(performance.now() - start).toBeLessThan(3000)
    }
  })

  test("the installer download rejects a 206 whose long Content-Type names no boundary without backtracking over it", () => {
    const tasks: Array<Operation> = [
      { kind: OperationKind.DOWNLOAD, start: 0, end: 10 },
      { kind: OperationKind.DOWNLOAD, start: 20, end: 30 },
    ]
    const response = Object.assign(new PassThrough(), {
      statusCode: 206,
      // a whitespace run followed by a non-space character (Electron trims only trailing whitespace); Electron's net accepts
      // response headers of about 256 KB
      headers: { "content-type": `multipart/x${" ".repeat(100_000)}x` },
    })
    let isAborted = false
    const differentialDownloader: any = {
      fileMetadataBuffer: null,
      options: { onProgress: undefined },
      createRequestOptions: (): RequestOptions => ({ hostname: "127.0.0.1", path: "/new.bin", method: "GET", headers: {} }),
      httpExecutor: {
        createRequest: (_options: RequestOptions, callback: (response: any) => void) => ({ on: () => undefined, end: () => callback(response), abort: () => (isAborted = true) }),
        addErrorAndTimeoutHandlers: () => undefined,
      },
    }

    const errors: Array<Error> = []
    const start = performance.now()
    executeTasksUsingMultipleRangeRequests(differentialDownloader, tasks, collector().out, 0, e => errors.push(e))(0)
    expect(performance.now() - start).toBeLessThan(3000)
    // the error message quotes only the first 200 characters of the header
    expect(errors.map(it => it.message)).toEqual([`Content-Type "multipart/byteranges" is expected, but got "multipart/x${" ".repeat(189)}"`])
    expect(isAborted).toBe(true)
  })
})
