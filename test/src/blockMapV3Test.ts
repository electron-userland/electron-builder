import { blake2b } from "@noble/hashes/blake2.js"
import {
  blockMapV3Size,
  checkBlockMapV3Header,
  decodeBlockMapV3,
  GROUP_SIZE,
  groupEntryRanges,
  groupHashOfRecords,
  groupTableStart,
  HEADER_FIXED_SIZE,
  MAX_BLOCK_MAP_V3_SIZE,
  parseBlockMapV3Groups,
  parseBlockMapV3Header,
  parseBlockMapV3Records,
  parseBlockMapV3Supers,
  RECORD_SIZE,
  recordRangeOfGroup,
  recordsStart,
  REGION_SIZE,
  SUPER_SIZE,
  superHashOfGroups,
  toBlockMap,
} from "builder-util-runtime/out/blockMapV3"
import { execFileSync } from "child_process"
import { describe, test, vi } from "vitest"
import { BlockInput, encodeBlockMapV3, GROUP_MAX, GROUP_MIN, groupBlocks, groupSupers, SUPER_MAX, SUPER_MIN } from "./helpers/blockMapV3Encoder"

// Deterministic synthetic blocks: content-derived digests, sizes around a mean.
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

const DEFAULT = { min: 8192, avg: 16384, max: 32768 }

describe("block map v3 format", () => {
  test("encode → decode round-trips header, groups and records", ({ expect }) => {
    const blocks = makeBlocks(1000, 42)
    const fileSize = blocks.reduce((sum, b) => sum + b.size, 0)
    const region = { offset: blocks[300].offset, size: blocks[700].offset - blocks[300].offset, min: 1024, avg: 2048, max: 4096 }
    const buf = encodeBlockMapV3(blocks, { fileSize, defaultChunker: DEFAULT, regions: [region] })
    const map = decodeBlockMapV3(buf)

    expect(map.header.fileSize).toBe(fileSize)
    expect(map.header.blockCount).toBe(1000)
    expect(map.header.groupCount).toBe(map.groups.length)
    expect(map.header.superCount).toBe(map.supers.length)
    expect(map.header.headerLen).toBe(HEADER_FIXED_SIZE + REGION_SIZE)
    expect(map.header.defaultChunker).toEqual(DEFAULT)
    expect(map.header.regions).toEqual([region])
    expect(buf.length).toBe(map.header.headerLen + map.supers.length * SUPER_SIZE + map.groups.length * GROUP_SIZE + 1000 * RECORD_SIZE)
    expect(map.records.map(r => r.size)).toEqual(blocks.map(b => b.size))
    expect(map.records[0].hash).toBe(Buffer.from(blocks[0].digest.subarray(0, 8)).toString("hex"))
    expect(map.groups.reduce((sum, g) => sum + g.byteLength, 0)).toBe(fileSize)
    expect(map.groups.reduce((sum, g) => sum + g.blockCount, 0)).toBe(1000)
    expect(map.supers.reduce((sum, s) => sum + s.groupCount, 0)).toBe(map.groups.length)
    expect(map.supers.reduce((sum, s) => sum + s.blockCount, 0)).toBe(1000)
    // every super hash is the hash of its group entries
    const entryRanges = groupEntryRanges(map.header, map.supers)
    map.supers.forEach((sup, i) => expect(superHashOfGroups(buf.subarray(entryRanges[i].start, entryRanges[i].end))).toBe(sup.hash))
  })

  test("groups are content-defined and bounded", ({ expect }) => {
    const blocks = makeBlocks(5000, 7)
    const groups = groupBlocks(blocks)
    for (const g of groups.slice(0, -1)) {
      expect(g.end - g.start).toBeGreaterThanOrEqual(GROUP_MIN)
      expect(g.end - g.start).toBeLessThanOrEqual(GROUP_MAX)
    }
    const avg = 5000 / groups.length
    expect(avg).toBeGreaterThan(15)
    expect(avg).toBeLessThan(70)
  })

  test("super-groups are content-defined on the group hashes and bounded", ({ expect }) => {
    const blocks = makeBlocks(20000, 8)
    const map = decodeBlockMapV3(encodeBlockMapV3(blocks, { fileSize: blocks.reduce((s, b) => s + b.size, 0), defaultChunker: DEFAULT }))
    for (const sup of map.supers.slice(0, -1)) {
      expect(sup.groupCount).toBeGreaterThanOrEqual(SUPER_MIN)
      expect(sup.groupCount).toBeLessThanOrEqual(SUPER_MAX)
    }
    const avg = map.groups.length / map.supers.length
    expect(avg).toBeGreaterThan(8)
    expect(avg).toBeLessThan(35)
    // the same grouping again from the group hashes alone
    const hashes = map.groups.map(g => Buffer.from(g.hash, "hex"))
    const starts: Array<number> = []
    let offset = 0
    let blockIndex = 0
    for (const g of map.groups) {
      starts.push(offset)
      for (let i = 0; i < g.blockCount; i++, blockIndex++) {
        offset += blocks[blockIndex].size
      }
    }
    expect(groupSupers(hashes, starts).map(s => s.end - s.start)).toEqual(map.supers.map(s => s.groupCount))
  })

  test("an unchanged run of blocks yields identical groups after an insertion earlier in the file", ({ expect }) => {
    const base = makeBlocks(2000, 99)
    const fileSize = (b: Array<BlockInput>) => b.reduce((s, x) => s + x.size, 0)
    const inserted = [...base.slice(0, 500), ...makeBlocks(3, 1234, 4096, base[500].offset), ...base.slice(500)]
    // re-derive offsets after the insertion so region/offset bookkeeping stays consistent
    let off = 0
    for (const b of inserted) {
      b.offset = off
      off += b.size
    }
    const a = decodeBlockMapV3(encodeBlockMapV3(base, { fileSize: fileSize(base), defaultChunker: DEFAULT }))
    const b = decodeBlockMapV3(encodeBlockMapV3(inserted, { fileSize: fileSize(inserted), defaultChunker: DEFAULT }))
    const hashesA = new Set(a.groups.map(g => g.hash))
    const matched = b.groups.filter(g => hashesA.has(g.hash)).length
    // everything except the few groups around the insertion point must still match by hash
    expect(b.groups.length - matched).toBeLessThanOrEqual(4)
    expect(matched).toBeGreaterThan(b.groups.length * 0.9)
    // and the same holds one level up: only the super-group(s) around the insertion change
    const superHashesA = new Set(a.supers.map(s => s.hash))
    const matchedSupers = b.supers.filter(s => superHashesA.has(s.hash)).length
    expect(b.supers.length - matchedSupers).toBeLessThanOrEqual(3)
    expect(matchedSupers).toBeGreaterThan(b.supers.length * 0.7)
  })

  test("region edges force group boundaries", ({ expect }) => {
    const blocks = makeBlocks(600, 5)
    const edge = blocks[250].offset
    const region = { offset: edge, size: blocks[400].offset - edge, min: 1024, avg: 2048, max: 4096 }
    const groups = groupBlocks(blocks, new Set([region.offset, region.offset + region.size]))
    expect(groups.some(g => g.start === 250)).toBe(true)
    expect(groups.some(g => g.start === 400)).toBe(true)
    // and super-group boundaries: a super-group never spans a region edge
    const map = decodeBlockMapV3(encodeBlockMapV3(blocks, { fileSize: blocks.reduce((s, b) => s + b.size, 0), defaultChunker: DEFAULT, regions: [region] }))
    let blockIndex = 0
    const superStarts = new Set<number>()
    for (const sup of map.supers) {
      superStarts.add(blockIndex)
      blockIndex += sup.blockCount
    }
    expect(superStarts.has(250)).toBe(true)
    expect(superStarts.has(400)).toBe(true)
  })

  test("partial parsing: header, group table, then records by group range", ({ expect }) => {
    const blocks = makeBlocks(800, 11)
    const buf = encodeBlockMapV3(blocks, { fileSize: blocks.reduce((s, b) => s + b.size, 0), defaultChunker: DEFAULT })
    const header = parseBlockMapV3Header(buf.subarray(0, HEADER_FIXED_SIZE))
    const supers = parseBlockMapV3Supers(header, buf.subarray(0, header.headerLen + header.superCount * SUPER_SIZE))
    const groups = parseBlockMapV3Groups(header, buf.subarray(0, recordsStart(header)))
    const full = decodeBlockMapV3(buf)
    expect(supers).toEqual(full.supers)
    expect(groups).toEqual(full.groups)
    const range = recordRangeOfGroup(header, groups, 3)
    const slice = buf.subarray(range.start, range.end)
    const records = parseBlockMapV3Records(slice, 0, groups[3].blockCount)
    const blocksBefore = groups.slice(0, 3).reduce((s, g) => s + g.blockCount, 0)
    expect(records).toEqual(full.records.slice(blocksBefore, blocksBefore + groups[3].blockCount))
  })

  test("toBlockMap produces the v2 shape the planner consumes", ({ expect }) => {
    const blocks = makeBlocks(50, 3)
    const map = decodeBlockMapV3(encodeBlockMapV3(blocks, { fileSize: blocks.reduce((s, b) => s + b.size, 0), defaultChunker: DEFAULT }))
    const v2 = toBlockMap(map)
    expect(v2.version).toBe("2")
    expect(v2.files).toHaveLength(1)
    expect(v2.files[0].name).toBe("file")
    expect(v2.files[0].offset).toBe(0)
    expect(v2.files[0].sizes).toEqual(blocks.map(b => b.size))
    expect(new Set(v2.files[0].checksums).size).toBe(50)
  })

  test("rejects bad magic, oversize blocks and truncated input", ({ expect }) => {
    const blocks = makeBlocks(20, 1)
    const buf = encodeBlockMapV3(blocks, { fileSize: blocks.reduce((s, b) => s + b.size, 0), defaultChunker: DEFAULT })
    const bad = Buffer.from(buf)
    bad.write("NOPE", 0, 4, "latin1")
    expect(() => decodeBlockMapV3(bad)).toThrow("bad magic")
    expect(() => decodeBlockMapV3(buf.subarray(0, buf.length - 5))).toThrow("truncated")
    expect(() => encodeBlockMapV3([{ digest: blocks[0].digest, size: 70000, offset: 0 }], { fileSize: 70000, defaultChunker: DEFAULT })).toThrow("16-bit")
  })

  test("rejects counts that cannot fit the file: more blocks than bytes, more groups than blocks, more super-groups than groups", ({ expect }) => {
    const blocks = makeBlocks(20, 1)
    const buf = encodeBlockMapV3(blocks, { fileSize: blocks.reduce((s, b) => s + b.size, 0), defaultChunker: DEFAULT })
    const header = parseBlockMapV3Header(buf)
    const withCount = (offset: number, value: number) => {
      const result = Buffer.from(buf)
      result.writeUInt32LE(value, offset)
      return result
    }
    // blockCount @20, groupCount @16, superCount @42
    expect(() => parseBlockMapV3Header(withCount(20, header.fileSize + 1))).toThrow("inconsistent counts")
    expect(() => parseBlockMapV3Header(withCount(16, header.blockCount + 1))).toThrow("inconsistent counts")
    expect(() => parseBlockMapV3Header(withCount(42, header.groupCount + 1))).toThrow("inconsistent counts")
  })

  // a map is downloaded whole when there is no cached one to range-fetch against: its header and tables are checked before any of its
  // (possibly millions of) records is decoded
  const blocks = makeBlocks(400, 21)
  const fileSize = blocks.reduce((s, b) => s + b.size, 0)
  const encoded = encodeBlockMapV3(blocks, { fileSize, defaultChunker: DEFAULT })
  const encodedHeader = parseBlockMapV3Header(encoded)

  /** A copy of `encoded` with a u8/u16/u32 at `offset` changed, and a counter of the record fields read from it. */
  function tampered(change?: { offset: number; value: number; bits: 8 | 16 | 32 }) {
    const buf = Buffer.from(encoded)
    if (change != null) {
      if (change.bits === 8) {
        buf.writeUInt8(change.value, change.offset)
      } else if (change.bits === 16) {
        buf.writeUInt16LE(change.value, change.offset)
      } else {
        buf.writeUInt32LE(change.value, change.offset)
      }
    }
    const reads = vi.spyOn(buf, "readUInt16LE")
    return { buf, recordReads: () => reads.mock.calls.filter(([offset]) => (offset ?? 0) >= recordsStart(encodedHeader)).length }
  }

  test("an expected file size other than the header's is rejected before any record is read", ({ expect }) => {
    const { buf, recordReads } = tampered()
    expect(() => decodeBlockMapV3(buf, fileSize + 1)).toThrow(`describes a ${fileSize}-byte file, the update is ${fileSize + 1} bytes`)
    expect(recordReads()).toBe(0)
    expect(decodeBlockMapV3(buf, fileSize).records).toHaveLength(400)
    expect(decodeBlockMapV3(buf, null).records).toHaveLength(400)
  })

  test("a map longer than its header declares is rejected", ({ expect }) => {
    expect(blockMapV3Size(encodedHeader)).toBe(encoded.length)
    expect(() => decodeBlockMapV3(Buffer.concat([encoded, Buffer.alloc(1)]))).toThrow(`file size ${encoded.length + 1} does not match header (expected ${encoded.length})`)
  })

  test("a map shorter than its header declares is rejected before any record is read", ({ expect }) => {
    const short = Buffer.from(encoded.subarray(0, encoded.length - 1))
    const reads = vi.spyOn(short, "readUInt16LE")
    expect(() => decodeBlockMapV3(short)).toThrow(`truncated map (${encoded.length - 1} bytes, the header declares ${encoded.length})`)
    expect(reads.mock.calls.filter(([offset]) => (offset ?? 0) >= recordsStart(encodedHeader))).toHaveLength(0)
  })

  test("a header that declares a map over the size limit is rejected before its tables are read", ({ expect }) => {
    // 2^50-byte file, one super-group, one group, 14M records (140 MB): only the header and the two table entries are present
    const buf = Buffer.alloc(HEADER_FIXED_SIZE + SUPER_SIZE + GROUP_SIZE)
    encoded.copy(buf, 0, 0, HEADER_FIXED_SIZE)
    buf.writeUInt16LE(0, 40)
    buf.writeUInt32LE(HEADER_FIXED_SIZE, 24)
    buf.writeBigUInt64LE(BigInt(2 ** 50), 8)
    buf.writeUInt32LE(1, 42)
    buf.writeUInt32LE(1, 16)
    buf.writeUInt32LE(14_000_000, 20)
    expect(() => decodeBlockMapV3(buf)).toThrow(/the header declares a 140000078-byte map, more than the \d+-byte limit/)
  })

  test("a map larger than the given size limit is rejected before any record is read", ({ expect }) => {
    const { buf, recordReads } = tampered()
    expect(() => decodeBlockMapV3(buf, fileSize, encoded.length - 1)).toThrow(`the header declares a ${encoded.length}-byte map, more than the ${encoded.length - 1}-byte limit`)
    expect(recordReads()).toBe(0)
    expect(decodeBlockMapV3(buf, fileSize, encoded.length).records).toHaveLength(400)
  })

  test.for([
    { name: "larger than MAX_BLOCK_MAP_V3_SIZE", maxSize: MAX_BLOCK_MAP_V3_SIZE + 1 },
    { name: "NaN", maxSize: NaN },
    { name: "zero", maxSize: 0 },
  ])("a size limit that is $name leaves the map held to MAX_BLOCK_MAP_V3_SIZE", ({ maxSize }, { expect }) => {
    const header = { ...encodedHeader, blockCount: Math.ceil(MAX_BLOCK_MAP_V3_SIZE / RECORD_SIZE) }
    expect(() => checkBlockMapV3Header(header, { maxSize })).toThrow(`more than the ${MAX_BLOCK_MAP_V3_SIZE}-byte limit`)
  })

  const superAt = encodedHeader.headerLen
  const groupAt = groupTableStart(encodedHeader)
  const firstSuper = parseBlockMapV3Supers(encodedHeader, encoded)[0]
  const firstGroup = parseBlockMapV3Groups(encodedHeader, encoded)[0]
  test.for([
    // version @4, block hash length @5, group hash length @6, headerLen @24
    { name: "an unsupported version", change: { offset: 4, value: 3, bits: 8 as const }, error: "unsupported version 3" },
    { name: "another block hash length", change: { offset: 5, value: 16, bits: 8 as const }, error: "unsupported hash length" },
    { name: "another group hash length", change: { offset: 6, value: 16, bits: 8 as const }, error: "unsupported hash length" },
    { name: "a header length that does not match the region count", change: { offset: 24, value: HEADER_FIXED_SIZE + 1, bits: 32 as const }, error: "inconsistent header length" },
    { name: "an empty super-group", change: { offset: superAt + 12, value: 0, bits: 16 as const }, error: "empty super-group" },
    { name: "super-group block counts off by one", change: { offset: superAt + 8, value: firstSuper.blockCount + 1, bits: 32 as const }, error: "super-group counts do not sum" },
    { name: "super-group group counts off by one", change: { offset: superAt + 12, value: firstSuper.groupCount + 1, bits: 16 as const }, error: "super-group counts do not sum" },
    { name: "an empty group", change: { offset: groupAt + 12, value: 0, bits: 16 as const }, error: "empty group" },
    { name: "group block counts off by one", change: { offset: groupAt + 12, value: firstGroup.blockCount + 1, bits: 16 as const }, error: "group block counts do not sum" },
  ])("$name is rejected before any record is read", ({ change, error }, { expect }) => {
    const { buf, recordReads } = tampered(change)
    expect(() => decodeBlockMapV3(buf)).toThrow(error)
    expect(recordReads()).toBe(0)
  })

  test("a header cut inside its regions, and tables cut short, are rejected by the partial parsers the Range fetcher uses", ({ expect }) => {
    const region = { offset: 0, size: blocks[0].size, min: 512, avg: 1024, max: 2048 }
    const withRegion = encodeBlockMapV3(blocks, { fileSize, defaultChunker: DEFAULT, regions: [region] })
    expect(parseBlockMapV3Header(withRegion.subarray(0, HEADER_FIXED_SIZE + REGION_SIZE)).regions).toEqual([region])
    expect(() => parseBlockMapV3Header(withRegion.subarray(0, HEADER_FIXED_SIZE + REGION_SIZE - 1))).toThrow("truncated header")

    expect(parseBlockMapV3Supers(encodedHeader, encoded.subarray(0, groupAt))).toHaveLength(encodedHeader.superCount)
    expect(() => parseBlockMapV3Supers(encodedHeader, encoded.subarray(0, groupAt - 1))).toThrow("truncated super-group table")
    expect(parseBlockMapV3Groups(encodedHeader, encoded.subarray(0, recordsStart(encodedHeader)))).toHaveLength(encodedHeader.groupCount)
    expect(() => parseBlockMapV3Groups(encodedHeader, encoded.subarray(0, recordsStart(encodedHeader) - 1))).toThrow("truncated group table")
    expect(() => parseBlockMapV3Records(encoded, recordsStart(encodedHeader), encodedHeader.blockCount + 1)).toThrow("truncated records")
  })

  test("an empty block is rejected", ({ expect }) => {
    const { buf } = tampered({ offset: recordsStart(encodedHeader) + 8, value: 0, bits: 16 })
    expect(() => decodeBlockMapV3(buf)).toThrow("empty block")
  })

  test("a map without blocks is rejected", ({ expect }) => {
    const empty = encodeBlockMapV3([], { fileSize: 0, defaultChunker: DEFAULT })
    expect(() => decodeBlockMapV3(empty)).toThrow("empty map (fileSize 0, blocks 0)")
  })

  test("blocks that do not cover the file are rejected", ({ expect }) => {
    const { buf } = tampered({ offset: recordsStart(encodedHeader) + 8, value: blocks[0].size + 1, bits: 16 })
    expect(() => decodeBlockMapV3(buf)).toThrow(`blocks cover ${fileSize + 1} bytes, file size is ${fileSize}`)
  })

  test("a region that is empty or extends past the file is rejected", ({ expect }) => {
    const withRegion = encodeBlockMapV3(blocks, { fileSize, defaultChunker: DEFAULT, regions: [{ offset: 0, size: blocks[0].size, min: 512, avg: 1024, max: 2048 }] })
    const withSize = (size: number) => {
      const result = Buffer.from(withRegion)
      result.writeBigUInt64LE(BigInt(size), HEADER_FIXED_SIZE + 8)
      return result
    }
    expect(parseBlockMapV3Header(withSize(fileSize)).regions).toHaveLength(1)
    expect(() => parseBlockMapV3Header(withSize(0))).toThrow("region 0 [0, 0) is empty or extends past")
    expect(() => parseBlockMapV3Header(withSize(fileSize + 1))).toThrow(`region 0 [0, ${fileSize + 1}) is empty or extends past`)
  })

  test("@noble/hashes is loaded on first hash, not with the module: a v3 map decodes where it cannot be loaded", ({ expect }) => {
    // a fresh process, where requiring @noble/hashes fails as it does for an ESM-only 2.x on a Node without require(esm)
    const script = `
      const Module = require("module")
      const load = Module._load
      Module._load = function (request) {
        if (request.startsWith("@noble/hashes")) {
          const error = new Error("require() of ES Module " + request + " not supported")
          error.code = "ERR_REQUIRE_ESM"
          throw error
        }
        return load.apply(this, arguments)
      }
      const v3 = require(process.argv[1])
      // the updater's Range fetcher imports the same module
      require(process.argv[2])
      const map = Buffer.from(process.argv[3], "base64")
      const result = { isV3: v3.isBlockMapV3(map), records: v3.toBlockMap(v3.decodeBlockMapV3(map)).files[0].sizes.length }
      try {
        v3.groupHashOfRecords(map)
      } catch (e) {
        result.hashError = e.code
      }
      process.stdout.write(JSON.stringify(result))
    `
    const small = encodeBlockMapV3(blocks.slice(0, 20), { fileSize: blocks.slice(0, 20).reduce((s, b) => s + b.size, 0), defaultChunker: DEFAULT })
    const modules = [require.resolve("builder-util-runtime/out/blockMapV3"), require.resolve("electron-updater/out/differentialDownloader/blockMapV3Fetcher")]
    const output = execFileSync(process.execPath, ["-e", script, ...modules, small.toString("base64")], { encoding: "utf8" })
    expect(JSON.parse(output)).toEqual({ isV3: true, records: 20, hashError: "ERR_REQUIRE_ESM" })
    // and in this process, where it loads, the hash is computed
    expect(groupHashOfRecords(small)).toMatch(/^[0-9a-f]{16}$/)
  })
})
