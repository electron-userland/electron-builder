import { newError } from "builder-util-runtime"
import * as nodeFs from "fs"
import type { Stats } from "fs"
import { createRequire } from "node:module"
import * as path from "path"
import { kMaxLength } from "buffer"
import { createGunzip, gunzipSync } from "zlib"
import { ELF_HEADER_SIZE, ELF_MACHINES, elfMachine } from "./elf.js"

// import.meta is empty when a bundler inlines this module into a CommonJS bundle
const require = createRequire(import.meta.url ?? process.execPath)

function isFsModule(value: unknown): value is typeof nodeFs {
  return typeof value === "object" && value !== null && "lstatSync" in value && typeof value.lstatSync === "function" && "promises" in value && typeof value.promises === "object"
}

/**
 * The file system functions of the tar.gz update. In Electron, `fs` reads a path through an `.asar` file as an archive, so the app's own
 * `resources/app.asar` could neither be extracted nor removed as a file (`Invalid package`): Electron's `original-fs` module has no asar
 * support. Plain Node (the tests) has no such module and no asar support.
 * @internal
 */
export const archiveFs: typeof nodeFs = (() => {
  if (process.versions.electron == null) {
    return nodeFs
  }
  try {
    const originalFs: unknown = require("original-fs")
    return isFsModule(originalFs) ? originalFs : nodeFs
  } catch {
    return nodeFs
  }
})()

const {
  accessSync,
  closeSync,
  constants: fsConstants,
  createReadStream,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeSync,
} = archiveFs

/** Where the `tar.gz` update of a Linux app is described. */
export const TAR_GZ_UPDATE_DOCS = "https://www.electron.build/docs/features/auto-update#linux-targz"

const BLOCK_SIZE = 512
/** A pax extended header or a GNU long name is read into memory: a few KiB in practice, this is far above any real one. */
const MAX_METADATA_SIZE = 1024 * 1024
/**
 * The permissions an archive can give a file or directory: never write access for the group or others, which an archive that was built with
 * loose permissions would otherwise hand out, whatever the user's umask is.
 */
const MODE_MASK = 0o755
/** How many segments an entry name or a link target can have: each one is resolved for every entry, so deep paths would take hours. */
const MAX_PATH_SEGMENTS = 128

/**
 * How large the content of an update archive may be once decompressed, in bytes, and how many entries it may have: far above any Electron
 * app (a few hundred MB and some thousand files), so that an archive that decompresses to much more (a gzip bomb) fails before it fills the
 * disk or, for the install on quit, the memory.
 * @internal
 */
export interface TarGzLimits {
  readonly maxSize: number
  readonly maxEntries: number
}

const LIMITS: TarGzLimits = { maxSize: 4 * 1024 * 1024 * 1024, maxEntries: 1_000_000 }

/** What the next entry header takes from the pax extended header or the GNU long name/link entries before it. */
interface EntryOverrides {
  path?: string
  linkpath?: string
  size?: number
}

interface EntryHeader {
  readonly name: string
  readonly mode: number
  readonly size: number
  readonly type: string
  readonly linkname: string
}

type State =
  | { readonly kind: "header" }
  | { kind: "file"; remaining: number; readonly fd: number; readonly padding: number }
  | { kind: "metadata"; remaining: number; readonly chunks: Array<Buffer>; readonly type: string; readonly padding: number }
  | { kind: "skip"; remaining: number }
  | { readonly kind: "end" }

const HEADER: State = { kind: "header" }

function invalidArchive(message: string): Error {
  return newError(`The tar.gz update is not installed: ${message}. See ${TAR_GZ_UPDATE_DOCS}`, "ERR_UPDATER_INVALID_UPDATE_FILE")
}

function readString(block: Buffer, offset: number, length: number): string {
  const field = block.subarray(offset, offset + length)
  const end = field.indexOf(0)
  return field.subarray(0, end === -1 ? field.length : end).toString("utf8")
}

/** An octal number field, or a base-256 one (GNU tar, for sizes of 8 GiB and more). */
function readNumber(block: Buffer, offset: number, length: number): number {
  const field = block.subarray(offset, offset + length)
  if ((field[0] & 0x80) !== 0) {
    let value = field[0] & 0x7f
    for (let i = 1; i < field.length; i++) {
      value = value * 256 + field[i]
    }
    return value
  }
  const text = readString(block, offset, length).trim()
  if (text.length === 0) {
    return 0
  }
  if (!/^[0-7]+$/.test(text)) {
    throw invalidArchive(`a tar header has a malformed number field (${JSON.stringify(text)})`)
  }
  return parseInt(text, 8)
}

function padding(size: number): number {
  const rest = size % BLOCK_SIZE
  return rest === 0 ? 0 : BLOCK_SIZE - rest
}

/** Records of a pax extended header: `<length> <key>=<value>\n`. */
function parsePax(data: Buffer, overrides: EntryOverrides): void {
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    if (space === -1) {
      throw invalidArchive("a pax extended header is malformed")
    }
    const length = parseInt(data.subarray(offset, space).toString("utf8"), 10)
    if (!Number.isSafeInteger(length) || length <= space - offset || offset + length > data.length) {
      throw invalidArchive("a pax extended header is malformed")
    }
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8")
    const separator = record.indexOf("=")
    if (separator !== -1) {
      const key = record.substring(0, separator)
      const value = record.substring(separator + 1)
      if (key === "path") {
        overrides.path = value
      } else if (key === "linkpath") {
        overrides.linkpath = value
      } else if (key === "size") {
        // decimal digits only: Number() would also take "0x10", "1e3" or ""
        if (!/^[0-9]+$/.test(value)) {
          throw invalidArchive("a pax extended header has a malformed size")
        }
        overrides.size = Number(value)
      }
    }
    offset += length
  }
}

/** Writes what was written to `file` to the disk, so that a power loss right after the swap does not leave an install of empty files. */
function closeSynced(fd: number): void {
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Like {@link closeSynced} for the entries of a directory. Best effort: not every file system can sync a directory. */
function syncDirectory(dir: string): void {
  try {
    closeSynced(openSync(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW))
  } catch {
    // the files themselves are synced
  }
}

function isWithin(root: string, file: string): boolean {
  return file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
}

function errorCode(e: unknown): string | null {
  return e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : null
}

function lstatOrNull(file: string): Stats | null {
  try {
    return lstatSync(file)
  } catch (e: unknown) {
    if (errorCode(e) === "ENOENT") {
      return null
    }
    throw e
  }
}

/**
 * Writes the entries of a tar stream below a directory, rejecting every entry that would write or point outside it. The archive is
 * not trusted for anything but the content of its files:
 * - an entry name that is absolute or has a `..` segment is rejected;
 * - every write goes to a path whose parent directory resolves (by realpath, at the time of the write) inside the directory, so a
 *   symbolic link of the archive cannot redirect a later entry;
 * - a symbolic link must point inside the directory, from its real parent directory; once all entries are written, it must lead inside
 *   the app (the archive's single top-level directory, which becomes the install, see {@link appRootOf}) at every step of its
 *   resolution (`verifyLink`), since a link that pointed inside when it was written can be redirected by a later entry, and a link that
 *   leaves the app and comes back by its name in the staging directory leads elsewhere once the app is renamed to the install;
 * - a hard link must name a regular file that resolves inside the directory;
 * - device files, FIFOs and other special entries are rejected;
 * - file and directory modes keep only {@link MODE_MASK}: no setuid, setgid or sticky bit, and no write access for the group or others;
 * - an archive with more than {@link TarGzLimits.maxEntries} entries, counting directories that no entry creates, or with paths of more
 *   than {@link MAX_PATH_SEGMENTS} segments is rejected (the size limit is applied by the decompression, see {@link extractTarGz}).
 *
 * Every file and directory is on the disk when {@link end} returns.
 *
 * Fed with {@link write} and {@link end}; synchronous, so that both the install on quit (which cannot wait) and the asynchronous
 * install can use it.
 */
export class TarExtractor {
  private readonly rootReal: string
  private state: State = HEADER
  private header = Buffer.alloc(BLOCK_SIZE)
  private headerLength = 0
  private overrides: EntryOverrides = {}
  private zeroBlocks = 0
  private entries = 0
  private readonly directoryModes = new Map<string, number>()
  private readonly directories: Array<string> = []
  private readonly links: Array<string> = []

  /** @param root an existing, empty directory */
  constructor(
    root: string,
    private readonly maxEntries: number = LIMITS.maxEntries
  ) {
    this.rootReal = realpathSync.native(root)
  }

  write(chunk: Buffer): void {
    let offset = 0
    while (offset < chunk.length) {
      const state = this.state
      switch (state.kind) {
        case "end":
          return
        case "header": {
          const length = Math.min(BLOCK_SIZE - this.headerLength, chunk.length - offset)
          chunk.copy(this.header, this.headerLength, offset, offset + length)
          this.headerLength += length
          offset += length
          if (this.headerLength === BLOCK_SIZE) {
            this.headerLength = 0
            this.readHeader(this.header)
          }
          break
        }
        case "file": {
          const length = Math.min(state.remaining, chunk.length - offset)
          let written = 0
          while (written < length) {
            written += writeSync(state.fd, chunk, offset + written, length - written)
          }
          state.remaining -= length
          offset += length
          if (state.remaining === 0) {
            // first: a file that fails to close is not closed again by abort
            this.state = state.padding === 0 ? HEADER : { kind: "skip", remaining: state.padding }
            closeSynced(state.fd)
          }
          break
        }
        case "metadata": {
          const length = Math.min(state.remaining, chunk.length - offset)
          state.chunks.push(Buffer.from(chunk.subarray(offset, offset + length)))
          state.remaining -= length
          offset += length
          if (state.remaining === 0) {
            this.readMetadata(state.type, Buffer.concat(state.chunks))
            this.state = state.padding === 0 ? HEADER : { kind: "skip", remaining: state.padding }
          }
          break
        }
        case "skip": {
          const length = Math.min(state.remaining, chunk.length - offset)
          state.remaining -= length
          offset += length
          if (state.remaining === 0) {
            this.state = HEADER
          }
          break
        }
      }
    }
  }

  /** Checks that the archive ended where an archive can end, sets the directory modes and verifies the symbolic links. */
  end(): void {
    const state = this.state
    // GNU tar ends an archive with two zero blocks, some writers with one; an archive cut in the middle of an entry is truncated
    if (state.kind !== "end" && !(state.kind === "header" && this.headerLength === 0 && this.zeroBlocks <= 1 && Object.keys(this.overrides).length === 0)) {
      throw invalidArchive("the archive is truncated")
    }
    const appRoot = appRootOf(this.rootReal)
    for (const link of this.links) {
      this.verifyLink(appRoot, link)
    }
    // last, and deepest first: a directory without write permission is written into before its mode is set
    for (const [dir, mode] of [...this.directoryModes].reverse()) {
      // owner rwx stays, so that the install can be replaced and removed by the next update
      const fd = openSync(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW)
      try {
        fchmodSync(fd, (mode & MODE_MASK) | 0o700)
      } finally {
        closeSync(fd)
      }
    }
    for (const dir of [...this.directories, this.rootReal]) {
      syncDirectory(dir)
    }
  }

  /** Closes an open file after a failure. Never throws. */
  abort(): void {
    const state = this.state
    if (state.kind === "file") {
      try {
        closeSync(state.fd)
      } catch {
        // already closed
      }
    }
    this.state = { kind: "end" }
  }

  private readHeader(block: Buffer): void {
    if (block.every(it => it === 0)) {
      this.zeroBlocks++
      if (this.zeroBlocks === 2) {
        this.state = { kind: "end" }
      }
      return
    }
    if (this.zeroBlocks !== 0) {
      throw invalidArchive("an entry follows an end-of-archive block")
    }
    this.countEntry()

    let checksum = 0
    for (let i = 0; i < BLOCK_SIZE; i++) {
      checksum += i >= 148 && i < 156 ? 0x20 : block[i]
    }
    if (checksum !== readNumber(block, 148, 8)) {
      throw invalidArchive("a tar header has a wrong checksum")
    }

    const magic = block.subarray(257, 263).toString("latin1")
    // POSIX ustar ("ustar\0") splits long names into a prefix; the GNU format ("ustar ") has other fields there
    const prefix = magic === "ustar\0" ? readString(block, 345, 155) : ""
    const name = readString(block, 0, 100)
    const type = String.fromCharCode(block[156])
    // a header that describes the next entry leaves what others said about it: GNU tar writes a long link name and a long name in a row
    const isEntry = !["x", "g", "L", "K"].includes(type)
    const overrides = isEntry ? this.overrides : {}
    if (isEntry) {
      this.overrides = {}
    }
    const header: EntryHeader = {
      name: overrides.path ?? (prefix.length === 0 ? name : `${prefix}/${name}`),
      mode: readNumber(block, 100, 8),
      size: overrides.size ?? readNumber(block, 124, 12),
      type,
      linkname: overrides.linkpath ?? readString(block, 157, 100),
    }
    this.readEntry(header)
  }

  private countEntry(): void {
    this.entries++
    if (this.entries > this.maxEntries) {
      throw invalidArchive(`it has more than ${this.maxEntries} entries`)
    }
  }

  private createDirectory(dir: string, mode: number): void {
    mkdirSync(dir, { mode })
    this.directories.push(dir)
  }

  private readEntry(header: EntryHeader): void {
    // a size is never negative (octal, base-256 or pax digits); one above Number.MAX_SAFE_INTEGER is far beyond the size limit
    const { type, size } = header
    switch (type) {
      // pax extended header for the next entry, GNU long name, GNU long link name
      case "x":
      case "L":
      case "K":
        if (size > MAX_METADATA_SIZE) {
          throw invalidArchive("an extended header is too large")
        }
        this.state = size === 0 ? HEADER : { kind: "metadata", remaining: size, chunks: [], type, padding: padding(size) }
        return
      // pax global header: nothing in it applies to the install
      case "g":
        this.skip(size)
        return
      case "0":
      case "\0":
      case "7":
        this.writeFile(header)
        return
      case "5":
        this.writeDirectory(header)
        this.skip(size)
        return
      case "2":
        this.writeSymlink(header)
        this.skip(size)
        return
      case "1":
        this.writeHardLink(header)
        this.skip(size)
        return
      default:
        throw invalidArchive(
          `the entry ${JSON.stringify(header.name)} is of type ${JSON.stringify(type)}, which an app install does not contain (only files, directories and links)`
        )
    }
  }

  private skip(size: number): void {
    const total = size + padding(size)
    this.state = total === 0 ? HEADER : { kind: "skip", remaining: total }
  }

  private readMetadata(type: string, data: Buffer): void {
    if (type === "x") {
      parsePax(data, this.overrides)
      return
    }
    const end = data.indexOf(0)
    const value = data.subarray(0, end === -1 ? data.length : end).toString("utf8")
    if (type === "L") {
      this.overrides.path = value
    } else {
      this.overrides.linkpath = value
    }
  }

  /** The path of an entry relative to the root, as segments; `null` for the root itself (`./`). */
  private entrySegments(name: string): Array<string> | null {
    if (name.includes("\0")) {
      throw invalidArchive(`the entry ${JSON.stringify(name)} has a NUL character in its name`)
    }
    if (name.startsWith("/")) {
      throw invalidArchive(`the entry ${JSON.stringify(name)} has an absolute path`)
    }
    const segments = name.split("/").filter(it => it.length !== 0 && it !== ".")
    if (segments.includes("..")) {
      throw invalidArchive(`the entry ${JSON.stringify(name)} has a ".." segment`)
    }
    if (segments.length > MAX_PATH_SEGMENTS) {
      throw invalidArchive(`an entry has a path of more than ${MAX_PATH_SEGMENTS} segments`)
    }
    return segments.length === 0 ? null : segments
  }

  /**
   * The absolute path of an entry, once its parent directories exist inside the root. Each directory on the way is resolved now, at
   * write time, before anything is created in it: an earlier entry can have made one of them a symbolic link.
   */
  private prepareWrite(name: string): string {
    const segments = this.entrySegments(name)
    if (segments == null) {
      throw invalidArchive(`the entry ${JSON.stringify(name)} replaces the root directory`)
    }
    const target = path.join(this.resolveParent(name, segments), segments[segments.length - 1])
    // an entry that comes again replaces the earlier one, as tar does; a directory is never replaced by another type
    const existing = lstatOrNull(target)
    if (existing != null) {
      if (existing.isDirectory()) {
        throw invalidArchive(`the entry ${JSON.stringify(name)} replaces a directory`)
      }
      unlinkSync(target)
    }
    return target
  }

  /** The real path of the parent directory of an entry, created as needed, see {@link prepareWrite}. */
  private resolveParent(name: string, segments: ReadonlyArray<string>): string {
    let parent = this.rootReal
    for (const segment of segments.slice(0, -1)) {
      const next = path.join(parent, segment)
      const stats = lstatOrNull(next)
      if (stats == null) {
        this.countEntry()
        this.createDirectory(next, 0o755)
        parent = next
        continue
      }
      let real = next
      if (stats.isSymbolicLink()) {
        try {
          real = realpathSync.native(next)
        } catch {
          throw invalidArchive(`the entry ${JSON.stringify(name)} is written through a symbolic link that leads nowhere`)
        }
        if (!isWithin(this.rootReal, real)) {
          throw invalidArchive(`the entry ${JSON.stringify(name)} is written through a symbolic link to ${real}, outside the update`)
        }
      }
      if (!lstatSync(real).isDirectory()) {
        throw invalidArchive(`the entry ${JSON.stringify(name)} is written below a file`)
      }
      parent = real
    }
    return parent
  }

  private writeFile(header: EntryHeader): void {
    const target = this.prepareWrite(header.name)
    // O_EXCL: fails on anything that appeared at the path since prepareWrite, and O_CREAT | O_EXCL never follows a symbolic link (POSIX)
    const fd = openSync(target, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
    try {
      fchmodSync(fd, header.mode & MODE_MASK)
    } catch (e: unknown) {
      closeSync(fd)
      throw e
    }
    if (header.size === 0) {
      closeSynced(fd)
      this.state = HEADER
      return
    }
    this.state = { kind: "file", remaining: header.size, fd, padding: padding(header.size) }
  }

  private writeDirectory(header: EntryHeader): void {
    const segments = this.entrySegments(header.name)
    if (segments == null) {
      // the root directory of the archive (`./`)
      return
    }
    const dir = path.join(this.resolveParent(header.name, segments), segments[segments.length - 1])
    const existing = lstatOrNull(dir)
    if (existing == null) {
      this.createDirectory(dir, 0o700)
    } else if (!existing.isDirectory()) {
      // a symbolic link too: the directory's entries would be written where it points
      throw invalidArchive(`the directory entry ${JSON.stringify(header.name)} replaces a file or a link`)
    }
    this.directoryModes.set(dir, header.mode)
  }

  private writeSymlink(header: EntryHeader): void {
    const linkname = header.linkname
    if (linkname.length === 0 || linkname.includes("\0") || path.isAbsolute(linkname)) {
      throw invalidArchive(`the symbolic link ${JSON.stringify(header.name)} points to ${JSON.stringify(linkname)}, outside the update`)
    }
    if (linkname.split("/").length > MAX_PATH_SEGMENTS) {
      throw invalidArchive(`a symbolic link has a target of more than ${MAX_PATH_SEGMENTS} segments`)
    }
    const target = this.prepareWrite(header.name)
    const resolved = path.resolve(path.dirname(target), linkname)
    if (!isWithin(this.rootReal, resolved)) {
      throw invalidArchive(`the symbolic link ${JSON.stringify(header.name)} points to ${JSON.stringify(linkname)}, outside the update`)
    }
    symlinkSync(linkname, target)
    this.links.push(target)
  }

  private writeHardLink(header: EntryHeader): void {
    // the root directory (`./`) is rejected below as a directory
    const source = path.join(this.rootReal, ...(this.entrySegments(header.linkname) ?? []))
    let sourceReal: string
    try {
      sourceReal = realpathSync.native(source)
    } catch {
      throw invalidArchive(`the hard link ${JSON.stringify(header.name)} names ${JSON.stringify(header.linkname)}, which is not an earlier entry`)
    }
    if (!isWithin(this.rootReal, sourceReal)) {
      throw invalidArchive(`the hard link ${JSON.stringify(header.name)} names ${JSON.stringify(header.linkname)}, which resolves to ${sourceReal}, outside the update`)
    }
    if (!lstatSync(sourceReal).isFile()) {
      throw invalidArchive(`the hard link ${JSON.stringify(header.name)} names ${JSON.stringify(header.linkname)}, which is not a file`)
    }
    const target = this.prepareWrite(header.name)
    linkSync(sourceReal, target)
  }

  /**
   * Follows the symbolic link `link` one segment of its target at a time, as the kernel resolves it, and requires every step to stay inside
   * `appRoot`: a `..` is applied to the real directory reached so far (not to the text of the target), a link on the way is replaced by
   * its real path, and the rest of a target below a path that does not exist (a dangling link) is checked as text, without a `..`, which
   * would apply to whatever is created there later. So a link cannot
   * leave the app, even to come back to it by its name in the staging directory, which the install does not have.
   */
  private verifyLink(appRoot: string, link: string): void {
    const stats = lstatOrNull(link)
    if (stats == null || !stats.isSymbolicLink()) {
      // a later entry replaced it
      return
    }
    const target = readlinkSync(link)
    let current = realpathSync.native(path.dirname(link))
    let exists = true
    for (const segment of target.split("/")) {
      if (segment.length === 0 || segment === ".") {
        continue
      }
      if (segment === "..") {
        if (!exists) {
          throw invalidArchive(`the symbolic link ${path.relative(this.rootReal, link)} has a ".." below a path that does not exist (its target is ${JSON.stringify(target)})`)
        }
        current = path.dirname(current)
      } else {
        current = path.join(current, segment)
        if (exists) {
          const segmentStats = lstatOrNull(current)
          if (segmentStats == null) {
            exists = false
          } else if (segmentStats.isSymbolicLink()) {
            try {
              current = realpathSync.native(current)
            } catch {
              // a dangling link or a loop: verified as a link of its own
              exists = false
            }
          }
        }
      }
      if (!isWithin(appRoot, current)) {
        throw invalidArchive(`the symbolic link ${path.relative(this.rootReal, link)} resolves to ${current}, outside the app (its target is ${JSON.stringify(target)})`)
      }
    }
  }
}

/**
 * The directory of an extracted archive that becomes the install: the archive's single top-level directory (`<name>-<version>/` in the
 * archives that electron-builder writes), or the extraction directory itself when the files are at the top level.
 */
function appRootOf(dir: string): string {
  const entries = readdirSync(dir)
  if (entries.length === 1) {
    const only = path.join(dir, entries[0])
    if (lstatSync(only).isDirectory()) {
      return only
    }
  }
  return dir
}

/** Why the executable `file` does not run on this machine, or `null`: neither an ELF executable for the arch of the app nor a script. */
function executableError(file: string): string | null {
  const header = Buffer.alloc(ELF_HEADER_SIZE)
  const fd = openSync(file, "r")
  let length: number
  try {
    length = readSync(fd, header, 0, header.length, 0)
  } finally {
    closeSync(fd)
  }
  if (header.toString("latin1", 0, 2) === "#!") {
    return null
  }
  const machine = length < header.length ? null : elfMachine(header)
  if (machine == null) {
    return "is neither an ELF executable nor a script"
  }
  const expected = ELF_MACHINES[process.arch]
  return expected == null || machine === expected ? null : `is for another architecture (ELF machine ${machine}), not for ${process.arch} (ELF machine ${expected})`
}

/**
 * The app in an extracted archive (see {@link appRootOf}). It must hold the app's executable `executableName`
 * as an executable file for this machine, or the install would be replaced by something that does not start.
 */
export function extractedApp(dir: string, executableName: string): string {
  const appDir = appRootOf(dir)
  const executable = path.join(appDir, executableName)
  let isExecutable: boolean
  try {
    isExecutable = lstatSync(executable).isFile()
    accessSync(executable, fsConstants.X_OK)
  } catch {
    isExecutable = false
  }
  if (!isExecutable) {
    throw invalidArchive(`it does not contain the app's executable ${executableName} as an executable file at its top level`)
  }
  const notRunnable = executableError(executable)
  if (notRunnable != null) {
    throw invalidArchive(`the app's executable ${executableName} ${notRunnable}`)
  }
  return appDir
}

function tooLarge(maxSize: number): Error {
  return invalidArchive(`it is larger than ${maxSize} bytes once decompressed`)
}

/**
 * Extracts a `.tar.gz` file into the existing, empty directory `dir`, in memory: for the install on quit, which cannot wait for a
 * stream. Use {@link extractTarGz} where the install can be asynchronous. The decompression stops at `limits.maxSize` bytes, or at the
 * largest Buffer (`buffer.kMaxLength`, about 1 GiB on 32-bit systems) when that is smaller.
 */
export function extractTarGzSync(file: string, dir: string, limits: TarGzLimits = LIMITS): void {
  const extractor = new TarExtractor(dir, limits.maxEntries)
  try {
    const maxSize = Math.min(limits.maxSize, kMaxLength)
    let data: Buffer
    try {
      data = gunzipSync(readFileSync(file), { maxOutputLength: maxSize })
    } catch (e: unknown) {
      if (errorCode(e) === "ERR_BUFFER_TOO_LARGE") {
        throw tooLarge(maxSize)
      }
      throw invalidArchive(`it cannot be decompressed (${e instanceof Error ? e.message : String(e)})`)
    }
    extractor.write(data)
    extractor.end()
  } catch (e) {
    extractor.abort()
    throw e
  }
}

/**
 * Extracts a `.tar.gz` file into the existing, empty directory `dir`, streaming it. It fails once more than `limits.maxSize` bytes are
 * decompressed.
 */
export async function extractTarGz(file: string, dir: string, limits: TarGzLimits = LIMITS): Promise<void> {
  const extractor = new TarExtractor(dir, limits.maxEntries)
  const input = createReadStream(file)
  try {
    const gunzip = createGunzip()
    input.on("error", error => gunzip.destroy(error))
    input.pipe(gunzip)
    let size = 0
    try {
      for await (const chunk of gunzip) {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        size += data.length
        if (size > limits.maxSize) {
          throw tooLarge(limits.maxSize)
        }
        extractor.write(data)
      }
    } catch (e: unknown) {
      // zlib's errors (Z_DATA_ERROR, Z_BUF_ERROR...): not a gzip file, or a damaged one
      if (errorCode(e)?.startsWith("Z_")) {
        throw invalidArchive(`it cannot be decompressed (${e instanceof Error ? e.message : String(e)})`)
      }
      throw e
    }
    extractor.end()
  } catch (e) {
    extractor.abort()
    throw e
  } finally {
    // the read stream stays open when the extraction stops before its end
    input.destroy()
  }
}
