import { ApiRequestOptions, BlockMapDataHolder, DigestTransform, HttpExecutor, configureRequestUrl, configureRequestOptions, newError } from "builder-util-runtime"
import { BlockMap } from "builder-util-runtime"
import { detectSha512Encoding, urlWithoutQuery } from "builder-util-runtime/internal"
import fsExtra from "fs-extra"
import { createWriteStream, WriteStream } from "fs"
import { IncomingMessage, OutgoingHttpHeaders, RequestOptions } from "http"
import { Transform } from "stream"
import { ProgressInfo, CancellationError, CancellationToken } from "builder-util-runtime"
import { Logger, NonThrowableLogger } from "../types.js"
import { isDebugLogged, nonThrowingLogger, throwIfCancelled } from "../util.js"
import { copyData, stopCopies } from "./DataSplitter.js"
import { URL } from "url"
import { coalesceDownloadGaps, computeOperations, downloadGapCoalesceThreshold, Operation, OperationKind } from "./downloadPlanBuilder.js"
import {
  AbortableRequest,
  checkIsPartialContent,
  ERR_MULTIPLE_RANGES_NOT_SUPPORTED,
  executeTasksUsingMultipleRangeRequests,
  RangeRequestTarget,
  requestRange,
} from "./multipleRangeDownloader.js"
import { ProgressDifferentialDownloadCallbackTransform, ProgressDifferentialDownloadInfo } from "./ProgressDifferentialDownloadCallbackTransform.js"
import { SingleRangeReadAhead } from "./singleRangeReadAhead.js"

export interface DifferentialDownloaderOptions {
  readonly oldFile: string
  readonly newUrl: URL
  readonly logger: Logger
  readonly newFile: string

  readonly requestHeaders: OutgoingHttpHeaders | null

  readonly isUseMultipleRangeRequest?: boolean

  readonly cancellationToken: CancellationToken
  onProgress?: (progress: ProgressInfo) => void
}

/**
 * Code of the error for a block map that cannot be planned on: empty, larger than its limit, malformed, not describing the update, or
 * not the one the update manifest names by `blockMapSha512`. Its message describes it fully, so the fallback logs it without a stack.
 * @internal
 */
export const ERR_UPDATER_INVALID_BLOCKMAP = "ERR_UPDATER_INVALID_BLOCKMAP"

/**
 * The most bytes a compressed (v2 or embedded) block map of a `fileSize`-byte file may inflate to, and the most compressed bytes of
 * an embedded one that are read. A v2 map costs about 33 bytes of JSON per block, so even the finest chunker for file data (stored
 * archive members, 8 KiB average) writes about fileSize / 250: the limit leaves ample headroom, while a body crafted to inflate
 * to gigabytes is rejected once it passes the limit, before it can exhaust the memory of (or block) the main process. 64 MiB
 * when the size is unknown. A v3 map, about 10 bytes per block, is held to the same limit.
 * @internal
 */
export function blockMapSizeLimit(fileSize: number | null | undefined): number {
  const max = 64 * 1024 * 1024
  // a NaN maxOutputLength would mean no limit at all to zlib
  return typeof fileSize === "number" && fileSize > 0 ? Math.min(max, Math.max(8 * 1024 * 1024, Math.ceil(fileSize / 16))) : max
}

/**
 * Where the blocks of `blockMap` end, or null if it is not a well-formed blockmap.
 * @internal
 */
export function getBlockMapEnd(blockMap: unknown): number | null {
  if (blockMap == null || typeof blockMap !== "object") {
    return null
  }
  const { files } = blockMap as { files?: unknown }
  if (!Array.isArray(files)) {
    return null
  }
  let end = 0
  for (const blockMapFile of files) {
    if (blockMapFile == null || typeof blockMapFile !== "object") {
      return null
    }
    const { offset, sizes, checksums } = blockMapFile as { offset?: unknown; sizes?: unknown; checksums?: unknown }
    if (typeof offset !== "number" || !Number.isFinite(offset) || offset < 0 || !Array.isArray(sizes) || !Array.isArray(checksums) || checksums.length !== sizes.length) {
      return null
    }
    let fileEnd = offset
    for (const size of sizes) {
      if (typeof size !== "number" || !Number.isFinite(size) || size < 0) {
        return null
      }
      fileEnd += size
    }
    end = Math.max(end, fileEnd)
  }
  return end
}

export abstract class DifferentialDownloader {
  fileMetadataBuffer: Buffer | null = null

  readonly logger: NonThrowableLogger

  // range requests that have not closed yet, aborted when the download is cancelled or fails
  private readonly requestsInFlight = new Set<AbortableRequest>()

  // starts from the provider's choice; turned off for the rest of this download when the server rejects multi-range requests
  private isUseMultipleRangeRequest: boolean

  // noinspection TypeScriptAbstractClassConstructorCanBeMadeProtected
  constructor(
    protected readonly blockAwareFileInfo: BlockMapDataHolder,
    readonly httpExecutor: HttpExecutor<any>,
    readonly options: DifferentialDownloaderOptions
  ) {
    // logging runs in stream and response callbacks, where a throwing logger would escape as an uncaught exception
    this.logger = nonThrowingLogger(options.logger)
    this.isUseMultipleRangeRequest = options.isUseMultipleRangeRequest === true
  }

  createRequestOptions(): ApiRequestOptions {
    // requestRange follows a redirect itself, with the headers the executor's cross-origin header policy keeps and its own (Accept, Range)
    // when the target is on another origin
    const result: ApiRequestOptions & { redirect: "manual" } = {
      headers: {
        ...this.options.requestHeaders,
        accept: "*/*",
      },
      ownHeaders: { accept: "*/*" },
      redirect: "manual",
    }
    configureRequestUrl(this.options.newUrl, result)
    // user-agent, cache-control and other common options
    configureRequestOptions(result)
    return result
  }

  /**
   * Creates a request for a part of the new file, tracked so that a cancel or a failure aborts it even when no data flows.
   * @internal
   */
  createRangeRequest(requestOptions: RequestOptions, callback: (response: IncomingMessage) => void): any {
    const request = this.httpExecutor.createRequest(requestOptions, callback)
    this.requestsInFlight.add(request)
    request.on("close", () => this.requestsInFlight.delete(request))
    return request
  }

  private abortRequestsInFlight(): void {
    for (const request of this.requestsInFlight) {
      try {
        request.abort()
      } catch (e: unknown) {
        // runs inside CancellationToken.cancel(), which must not throw
        this.logger.warn(`Cannot abort request: ${e}`)
      }
    }
    this.requestsInFlight.clear()
  }

  protected doDownload(oldBlockMap: BlockMap, newBlockMap: BlockMap): Promise<any> {
    // we don't check other metadata like compressionMethod - generic check that it is make sense to differentially update is suitable for it
    if (oldBlockMap.version !== newBlockMap.version) {
      throw new Error(`version is different (${oldBlockMap.version} - ${newBlockMap.version}), full download is required`)
    }

    return this.downloadBlockOperations(computeOperations(oldBlockMap, newBlockMap, this.logger))
  }

  /**
   * Downloads the plan of `blockOperations` (one operation per run of blocks, before any gap is downloaded through). If a multipart
   * request is rejected, the same operations are planned again for a single-range host, whose gaps are larger.
   */
  private downloadBlockOperations(blockOperations: Array<Operation>): Promise<void> {
    // download through small COPY gaps: fewer ranges = fewer requests on single-range hosts, while a multipart host
    // only charges a few bytes of framing per range (coalesceDownloadGaps does not modify blockOperations)
    const operations = coalesceDownloadGaps(blockOperations, downloadGapCoalesceThreshold(this.isUseMultipleRangeRequest))
    // a plan can hold an operation per block: it is serialized only for a logger that receives debug messages
    if (isDebugLogged(this.logger)) {
      this.logger.debug(JSON.stringify(operations, null, 2))
    }

    let downloadSize = 0
    let copySize = 0
    for (const operation of operations) {
      // Zero-size, negative or fractional blocks or offsets make ranges that cannot be requested or read from the old file: reject the
      // plan before any I/O, so the update falls back to a full download
      if (!Number.isSafeInteger(operation.start) || !Number.isSafeInteger(operation.end) || operation.start < 0 || operation.end <= operation.start) {
        throw new Error(`Invalid ${OperationKind[operation.kind]} range [${operation.start}, ${operation.end}) in the download plan: malformed blockmap`)
      }
      const length = operation.end - operation.start
      if (operation.kind === OperationKind.DOWNLOAD) {
        downloadSize += length
      } else {
        copySize += length
      }
    }

    const newSize = this.blockAwareFileInfo.size
    // a map without blocks (or an update of unknown, zero or invalid size) plans nothing: "downloading" it would write an empty file
    if (newSize == null || !Number.isSafeInteger(newSize) || newSize <= 0 || operations.length === 0) {
      throw newError(`The block maps plan no data (${operations.length} operations for a ${newSize ?? "unknown"}-byte file)`, ERR_UPDATER_INVALID_BLOCKMAP)
    }
    if (downloadSize + copySize + (this.fileMetadataBuffer == null ? 0 : this.fileMetadataBuffer.length) !== newSize) {
      throw new Error(`Internal error, size mismatch: downloadSize: ${downloadSize}, copySize: ${copySize}, newSize: ${newSize}`)
    }

    this.logger.info(`Full: ${formatBytes(newSize)}, To download: ${formatBytes(downloadSize)} (${Math.round(downloadSize / (newSize / 100))}%)`)

    return this.downloadFile(operations, newSize).catch((e: unknown) => {
      // a cancel (or a failure caused by one, such as an aborted request) ends the download instead of starting the retry
      throwIfCancelled(e, this.options.cancellationToken)
      // anything but our own rejection (including a non-Error throw) is rethrown as is
      if (!(e instanceof Error) || !("code" in e) || e.code !== ERR_MULTIPLE_RANGES_NOT_SUPPORTED || !this.isUseMultipleRangeRequest) {
        throw e
      }
      // The new file is rewritten from the start, and each single-range answer is checked, so a host that ignores ranges
      // fails on its first request instead of streaming the whole file per range.
      this.logger.warn(`${e.message}: retrying with one range per request`)
      this.isUseMultipleRangeRequest = false
      return this.downloadBlockOperations(blockOperations)
    })
  }

  private async downloadFile(tasks: Array<Operation>, newSize: number): Promise<void> {
    if (this.options.cancellationToken.cancelled) {
      throw new CancellationError()
    }
    const oldFileFd = await fsExtra.open(this.options.oldFile, "r")
    try {
      await this.doDownloadFile(tasks, oldFileFd, newSize)
    } finally {
      // after a failure, a copy may still read the old file: closing the descriptor under it would fail the read or, worse,
      // let it read whatever file reuses the descriptor number
      await stopCopies(oldFileFd)
      await fsExtra.close(oldFileFd).catch((e: unknown) => this.logger.error(`cannot close file "${this.options.oldFile}": ${e}`))
    }
  }

  private async doDownloadFile(tasks: Array<Operation>, oldFileFd: number, newSize: number): Promise<void> {
    // fileOut owns the descriptor of the new file: it closes it when it finishes, fails or is destroyed
    const fileOut = createWriteStream(this.options.newFile, { fd: await fsExtra.open(this.options.newFile, "w") })
    const fileOutClosed = new Promise<void>(resolve => fileOut.once("close", () => resolve()))
    const streams: Array<any> = []
    try {
      await this.writeNewFile(tasks, oldFileFd, fileOut, streams, newSize)
    } catch (e: unknown) {
      // stop everything that may still write the new file or start another copy from the old one
      this.abortRequestsInFlight()
      for (const stream of streams) {
        stream.destroy()
      }
      fileOut.destroy()
      await fileOutClosed
      throw e
    }
  }

  private writeNewFile(tasks: Array<Operation>, oldFileFd: number, fileOut: WriteStream, streams: Array<any>, newSize: number): Promise<void> {
    // A cancel is otherwise only noticed by the progress transform when data flows, so a stalled range request would never
    // settle: createPromise rejects on cancel (and unsubscribes once settled), and the requests in flight are aborted.
    return this.options.cancellationToken.createPromise<void>((resolve, reject, onCancel) => {
      onCancel(() => this.abortRequestsInFlight())

      // Create our download info transformer if we have one
      let downloadInfoTransform: ProgressDifferentialDownloadCallbackTransform | undefined = undefined
      if (!this.isUseMultipleRangeRequest && this.options.onProgress) {
        const expectedByteCounts: Array<number> = []
        let grandTotalBytes = 0

        for (const task of tasks) {
          if (task.kind === OperationKind.DOWNLOAD) {
            expectedByteCounts.push(task.end - task.start)
            grandTotalBytes += task.end - task.start
          }
        }

        const progressDifferentialDownloadInfo: ProgressDifferentialDownloadInfo = {
          expectedByteCounts: expectedByteCounts,
          grandTotal: grandTotalBytes,
        }

        downloadInfoTransform = new ProgressDifferentialDownloadCallbackTransform(progressDifferentialDownloadInfo, this.options.cancellationToken, this.options.onProgress)
        streams.push(downloadInfoTransform)
      }

      // Every byte of the new file passes this before it is hashed and written. The plan adds up to the declared size (see doDownload), so a
      // range answer that carries more than its range would write past it: the download fails at the first byte past that size, before it is
      // written. The progress transform stays in front of it: the writer starts the next operation from the callback of writing a range read
      // ahead to the first stream, and the progress transform must have counted the range by then.
      let writtenSize = 0
      streams.push(
        new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            writtenSize += chunk.length
            if (writtenSize > newSize) {
              callback(
                newError(
                  `A range answer carries more data than its range: the differential download stops at the ${newSize} bytes declared for the update`,
                  "ERR_UPDATER_DOWNLOAD_SIZE_EXCEEDED"
                )
              )
              return
            }
            callback(null, chunk)
          },
        })
      )

      // like the full download, accept the legacy hex encoding of the manifest's sha512
      const sha512 = this.blockAwareFileInfo.sha512
      const digestTransform = new DigestTransform(sha512, "sha512", detectSha512Encoding(sha512))
      // to simply debug, do manual validation to allow file to be fully written
      digestTransform.isValidateOnEnd = false
      streams.push(digestTransform)

      // noinspection JSArrowFunctionCanBeReplacedWithShorthand
      fileOut.on("finish", () => {
        ;(fileOut.close as any)(() => {
          try {
            digestTransform.validate()
          } catch (e: any) {
            reject(e)
            return
          }

          resolve()
        })
      })

      streams.push(fileOut)

      let lastStream = null
      for (const stream of streams) {
        stream.on("error", reject)
        if (lastStream == null) {
          lastStream = stream
        } else {
          lastStream = lastStream.pipe(stream)
        }
      }

      const firstStream = streams[0]

      let w: any
      if (this.isUseMultipleRangeRequest) {
        w = executeTasksUsingMultipleRangeRequests(this, tasks, firstStream, oldFileFd, reject)
        w(0)
        return
      }

      let downloadOperationCount = 0
      this.logger.info(`Differential download: ${urlWithoutQuery(this.options.newUrl)}`)

      // once a request is redirected, the remaining ranges are requested from the redirect target
      const target: RangeRequestTarget = { options: this.createRequestOptions() }
      // the next small ranges are requested while earlier ones are written: one round trip per range is the cost otherwise
      const readAhead = new SingleRangeReadAhead(this, target, tasks, firstStream, reject)

      const onRangeWritten = (index: number): void => {
        // Pass on that we are downloading a segment
        if (downloadInfoTransform) {
          downloadInfoTransform.endRangeDownload()
        }

        if (++downloadOperationCount === 100) {
          downloadOperationCount = 0
          setTimeout(() => w(index), 1000)
        } else {
          w(index)
        }
      }

      w = (index: number): void => {
        if (index >= tasks.length) {
          if (this.fileMetadataBuffer != null) {
            firstStream.write(this.fileMetadataBuffer)
          }
          firstStream.end()
          return
        }

        const isReadAhead = readAhead.advance(index)
        const operationIndex = index
        const operation = tasks[index++]
        if (isReadAhead) {
          if (downloadInfoTransform) {
            downloadInfoTransform.beginRangeDownload()
          }
          readAhead.take(operationIndex, data => {
            // the callback runs once the chunk went through the first stream (the progress transform), so the progress of this
            // range is reported before the next operation begins
            firstStream.write(data, (error: Error | null | undefined) => {
              if (error == null) {
                onRangeWritten(index)
              }
            })
          })
          return
        }

        if (operation.kind === OperationKind.COPY) {
          // We are copying, let's not send status updates to the UI
          if (downloadInfoTransform) {
            downloadInfoTransform.beginFileCopy()
          }

          copyData(operation, firstStream, oldFileFd, reject, () => w(index))
          return
        }

        const range = `bytes=${operation.start}-${operation.end - 1}`

        this.logger?.debug?.(`download range: ${range}`)

        // We are starting to download
        if (downloadInfoTransform) {
          downloadInfoTransform.beginRangeDownload()
        }

        requestRange(
          this,
          target,
          range,
          response => {
            response.on("error", reject)
            // before the abort listener: rejecting a response destroys it, which would otherwise report a server abort
            if (!checkIsPartialContent(response, operation.start, operation.end - 1, reject)) {
              return
            }
            response.on("aborted", () => {
              reject(new Error("response has been aborted by the server"))
            })
            readAhead.onRangeAnswered()

            response.pipe(firstStream, {
              end: false,
            })
            response.once("end", () => {
              readAhead.endStreaming()
              onRangeWritten(index)
            })
          },
          reject,
          firstStream
        )
        // after the request above, so that the ranges are requested in plan order
        readAhead.beginStreaming(operationIndex)
      }

      w(0)
    })
  }

  protected async readRemoteBytes(start: number, endInclusive: number): Promise<Buffer> {
    const buffer = Buffer.allocUnsafe(endInclusive + 1 - start)
    let position = 0
    await this.request(start, endInclusive, chunk => {
      chunk.copy(buffer, position)
      position += chunk.length
    })

    if (position !== buffer.length) {
      throw new Error(`Received data length ${position} is not equal to expected ${buffer.length}`)
    }
    return buffer
  }

  private request(start: number, endInclusive: number, dataHandler: (chunk: Buffer) => void): Promise<void> {
    return this.options.cancellationToken.createPromise<void>((resolve, reject, onCancel) => {
      onCancel(() => this.abortRequestsInFlight())
      requestRange(
        this,
        { options: this.createRequestOptions() },
        `bytes=${start}-${endInclusive}`,
        (response, request) => {
          response.on("error", reject)
          // before the abort listener: rejecting a response destroys it, which would otherwise report a server abort
          if (!checkIsPartialContent(response, start, endInclusive, reject)) {
            return
          }

          response.on("aborted", () => {
            reject(new Error("response has been aborted by the server"))
          })

          // the answer fills a buffer of the range's length: a byte past it fails the read at once, and the rest is not received
          const length = endInclusive + 1 - start
          let received = 0
          response.on("data", (chunk: Buffer) => {
            received += chunk.length
            if (received > length) {
              // before destroying the response, so that its abort is not reported first
              reject(newError(`Received data length exceeds the requested ${length} bytes of range bytes=${start}-${endInclusive}`, "ERR_UPDATER_DOWNLOAD_SIZE_EXCEEDED"))
              response.destroy()
              request.abort()
              return
            }
            dataHandler(chunk)
          })
          response.on("end", () => resolve())
        },
        reject
      )
    })
  }
}

function formatBytes(value: number, symbol = " KB"): string {
  return new Intl.NumberFormat("en").format((value / 1024).toFixed(2) as any) + symbol
}
