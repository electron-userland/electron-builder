import { newError } from "builder-util-runtime"
import fs from "fs"
import { Readable, Writable } from "stream"
import { Operation, OperationKind } from "./downloadPlanBuilder.js"
import { ProgressInfo } from "./ProgressDifferentialDownloadCallbackTransform.js"

const CRLF_HEADER_LIST_END = Buffer.from("\r\n\r\n")
// RFC 2046 requires CRLF, but some CDNs (e.g. Qiniu's "web cache") emit bare LF in multipart/byteranges responses.
const LF_HEADER_LIST_END = Buffer.from("\n\n")
// A terminator may be split across two chunks: keep this many trailing bytes of an unfinished header list.
const HEADER_LIST_END_CARRY = CRLF_HEADER_LIST_END.length - 1
// Parts are separated by "<EOL>--boundary"; these are the sizes of the "<EOL>--" prefix.
const CRLF_DELIMITER_PREFIX_LENGTH = "\r\n--".length
const LF_DELIMITER_PREFIX_LENGTH = "\n--".length
// The header list of a part is a couple of short lines (Content-Type, Content-Range): one longer than this fails the download.
const MAX_HEADER_LIST_LENGTH = 8 * 1024

interface HeaderListEnd {
  // offset just past the terminator
  readonly end: number
  readonly lineFeedOnly: boolean
}

function findHeaderListEnd(data: Buffer): HeaderListEnd | null {
  const crlf = data.indexOf(CRLF_HEADER_LIST_END)
  // "\r\n\r\n" never contains "\n\n", so whichever terminator comes first tells the line ending in use
  const lf = data.indexOf(LF_HEADER_LIST_END)
  if (lf !== -1 && (crlf === -1 || lf < crlf)) {
    return { end: lf + LF_HEADER_LIST_END.length, lineFeedOnly: true }
  }
  if (crlf !== -1) {
    return { end: crlf + CRLF_HEADER_LIST_END.length, lineFeedOnly: false }
  }
  return null
}

enum ReadState {
  INIT,
  HEADER,
  BODY,
}

export interface PartListDataTask {
  readonly oldFileFd: number
  readonly tasks: Array<Operation>
  readonly start: number
  readonly end: number
}

// The old file is shared by every copy and closed by the downloader, so a copy is given a `close` that leaves it open.
function keepOldFileOpen(_fd: number, callback: (error: NodeJS.ErrnoException | null) => void): void {
  callback(null)
}

// the copies that have not closed yet, by the descriptor of the old file they read
const copiesInProgress = new Map<number, Set<Readable>>()

export function copyData(task: Operation, out: Writable, oldFileFd: number, reject: (error: Error) => void, resolve: () => void): void {
  // the download stopped (and may have closed the old file): do not read it again
  if (out.destroyed) {
    reject(new Error("Cannot copy data: the output stream is destroyed"))
    return
  }
  let readStream: fs.ReadStream
  try {
    readStream = fs.createReadStream("", {
      fd: oldFileFd,
      fs: { read: fs.read, close: keepOldFileOpen },
      start: task.start,
      // end is inclusive
      end: task.end - 1,
    })
  } catch (e: unknown) {
    // an invalid range throws synchronously, usually inside the `end` listener of a response or of the previous copy, where it
    // would be an uncaught exception that leaves the download pending
    reject(e instanceof Error ? e : new Error(String(e)))
    return
  }
  const copies = copiesInProgress.get(oldFileFd) ?? new Set<Readable>()
  copies.add(readStream)
  copiesInProgress.set(oldFileFd, copies)
  readStream.once("close", () => {
    copies.delete(readStream)
    if (copies.size === 0) {
      copiesInProgress.delete(oldFileFd)
    }
  })
  const onOutError = (err: Error): void => reject(err)
  readStream.on("error", reject)
  readStream.once("end", () => {
    out.removeListener("error", onOutError)
    resolve()
  })
  out.once("error", onOutError)
  readStream.pipe(out, { end: false })
}

/**
 * Stops the copies that read the old file and resolves once they closed, so that its descriptor can be closed: a read in
 * progress is waited for, as a destroyed stream emits `close` only after it.
 * @internal
 */
export async function stopCopies(oldFileFd: number): Promise<void> {
  const copies = Array.from(copiesInProgress.get(oldFileFd) ?? [])
  await Promise.all(
    copies.map(
      readStream =>
        new Promise<void>(resolve => {
          readStream.once("close", () => resolve())
          readStream.destroy()
        })
    )
  )
}

/**
 * Returns the `boundary` parameter of a `multipart/*` Content-Type, or null when the type is not multipart or names no valid
 * boundary (1 to 70 characters, RFC 2046). Type and parameter names compare case-insensitively; the boundary may be quoted.
 * Parsed without a regular expression over the whole value: one with a lazy subtype followed by optional whitespace backtracks
 * quadratically on a long whitespace run, and a response header can be as long as the HTTP stack accepts (about 256 KB in
 * Electron).
 */
export function parseMultipartBoundary(contentType: string | null | undefined): string | null {
  if (contentType == null) {
    return null
  }
  const [mediaType, ...parameters] = contentType.split(";")
  const type = mediaType.trim().toLowerCase()
  if (!type.startsWith("multipart/") || type.length === "multipart/".length) {
    return null
  }
  for (const parameter of parameters) {
    const separator = parameter.indexOf("=")
    if (separator === -1 || parameter.substring(0, separator).trim().toLowerCase() !== "boundary") {
      continue
    }
    const value = parameter.substring(separator + 1).trim()
    const isQuoted = value.length > 2 && value.startsWith('"') && value.endsWith('"')
    const boundary = isQuoted ? value.substring(1, value.length - 1) : value
    if (boundary.length === 0 || boundary.length > 70 || (isQuoted ? boundary.includes('"') : /[\s"]/.test(boundary))) {
      return null
    }
    return boundary
  }
  return null
}

export class DataSplitter extends Writable {
  // properties for progress update calculations
  private start = Date.now() // download start time used to calculate average rate
  private nextUpdate = this.start + 1000 // timestamp of next update to prevent updates more often than once per second
  private transferred = 0 // total number of bytes transferred
  private delta = 0 // number of bytes transferred since last update, reset after each update

  partIndex = -1

  // Trailing bytes (at most HEADER_LIST_END_CARRY) of a header list that is not complete yet. Header lists are ignored,
  // so nothing more needs to be kept — only enough to find a terminator that straddles two chunks.
  private headerListTail: Buffer | null = null
  // bytes of the current part's header list read so far
  private headerListLength = 0
  private readState = ReadState.INIT
  private ignoreByteCount = 0
  private remainingPartDataCount = 0

  private readonly boundaryTextLength: number
  // size of "<EOL>--boundary" between parts; corrected once the line ending used by the server is known
  private boundaryLength: number

  constructor(
    private readonly out: Writable,
    private readonly options: PartListDataTask,
    private readonly partIndexToTaskIndex: Map<number, number>,
    boundary: string,
    private readonly partIndexToLength: Array<number>,
    private readonly finishHandler: () => any,
    private readonly grandTotalBytes: number,
    private readonly onProgress?: (info: ProgressInfo) => any,
    // stops the response: what follows the last part is not read
    private readonly stopResponse?: () => void
  ) {
    super()

    this.boundaryTextLength = boundary.length
    this.boundaryLength = boundary.length + 4 /* size of \r\n-- */
    // first chunk doesn't start with \r\n
    this.ignoreByteCount = this.boundaryLength - 2
  }

  get isFinished(): boolean {
    return this.partIndex === this.partIndexToLength.length
  }

  // noinspection JSUnusedGlobalSymbols
  _write(data: Buffer, encoding: string, callback: (error?: Error) => void): void {
    if (this.isFinished) {
      // every part is written: the rest of the answer (its closing delimiter at most) is not needed
      this.stopResponse?.()
      callback()
      return
    }

    this.handleData(data)
      .then(() => {
        if (this.onProgress) {
          const now = Date.now()
          if ((now >= this.nextUpdate || this.transferred === this.grandTotalBytes) && this.grandTotalBytes && (now - this.start) / 1000) {
            this.nextUpdate = now + 1000

            this.onProgress({
              total: this.grandTotalBytes,
              delta: this.delta,
              transferred: this.transferred,
              percent: (this.transferred / this.grandTotalBytes) * 100,
              bytesPerSecond: Math.round(this.transferred / ((now - this.start) / 1000)),
            })
            this.delta = 0
          }
        }

        callback()
      })
      .catch(callback)
  }

  private async handleData(chunk: Buffer): Promise<undefined> {
    let start = 0

    if (this.ignoreByteCount !== 0 && this.remainingPartDataCount !== 0) {
      throw newError("Internal error", "ERR_DATA_SPLITTER_BYTE_COUNT_MISMATCH")
    }

    if (this.ignoreByteCount > 0) {
      const toIgnore = Math.min(this.ignoreByteCount, chunk.length)
      this.ignoreByteCount -= toIgnore
      start = toIgnore
    } else if (this.remainingPartDataCount > 0) {
      const toRead = Math.min(this.remainingPartDataCount, chunk.length)
      this.remainingPartDataCount -= toRead
      await this.processPartData(chunk, 0, toRead)
      start = toRead
    }

    if (start === chunk.length) {
      return
    }

    if (this.readState === ReadState.HEADER) {
      const headerListEnd = this.searchHeaderListEnd(chunk, start)
      if (headerListEnd === -1) {
        return
      }

      start = headerListEnd
      this.readState = ReadState.BODY
    }

    while (true) {
      if (this.readState === ReadState.BODY) {
        this.readState = ReadState.INIT
      } else {
        this.partIndex++

        let taskIndex = this.partIndexToTaskIndex.get(this.partIndex)
        if (taskIndex == null) {
          if (this.isFinished) {
            taskIndex = this.options.end
          } else {
            throw newError("taskIndex is null", "ERR_DATA_SPLITTER_TASK_INDEX_IS_NULL")
          }
        }

        let prevTaskIndex = this.options.start
        if (this.partIndex !== 0) {
          const prevPartTaskIndex = this.partIndexToTaskIndex.get(this.partIndex - 1)
          if (prevPartTaskIndex == null) {
            throw newError("prevTaskIndex is null", "ERR_DATA_SPLITTER_TASK_INDEX_IS_NULL")
          }
          prevTaskIndex = prevPartTaskIndex + 1 /* prev part is download, next maybe copy */
        }
        if (prevTaskIndex < taskIndex) {
          await this.copyExistingData(prevTaskIndex, taskIndex)
        } else if (prevTaskIndex > taskIndex) {
          throw newError("prevTaskIndex must be < taskIndex", "ERR_DATA_SPLITTER_TASK_INDEX_ASSERT_FAILED")
        }

        if (this.isFinished) {
          this.onPartEnd()
          this.finishHandler()
          return
        }

        start = this.searchHeaderListEnd(chunk, start)

        if (start === -1) {
          this.readState = ReadState.HEADER
          return
        }
      }

      const partLength = this.partIndexToLength[this.partIndex]
      const end = start + partLength
      const effectiveEnd = Math.min(end, chunk.length)
      await this.processPartStarted(chunk, start, effectiveEnd)
      this.remainingPartDataCount = partLength - (effectiveEnd - start)
      if (this.remainingPartDataCount > 0) {
        return
      }

      start = end + this.boundaryLength
      if (start >= chunk.length) {
        this.ignoreByteCount = this.boundaryLength - (chunk.length - end)
        return
      }
    }
  }

  private copyExistingData(index: number, end: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const w = (): void => {
        if (index === end) {
          resolve()
          return
        }

        const task = this.options.tasks[index]
        if (task.kind !== OperationKind.COPY) {
          reject(new Error("Task kind must be COPY"))
          return
        }

        copyData(task, this.out, this.options.oldFileFd, reject, () => {
          index++
          w()
        })
      }
      w()
    })
  }

  private searchHeaderListEnd(chunk: Buffer, readOffset: number): number {
    const tail = this.headerListTail
    const carried = tail == null ? 0 : tail.length
    const data = tail == null ? chunk.subarray(readOffset) : Buffer.concat([tail, chunk.subarray(readOffset)])
    const found = findHeaderListEnd(data)
    this.headerListLength += (found == null ? data.length : found.end) - carried
    if (this.headerListLength > MAX_HEADER_LIST_LENGTH) {
      throw newError(`The header list of part ${this.partIndex} of the multipart answer is longer than ${MAX_HEADER_LIST_LENGTH} bytes`, "ERR_UPDATER_MULTIPART_HEADER_TOO_LARGE")
    }
    if (found != null) {
      this.headerListTail = null
      this.headerListLength = 0
      // the separator size follows the line ending the server actually uses
      this.boundaryLength = this.boundaryTextLength + (found.lineFeedOnly ? LF_DELIMITER_PREFIX_LENGTH : CRLF_DELIMITER_PREFIX_LENGTH)
      // the carried bytes were already searched, so the terminator always ends inside the current chunk
      return readOffset + found.end - carried
    }

    // not all headers data were received; copy the tail so the chunk itself is not retained
    this.headerListTail = Buffer.from(data.subarray(Math.max(0, data.length - HEADER_LIST_END_CARRY)))
    return -1
  }

  private actualPartLength = 0

  private onPartEnd(): void {
    const expectedLength = this.partIndexToLength[this.partIndex - 1]
    if (this.actualPartLength !== expectedLength) {
      throw newError(`Expected length: ${expectedLength} differs from actual: ${this.actualPartLength}`, "ERR_DATA_SPLITTER_LENGTH_MISMATCH")
    }
    this.actualPartLength = 0
  }

  private processPartStarted(data: Buffer, start: number, end: number): Promise<void> {
    if (this.partIndex !== 0) {
      this.onPartEnd()
    }
    return this.processPartData(data, start, end)
  }

  private processPartData(data: Buffer, start: number, end: number): Promise<void> {
    this.actualPartLength += end - start
    this.transferred += end - start
    this.delta += end - start
    const out = this.out
    if (out.write(start === 0 && data.length === end ? data : data.slice(start, end))) {
      return Promise.resolve()
    } else {
      return new Promise((resolve, reject) => {
        out.on("error", reject)
        out.once("drain", () => {
          out.removeListener("error", reject)
          resolve()
        })
      })
    }
  }
}
