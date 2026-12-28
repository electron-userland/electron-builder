import { BlockMap } from "./blockMapApi"

/**
 * Block map v3 reader — a range-fetchable, three-level binary block map, as published by electron-builder 27 with
 * `blockmap: "v3"`. This module only reads the format; electron-builder 26 keeps writing the gzipped JSON block map.
 *
 * Little-endian, uncompressed, fixed-size tables, so an updater can fetch the header and the small super-group table with
 * one Range request, compare super hashes against its cached previous map, fetch only the group entries of super-groups that
 * changed, compare those, and finally fetch only the records of the groups that changed.
 *
 *   header  (HEADER_FIXED_SIZE + regionCount × REGION_SIZE bytes)
 *   supers  (superCount × SUPER_SIZE):  { superHash u64, blockCount u32, groupCount u16, reserved u16 }
 *   groups  (groupCount × GROUP_SIZE):  { groupHash u64, byteLength u32, blockCount u16, reserved u16 }
 *   records (blockCount × RECORD_SIZE): { blockHash u64, size u16 }
 *
 * A block hash is the first 8 bytes of the blake2b-18 digest that v2 base64-encodes; a group hash is the first 8 bytes of
 * blake2b-18 over the group's concatenated records; a super hash is the same over the super-group's concatenated group entries.
 */

export const BLOCK_MAP_V3_MAGIC = "EBB3"
export const BLOCK_MAP_V3_VERSION = 2

/**
 * Whether `data` is a block map in the binary, range-fetchable format (the `blockmap: "v3"` format) rather than the gzipped JSON
 * block map (`"v2"`). Both are published as `<file>.blockmap`; the first bytes tell them apart.
 */
export function isBlockMapV3(data: Buffer): boolean {
  return data.length >= BLOCK_MAP_V3_MAGIC.length && data.toString("latin1", 0, BLOCK_MAP_V3_MAGIC.length) === BLOCK_MAP_V3_MAGIC
}

export const HASH_LEN = 8
export const SUPER_SIZE = 16
export const GROUP_SIZE = 16
export const RECORD_SIZE = 10
export const REGION_SIZE = 28
export const HEADER_FIXED_SIZE = 46

/**
 * Largest block map accepted (whole downloads, and the size a header declares): a 2 GB installer at 1 KiB blocks needs ~22 MB,
 * so this leaves ample room while keeping a corrupt or hostile header from allocating, requesting or decoding gigabytes.
 */
export const MAX_BLOCK_MAP_V3_SIZE = 128 * 1024 * 1024

export interface ChunkerParamsV3 {
  min: number
  avg: number
  max: number
}

export interface BlockMapV3Region extends ChunkerParamsV3 {
  offset: number
  size: number
}

export interface BlockMapV3Super {
  /** 8-byte hash of the super-group's group entries as a 16-char lowercase hex string */
  hash: string
  blockCount: number
  groupCount: number
}

export interface BlockMapV3Group {
  /** 8-byte hash as a 16-char lowercase hex string (avoids BigInt in hot paths) */
  hash: string
  byteLength: number
  blockCount: number
}

export interface BlockMapV3Record {
  /** 8-byte hash as a 16-char lowercase hex string */
  hash: string
  size: number
}

export interface BlockMapV3Header {
  version: number
  fileSize: number
  superCount: number
  groupCount: number
  blockCount: number
  /** byte offset of the super-group table (the group table and the records follow it) */
  headerLen: number
  defaultChunker: ChunkerParamsV3
  regions: Array<BlockMapV3Region>
}

export interface BlockMapV3 {
  header: BlockMapV3Header
  supers: Array<BlockMapV3Super>
  groups: Array<BlockMapV3Group>
  /** records of every block, in file order */
  records: Array<BlockMapV3Record>
}

function hex8(bytes: Uint8Array, start = 0): string {
  let s = ""
  for (let i = start; i < start + HASH_LEN; i++) {
    s += bytes[i].toString(16).padStart(2, "0")
  }
  return s
}

let blake2Module: typeof import("@noble/hashes/blake2.js") | null = null

/**
 * blake2b-18 of `data`. `@noble/hashes` is loaded on first use, not with this module: importing electron-updater must not
 * depend on it, so an app whose `@noble/hashes` cannot be loaded (e.g. overridden to the ESM-only 2.x on an Electron whose
 * Node cannot `require` an ES module) still starts and updates. Only the verification of a Range-fetched v3 map needs the
 * hash, and a failure there falls back to downloading the map whole.
 */
function blake2b18(data: Uint8Array): Uint8Array {
  if (blake2Module == null) {
    blake2Module = require("@noble/hashes/blake2.js")
  }
  if (blake2Module == null || typeof blake2Module.blake2b !== "function") {
    throw new Error("block map v3: @noble/hashes does not export blake2b")
  }
  return blake2Module.blake2b(data, { dkLen: 18 })
}

export function groupHashOfRecords(recordBytes: Uint8Array): string {
  return hex8(blake2b18(recordBytes))
}

export function superHashOfGroups(groupBytes: Uint8Array): string {
  return hex8(blake2b18(groupBytes))
}

export interface IndexRange {
  start: number
  /** exclusive */
  end: number
}

/** Parses the fixed header + regions. `buf` must hold at least HEADER_FIXED_SIZE bytes (and the regions). */
export function parseBlockMapV3Header(buf: Buffer): BlockMapV3Header {
  if (buf.length < HEADER_FIXED_SIZE || buf.toString("latin1", 0, 4) !== BLOCK_MAP_V3_MAGIC) {
    throw new Error("block map v3: bad magic")
  }
  const version = buf.readUInt8(4)
  if (version !== BLOCK_MAP_V3_VERSION) {
    throw new Error(`block map v3: unsupported version ${version}`)
  }
  if (buf.readUInt8(5) !== HASH_LEN || buf.readUInt8(6) !== HASH_LEN) {
    throw new Error("block map v3: unsupported hash length")
  }
  const regionCount = buf.readUInt16LE(40)
  const headerLen = buf.readUInt32LE(24)
  if (headerLen !== HEADER_FIXED_SIZE + regionCount * REGION_SIZE) {
    throw new Error("block map v3: inconsistent header length")
  }
  if (buf.length < headerLen) {
    throw new Error("block map v3: truncated header")
  }
  const fileSize = Number(buf.readBigUInt64LE(8))
  const regions: Array<BlockMapV3Region> = []
  let p = HEADER_FIXED_SIZE
  for (let i = 0; i < regionCount; i++) {
    const region: BlockMapV3Region = {
      offset: Number(buf.readBigUInt64LE(p)),
      size: Number(buf.readBigUInt64LE(p + 8)),
      min: buf.readUInt32LE(p + 16),
      avg: buf.readUInt32LE(p + 20),
      max: buf.readUInt32LE(p + 24),
    }
    // the builder rejects such regions, so one here is corruption
    if (region.size === 0 || region.offset + region.size > fileSize) {
      throw new Error(`block map v3: region ${i} [${region.offset}, ${region.offset + region.size}) is empty or extends past the ${fileSize}-byte file`)
    }
    regions.push(region)
    p += REGION_SIZE
  }
  const superCount = buf.readUInt32LE(42)
  const groupCount = buf.readUInt32LE(16)
  const blockCount = buf.readUInt32LE(20)
  // every block, group and super-group is non-empty, so the counts are bounded by the file size; checked before any table
  // size derived from them is allocated or requested
  if (blockCount > fileSize || groupCount > blockCount || superCount > groupCount) {
    throw new Error(`block map v3: inconsistent counts (fileSize ${fileSize}, blocks ${blockCount}, groups ${groupCount}, super-groups ${superCount})`)
  }
  return {
    version,
    fileSize,
    superCount,
    groupCount,
    blockCount,
    headerLen,
    defaultChunker: { min: buf.readUInt32LE(28), avg: buf.readUInt32LE(32), max: buf.readUInt32LE(36) },
    regions,
  }
}

/**
 * Rejects a header that declares no blocks (or a 0-byte file), does not describe a file of `expectedFileSize` bytes (when given), declares a map larger than `maxSize` (when
 * given) or MAX_BLOCK_MAP_V3_SIZE, or (when `length` is given) declares a map of another length, before any size derived from its counts
 * is requested or allocated, or any table is decoded (the counts themselves are bounded by `parseBlockMapV3Header`).
 */
export function checkBlockMapV3Header(header: BlockMapV3Header, options: { expectedFileSize?: number | null; length?: number | null; maxSize?: number | null } = {}): void {
  const { expectedFileSize, length, maxSize } = options
  // the counts are bounded by the file size, so a 0-byte file has no blocks either: nothing to plan a differential download on
  if (header.blockCount === 0 || header.fileSize === 0) {
    throw new Error(`block map v3: empty map (fileSize ${header.fileSize}, blocks ${header.blockCount})`)
  }
  if (expectedFileSize != null && header.fileSize !== expectedFileSize) {
    throw new Error(`block map v3: the map describes a ${header.fileSize}-byte file, the update is ${expectedFileSize} bytes`)
  }
  const size = blockMapV3Size(header)
  const limit = maxSize != null && maxSize > 0 ? Math.min(maxSize, MAX_BLOCK_MAP_V3_SIZE) : MAX_BLOCK_MAP_V3_SIZE
  if (size > limit) {
    throw new Error(`block map v3: the header declares a ${size}-byte map, more than the ${limit}-byte limit`)
  }
  if (length != null && length < size) {
    throw new Error(`block map v3: truncated map (${length} bytes, the header declares ${size})`)
  }
  if (length != null && length !== size) {
    throw new Error(`block map v3: file size ${length} does not match header (expected ${size})`)
  }
}

/** Byte offset of the group table. */
export function groupTableStart(header: BlockMapV3Header): number {
  return header.headerLen + header.superCount * SUPER_SIZE
}

/** Byte offset of the records. */
export function recordsStart(header: BlockMapV3Header): number {
  return groupTableStart(header) + header.groupCount * GROUP_SIZE
}

/** Total size of the map file described by `header`. */
export function blockMapV3Size(header: BlockMapV3Header): number {
  return recordsStart(header) + header.blockCount * RECORD_SIZE
}

/** Parses the super-group table given the header and a buffer holding bytes [0, groupTableStart). */
export function parseBlockMapV3Supers(header: BlockMapV3Header, buf: Buffer): Array<BlockMapV3Super> {
  const end = groupTableStart(header)
  if (buf.length < end) {
    throw new Error("block map v3: truncated super-group table")
  }
  const supers: Array<BlockMapV3Super> = []
  for (let s = header.headerLen; s < end; s += SUPER_SIZE) {
    supers.push({ hash: buf.toString("hex", s, s + HASH_LEN), blockCount: buf.readUInt32LE(s + 8), groupCount: buf.readUInt16LE(s + 12) })
  }
  return supers
}

/** Parses the group table given the header and a buffer holding bytes [0, recordsStart). */
export function parseBlockMapV3Groups(header: BlockMapV3Header, buf: Buffer): Array<BlockMapV3Group> {
  const start = groupTableStart(header)
  const end = recordsStart(header)
  if (buf.length < end) {
    throw new Error("block map v3: truncated group table")
  }
  const groups: Array<BlockMapV3Group> = []
  for (let g = start; g < end; g += GROUP_SIZE) {
    groups.push({ hash: buf.toString("hex", g, g + HASH_LEN), byteLength: buf.readUInt32LE(g + 8), blockCount: buf.readUInt16LE(g + 12) })
  }
  return groups
}

/** Parses `count` records starting at byte `offset` of `buf` (a slice of the records table). */
export function parseBlockMapV3Records(buf: Buffer, offset: number, count: number): Array<BlockMapV3Record> {
  if (buf.length < offset + count * RECORD_SIZE) {
    throw new Error("block map v3: truncated records")
  }
  const records: Array<BlockMapV3Record> = []
  for (let i = 0, r = offset; i < count; i++, r += RECORD_SIZE) {
    // one flat string per record (hex8 builds a chain of concatenations): a map of millions of blocks stays a fraction of the heap
    records.push({ hash: buf.toString("hex", r, r + HASH_LEN), size: buf.readUInt16LE(r + HASH_LEN) })
  }
  return records
}

/**
 * Rejects a super-group table with an empty super-group, or whose counts do not sum to the header's, before any range derived from it
 * (`groupEntryRanges`) is requested or decoded: once they sum, the group entries end exactly where the records start.
 */
export function checkBlockMapV3Supers(header: BlockMapV3Header, supers: Array<BlockMapV3Super>): void {
  let groupsCounted = 0
  let blocksCounted = 0
  for (const sup of supers) {
    if (sup.groupCount === 0) {
      throw new Error("block map v3: empty super-group")
    }
    groupsCounted += sup.groupCount
    blocksCounted += sup.blockCount
  }
  if (groupsCounted !== header.groupCount || blocksCounted !== header.blockCount) {
    throw new Error("block map v3: super-group counts do not sum to groupCount/blockCount")
  }
}

/**
 * Rejects a group table with an empty group, or whose block counts do not sum to the header's, before any range derived from it
 * (`recordRanges`) is requested or decoded: once they sum, the records end exactly at the end of the map.
 */
export function checkBlockMapV3Groups(header: BlockMapV3Header, groups: Array<BlockMapV3Group>): void {
  let counted = 0
  for (const group of groups) {
    if (group.blockCount === 0) {
      throw new Error("block map v3: empty group")
    }
    counted += group.blockCount
  }
  if (counted !== header.blockCount) {
    throw new Error("block map v3: group block counts do not sum to blockCount")
  }
}

/** Byte ranges [start, end) of every super-group's group entries within the file (cumulative, O(n)). */
export function groupEntryRanges(header: BlockMapV3Header, supers: Array<BlockMapV3Super>): Array<IndexRange> {
  const result: Array<IndexRange> = []
  let start = groupTableStart(header)
  for (const sup of supers) {
    const end = start + sup.groupCount * GROUP_SIZE
    result.push({ start, end })
    start = end
  }
  return result
}

/** Byte ranges [start, end) of every group's records within the file (cumulative, O(n)). */
export function recordRanges(header: BlockMapV3Header, groups: Array<BlockMapV3Group>): Array<IndexRange> {
  const result: Array<IndexRange> = []
  let start = recordsStart(header)
  for (const group of groups) {
    const end = start + group.blockCount * RECORD_SIZE
    result.push({ start, end })
    start = end
  }
  return result
}

/** Byte range [start, end) of a group's records within the file. */
export function recordRangeOfGroup(header: BlockMapV3Header, groups: Array<BlockMapV3Group>, index: number): IndexRange {
  return recordRanges(header, groups)[index]
}

/**
 * Parses a complete v3 buffer, rejecting a map for a file other than `expectedFileSize` bytes, or larger than `maxSize` bytes (when
 * given). The header and the tables are checked before any record is decoded: a downloaded map can declare millions of them.
 */
export function decodeBlockMapV3(buf: Buffer, expectedFileSize?: number | null, maxSize?: number | null): BlockMapV3 {
  const header = parseBlockMapV3Header(buf)
  checkBlockMapV3Header(header, { expectedFileSize, length: buf.length, maxSize })
  const supers = parseBlockMapV3Supers(header, buf)
  checkBlockMapV3Supers(header, supers)
  const groups = parseBlockMapV3Groups(header, buf)
  checkBlockMapV3Groups(header, groups)
  const records = parseBlockMapV3Records(buf, recordsStart(header), header.blockCount)
  let covered = 0
  for (const record of records) {
    if (record.size === 0) {
      throw new Error("block map v3: empty block")
    }
    covered += record.size
  }
  if (covered !== header.fileSize) {
    throw new Error(`block map v3: blocks cover ${covered} bytes, file size is ${header.fileSize}`)
  }
  return { header, supers, groups, records }
}

/**
 * Converts a v3 map to the v2 `BlockMap` shape consumed by `computeOperations`. Checksums are the
 * 16-char hex block hashes (any unique string works for the planner; sizes drive the offsets).
 */
export function toBlockMap(map: BlockMapV3): BlockMap {
  return {
    version: "2",
    files: [{ name: "file", offset: 0, checksums: map.records.map(record => record.hash), sizes: map.records.map(record => record.size) }],
  }
}
