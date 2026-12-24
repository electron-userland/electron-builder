// Benchmark: what does a ONE-LINE source change under app.asar cost on the wire with
// electron-builder + NSIS + electron-updater differential updates, and how does that cost move when
// the stored (Copy) asar region of the package is chunked with smaller content-defined blocks than
// the default 8/16/32 KiB Rabin chunker?
//
// It runs in CI as a small smoke (2 MiB asar, 200 files, ~20 s) so its assertions — the stored asar
// is found verbatim in the package, the compressed one is not, and the stored default row beats the
// compressed control for every variant — are exercised on every run; the sweep itself is only logged.
// The full-size run whose numbers are quoted in STORED_MEMBER_CHUNKER's doc is opt-in:
//
//   BENCH=1 TEST_FILES=differentialOneLineBenchTest pnpm ci:test
//
// With BENCH set, a second test measures the same edits for every configuration a build can produce (the `blockmap`
// format, a compressed or a stored asar, the asar layouts), each packaged as that build packages it: the tables of
// "Measured download sizes" in website/docs/features/auto-update.md. It is skipped without BENCH.
//
// Env knobs (all optional):
//   BENCH                 1 = full size defaults below and verbose output; any other value = smoke size, with the matrix test
//   BENCH_VERBOSE         1 = verbose output at the smoke size too
//   BENCH_ASAR_MB         target asar size in MiB                       (default 32 full, 2 smoke)
//   BENCH_FILES           number of files in the synthetic app          (default 3000 full, 200 smoke)
//   BENCH_RANGE_OVERHEAD  per-HTTP-range overhead in bytes              (default 120)
//   BENCH_OUT             directory to write results.json / results.md  (default: console only)
//   BENCH_ASAR_ALIGN      asar content alignment in bytes, 0 = off      (default 0; e.g. 512, 4096)
//
// BENCH_ASAR_ALIGN simulates an asar whose content region is laid out with every file's content
// start aligned to a fixed granularity (zero padding between files). The asar JSON header stores each
// file's `offset` as a decimal string, so a length change of ONE file shifts the offset of EVERY later
// file and re-downloads most of the header. With alignment, a small growth stays inside the file's own
// padding and no later offset moves (unless it crosses an alignment boundary). @electron/asar cannot
// lay out with padding today, so the asar produced by createPackage is re-laid out by a post-pass
// (`alignAsar` below) into `<name>.aligned.asar`, which is then used for the stored-asar rows (the
// compressed control keeps the original). The aligned asar is read back with @electron/asar's
// extractFile and compared byte-for-byte to the sources — a spec-conforming reader only follows the
// header's offset/size, so gaps between files are tolerated.
//
// Wire cost model (per update):
//   download bytes (sum of DOWNLOAD operations from electron-updater's computeOperations, after the
//     updater's gap coalescing with the multipart threshold — the range overhead model below is a
//     multipart host's, so `coalesceDownloadGaps` downloads through COPY gaps < 256 B only)
//   + new blockmap (gzipped; electron-updater re-downloads it in full on every update — only the
//     OLD blockmap is cached locally)
//   + #DOWNLOAD ranges × BENCH_RANGE_OVERHEAD (multipart range request overhead)
//
// Block map v3 rows (the `blockmap: "v2"` format, builder-util-runtime/src/blockMapV3.ts): the range-fetchable
// three-level binary map, built by the production builder (`buildBlockMapV3`) with the row's asar chunker,
// the 7z header region every production map gets, and a forced block boundary at every packed file of
// the stored asar (`asarContentBoundaries`) — so its blocks differ from the v2 row's. Wire cost of a v3
// update, exactly the updater's plan (blockMapV3Fetcher's `planSuperStage` / `planRecordStage`):
//   first request (header + super-group table + the group table when it is small, else the first group entries; sized from the old map)
//   + group entries of every new super-group whose (hash, groupCount, blockCount) matches no old one
//   + records of every remaining group whose (hash, byteLength, blockCount) matches no old group
//     (adjacent ranges coalesced at each stage)
//   + DOWNLOAD bytes from computeOperations over the full maps, after gap coalescing
//   + (#map ranges + #data ranges) × BENCH_RANGE_OVERHEAD
//
// The 7z package is built with the very options NsisTarget.buildAppPackage uses for a
// differential-aware installer (`createAppPackageArchiveOptions` + `configureDifferentialAwareArchiveOptions`)
// with `storedPaths: ["resources/app.asar"]` (PR #10186), and — as a control — the same options WITHOUT
// storedPaths (asar compressed with the rest, the pre-PR "100 % of the member" baseline). The 7z is
// embedded verbatim in the NSIS exe, so it is a faithful proxy for the installer.
//
// The region sweep targets `buildBlockMap(..., { regions })` (BuildBlockMapOptions).

import { alignAsarContent } from "app-builder-lib/src/asar/asarAlign"
import { applyStableAsarLayout, STABLE_LAYOUT_MAX_FREE_RATIO } from "app-builder-lib/src/asar/asarStableLayout"
import { archive, ArchiveOptions } from "app-builder-lib/src/targets/archive"
import { BlockMapRegion, buildBlockMap, BuildBlockMapOptions, ChunkerParams } from "app-builder-lib/src/targets/blockmap/blockmap"
import { buildBlockMapV3 } from "app-builder-lib/src/targets/blockmap/blockmapV3"
import {
  asarContentBoundaries,
  configureDifferentialAwareArchiveOptions,
  locateArchiveHeaderRegions,
  STORED_MEMBER_CHUNKER,
  STORED_MEMBER_CHUNKER_V3,
} from "app-builder-lib/src/targets/differentialUpdateInfoBuilder"
import { createAppPackageArchiveOptions, STORED_ASAR_PATH } from "app-builder-lib/src/targets/win/nsis/NsisTarget"
import { dynamicImport } from "app-builder-lib/src/util/dynamicImport"
import { BlockMap } from "builder-util-runtime"
import { decodeBlockMapV3, toBlockMap } from "builder-util-runtime/internal"
import { coalesce, firstRangeSize, planRecordStage, planSuperStage } from "electron-updater/src/differentialDownloader/blockMapV3Fetcher"
import {
  coalesceDownloadGaps,
  computeOperations,
  DOWNLOAD_GAP_COALESCE_THRESHOLD,
  downloadGapCoalesceThreshold,
  Operation,
  OperationKind,
} from "electron-updater/src/differentialDownloader/downloadPlanBuilder"
import { Logger } from "electron-updater/src/types"
import * as fs from "fs/promises"
import * as path from "path"
import * as zlib from "zlib"
import { describe, ExpectStatic, it } from "vitest"

// ─── parameters ───────────────────────────────────────────────────────────────

const FULL_SIZE = process.env.BENCH === "1"
const ASAR_MB = Number(process.env.BENCH_ASAR_MB ?? (FULL_SIZE ? 32 : 2))
const FILE_COUNT = Number(process.env.BENCH_FILES ?? (FULL_SIZE ? 3000 : 200))
const RANGE_OVERHEAD = Number(process.env.BENCH_RANGE_OVERHEAD ?? 120)
const BENCH_OUT = process.env.BENCH_OUT
const ASAR_ALIGN = Number(process.env.BENCH_ASAR_ALIGN ?? 0)
const VERBOSE = FULL_SIZE || process.env.BENCH_VERBOSE === "1"

// The progress lines and the report are what a full run is for; the CI smoke only needs the assertions.
function say(message: string): void {
  if (VERBOSE) {
    console.log(message)
  }
}

const KiB = 1024
const DEFAULT_CONFIG_NAME = "default (8/16/32 KiB everywhere)"

interface SweepConfig {
  name: string
  /** Chunker applied to the asar region; null = no regions (default chunker everywhere). */
  asarChunker: ChunkerParams | null
}

const SWEEP: Array<SweepConfig> = [
  { name: DEFAULT_CONFIG_NAME, asarChunker: null },
  { name: "asar 4/8/16 KiB", asarChunker: { min: 4 * KiB, avg: 8 * KiB, max: 16 * KiB } },
  { name: "asar 2/4/8 KiB", asarChunker: { min: 2 * KiB, avg: 4 * KiB, max: 8 * KiB } },
  { name: "asar 1/2/4 KiB", asarChunker: { min: 1 * KiB, avg: 2 * KiB, max: 4 * KiB } },
  { name: "asar 512/1024/2048 B", asarChunker: { min: 512, avg: 1024, max: 2048 } },
]

// ─── deterministic synthetic app ──────────────────────────────────────────────

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// Box–Muller standard normal from two uniforms
function gaussian(rand: () => number): number {
  const u = 1 - rand()
  const v = rand()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

const WORDS = (
  "state props value result data item index count buffer stream handler callback options config context request response " +
  "error message payload token session user account cache entry node parent child element target source output input " +
  "queue worker task promise resolve reject emit listener event channel window document render update mount unmount " +
  "store dispatch action reducer selector module export import default async await static private public readonly " +
  "length offset size total chunk block hash digest encode decode parse format serialize normalize validate transform"
).split(" ")

function makeIdentifiers(rand: () => number, count: number): Array<string> {
  const ids: Array<string> = []
  for (let i = 0; i < count; i++) {
    const a = WORDS[Math.floor(rand() * WORDS.length)]
    const b = WORDS[Math.floor(rand() * WORDS.length)]
    ids.push(rand() < 0.4 ? a : a + b.charAt(0).toUpperCase() + b.slice(1))
  }
  return ids
}

// JS-like text: a handful of statement templates over a shared identifier vocabulary and random
// literals — compresses roughly like real bundled JS (≈3-4×), unlike either random bytes or a
// repeated string.
function makeJsLine(rand: () => number, ids: Array<string>, indent: number): string {
  const id = () => ids[Math.floor(rand() * ids.length)]
  const num = () => String(Math.floor(rand() * 100000))
  const pad = "  ".repeat(indent)
  switch (Math.floor(rand() * 9)) {
    case 0:
      return `${pad}const ${id()} = ${id()}(${id()}, ${num()});`
    case 1:
      return `${pad}if (${id()}.${id()} !== ${num()}) {`
    case 2:
      return `${pad}return ${id()}[${num()}] + ${id()}.${id()};`
    case 3:
      return `${pad}// ${id()} ${id()} ${id()} ${num()}`
    case 4:
      return `${pad}export function ${id()}${num()}(${id()}, ${id()}) {`
    case 5:
      return `${pad}}`
    case 6:
      return `${pad}${id()}.${id()} = require("./${id()}/${id()}.js");`
    case 7:
      return `${pad}this.${id()}.push({ ${id()}: ${num()}, ${id()}: "${id()}" });`
    default:
      return `${pad}${id()}.${id()}(${id()} => ${id()}(${id()}, ${num()}));`
  }
}

function makeJsFile(rand: () => number, ids: Array<string>, targetBytes: number): string {
  const lines: Array<string> = []
  let size = 0
  let indent = 0
  while (size < targetBytes) {
    const line = makeJsLine(rand, ids, indent)
    if (line.endsWith("{")) {
      indent = Math.min(indent + 1, 4)
    } else if (line.trim() === "}") {
      indent = Math.max(indent - 1, 0)
    }
    lines.push(line)
    size += line.length + 1
  }
  return lines.join("\n") + "\n"
}

interface SyntheticApp {
  /** relative path → content, in asar (sorted-path) order */
  files: Map<string, string>
  totalBytes: number
  bundlePaths: Array<string>
}

function generateApp(seed: number, fileCount: number, targetBytes: number): SyntheticApp {
  const rand = mulberry32(seed)
  const ids = makeIdentifiers(rand, 400)
  const dirsA = ["src", "src", "src", "lib", "dist", "node_modules/@scope/core", "node_modules/left-pad", "node_modules/ui-kit", "assets/js"]
  const dirsB = ["components", "util", "store", "api", "views", "helpers", "vendor", "renderer", "main"]

  const bundleCount = 4
  const bundleShare = 0.06 // each bundle ≈ 6 % of the asar
  const bundleBytes = Math.round(targetBytes * bundleShare)
  const smallTarget = targetBytes - bundleCount * bundleBytes
  const smallCount = Math.max(fileCount - bundleCount, 1)

  // log-normal-ish sizes (σ = 1.1) scaled so they sum to smallTarget, min 200 B
  const raw: Array<number> = []
  for (let i = 0; i < smallCount; i++) {
    raw.push(Math.exp(1.1 * gaussian(rand)))
  }
  const rawSum = raw.reduce((a, b) => a + b, 0)
  const sizes = raw.map(r => Math.max(200, Math.round((r / rawSum) * smallTarget)))

  const files = new Map<string, string>()
  const bundlePaths: Array<string> = []
  for (let i = 0; i < smallCount; i++) {
    const a = dirsA[Math.floor(rand() * dirsA.length)]
    const b = dirsB[Math.floor(rand() * dirsB.length)]
    const depth = rand()
    const dir = depth < 0.35 ? a : depth < 0.8 ? `${a}/${b}` : `${a}/${b}/${dirsB[Math.floor(rand() * dirsB.length)]}`
    const name = `${ids[Math.floor(rand() * ids.length)]}${i}.js`
    files.set(`${dir}/${name}`, makeJsFile(rand, ids, sizes[i]))
  }
  for (let i = 0; i < bundleCount; i++) {
    const p = `dist/bundle-${i}.js`
    bundlePaths.push(p)
    files.set(p, makeJsFile(rand, ids, bundleBytes))
  }
  files.set("package.json", JSON.stringify({ name: "bench-app", version: "1.0.0", main: "dist/bundle-0.js" }, null, 2) + "\n")

  // asar packs in sorted-path order (crawlfs sorts); keep the same order here so "middle of the
  // asar" can be reasoned about from this map.
  const sorted = new Map([...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  let totalBytes = 0
  for (const content of sorted.values()) {
    totalBytes += Buffer.byteLength(content)
  }
  return { files: sorted, totalBytes, bundlePaths }
}

async function writeTree(root: string, files: Map<string, string>): Promise<void> {
  const dirs = new Set<string>()
  for (const rel of files.keys()) {
    dirs.add(path.dirname(path.join(root, rel)))
  }
  for (const dir of dirs) {
    await fs.mkdir(dir, { recursive: true })
  }
  for (const [rel, content] of files) {
    await fs.writeFile(path.join(root, rel), content)
  }
}

// Picks the change target: among non-bundle files in the middle 40–60 % of the asar order (so a
// length change shifts offsets for roughly half of the header entries and half of the content),
// the one closest to 12 KiB.
function pickTargetFile(app: SyntheticApp): string {
  const paths = [...app.files.keys()].filter(p => !app.bundlePaths.includes(p) && p !== "package.json")
  const lo = Math.floor(paths.length * 0.4)
  const hi = Math.ceil(paths.length * 0.6)
  let best = paths[lo]
  let bestDist = Infinity
  for (let i = lo; i < hi; i++) {
    const dist = Math.abs(app.files.get(paths[i])!.length - 12 * KiB)
    if (dist < bestDist) {
      bestDist = dist
      best = paths[i]
    }
  }
  return best
}

// Deterministic same-length edit of one line: bump the first digit (the target line is chosen to
// contain one — see changeMiddleLine).
function editLineSameLength(line: string): string {
  const digit = line.search(/[0-9]/)
  return line.slice(0, digit) + String((Number(line[digit]) + 1) % 10) + line.slice(digit + 1)
}

// Edits the first line at or after the middle of the file that contains a digit (a bare `}` line
// has nothing to bump), so the "same length" and "+7 bytes" variants touch the same line.
function changeMiddleLine(content: string, edit: (line: string) => string): string {
  const lines = content.split("\n")
  let idx = Math.floor(lines.length / 2)
  while (idx < lines.length - 1 && !/[0-9]/.test(lines[idx])) {
    idx++
  }
  lines[idx] = edit(lines[idx])
  return lines.join("\n")
}

// ─── asar / 7z helpers ─────────────────────────────────────────────────────────

interface AsarApi {
  createPackage(src: string, dest: string): Promise<void>
  extractFile(archive: string, filename: string): Buffer
}

/** asar layout: [0,8) size pickle, [8, 8+headerSize) header pickle (JSON), then file contents. */
function readAsarHeaderBytes(asar: Buffer): number {
  return 8 + asar.readUInt32LE(4)
}

interface AsarFileNode {
  offset?: string
  size?: number
  unpacked?: boolean
  link?: string
  files?: Record<string, AsarFileNode>
}

/**
 * Parses the asar header JSON. Pickle framing (chromium-pickle-js, as @electron/asar writes it):
 *   size pickle   = uint32 LE payload size (4) + uint32 LE header pickle length            → 8 bytes
 *   header pickle = uint32 LE payload size + int32 LE string byte length + utf8 bytes + zero padding to 4
 */
function parseAsarHeader(asar: Buffer): { json: string } {
  const headerPickle = asar.subarray(8, readAsarHeaderBytes(asar))
  const stringLength = headerPickle.readInt32LE(4)
  return { json: headerPickle.toString("utf8", 8, 8 + stringLength) }
}

/** All packed file nodes (in-archive content, i.e. neither unpacked nor links) keyed by archive path. */
function collectPackedFiles(root: AsarFileNode): Map<string, AsarFileNode> {
  const out = new Map<string, AsarFileNode>()
  const walk = (node: AsarFileNode, prefix: string) => {
    for (const [name, child] of Object.entries(node.files ?? {})) {
      const p = prefix === "" ? name : `${prefix}/${name}`
      if (child.files != null) {
        walk(child, p)
      } else if (child.offset != null && !child.unpacked && child.link == null) {
        out.set(p, child)
      }
    }
  }
  walk(root, "")
  return out
}

/** Packed files whose header `offset` differs between two asars (the entries whose header bytes must move). */
function countShiftedOffsets(oldAsar: Buffer, newAsar: Buffer): { shifted: number; total: number } {
  const oldFiles = collectPackedFiles(JSON.parse(parseAsarHeader(oldAsar).json))
  const newFiles = collectPackedFiles(JSON.parse(parseAsarHeader(newAsar).json))
  let shifted = 0
  for (const [p, node] of newFiles) {
    if (oldFiles.get(p)?.offset !== node.offset) {
      shifted++
    }
  }
  return { shifted, total: newFiles.size }
}

interface AlignedAsar {
  file: string
  originalBytes: number
  alignedBytes: number
  paddingBytes: number
  headerBytesBefore: number
  headerBytesAfter: number
}

/**
 * Re-lays out an asar so that every packed file's content starts at a multiple of `align` within the
 * content region (zero padding in between). Only the header `offset` strings change; `size` and
 * `integrity` describe the content and are kept as-is.
 */
async function alignAsar(src: string, dest: string, align: number): Promise<AlignedAsar> {
  const original = await fs.readFile(src)
  await fs.copyFile(src, dest)
  const result = await alignAsarContent(dest, align)
  const aligned = await fs.readFile(dest)
  return {
    file: dest,
    originalBytes: result.sizeBefore,
    alignedBytes: result.sizeAfter,
    paddingBytes: result.paddingBytes,
    headerBytesBefore: readAsarHeaderBytes(original),
    headerBytesAfter: readAsarHeaderBytes(aligned),
  }
}

/** Byte offset of the verbatim asar inside the 7z, or -1 when it is not stored verbatim. */
function locateAsar(pkg: Buffer, asar: Buffer): number {
  const probe = asar.subarray(0, Math.min(asar.length, 4096))
  let from = 0
  for (;;) {
    const idx = pkg.indexOf(probe, from)
    if (idx < 0) {
      return -1
    }
    if (idx + asar.length <= pkg.length && pkg.compare(asar, 0, asar.length, idx, idx + asar.length) === 0) {
      return idx
    }
    from = idx + 1
  }
}

function nsisArchiveOptions(stored: boolean): ArchiveOptions {
  // exactly NsisTarget.buildAppPackage for a differential-aware build (elevate.exe injection aside)
  return configureDifferentialAwareArchiveOptions(createAppPackageArchiveOptions("normal", null, stored ? [STORED_ASAR_PATH] : null), true)
}

async function readBlockMap(file: string): Promise<BlockMap> {
  return JSON.parse(zlib.gunzipSync(await fs.readFile(file)).toString()) as BlockMap
}

const quietLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined }

// ─── measurement ──────────────────────────────────────────────────────────────

interface PackageInfo {
  file: string
  size: number
  asarFile: string
  asarOffset: number // -1 if not stored verbatim
  asarSize: number
  asarHeaderBytes: number
  /** the 7z header, stored as is and chunked finely in every production map (`locateArchiveHeaderRegions`) */
  headerRegion: BlockMapRegion | null
}

interface Row {
  config: string
  blocksTotal: number
  blocksInAsar: number
  blockMapGzBytes: number
  downloadBytes: number
  downloadHeader: number
  downloadContent: number
  downloadOutside: number
  ranges: number
  totalWire: number
  deltaVsDefault: number
  copyOps: number
}

interface VariantResult {
  variant: string
  description: string
  /** header entries whose `offset` string differs from v1, in the asar the stored rows use (aligned when BENCH_ASAR_ALIGN is set) */
  offsetsShifted: { shifted: number; total: number }
  stored: Array<Row>
  compressed: Array<Row>
  /** block map v3 rows for the stored asar, one per sweep config (same blocks as the v2 row of that config) */
  v3: Array<V3Row>
}

function overlap(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart))
}

function countBlocksInRange(map: BlockMap, start: number, end: number): number {
  let n = 0
  let off = map.files[0].offset
  for (const size of map.files[0].sizes) {
    if (overlap(off, off + size, start, end) > 0) {
      n++
    }
    off += size
  }
  return n
}

/**
 * electron-updater's plan for a v2-shaped map pair: computeOperations followed by the updater's gap
 * coalescing for a multipart host (the cost model charges RANGE_OVERHEAD per range, not a round trip),
 * or with `multiRange` false for a host that serves one range per request.
 */
function planOperations(oldMap: BlockMap, newMap: BlockMap, multiRange = true): Array<Operation> {
  return coalesceDownloadGaps(computeOperations(oldMap, newMap, quietLogger), downloadGapCoalesceThreshold(multiRange))
}

function measure(config: string, oldMap: BlockMap, newMap: BlockMap, newPkg: PackageInfo, newMapGzBytes: number, multiRange = true): Row {
  const ops = planOperations(oldMap, newMap, multiRange)
  const headerStart = newPkg.asarOffset
  const headerEnd = headerStart + newPkg.asarHeaderBytes
  const asarEnd = headerStart + newPkg.asarSize
  let downloadBytes = 0
  let header = 0
  let content = 0
  let ranges = 0
  let copyOps = 0
  for (const op of ops) {
    if (op.kind !== OperationKind.DOWNLOAD) {
      copyOps++
      continue
    }
    ranges++
    downloadBytes += op.end - op.start
    if (newPkg.asarOffset >= 0) {
      header += overlap(op.start, op.end, headerStart, headerEnd)
      content += overlap(op.start, op.end, headerEnd, asarEnd)
    }
  }
  return {
    config,
    blocksTotal: newMap.files[0].sizes.length,
    blocksInAsar: newPkg.asarOffset >= 0 ? countBlocksInRange(newMap, headerStart, asarEnd) : 0,
    blockMapGzBytes: newMapGzBytes,
    downloadBytes,
    downloadHeader: header,
    downloadContent: content,
    downloadOutside: downloadBytes - header - content,
    ranges,
    totalWire: downloadBytes + newMapGzBytes + ranges * RANGE_OVERHEAD,
    deltaVsDefault: 0,
    copyOps,
  }
}

// ─── block map v3 ─────────────────────────────────────────────────────────────

interface V3Row {
  config: string
  blocksTotal: number
  groupsTotal: number
  supersTotal: number
  /** new super-groups whose (hash, groupCount, blockCount) match no old super-group → their group entries are fetched */
  supersFetched: number
  /** new groups whose records are fetched (not in a matched super-group and matching no old group) */
  groupsFetched: number
  /** full v3 file size (what a fresh install with no cached old map would download) */
  mapFileBytes: number
  /** the first request: header + super-group table + the group table when small, else the first group entries (`firstRangeSize`) */
  firstRequestBytes: number
  /** group entries of the unmatched super-groups beyond the first request */
  groupEntryBytes: number
  /** records of the unmatched groups beyond the first request */
  recordsBytes: number
  /** firstRequestBytes + groupEntryBytes + recordsBytes */
  mapBytes: number
  /** Range requests for the map: the first one, plus one per coalesced run of group entry ranges and of record ranges */
  mapRanges: number
  downloadBytes: number
  ranges: number
  totalWire: number
  /** total wire minus the v2 default row's total wire (same variant) */
  deltaVsV2Default: number
}

function measureV3(config: string, oldV3: Buffer, newV3: Buffer, multiRange = true): V3Row {
  const oldMap = decodeBlockMapV3(oldV3)
  const newMap = decodeBlockMapV3(newV3)
  // exactly the updater's plan (blockMapV3Fetcher): first request sized from the old map, then the group entries of
  // unmatched super-groups, then the records of unmatched groups, each stage coalesced like the fetcher does
  const firstRequestBytes = Math.min(firstRangeSize(oldMap.header), newV3.length)
  const superStage = planSuperStage(oldMap, newMap.header, newMap.supers, firstRequestBytes)
  // BlockMapV3Fetcher.fetch: on a host that serves one range per request, map ranges up to 8 KiB apart are fetched as one
  const maxGap = multiRange ? undefined : DOWNLOAD_GAP_COALESCE_THRESHOLD
  const groupEntryRangesToFetch = coalesce(superStage.fetch, maxGap)
  const recordStage = planRecordStage(oldMap, newMap.header, newMap.supers, newMap.groups, superStage.superMatch, firstRequestBytes)
  const recordRangesToFetch = coalesce(recordStage.fetch, maxGap)
  const groupEntryBytes = groupEntryRangesToFetch.reduce((sum, it) => sum + it.end - it.start, 0)
  const recordsBytes = recordRangesToFetch.reduce((sum, it) => sum + it.end - it.start, 0)
  const mapRanges = 1 + groupEntryRangesToFetch.length + recordRangesToFetch.length
  const supersFetched = newMap.supers.length - superStage.matchedSupers
  const groupsFetched = newMap.groups.length - recordStage.matchedGroups

  const ops = planOperations(toBlockMap(oldMap), toBlockMap(newMap), multiRange)
  let downloadBytes = 0
  let ranges = 0
  for (const op of ops) {
    if (op.kind === OperationKind.DOWNLOAD) {
      ranges++
      downloadBytes += op.end - op.start
    }
  }
  const mapBytes = firstRequestBytes + groupEntryBytes + recordsBytes
  return {
    config,
    blocksTotal: newMap.header.blockCount,
    groupsTotal: newMap.header.groupCount,
    supersTotal: newMap.header.superCount,
    supersFetched,
    groupsFetched,
    mapFileBytes: newV3.length,
    firstRequestBytes,
    groupEntryBytes,
    recordsBytes,
    mapBytes,
    mapRanges,
    downloadBytes,
    ranges,
    totalWire: mapBytes + downloadBytes + (mapRanges + ranges) * RANGE_OVERHEAD,
    deltaVsV2Default: 0,
  }
}

// ─── reporting ────────────────────────────────────────────────────────────────

const fmt = (n: number) => n.toLocaleString("en-US")
const pct = (n: number, base: number) => (base === 0 ? "n/a" : `${((100 * n) / base).toFixed(1)} %`)

function renderTable(rows: Array<Row>): string {
  const lines = [
    "| config | blocks in asar (total) | new blockmap gz | download bytes (header / content / outside) | #ranges | total wire | Δ vs default |",
    "|---|---:|---:|---:|---:|---:|---:|",
  ]
  for (const r of rows) {
    const delta =
      r.deltaVsDefault === 0
        ? "—"
        : `${r.deltaVsDefault > 0 ? "+" : ""}${fmt(r.deltaVsDefault)} (${r.deltaVsDefault > 0 ? "+" : ""}${pct(r.deltaVsDefault, r.totalWire - r.deltaVsDefault)})`
    lines.push(
      `| ${r.config} | ${fmt(r.blocksInAsar)} (${fmt(r.blocksTotal)}) | ${fmt(r.blockMapGzBytes)} | ${fmt(r.downloadBytes)} (${fmt(r.downloadHeader)} / ${fmt(r.downloadContent)} / ${fmt(r.downloadOutside)}) | ${fmt(r.ranges)} | ${fmt(r.totalWire)} | ${delta} |`
    )
  }
  return lines.join("\n")
}

function renderDelta(delta: number, total: number): string {
  const sign = delta > 0 ? "+" : ""
  return `${sign}${fmt(delta)} (${sign}${pct(delta, total - delta)})`
}

function renderV3Table(rows: Array<V3Row>): string {
  const lines = [
    "| config | blocks (groups / supers) | v3 map bytes fetched (first request / entries of N supers / records of M groups) | #map ranges | data bytes | #data ranges | total wire | vs v2 default |",
    "|---|---:|---:|---:|---:|---:|---:|---:|",
  ]
  for (const r of rows) {
    lines.push(
      `| ${r.config} | ${fmt(r.blocksTotal)} (${fmt(r.groupsTotal)} / ${fmt(r.supersTotal)}) | ${fmt(r.mapBytes)} (${fmt(r.firstRequestBytes)} / ${fmt(r.groupEntryBytes)} of ${fmt(r.supersFetched)} / ${fmt(r.recordsBytes)} of ${fmt(r.groupsFetched)}) | ${fmt(r.mapRanges)} | ${fmt(r.downloadBytes)} | ${fmt(r.ranges)} | ${fmt(r.totalWire)} | ${renderDelta(r.deltaVsV2Default, r.totalWire)} |`
    )
  }
  return lines.join("\n")
}

function conclusions(result: VariantResult): Array<string> {
  const out: Array<string> = []
  const stored = result.stored
  const best = stored.reduce((a, b) => (b.totalWire < a.totalWire ? b : a))
  const def = stored.find(r => r.config === DEFAULT_CONFIG_NAME)!
  const control = result.compressed.find(r => r.config === DEFAULT_CONFIG_NAME)!
  out.push(
    `- stored asar, default chunker: ${fmt(def.totalWire)} B on the wire vs ${fmt(control.totalWire)} B for the compressed-asar control (${pct(def.totalWire, control.totalWire)} of control).`
  )
  if (stored.length > 1) {
    out.push(`- minimum total wire: "${best.config}" at ${fmt(best.totalWire)} B (${pct(best.totalWire, def.totalWire)} of the default row).`)
    // rows are in decreasing block-size order; the crossover is the first step where shrinking the
    // blocks further no longer pays because blockmap growth (+ range overhead) exceeds the download saving
    let crossover: string | null = null
    for (let i = 1; i < stored.length; i++) {
      if (stored[i].totalWire > stored[i - 1].totalWire) {
        const dlSaved = stored[i - 1].downloadBytes - stored[i].downloadBytes
        const bmGrowth = stored[i].blockMapGzBytes - stored[i - 1].blockMapGzBytes
        const rangeGrowth = (stored[i].ranges - stored[i - 1].ranges) * RANGE_OVERHEAD
        crossover = `- crossover: going from "${stored[i - 1].config}" to "${stored[i].config}" saves ${fmt(dlSaved)} B of download but adds ${fmt(bmGrowth)} B of blockmap and ${fmt(rangeGrowth)} B of range overhead — blockmap growth outweighs block savings from here on.`
        break
      }
    }
    out.push(crossover ?? "- no crossover inside the sweep: every step to smaller asar blocks still lowered the total wire cost.")
  }
  if (result.v3.length > 0) {
    const bestV3 = result.v3.reduce((a, b) => (b.totalWire < a.totalWire ? b : a))
    out.push(
      `- block map v3: minimum total wire "${bestV3.config}" at ${fmt(bestV3.totalWire)} B (${pct(bestV3.totalWire, def.totalWire)} of the v2 default row, ` +
        `${pct(bestV3.totalWire, best.totalWire)} of the best v2 row): ${fmt(bestV3.mapBytes)} B of map in ${fmt(bestV3.mapRanges)} range(s) + ${fmt(bestV3.downloadBytes)} B of data in ${fmt(bestV3.ranges)} range(s).`
    )
  }
  return out
}

// ─── the benchmark ────────────────────────────────────────────────────────────

// ─── the build matrix ─────────────────────────────────────────────────────────

/** The matrix test runs only on request: it packages every configuration, so it is not part of the smoke. */
const MATRIX_ENABLED = process.env.BENCH != null && process.env.BENCH.length > 0

type MatrixLayout = "default" | "contentAlignment 512" | "stableLayout + contentAlignment 512"

interface MatrixConfig {
  name: string
  /** the `blockmap` format of the build */
  format: "v2" | "v3"
  /** `nsis.differentialPackage: "store-asar"`; else the asar is compressed with the rest */
  stored: boolean
  layout: MatrixLayout
}

const MATRIX: Array<MatrixConfig> = (
  [
    [false, "default"],
    [true, "default"],
    [true, "contentAlignment 512"],
    [true, "stableLayout + contentAlignment 512"],
  ] as const
).flatMap(([stored, layout]) => (["v2", "v3"] as const).map(format => ({ name: `${format}, ${stored ? "store-asar" : "compressed"}, ${layout}`, format, stored, layout })))

interface MatrixRow {
  config: string
  variant: string
  packageBytes: number
  /** the published `.blockmap`: gzipped for v2 */
  mapFileBytes: number
  blocks: number
  dataBytes: number
  dataRanges: number
  /** the whole map for v2, what the fetcher requests for v3 */
  mapBytes: number
  mapRanges: number
  /** dataBytes + mapBytes */
  totalBytes: number
  /** the same on a host that serves one range per request: gaps up to 8 KiB are downloaded through, in the data and in a v3 map */
  singleRangeBytes: number
  /** every data and map range is its own request there */
  singleRangeRequests: number
}

// ─── shared inputs ────────────────────────────────────────────────────────────

interface BenchVariant {
  id: string
  description: string
  /** the asar as @electron/asar packs it */
  asar: string
  /** the asar the stored rows of the sweep use: `asar`, or its aligned copy with BENCH_ASAR_ALIGN */
  storedAsar: string
}

interface BenchInputs {
  app: SyntheticApp
  target: string
  v1Asar: string
  v1AsarBytes: Buffer
  v1StoredAsar: string
  alignedAsars: Map<string, AlignedAsar>
  variants: Array<BenchVariant>
  /** the directory a package is built from; `resources/app.asar` is put there per package */
  pkgSrc: string
  elapsed: () => string
}

/** The synthetic app, its v1 asar, the v2 asar of every edit and the non-asar payload of the package: steps 1 to 3 of both tests. */
async function prepareInputs(work: string, expect: ExpectStatic): Promise<BenchInputs> {
  const asar = await dynamicImport<AsarApi>("@electron/asar")
  const t0 = Date.now()
  const elapsed = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`

  // 1. synthetic app + v1 asar
  const app = generateApp(20260912, FILE_COUNT, ASAR_MB * 1024 * 1024)
  const srcDir = path.join(work, "app-src")
  await writeTree(srcDir, app.files)
  const asarDir = path.join(work, "asars")
  await fs.mkdir(asarDir, { recursive: true })
  const v1Asar = path.join(asarDir, "v1.asar")
  await asar.createPackage(srcDir, v1Asar)
  const v1AsarBytes = await fs.readFile(v1Asar)
  const target = pickTargetFile(app)
  const targetContent = app.files.get(target)!
  const asarOrderIndex = [...app.files.keys()].indexOf(target)
  say(
    `[bench] app: ${app.files.size} files, ${fmt(app.totalBytes)} B of source → v1 asar ${fmt(v1AsarBytes.length)} B ` +
      `(header ${fmt(readAsarHeaderBytes(v1AsarBytes))} B); change target "${target}" (${fmt(targetContent.length)} B, ` +
      `file ${asarOrderIndex + 1}/${app.files.size} in asar order) [${elapsed()}]`
  )

  // 1b. optional alignment post-pass: the stored rows use `<name>.aligned.asar`. Every aligned asar
  //     is read back through @electron/asar (extractFile) and compared byte-for-byte to the source
  //     tree it was packed from — this also shows a spec-conforming reader tolerates the gaps.
  const alignedAsars = new Map<string, AlignedAsar>()
  const alignAndVerify = async (file: string, expected: Map<string, string>): Promise<string> => {
    if (!(ASAR_ALIGN > 0)) {
      return file
    }
    const out = file.replace(/\.asar$/, ".aligned.asar")
    const info = await alignAsar(file, out, ASAR_ALIGN)
    alignedAsars.set(file, info)
    for (const [rel, content] of expected) {
      expect(asar.extractFile(out, rel).equals(Buffer.from(content)), `aligned ${path.basename(out)}: extractFile("${rel}") must match the source`).toBe(true)
    }
    say(
      `[bench] aligned ${path.basename(file)} to ${ASAR_ALIGN} B: ${fmt(info.originalBytes)} → ${fmt(info.alignedBytes)} B ` +
        `(+${fmt(info.paddingBytes)} B padding, ${pct(info.paddingBytes, info.originalBytes)}; header ${fmt(info.headerBytesBefore)} → ${fmt(info.headerBytesAfter)} B); ` +
        `extractFile verified ${expected.size} files [${elapsed()}]`
    )
    return out
  }
  // v1: every file; v2 variants: a sample around the change (the target itself is compared to its mutated content)
  const v1StoredAsar = await alignAndVerify(v1Asar, app.files)
  const sampleFiles = (mutated: Map<string, string>): Map<string, string> => {
    const paths = [...mutated.keys()]
    const picks = new Set([0, Math.max(0, asarOrderIndex - 1), asarOrderIndex, Math.min(paths.length - 1, asarOrderIndex + 1), paths.length - 1])
    const out = new Map<string, string>([["package.json", mutated.get("package.json")!]])
    for (const i of picks) {
      out.set(paths[i], mutated.get(paths[i])!)
    }
    for (const [rel, content] of mutated) {
      if (app.files.get(rel) !== content) {
        out.set(rel, content)
      }
    }
    return out
  }

  // 2. v2 variants (pack from the same tree, mutating then restoring the one file)
  const variants: Array<BenchVariant> = []
  const packVariant = async (id: string, description: string, mutated: Map<string, string>, mutate: () => Promise<void>, restore: () => Promise<void>) => {
    await mutate()
    const out = path.join(asarDir, `v2-${id}.asar`)
    await asar.createPackage(srcDir, out)
    await restore()
    const storedAsar = await alignAndVerify(out, sampleFiles(mutated))
    variants.push({ id, description, asar: out, storedAsar })
  }
  const withTarget = (content: string): Map<string, string> => new Map([...app.files, [target, content]])
  const targetAbs = path.join(srcDir, target)
  const sameLength = changeMiddleLine(targetContent, editLineSameLength)
  await packVariant(
    "same-length",
    "one line changed in a mid-sized file, same length",
    withTarget(sameLength),
    () => fs.writeFile(targetAbs, sameLength),
    () => fs.writeFile(targetAbs, targetContent)
  )
  const plus7 = changeMiddleLine(targetContent, line => line + " // fix")
  await packVariant(
    "plus-7-bytes",
    "one line changed with +7 bytes (shifts every later offset in header and content)",
    withTarget(plus7),
    () => fs.writeFile(targetAbs, plus7),
    () => fs.writeFile(targetAbs, targetContent)
  )
  // +600 B on one line: larger than a 512 B alignment slot, so with BENCH_ASAR_ALIGN=512 the file is
  // guaranteed to spill into the next slot and every later offset shifts again (the failure mode).
  const plus600 = changeMiddleLine(targetContent, line => line + " // " + "fix ".repeat(149))
  await packVariant(
    "plus-600-bytes",
    "one line changed with +600 bytes (crosses a 512 B alignment boundary)",
    withTarget(plus600),
    () => fs.writeFile(targetAbs, plus600),
    () => fs.writeFile(targetAbs, targetContent)
  )
  const addedRel = path.posix.join(path.posix.dirname(target), "added-feature.js")
  const addedAbs = path.join(srcDir, addedRel)
  const addedContent = makeJsFile(mulberry32(7), makeIdentifiers(mulberry32(8), 50), 2 * KiB)
  await packVariant(
    "new-small-file",
    `new ${fmt(addedContent.length)} B file added next to the target file`,
    new Map([...app.files, [addedRel, addedContent]]),
    () => fs.writeFile(addedAbs, addedContent),
    () => fs.rm(addedAbs)
  )
  say(`[bench] packed ${variants.length} v2 asars [${elapsed()}]`)

  // 3. 7z packages exactly as NsisTarget builds them (stored asar) + control (compressed asar).
  //    The non-asar payload is identical between versions, like an app whose only change is in
  //    the asar (a real build would also touch the exe's version resource — out of scope here).
  const pkgSrc = path.join(work, "pkg-src")
  await fs.mkdir(path.join(pkgSrc, "resources"), { recursive: true })
  await fs.mkdir(path.join(pkgSrc, "locales"), { recursive: true })
  const outsideRand = mulberry32(99)
  const exe = Buffer.alloc(1536 * KiB)
  for (let i = 0; i < exe.length; i++) {
    exe[i] = Math.floor(outsideRand() * 256)
  }
  await fs.writeFile(path.join(pkgSrc, "bench-app.exe"), exe)
  await fs.writeFile(path.join(pkgSrc, "locales", "en-US.pak"), makeJsFile(mulberry32(5), makeIdentifiers(mulberry32(6), 300), 400 * KiB))
  await fs.writeFile(path.join(pkgSrc, "LICENSE.electron.txt"), makeJsFile(mulberry32(3), makeIdentifiers(mulberry32(4), 100), 64 * KiB))
  await fs.writeFile(path.join(pkgSrc, "resources", "app-update.yml"), "provider: generic\nurl: https://example.invalid/updates\n")
  return { app, target, v1Asar, v1AsarBytes, v1StoredAsar, alignedAsars, variants, pkgSrc, elapsed }
}

describe("differential one-line-change benchmark", () => {
  it("sweeps asar chunk sizes and reports the wire cost of a one-line change", { timeout: 60 * 60 * 1000 }, async ({ expect, tmpDir }) => {
    const work = await tmpDir.getTempDir({ prefix: "one-line-bench" })
    const { app, target, v1Asar, v1AsarBytes, v1StoredAsar, alignedAsars, variants, pkgSrc, elapsed } = await prepareInputs(work, expect)

    const pkgDir = path.join(work, "packages")
    await fs.mkdir(pkgDir, { recursive: true })
    const buildPackage = async (name: string, asarFile: string, stored: boolean): Promise<PackageInfo> => {
      await fs.copyFile(asarFile, path.join(pkgSrc, "resources", "app.asar"))
      const file = path.join(pkgDir, `${name}-${stored ? "stored" : "compressed"}.7z`)
      const started = Date.now()
      await archive("7z", file, pkgSrc, nsisArchiveOptions(stored))
      const pkg = await fs.readFile(file)
      const asarBytes = await fs.readFile(asarFile)
      const asarOffset = locateAsar(pkg, asarBytes)
      if (stored) {
        expect(asarOffset, `stored asar must appear verbatim in ${file}`).toBeGreaterThanOrEqual(0)
      } else {
        expect(asarOffset, `compressed asar must not appear verbatim in ${file}`).toBe(-1)
      }
      say(`[bench] 7z ${path.basename(file)}: ${fmt(pkg.length)} B in ${((Date.now() - started) / 1000).toFixed(1)}s` + (stored ? `, asar at offset ${fmt(asarOffset)}` : ""))
      const headerRegion = (await locateArchiveHeaderRegions(file, [file]))[0] ?? null
      return { file, size: pkg.length, asarFile, asarOffset, asarSize: asarBytes.length, asarHeaderBytes: readAsarHeaderBytes(asarBytes), headerRegion }
    }
    const v1Stored = await buildPackage("v1", v1StoredAsar, true)
    const v1Compressed = await buildPackage("v1", v1Asar, false)
    const v2Packages = new Map<string, { stored: PackageInfo; compressed: PackageInfo }>()
    for (const v of variants) {
      v2Packages.set(v.id, { stored: await buildPackage(`v2-${v.id}`, v.storedAsar, true), compressed: await buildPackage(`v2-${v.id}`, v.asar, false) })
    }
    say(`[bench] all packages built [${elapsed()}]`)

    // 3b. with BENCH_OUT: keep the inputs, so the very same app versions can be fed to another updater
    //     (e.g. Velopack's `vpk pack` / `vpk delta generate`) for a like-for-like comparison.
    if (BENCH_OUT) {
      const inputs = path.join(BENCH_OUT, "inputs")
      await fs.rm(inputs, { recursive: true, force: true })
      await fs.mkdir(path.join(inputs, "asars"), { recursive: true })
      await fs.cp(pkgSrc, path.join(inputs, "payload"), { recursive: true })
      await fs.rm(path.join(inputs, "payload", "resources", "app.asar"), { force: true })
      const keep = async (file: string, name: string) => fs.copyFile(file, path.join(inputs, "asars", name))
      await keep(v1Asar, "v1.asar")
      await keep(v1StoredAsar, "v1.stored.asar")
      for (const v of variants) {
        await keep(v.asar, `v2-${v.id}.asar`)
        await keep(v.storedAsar, `v2-${v.id}.stored.asar`)
      }
      say(`[bench] kept the app payload and the ${2 + 2 * variants.length} asars under ${inputs}`)
    }

    // 4./5. blockmaps: one per (package, config); packages are reused across configs.
    const bmDir = path.join(work, "blockmaps")
    await fs.mkdir(bmDir, { recursive: true })
    let bmCounter = 0
    // Regions as production builds them: the asar region (when a chunker is swept) and the 7z header region.
    const regionsOf = (pkg: PackageInfo, chunker: ChunkerParams | null): Array<BlockMapRegion> => {
      const regions: Array<BlockMapRegion> = chunker == null ? [] : [{ offset: pkg.asarOffset, size: pkg.asarSize, chunker }]
      if (pkg.headerRegion != null) {
        regions.push(pkg.headerRegion)
      }
      return regions
    }
    const buildMap = async (pkg: PackageInfo, chunker: ChunkerParams | null): Promise<{ map: BlockMap; gzBytes: number }> => {
      const out = path.join(bmDir, `${path.basename(pkg.file)}.${bmCounter++}.blockmap`)
      const regions = regionsOf(pkg, chunker)
      const options: BuildBlockMapOptions | undefined = regions.length === 0 ? undefined : { regions }
      await buildBlockMap(pkg.file, "gzip", out, options)
      return { map: await readBlockMap(out), gzBytes: (await fs.stat(out)).size }
    }
    // The v3 map as production builds it: the same regions with the row's asar chunker, plus a forced
    // block boundary at every packed file of the stored asar (asarContentBoundaries).
    const buildV3Map = async (pkg: PackageInfo, chunker: ChunkerParams | null): Promise<Buffer> => {
      const out = path.join(bmDir, `${path.basename(pkg.file)}.${bmCounter++}.v3.blockmap`)
      const regions = regionsOf(pkg, chunker)
      const asarRegion = regions.find(it => it.offset === pkg.asarOffset)
      const boundaries = asarRegion == null ? null : await asarContentBoundaries([{ file: pkg.asarFile, region: asarRegion }])
      await buildBlockMapV3(pkg.file, out, { regions, boundaries })
      return await fs.readFile(out)
    }

    const v1StoredDefault = await buildMap(v1Stored, null)
    say(`[bench] v1 stored default blockmap: ${fmt(v1StoredDefault.map.files[0].sizes.length)} blocks, ${fmt(v1StoredDefault.gzBytes)} B gz [${elapsed()}]`)

    const v1Maps = new Map<string, { map: BlockMap; gzBytes: number }>()
    const v1V3Maps = new Map<string, Buffer>()
    for (const c of SWEEP) {
      v1Maps.set(c.name, c.asarChunker == null ? v1StoredDefault : await buildMap(v1Stored, c.asarChunker))
      v1V3Maps.set(c.name, await buildV3Map(v1Stored, c.asarChunker))
    }
    const v1CompressedMap = await buildMap(v1Compressed, null)

    const results: Array<VariantResult> = []
    const v1StoredAsarBytes = await fs.readFile(v1StoredAsar)
    for (const v of variants) {
      const pkgs = v2Packages.get(v.id)!
      const offsetsShifted = countShiftedOffsets(v1StoredAsarBytes, await fs.readFile(v.storedAsar))
      const stored: Array<Row> = []
      const v3: Array<V3Row> = []
      for (const c of SWEEP) {
        const newMap = await buildMap(pkgs.stored, c.asarChunker)
        stored.push(measure(c.name, v1Maps.get(c.name)!.map, newMap.map, pkgs.stored, newMap.gzBytes))
        // v3 rows: the same blocks, encoded as a block map v3 (see the header comment)
        v3.push(measureV3(c.name, v1V3Maps.get(c.name)!, await buildV3Map(pkgs.stored, c.asarChunker)))
      }
      const defaultTotal = stored.find(r => r.config === DEFAULT_CONFIG_NAME)!.totalWire
      for (const r of stored) {
        r.deltaVsDefault = r.totalWire - defaultTotal
      }
      for (const r of v3) {
        r.deltaVsV2Default = r.totalWire - defaultTotal
      }
      const controlMap = await buildMap(pkgs.compressed, null)
      const compressed = [measure(DEFAULT_CONFIG_NAME, v1CompressedMap.map, controlMap.map, pkgs.compressed, controlMap.gzBytes)]
      results.push({ variant: v.id, description: v.description, offsetsShifted, stored, compressed, v3 })
      say(`[bench] measured variant ${v.id}: ${fmt(offsetsShifted.shifted)}/${fmt(offsetsShifted.total)} header offsets shifted [${elapsed()}]`)
    }

    // 6. report
    const md: Array<string> = []
    md.push(`# Differential update cost of a one-line change under app.asar${ASAR_ALIGN > 0 ? ` (asar content aligned to ${fmt(ASAR_ALIGN)} B)` : ""}`)
    md.push("")
    md.push(
      `Synthetic app: ${fmt(app.files.size)} files, asar ${fmt(v1AsarBytes.length)} B (header ${fmt(readAsarHeaderBytes(v1AsarBytes))} B); ` +
        `packages: stored ${fmt(v1Stored.size)} B / compressed control ${fmt(v1Compressed.size)} B; ` +
        `range overhead ${RANGE_OVERHEAD} B.`
    )
    md.push("")
    md.push(
      "total wire = DOWNLOAD bytes + new blockmap (gz) + #ranges × overhead. Download bytes are classified by where they land in the NEW package: asar header (JSON directory) / asar file contents / outside the asar (7z headers, other members). " +
        "DOWNLOAD operations are taken after electron-updater's gap coalescing (COPY gaps < 8 KiB between two DOWNLOADs are downloaded through)."
    )
    md.push("")
    md.push(
      'Block map v3 rows (the `blockmap: "v2"` format): the same blocks as the v2 row of that config, encoded as the range-fetchable two-level binary map. ' +
        "v3 total wire = header + group table (1 Range request) + records of the new groups whose (hash, byteLength, blockCount) match no old group (adjacent groups coalesced into one range) " +
        "+ DOWNLOAD bytes (same plan as the v2 row) + (#map ranges + #data ranges) × overhead. The old v3 map is assumed cached locally (as the old v2 map is today)."
    )
    const v1Aligned = alignedAsars.get(v1Asar)
    if (v1Aligned != null) {
      md.push("")
      md.push(
        `Alignment: stored rows use the asar re-laid out with every file's content start at a multiple of ${fmt(ASAR_ALIGN)} B ` +
          `(compressed control keeps the original). Padding overhead (v1): ${fmt(v1Aligned.paddingBytes)} B, ${pct(v1Aligned.paddingBytes, v1Aligned.originalBytes)} of the original asar ` +
          `(${fmt(v1Aligned.originalBytes)} → ${fmt(v1Aligned.alignedBytes)} B; header ${fmt(v1Aligned.headerBytesBefore)} → ${fmt(v1Aligned.headerBytesAfter)} B). ` +
          `Aligned asars read back correctly with @electron/asar extractFile.`
      )
    }
    for (const r of results) {
      md.push("")
      md.push(`## ${r.variant} — ${r.description}`)
      md.push("")
      md.push(`Header entries whose offset shifted vs v1: ${fmt(r.offsetsShifted.shifted)} / ${fmt(r.offsetsShifted.total)}.`)
      md.push("")
      md.push(`### stored asar (storedPaths: ["resources/app.asar"])`)
      md.push("")
      md.push(renderTable(r.stored))
      md.push("")
      md.push(`### block map v3 (blockmap: "v2"), stored asar`)
      md.push("")
      md.push(renderV3Table(r.v3))
      md.push("")
      md.push(`### control: asar compressed with the rest (no storedPaths)`)
      md.push("")
      md.push(renderTable(r.compressed))
      md.push("")
      md.push("Conclusions:")
      md.push(...conclusions(r))
    }
    md.push("")
    const overallBest = results.map(r => r.stored.reduce((a, b) => (b.totalWire < a.totalWire ? b : a)).config)
    md.push(`Best config per variant: ${results.map((r, i) => `${r.variant} → "${overallBest[i]}"`).join("; ")}.`)
    const overallBestV3 = results.map(r => r.v3.reduce((a, b) => (b.totalWire < a.totalWire ? b : a)))
    md.push(`Best v3 config per variant: ${results.map((r, i) => `${r.variant} → "${overallBestV3[i].config}" (${fmt(overallBestV3[i].totalWire)} B)`).join("; ")}.`)
    const report = md.join("\n")
    say(`\n${report}\n\n[bench] done in ${elapsed()}`)

    if (BENCH_OUT) {
      await fs.mkdir(BENCH_OUT, { recursive: true })
      await fs.writeFile(path.join(BENCH_OUT, "results.md"), report + "\n")
      await fs.writeFile(
        path.join(BENCH_OUT, "results.json"),
        JSON.stringify(
          {
            params: { asarMb: ASAR_MB, fileCount: FILE_COUNT, rangeOverhead: RANGE_OVERHEAD, asarAlign: ASAR_ALIGN },
            alignment:
              v1Aligned == null
                ? null
                : {
                    align: ASAR_ALIGN,
                    paddingOverhead: `${fmt(v1Aligned.paddingBytes)} B (${pct(v1Aligned.paddingBytes, v1Aligned.originalBytes)} of the original asar)`,
                    asars: Object.fromEntries([...alignedAsars].map(([src, info]) => [path.basename(src), info])),
                  },
            app: { files: app.files.size, sourceBytes: app.totalBytes, asarBytes: v1AsarBytes.length, asarHeaderBytes: readAsarHeaderBytes(v1AsarBytes), target },
            packages: { v1Stored, v1Compressed, v2: Object.fromEntries(v2Packages) },
            results,
          },
          null,
          2
        )
      )
      say(`[bench] wrote ${path.join(BENCH_OUT, "results.md")} and results.json`)
    }

    // sanity: the stored default row must beat the compressed control for every variant
    for (const r of results) {
      const def = r.stored.find(it => it.config === DEFAULT_CONFIG_NAME)!
      expect(def.totalWire).toBeLessThan(r.compressed[0].totalWire)
      expect(def.downloadBytes).toBeGreaterThan(0)
      // a v3 row is cut at every packed file of the asar on top of the v2 row's blocks, so it never has
      // fewer blocks than the v2 row of the same config (the default row, without an asar region, has no
      // forced cuts and is the very same chunking, hence the same plan); the map fetched is never more
      // than the whole v3 file
      for (const v3Row of r.v3) {
        const v2Row = r.stored.find(it => it.config === v3Row.config)!
        if (v3Row.config === DEFAULT_CONFIG_NAME) {
          expect(v3Row.blocksTotal, v3Row.config).toBe(v2Row.blocksTotal)
          expect(v3Row.downloadBytes, v3Row.config).toBe(v2Row.downloadBytes)
        } else {
          expect(v3Row.blocksTotal, v3Row.config).toBeGreaterThanOrEqual(v2Row.blocksTotal)
        }
        expect(v3Row.mapBytes, v3Row.config).toBeLessThanOrEqual(v3Row.mapFileBytes)
        expect(v3Row.groupsFetched, v3Row.config).toBeGreaterThan(0)
      }
    }
  })

  // The configurations a build can produce, each packaged and mapped as that build does it — unlike the sweep above, whose
  // v2 rows keep the stored 7z header of a v3 build so that only the chunker differs. These are the rows of "Measured
  // download sizes" in website/docs/features/auto-update.md:
  //
  //   BENCH=1 TEST_FILES=differentialOneLineBenchTest pnpm ci:test
  //
  // Skipped unless BENCH is set (any other value than 1 runs it at the smoke size). BENCH_ASAR_ALIGN does not apply:
  // the asar layouts are rows of the matrix.
  it.skipIf(!MATRIX_ENABLED)("measures every block map format, package and asar layout a build can produce", { timeout: 60 * 60 * 1000 }, async ({ expect, tmpDir }) => {
    const work = await tmpDir.getTempDir({ prefix: "one-line-matrix" })
    const { app, target, v1Asar, v1AsarBytes, variants, pkgSrc, elapsed } = await prepareInputs(work, expect)

    const layoutAsar = async (src: string, layout: MatrixLayout, previous: string | null): Promise<string> => {
      if (layout === "default") {
        return src
      }
      const out = src.replace(/\.asar$/, `.${layout === "contentAlignment 512" ? "aligned" : "stable"}.asar`)
      await fs.copyFile(src, out)
      if (layout === "contentAlignment 512") {
        await alignAsarContent(out, 512)
      } else {
        await applyStableAsarLayout(out, previous, { alignment: 512, growthMargin: 0, maxFreeRatio: STABLE_LAYOUT_MAX_FREE_RATIO })
      }
      return out
    }

    const pkgDir = path.join(work, "packages")
    await fs.mkdir(pkgDir, { recursive: true })
    let pkgCounter = 0
    // NsisTarget.buildAppPackage: the 7z header is stored as is only in a build that writes the binary map
    const buildPackage = async (asarFile: string, config: MatrixConfig): Promise<PackageInfo> => {
      const storeHeader = config.format === "v3"
      await fs.copyFile(asarFile, path.join(pkgSrc, "resources", "app.asar"))
      const file = path.join(pkgDir, `p${pkgCounter++}.7z`)
      await archive(
        "7z",
        file,
        pkgSrc,
        configureDifferentialAwareArchiveOptions(createAppPackageArchiveOptions("normal", null, config.stored ? [STORED_ASAR_PATH] : null), storeHeader)
      )
      const pkg = await fs.readFile(file)
      const asarBytes = await fs.readFile(asarFile)
      const asarOffset = locateAsar(pkg, asarBytes)
      expect(asarOffset >= 0, `${config.name}: the asar is verbatim in the package only when stored`).toBe(config.stored)
      const headerRegion = storeHeader ? ((await locateArchiveHeaderRegions(file, [file]))[0] ?? null) : null
      expect(headerRegion != null, `${config.name}: a stored 7z header is located`).toBe(storeHeader)
      return { file, size: pkg.length, asarFile, asarOffset, asarSize: asarBytes.length, asarHeaderBytes: readAsarHeaderBytes(asarBytes), headerRegion }
    }

    // createBlockmap: a v2 map cuts a stored member with STORED_MEMBER_CHUNKER and has no header region; a v3 map cuts it
    // with STORED_MEMBER_CHUNKER_V3 and a boundary at every packed file, and chunks the stored 7z header on its own
    const buildMap = async (pkg: PackageInfo, config: MatrixConfig): Promise<{ v2: BlockMap | null; v3: Buffer | null; fileBytes: number }> => {
      const out = `${pkg.file}.blockmap`
      const asarRegion = (chunker: ChunkerParams): Array<BlockMapRegion> => (config.stored ? [{ offset: pkg.asarOffset, size: pkg.asarSize, chunker }] : [])
      if (config.format === "v2") {
        const regions = asarRegion(STORED_MEMBER_CHUNKER)
        await buildBlockMap(pkg.file, "gzip", out, regions.length === 0 ? undefined : { regions })
        return { v2: await readBlockMap(out), v3: null, fileBytes: (await fs.stat(out)).size }
      }
      const regions = asarRegion(STORED_MEMBER_CHUNKER_V3)
      const boundaries = regions.length === 0 ? null : await asarContentBoundaries([{ file: pkg.asarFile, region: regions[0] }])
      if (pkg.headerRegion != null) {
        regions.push(pkg.headerRegion)
      }
      await buildBlockMapV3(pkg.file, out, { regions, boundaries })
      const v3 = await fs.readFile(out)
      return { v2: null, v3, fileBytes: v3.length }
    }

    const rows: Array<MatrixRow> = []
    for (const config of MATRIX) {
      const v1Layout = await layoutAsar(v1Asar, config.layout, null)
      const v1Pkg = await buildPackage(v1Layout, config)
      const v1Map = await buildMap(v1Pkg, config)
      for (const v of variants) {
        const v2Pkg = await buildPackage(await layoutAsar(v.asar, config.layout, v1Layout), config)
        const v2Map = await buildMap(v2Pkg, config)
        let cost: Pick<MatrixRow, "blocks" | "dataBytes" | "dataRanges" | "mapBytes" | "mapRanges" | "singleRangeBytes" | "singleRangeRequests">
        if (v1Map.v3 != null && v2Map.v3 != null) {
          const m = measureV3(config.name, v1Map.v3, v2Map.v3)
          const single = measureV3(config.name, v1Map.v3, v2Map.v3, false)
          cost = {
            blocks: m.blocksTotal,
            dataBytes: m.downloadBytes,
            dataRanges: m.ranges,
            mapBytes: m.mapBytes,
            mapRanges: m.mapRanges,
            singleRangeBytes: single.downloadBytes + single.mapBytes,
            singleRangeRequests: single.ranges + single.mapRanges,
          }
        } else if (v1Map.v2 != null && v2Map.v2 != null) {
          // the whole gzipped map, in one request
          const m = measure(config.name, v1Map.v2, v2Map.v2, v2Pkg, v2Map.fileBytes)
          const single = measure(config.name, v1Map.v2, v2Map.v2, v2Pkg, v2Map.fileBytes, false)
          cost = {
            blocks: m.blocksTotal,
            dataBytes: m.downloadBytes,
            dataRanges: m.ranges,
            mapBytes: m.blockMapGzBytes,
            mapRanges: 1,
            singleRangeBytes: single.downloadBytes + single.blockMapGzBytes,
            singleRangeRequests: single.ranges + 1,
          }
        } else {
          throw new Error(`${config.name}: the two maps are not of one format`)
        }
        rows.push({ config: config.name, variant: v.id, packageBytes: v2Pkg.size, mapFileBytes: v2Map.fileBytes, ...cost, totalBytes: cost.dataBytes + cost.mapBytes })
        await fs.rm(v2Pkg.file)
      }
      await fs.rm(v1Pkg.file)
      say(`[bench] matrix: measured "${config.name}" [${elapsed()}]`)
    }

    // report: the two tables of the docs
    const rowOf = (config: MatrixConfig, variant: string): MatrixRow => {
      const row = rows.find(it => it.config === config.name && it.variant === variant)
      if (row == null) {
        throw new Error(`no row for ${config.name} / ${variant}`)
      }
      return row
    }
    const md: Array<string> = []
    md.push("# Differential download per block map format, package and asar layout", "")
    md.push(`Synthetic app: ${fmt(app.files.size)} files, asar ${fmt(v1AsarBytes.length)} B (header ${fmt(readAsarHeaderBytes(v1AsarBytes))} B); change target "${target}".`, "")
    md.push("Bytes = data ranges + block map bytes fetched (the whole gzipped map for v2, the planned parts for v3), without per-range overhead.", "")
    md.push(`| blockmap | package | asar layout | ${variants.map(it => it.id).join(" | ")} |`, `|---|---|---|${variants.map(() => "---:").join("|")}|`)
    for (const config of MATRIX) {
      md.push(`| ${config.format} | ${config.stored ? "store-asar" : "compressed"} | ${config.layout} | ${variants.map(v => fmt(rowOf(config, v.id).totalBytes)).join(" | ")} |`)
    }
    md.push("", "Block map and package of the first edit's release; map bytes fetched and ranges over all edits.", "")
    md.push(
      "| blockmap | package | asar layout | package bytes | blocks | map file bytes | map bytes fetched | data ranges | map ranges |",
      "|---|---|---|---:|---:|---:|---:|---:|---:|"
    )
    for (const config of MATRIX) {
      const all = variants.map(v => rowOf(config, v.id))
      const span = (pick: (row: MatrixRow) => number): string => {
        const values = all.map(pick)
        const min = Math.min(...values)
        const max = Math.max(...values)
        return min === max ? fmt(min) : `${fmt(min)} to ${fmt(max)}`
      }
      md.push(
        `| ${config.format} | ${config.stored ? "store-asar" : "compressed"} | ${config.layout} | ${fmt(all[0].packageBytes)} | ${fmt(all[0].blocks)} | ${fmt(all[0].mapFileBytes)} | ` +
          `${span(it => it.mapBytes)} | ${span(it => it.dataRanges)} | ${span(it => it.mapRanges)} |`
      )
    }
    md.push(
      "",
      "The first table for a host that serves one range per request (GitHub, S3): gaps up to 8 KiB are downloaded through, and every data and map range is one request. Bytes (requests).",
      ""
    )
    md.push(`| blockmap | package | asar layout | ${variants.map(it => it.id).join(" | ")} |`, `|---|---|---|${variants.map(() => "---:").join("|")}|`)
    for (const config of MATRIX) {
      const cells = variants.map(v => rowOf(config, v.id)).map(row => `${fmt(row.singleRangeBytes)} (${row.singleRangeRequests})`)
      md.push(`| ${config.format} | ${config.stored ? "store-asar" : "compressed"} | ${config.layout} | ${cells.join(" | ")} |`)
    }
    const report = md.join("\n")
    say(`\n${report}\n\n[bench] matrix done in ${elapsed()}`)
    if (BENCH_OUT) {
      await fs.mkdir(BENCH_OUT, { recursive: true })
      await fs.writeFile(path.join(BENCH_OUT, "matrix.md"), report + "\n")
      await fs.writeFile(
        path.join(BENCH_OUT, "matrix.json"),
        JSON.stringify({ params: { asarMb: ASAR_MB, fileCount: FILE_COUNT }, app: { files: app.files.size, asarBytes: v1AsarBytes.length, target }, rows }, null, 2)
      )
    }

    // sanity, at every size: storing the asar beats compressing it, in both formats and for every edit; a v3 update never
    // fetches more than the map file, and a stored asar is cut finer by the v3 map than by the v2 one
    for (const config of MATRIX.filter(it => it.stored)) {
      const compressed = MATRIX.find(it => !it.stored && it.format === config.format)
      const v2Twin = MATRIX.find(it => it.stored && it.format === "v2" && it.layout === config.layout)
      if (compressed == null || v2Twin == null) {
        throw new Error(`no counterpart for ${config.name}`)
      }
      for (const v of variants) {
        const row = rowOf(config, v.id)
        expect(row.totalBytes, `${config.name} / ${v.id}`).toBeLessThan(rowOf(compressed, v.id).totalBytes)
        expect(row.mapBytes, `${config.name} / ${v.id}`).toBeLessThanOrEqual(row.mapFileBytes)
        if (config.format === "v3") {
          expect(row.blocks, `${config.name} / ${v.id}`).toBeGreaterThan(rowOf(v2Twin, v.id).blocks)
        }
      }
    }
  })
})
