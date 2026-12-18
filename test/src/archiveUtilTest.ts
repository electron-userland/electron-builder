import { archive, ArchiveOptions, compute7zCompressArgs, shouldPreserveSymlinks } from "app-builder-lib/src/targets/archive"
import { configureDifferentialAwareArchiveOptions } from "app-builder-lib/src/targets/differentialUpdateInfoBuilder"
import { seedMacUpdateZip } from "app-builder-lib/src/targets/macosUpdateZip"
import { Platform } from "app-builder-lib/src/core"
import { dynamicImport } from "app-builder-lib/src/util/dynamicImport"
import AdmZip from "adm-zip"
import { constants as zlibConstants, deflateRawSync } from "node:zlib"
import * as fs from "fs/promises"
import * as path from "path"
import { afterEach, ExpectStatic, vi } from "vitest"
import { listArchiveEntries, listArchiveEntryMethods, listArchiveFolderRanges, listArchiveMethods, NON_DECODABLE_NSIS_FILTER } from "./helpers/archiveHelper"

async function makeSrcDir(tmpDir: string, files: Record<string, string | Buffer> = { "hello.txt": "hello world", "sub/nested.txt": "nested" }): Promise<string> {
  const src = path.join(tmpDir, "src")
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(src, rel)
    await fs.mkdir(path.dirname(abs), { recursive: true })
    await fs.writeFile(abs, content)
  }
  return src
}

// Builds a minimal but structurally valid PE32+ whose `.text` section 7za recognizes as executable
// code for `machine` (0x8664 = x64, 0x14c = x86, 0xaa64 = arm64). 7za selects the branch filter by
// content (a synthetic byte blob does not trigger it), so a real PE header + machine type is needed
// to reproduce the #9983 condition. The section is filled with dense x86 CALL rel32 + NOP so the
// converter has real work to do.
function buildMinimalPE(machine: number, codeSize = 120_000): Buffer {
  const dos = Buffer.alloc(64)
  dos.write("MZ", 0)
  dos.writeUInt32LE(64, 0x3c) // e_lfanew → PE header immediately after the DOS header
  const peSig = Buffer.from("PE\0\0", "latin1")
  const coff = Buffer.alloc(20)
  coff.writeUInt16LE(machine, 0) // Machine
  coff.writeUInt16LE(1, 2) // NumberOfSections
  coff.writeUInt16LE(0xf0, 16) // SizeOfOptionalHeader (PE32+)
  coff.writeUInt16LE(0x22, 18) // Characteristics: EXECUTABLE_IMAGE | LARGE_ADDRESS_AWARE
  const opt = Buffer.alloc(0xf0)
  opt.writeUInt16LE(0x20b, 0) // PE32+ magic
  opt.writeUInt32LE(0x1000, 16) // AddressOfEntryPoint
  opt.writeUInt32LE(0x1000, 20) // BaseOfCode
  opt.writeBigUInt64LE(0x140000000n, 24) // ImageBase
  opt.writeUInt32LE(0x1000, 32) // SectionAlignment
  opt.writeUInt32LE(0x200, 36) // FileAlignment
  const section = Buffer.alloc(40)
  section.write(".text", 0)
  section.writeUInt32LE(codeSize, 8) // VirtualSize
  section.writeUInt32LE(0x1000, 12) // VirtualAddress
  section.writeUInt32LE(codeSize, 16) // SizeOfRawData
  const header = Buffer.concat([dos, peSig, coff, opt, section])
  const rawPtr = Math.ceil(header.length / 0x200) * 0x200
  section.writeUInt32LE(rawPtr, 20) // PointerToRawData
  section.writeUInt32LE(0x60000020, 36) // Characteristics: CODE | EXECUTE | READ
  const code = Buffer.alloc(codeSize)
  let p = 0
  while (p < code.length - 6) {
    code[p++] = 0xe8 // CALL rel32
    code.writeInt32LE(((p * 7) % 5000) - 2500, p)
    p += 4
    code[p++] = 0x90 // NOP
  }
  // `section` was mutated after the first concat — rebuild the header so the updated section is used.
  return Buffer.concat([dos, peSig, coff, opt, section, Buffer.alloc(rawPtr - header.length), code])
}

// ─── compute7zCompressArgs ───────────────────────────────────────────────────

describe("compute7zCompressArgs", { concurrent: false }, () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  test("7z default compression adds -mx=9", ({ expect }) => {
    const args = compute7zCompressArgs("7z", {})
    expect(args).toContain("-mx=9")
    expect(args).not.toContain("-mm=Copy")
  })

  test("zip default uses level 7", ({ expect }) => {
    const args = compute7zCompressArgs("zip", {})
    expect(args).toContain("-mx=7")
    expect(args).toContain("-mm=Deflate")
    expect(args).toContain("-mcu")
  })

  test("zip maximum adds extra deflate passes and level 9", ({ expect }) => {
    const args = compute7zCompressArgs("zip", { compression: "maximum" })
    expect(args).toContain("-mx=9")
    expect(args).toContain("-mfb=258")
    expect(args).toContain("-mpass=15")
  })

  test("store mode adds -mx=0 (universal store flag)", ({ expect }) => {
    const args = compute7zCompressArgs("7z", { compression: "store" })
    expect(args).toContain("-mx=0")
    // -mm=Copy is NOT added for 7z store — -mx=0 is the universal no-compression flag
    // and -mm=Copy would be invalid for xz/gzip/bzip2 formats
    expect(args).not.toContain("-mm=Copy")
  })

  test("zip store mode adds -mm=Copy", ({ expect }) => {
    const args = compute7zCompressArgs("zip", { compression: "store" })
    expect(args).toContain("-mm=Copy")
  })

  test("ELECTRON_BUILDER_COMPRESSION_LEVEL overrides store mode", ({ expect }) => {
    vi.stubEnv("ELECTRON_BUILDER_COMPRESSION_LEVEL", "5")
    const args = compute7zCompressArgs("7z", { compression: "store" })
    expect(args).toContain("-mx=5")
    expect(args).not.toContain("-mm=Copy")
  })

  test("ELECTRON_BUILDER_COMPRESSION_LEVEL overrides default level", ({ expect }) => {
    vi.stubEnv("ELECTRON_BUILDER_COMPRESSION_LEVEL", "3")
    const args = compute7zCompressArgs("7z", {})
    expect(args).toContain("-mx=3")
    expect(args.filter((a: string) => a.startsWith("-mx="))).toHaveLength(1)
  })

  test("invalid ELECTRON_BUILDER_COMPRESSION_LEVEL throws", ({ expect }) => {
    vi.stubEnv("ELECTRON_BUILDER_COMPRESSION_LEVEL", "99")
    expect(() => compute7zCompressArgs("7z", {})).toThrow("ELECTRON_BUILDER_COMPRESSION_LEVEL must be a single digit 0-9")
  })

  test("7z format adds reproducibility timestamp flags", ({ expect }) => {
    const args = compute7zCompressArgs("7z", {})
    expect(args).toContain("-mtm=off")
    expect(args).toContain("-mta=off")
    expect(args).toContain("-mtc=off")
  })

  test("solid=false adds -ms=off", ({ expect }) => {
    expect(compute7zCompressArgs("7z", { solid: false })).toContain("-ms=off")
  })

  test("isArchiveHeaderCompressed=false adds -mhc=off", ({ expect }) => {
    expect(compute7zCompressArgs("7z", { isArchiveHeaderCompressed: false })).toContain("-mhc=off")
  })

  test("invalid ELECTRON_BUILDER_7Z_FILTER throws", ({ expect }) => {
    vi.stubEnv("ELECTRON_BUILDER_7Z_FILTER", "NOTAFILTER")
    expect(() => compute7zCompressArgs("7z", {})).toThrow("ELECTRON_BUILDER_7Z_FILTER must be one of")
  })

  test("valid ELECTRON_BUILDER_7Z_FILTER is included", ({ expect }) => {
    vi.stubEnv("ELECTRON_BUILDER_7Z_FILTER", "BCJ2")
    expect(compute7zCompressArgs("7z", {})).toContain("-mf=BCJ2")
  })

  test("ELECTRON_BUILDER_7Z_FILTER is normalized to canonical uppercase", ({ expect }) => {
    vi.stubEnv("ELECTRON_BUILDER_7Z_FILTER", "bcj")
    expect(compute7zCompressArgs("7z", {})).toContain("-mf=BCJ")
  })

  test("ELECTRON_BUILDER_7Z_FILTER=off disables the filter (plain LZMA2)", ({ expect }) => {
    vi.stubEnv("ELECTRON_BUILDER_7Z_FILTER", "off")
    expect(compute7zCompressArgs("7z", {})).toContain("-mf=OFF")
  })

  // #9983: NSIS packs with installTimeDecodable so 7za uses a filter (BCJ, never BCJ2/ARM64) the
  // install-time Nsis7z extractor can actually read.
  test("installTimeDecodable pins the 7z filter to BCJ when compressing", ({ expect }) => {
    expect(compute7zCompressArgs("7z", { installTimeDecodable: true })).toContain("-mf=BCJ")
  })

  test("installTimeDecodable adds no filter in store mode (Copy needs none)", ({ expect }) => {
    const args = compute7zCompressArgs("7z", { installTimeDecodable: true, compression: "store" })
    expect(args.some((a: string) => a.startsWith("-mf="))).toBe(false)
    expect(args).toContain("-mx=0")
  })

  test("no -mf flag is emitted by default (7za auto-selects the filter)", ({ expect }) => {
    expect(compute7zCompressArgs("7z", {}).some((a: string) => a.startsWith("-mf="))).toBe(false)
  })

  test("installTimeDecodable is a no-op for non-7z formats", ({ expect }) => {
    expect(compute7zCompressArgs("zip", { installTimeDecodable: true }).some((a: string) => a.startsWith("-mf="))).toBe(false)
  })

  test("installTimeDecodable ignores ELECTRON_BUILDER_7Z_FILTER (cannot be overridden to a non-decodable filter)", ({ expect }) => {
    vi.stubEnv("ELECTRON_BUILDER_7Z_FILTER", "BCJ2")
    const args = compute7zCompressArgs("7z", { installTimeDecodable: true })
    expect(args).toContain("-mf=BCJ")
    expect(args).not.toContain("-mf=BCJ2")
  })

  test("dictSize adds -md flag", ({ expect }) => {
    expect(compute7zCompressArgs("7z", { dictSize: 64 })).toContain("-md=64m")
  })

  test("blockSize pins the LZMA2 block size in place of -md", ({ expect }) => {
    const args = compute7zCompressArgs("7z", { dictSize: 1, blockSize: 4 })
    expect(args).toContain("-m0=LZMA2:d=1m:c=4m")
    expect(args.some((a: string) => a.startsWith("-md="))).toBe(false)
  })

  test("blockSize without dictSize leaves the dictionary at the level default", ({ expect }) => {
    expect(compute7zCompressArgs("7z", { blockSize: 4 })).toContain("-m0=LZMA2:c=4m")
  })

  test("blockSize is ignored when storing (an explicit LZMA2 method would compress)", ({ expect }) => {
    const args = compute7zCompressArgs("7z", {
      compression: "store",
      dictSize: 1,
      blockSize: 4,
    })
    expect(args.some((a: string) => a.startsWith("-m0="))).toBe(false)
    expect(args).toContain("-mx=0")
  })

  test("blockSize is ignored at ELECTRON_BUILDER_COMPRESSION_LEVEL=0", ({ expect }) => {
    vi.stubEnv("ELECTRON_BUILDER_COMPRESSION_LEVEL", "0")
    const args = compute7zCompressArgs("7z", { dictSize: 1, blockSize: 4 })
    expect(args.some((a: string) => a.startsWith("-m0="))).toBe(false)
    expect(args).toContain("-md=1m")
  })

  test("blockSize is ignored for non-7z formats and for another method", ({ expect }) => {
    expect(compute7zCompressArgs("zip", { blockSize: 4 }).some((a: string) => a.startsWith("-m0="))).toBe(false)
    const lzma = compute7zCompressArgs("7z", { blockSize: 4, method: "LZMA" })
    expect(lzma.some((a: string) => a.startsWith("-m0="))).toBe(false)
    expect(lzma).toContain("-mm=LZMA")
  })

  test("invalid blockSize throws", ({ expect }) => {
    expect(() => compute7zCompressArgs("7z", { blockSize: 0 })).toThrow("blockSize must be a positive integer")
    expect(() => compute7zCompressArgs("7z", { blockSize: 1.5 })).toThrow("blockSize must be a positive integer")
  })

  test("differential-aware archives pin a 4 MB LZMA2 block and keep the BCJ filter", ({ expect }) => {
    const args = compute7zCompressArgs("7z", configureDifferentialAwareArchiveOptions({ installTimeDecodable: true }, true))
    expect(args).toContain("-m0=LZMA2:d=1m:c=4m")
    expect(args).toContain("-mf=BCJ")
    expect(args).toContain("-ms=off")
  })

  test("method=LZMA adds -mm=LZMA", ({ expect }) => {
    expect(compute7zCompressArgs("7z", { method: "LZMA" })).toContain("-mm=LZMA")
  })

  test("method=DEFAULT suppresses -mm flag", ({ expect }) => {
    expect(compute7zCompressArgs("7z", { method: "DEFAULT" }).some((a: string) => a.startsWith("-mm="))).toBe(false)
  })

  test("isRegularFile suppresses -mtc=off", ({ expect }) => {
    const args = compute7zCompressArgs("7z", { isRegularFile: true })
    expect(args).not.toContain("-mtc=off")
    // but still has the other timestamp flags
    expect(args).toContain("-mtm=off")
    expect(args).toContain("-mta=off")
  })

  // Regression: -mm=Copy is only valid for zip/7z; using it with xz/gzip/bzip2 causes E_INVALIDARG.
  test("xz store mode uses -mx=0, never -mm=Copy", ({ expect }) => {
    const args = compute7zCompressArgs("xz", { compression: "store" })
    expect(args).toContain("-mx=0")
    expect(args).not.toContain("-mm=Copy")
  })

  test("gzip store mode uses -mx=0, never -mm=Copy", ({ expect }) => {
    const args = compute7zCompressArgs("gzip", { compression: "store" })
    expect(args).toContain("-mx=0")
    expect(args).not.toContain("-mm=Copy")
  })

  test("bzip2 store mode uses -mx=0, never -mm=Copy", ({ expect }) => {
    const args = compute7zCompressArgs("bzip2", { compression: "store" })
    expect(args).toContain("-mx=0")
    expect(args).not.toContain("-mm=Copy")
  })
})

// ─── archive() — path-level guards (no binary needed) ───────────────────────

describe("archive() guards", () => {
  test("excluded pattern with '..' throws", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const src = await makeSrcDir(tmpDirPath)
    await expect(archive("zip", path.join(tmpDirPath, "out.zip"), src, { excluded: ["../secret"] })).rejects.toThrow("path traversal sequence")
  })

  test.ifNotWindows("skips archiving when output is newer than source dir", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const src = await makeSrcDir(tmpDirPath)
    const outFile = path.join(tmpDirPath, "cached.zip")
    await fs.writeFile(outFile, "sentinel")
    const future = new Date(Date.now() + 60_000)
    await fs.utimes(outFile, future, future)

    const result = await archive("zip", outFile, src)
    expect(result).toBe(outFile)
    expect(await fs.readFile(outFile, "utf8")).toBe("sentinel")
  })
})

// ─── shouldPreserveSymlinks — target platform → -snl policy ──────────────────
// Regression guard for #9846 and its Linux follow-up: keyed on the target platform (not the build
// host), so a Linux distributable built on a Windows machine still preserves symlinks, and a Windows
// distributable built on macOS/Linux still dereferences. Catches narrowing the policy back to mac-only.

describe("shouldPreserveSymlinks", () => {
  test("preserves symlinks for macOS and Linux targets", ({ expect }) => {
    expect(shouldPreserveSymlinks(Platform.MAC)).toBe(true)
    expect(shouldPreserveSymlinks(Platform.LINUX)).toBe(true)
  })

  test("dereferences symlinks for Windows targets", ({ expect }) => {
    expect(shouldPreserveSymlinks(Platform.WINDOWS)).toBe(false)
  })
})

// ─── archive() — symlink preservation (non-Windows hosts) ────────────────────
// Runs on macOS and Linux: both are non-Windows archive targets that pass -snl (see ArchiveTarget).
// Windows is excluded — symlink restore there needs elevated privileges and the target dereferences.

describe.runIf(process.platform !== "win32")("archive() symlink preservation", () => {
  test("zip archive preserves symlinks (not dereferenced)", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const src = path.join(tmpDirPath, "src")
    await fs.mkdir(src, { recursive: true })
    await fs.writeFile(path.join(src, "real.txt"), "content")
    await fs.symlink("real.txt", path.join(src, "link.txt"))

    const outFile = path.join(tmpDirPath, "out.zip")
    await archive("zip", outFile, src, { withoutDir: true, preserveSymlinks: true })

    // Extract and verify symlink is preserved
    const extractDir = path.join(tmpDirPath, "extracted")
    await fs.mkdir(extractDir, { recursive: true })
    const { exec: cpExec } = await import("child_process")
    const { promisify } = await import("util")
    const execAsync = promisify(cpExec)
    await execAsync(`unzip -q "${outFile}" -d "${extractDir}"`)

    const linkStat = await fs.lstat(path.join(extractDir, "link.txt"))
    expect(linkStat.isSymbolicLink()).toBe(true)
    const target = await fs.readlink(path.join(extractDir, "link.txt"))
    expect(target).toBe("real.txt")
  })

  // Regression for #9846: the 7z target must also preserve symlinks (-snl). Modern 7-Zip
  // dereferences them by default, which corrupts .framework bundles and breaks codesign.
  test("7z archive preserves symlinks (not dereferenced)", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const src = path.join(tmpDirPath, "src7z")
    await fs.mkdir(src, { recursive: true })
    await fs.writeFile(path.join(src, "real.txt"), "content")
    await fs.symlink("real.txt", path.join(src, "link.txt"))

    const outFile = path.join(tmpDirPath, "out.7z")
    await archive("7z", outFile, src, { withoutDir: true, preserveSymlinks: true })

    // Extract with the same 7za toolset binary and verify the symlink survived
    const extractDir = path.join(tmpDirPath, "extracted7z")
    await fs.mkdir(extractDir, { recursive: true })
    const { getPath7za } = await import("app-builder-lib/src/toolsets/7zip")
    const { exec: cpExec } = await import("child_process")
    const { promisify } = await import("util")
    const execAsync = promisify(cpExec)
    await execAsync(`"${await getPath7za()}" x -o"${extractDir}" "${outFile}"`)

    const linkStat = await fs.lstat(path.join(extractDir, "link.txt"))
    expect(linkStat.isSymbolicLink()).toBe(true)
    const target = await fs.readlink(path.join(extractDir, "link.txt"))
    expect(target).toBe("real.txt")
  })

  test("excluded pattern with '..' throws when preserveSymlinks is set", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const src = await makeSrcDir(tmpDirPath)
    await expect(archive("zip", path.join(tmpDirPath, "out.zip"), src, { excluded: ["../secret"], preserveSymlinks: true })).rejects.toThrow("path traversal sequence")
  })
})

// ─── archive() — 7z branch filter (#9983) ────────────────────────────────────
// Modern 7za auto-applies a CPU branch filter to executable content (BCJ2 on x86/x64, ARM64 on
// arm64). The install-time Nsis7z decoder can't read those streams and silently drops every PE,
// shipping an installer with no main exe. installTimeDecodable must pin the filter to one that
// decoder can read (BCJ). These pack real (minimal) PE headers through the same archive() path the
// NSIS target uses, then read back the codec actually applied.

describe("archive() 7z branch filter", () => {
  async function makePayloadDir(tmpDir: string): Promise<string> {
    const dir = path.join(tmpDir, "payload")
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, "app.exe"), buildMinimalPE(0x8664)) // x64 PE → BCJ2 by default
    await fs.writeFile(path.join(dir, "native.exe"), buildMinimalPE(0xaa64)) // arm64 PE → ARM64 by default
    await fs.writeFile(path.join(dir, "resources.pak"), Buffer.alloc(40_000, 7)) // data → plain LZMA2
    return dir
  }

  // Guards that the synthetic PEs really do trigger the filter — otherwise the fix-side assertion
  // below would pass vacuously and stop protecting against the regression.
  test("default packing applies a CPU branch filter to executables (reproduces the regression)", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const dir = await makePayloadDir(tmpDirPath)
    const outFile = path.join(tmpDirPath, "default.7z")
    await archive("7z", outFile, dir, { withoutDir: true })
    // Both arch filters must appear, so the fix-side assertion below covers both x64 (BCJ2) and arm64 (ARM64).
    const methods = (await listArchiveMethods(outFile)).join("\n")
    expect(methods, "x64 PE should be packed with BCJ2 by default").toMatch(/BCJ2/)
    expect(methods, "arm64 PE should be packed with ARM64 by default").toMatch(/ARM64/)
  })

  test("installTimeDecodable packs with a decoder-readable filter (BCJ, never BCJ2/ARM64)", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const dir = await makePayloadDir(tmpDirPath)
    const outFile = path.join(tmpDirPath, "fixed.7z")
    await archive("7z", outFile, dir, { withoutDir: true, installTimeDecodable: true })
    const methods = (await listArchiveMethods(outFile)).join("\n")
    // The decodable BCJ filter is applied to the executables…
    expect(methods, "expected the decodable BCJ filter to be applied").toMatch(/\bBCJ\b/)
    // …and none of the filters the install-time decoder can't read appear (notably BCJ2/ARM64).
    expect(methods).not.toMatch(NON_DECODABLE_NSIS_FILTER)
  })
})

// ─── buildExcludeArgs (via archive()) — happy-path coverage ───────────────────
// The "../" throw path is covered by the guard tests above; this exercises the extracted helper's
// positive branch through the 7za "-xr!" prefix (recursive exclude) end-to-end.

describe("archive() exclude masks", () => {
  test("7z drops files matching an excluded mask recursively and keeps the rest", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const src = await makeSrcDir(tmpDirPath, { "keep.txt": "keep", "debug.log": "log", "nested/trace.log": "log2" })
    const outFile = path.join(tmpDirPath, "excluded.7z")
    await archive("7z", outFile, src, { withoutDir: true, excluded: ["*.log"] })
    const entries = await listArchiveEntries(outFile)
    expect(entries).toContain("keep.txt")
    expect(
      entries.some(e => e.endsWith(".log")),
      `no *.log should remain, got: ${entries.join(", ")}`
    ).toBe(false)
  })
})

// ─── archive() — storedPaths (differential-friendly Copy members) ────────────
// The differential updater diffs the *compressed* archive with a content-defined blockmap; a large
// compressed member (the asar) diverges wholesale on any change, so the delta costs the whole
// member. storedPaths keeps such members byte-identical between builds by excluding them from the
// compressed pass and appending them with -mx=0 (Copy). NsisTarget wires resources/app.asar through
// this when nsis.differentialPackage is "store-asar".

describe("archive() storedPaths", { concurrent: false }, () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  const appFiles = {
    "app.txt": "compressible ".repeat(2000),
    "resources/app.asar": "asar-payload-".repeat(2000),
  }

  test("stored member is appended with Copy while the rest stays compressed", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const dir = await makeSrcDir(tmpDirPath, appFiles)
    const outFile = path.join(tmpDirPath, "stored.7z")
    await archive("7z", outFile, dir, { withoutDir: true, solid: false, storedPaths: ["resources/app.asar"] })

    const methods = await listArchiveEntryMethods(outFile)
    expect(methods.get("resources/app.asar")).toBe("Copy")
    expect(methods.get("app.txt")).toMatch(/LZMA/)
    // exactly once: excluded from the compressed pass, added only by the append pass
    const entries = await listArchiveEntries(outFile)
    expect(entries.filter(e => e === "resources/app.asar")).toHaveLength(1)
  })

  // The blockmap-relevant property, asserted directly: a Copy member's payload sits verbatim in the
  // archive, so regions of it that don't change between releases stay byte-identical (downloadable
  // as ranges of the old file). A recompressed member would never contain the raw bytes.
  test("stored member's raw bytes appear verbatim in the archive", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const dir = await makeSrcDir(tmpDirPath, appFiles)
    const outFile = path.join(tmpDirPath, "verbatim.7z")
    await archive("7z", outFile, dir, { withoutDir: true, storedPaths: ["resources/app.asar"] })

    const asarBytes = await fs.readFile(path.join(dir, "resources", "app.asar"))
    const archiveBytes = await fs.readFile(outFile)
    expect(archiveBytes.includes(asarBytes)).toBe(true)
  })

  test("works with the exact differential-aware NSIS options (Copy is install-time decodable)", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const dir = await makeSrcDir(tmpDirPath, appFiles)
    const outFile = path.join(tmpDirPath, "differential.7z")
    // the options NsisTarget passes for a differential-aware app package
    // (configureDifferentialAwareArchiveOptions + installTimeDecodable) plus storedPaths
    await archive("7z", outFile, dir, {
      withoutDir: true,
      installTimeDecodable: true,
      dictSize: 1,
      solid: false,
      compression: "normal",
      storedPaths: ["resources/app.asar"],
    })

    const methods = await listArchiveEntryMethods(outFile)
    expect(methods.get("resources/app.asar")).toBe("Copy")
    expect([...methods.values()].join("\n")).not.toMatch(NON_DECODABLE_NSIS_FILTER)
  })

  test("stored paths that do not exist are skipped", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const dir = await makeSrcDir(tmpDirPath, appFiles)
    const outFile = path.join(tmpDirPath, "missing.7z")
    await archive("7z", outFile, dir, { withoutDir: true, storedPaths: ["resources/app.asar", "missing.bin"] })

    const entries = await listArchiveEntries(outFile)
    expect(entries).not.toContain("missing.bin")
    expect((await listArchiveEntryMethods(outFile)).get("resources/app.asar")).toBe("Copy")
  })

  test("stored path with '..' throws", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const dir = await makeSrcDir(tmpDirPath, appFiles)
    await expect(archive("7z", path.join(tmpDirPath, "traversal.7z"), dir, { withoutDir: true, storedPaths: ["../secret"] })).rejects.toThrow("path traversal sequence")
  })

  test("without withoutDir the stored member is prefixed with the directory name", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const dir = await makeSrcDir(tmpDirPath, appFiles) // lands at <tmp>/src
    const outFile = path.join(tmpDirPath, "prefixed.7z")
    await archive("7z", outFile, dir, { storedPaths: ["resources/app.asar"] })

    const methods = await listArchiveEntryMethods(outFile)
    expect(methods.get("src/resources/app.asar")).toBe("Copy")
    expect((await listArchiveEntries(outFile)).filter(e => e.endsWith("resources/app.asar"))).toHaveLength(1)
  })

  // The other half of the blockmap property: the append pass must not disturb what the compressed
  // pass wrote. Asserted at the byte level against a baseline archive built from the compressed
  // pass's exact member set (same files, asar absent): every one of the baseline's folders (packed
  // streams) must appear verbatim in the final archive, clear of the stored member's verbatim bytes.
  // Not asserted by position: 7-Zip orders folders by filter group (7zUpdate.cpp), and the appended
  // Copy member joins the no-filter group, which can sort before or between the compressed folders.
  // Returns the stored member's offset.
  async function expectCompressedPassUndisturbed(expect: ExpectStatic, tmpDirPath: string, files: Record<string, string | Buffer>, options: ArchiveOptions): Promise<number> {
    const dir = await makeSrcDir(tmpDirPath, files)
    const storedOut = path.join(tmpDirPath, "with-stored.7z")
    await archive("7z", storedOut, dir, { ...options, withoutDir: true, storedPaths: ["resources/app.asar"] })

    // Baseline: same files with the asar absent, keeping the (now empty) resources directory entry
    // the -x! exclude leaves behind.
    const baselineFiles = { ...files }
    delete baselineFiles["resources/app.asar"]
    const baselineDir = await makeSrcDir(path.join(tmpDirPath, "baseline"), baselineFiles)
    await fs.mkdir(path.join(baselineDir, "resources"), { recursive: true })
    const baselineOut = path.join(tmpDirPath, "baseline.7z")
    await archive("7z", baselineOut, baselineDir, { ...options, withoutDir: true })

    const storedBytes = await fs.readFile(storedOut)
    const baselineBytes = await fs.readFile(baselineOut)
    const asarBytes = await fs.readFile(path.join(dir, "resources", "app.asar"))
    const storedStart = storedBytes.indexOf(asarBytes)
    expect(storedStart).toBeGreaterThanOrEqual(32)
    expect(storedBytes.lastIndexOf(asarBytes)).toBe(storedStart)
    const storedEnd = storedStart + asarBytes.length

    const baselineFolders = await listArchiveFolderRanges(baselineOut)
    expect(baselineFolders.length).toBeGreaterThan(0)
    for (const { start, end } of baselineFolders) {
      expect(end).toBeGreaterThan(start)
      const folderStart = storedBytes.indexOf(baselineBytes.subarray(start, end))
      expect(folderStart).toBeGreaterThanOrEqual(32)
      const folderEnd = folderStart + (end - start)
      expect(folderEnd <= storedStart || folderStart >= storedEnd, `folder [${folderStart}, ${folderEnd}) overlaps stored [${storedStart}, ${storedEnd})`).toBe(true)
    }
    return storedStart
  }

  // With default options 7za auto-selects BCJ2 for the x64 PE, so the stored member lands between the
  // LZMA2 and BCJ2 folders rather than after all of them.
  const appFilesWithExe = { ...appFiles, "app.exe": buildMinimalPE(0x8664) }

  test("append pass leaves the compressed pass's packed streams byte-identical", async ({ expect, tmpDir }) => {
    await expectCompressedPassUndisturbed(expect, await tmpDir.createTempDir(), appFilesWithExe, {})
  })

  test("append pass leaves the compressed pass's packed streams byte-identical with the NSIS options", async ({ expect, tmpDir }) => {
    const options = configureDifferentialAwareArchiveOptions({ installTimeDecodable: true }, true)
    const storedStart = await expectCompressedPassUndisturbed(expect, await tmpDir.createTempDir(), appFilesWithExe, options)
    // -mf=BCJ puts every compressed folder in the BCJ group; the Copy member's no-filter group sorts first.
    expect(storedStart).toBe(32)
  })

  // The append pass rewrites the archive's end header, so it must honor the same header-compression
  // setting as the main pass. An uncompressed end header starts with the kHeader marker (0x01);
  // a compressed one with kEncodedHeader (0x17). The default-settings archive guards against the
  // assertion passing vacuously (tiny headers could conceivably skip encoding).
  test("append pass mirrors isArchiveHeaderCompressed=false into the final header", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const dir = await makeSrcDir(tmpDirPath, appFiles)

    const endHeaderMarker = async (outFile: string) => {
      const bytes = await fs.readFile(outFile)
      return bytes[32 + Number(bytes.readBigUInt64LE(12))]
    }

    const plainHeaderOut = path.join(tmpDirPath, "plain-header.7z")
    await archive("7z", plainHeaderOut, dir, { withoutDir: true, isArchiveHeaderCompressed: false, storedPaths: ["resources/app.asar"] })
    expect(await endHeaderMarker(plainHeaderOut)).toBe(0x01)

    const defaultHeaderOut = path.join(tmpDirPath, "default-header.7z")
    await archive("7z", defaultHeaderOut, dir, { withoutDir: true, storedPaths: ["resources/app.asar"] })
    expect(await endHeaderMarker(defaultHeaderOut)).toBe(0x17)
  })

  // The append pass must also honor preserveSymlinks (-snl): a stored path that is itself a symlink
  // stays a link instead of being dereferenced into a copy of its target. The link target is a
  // sibling (not `../…`) because 7za refuses to extract parent-escaping link targets.
  test.ifNotWindows("append pass mirrors preserveSymlinks for a stored symlink member", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const dir = await makeSrcDir(tmpDirPath, { "app.txt": appFiles["app.txt"], "resources/real.asar": appFiles["resources/app.asar"] })
    await fs.symlink("real.asar", path.join(dir, "resources", "app.asar"))

    const outFile = path.join(tmpDirPath, "stored-symlink.7z")
    await archive("7z", outFile, dir, { withoutDir: true, preserveSymlinks: true, storedPaths: ["resources/app.asar"] })

    const extractDir = path.join(tmpDirPath, "extracted-stored-symlink")
    await fs.mkdir(extractDir, { recursive: true })
    const { getPath7za } = await import("app-builder-lib/src/toolsets/7zip")
    const { exec: cpExec } = await import("child_process")
    const { promisify } = await import("util")
    await promisify(cpExec)(`"${await getPath7za()}" x -o"${extractDir}" "${outFile}"`)

    const linkStat = await fs.lstat(path.join(extractDir, "resources", "app.asar"))
    expect(linkStat.isSymbolicLink()).toBe(true)
    expect(await fs.readlink(path.join(extractDir, "resources", "app.asar"))).toBe("real.asar")
  })

  // Byte-stability is the point: the compression-level override must not recompress stored members.
  test("ELECTRON_BUILDER_COMPRESSION_LEVEL does not reach stored members", async ({ expect, tmpDir }) => {
    vi.stubEnv("ELECTRON_BUILDER_COMPRESSION_LEVEL", "9")
    const tmpDirPath = await tmpDir.createTempDir()
    const dir = await makeSrcDir(tmpDirPath, appFiles)
    const outFile = path.join(tmpDirPath, "env-override.7z")
    await archive("7z", outFile, dir, { withoutDir: true, storedPaths: ["resources/app.asar"] })

    expect((await listArchiveEntryMethods(outFile)).get("resources/app.asar")).toBe("Copy")
  })
})

// Without a pinned block size, 7-Zip writes LZMA2 as one solid stream below 4 block threads and as
// independent 4 MB blocks with 4+, so the package bytes (and every differential update built on
// them) depend on the build host's CPU count.
describe("archive() LZMA2 block size", () => {
  async function pack7z(src: string, outFile: string, options: ArchiveOptions, threads: number): Promise<Buffer> {
    const { getPath7za } = await import("app-builder-lib/src/toolsets/7zip")
    const { execFile } = await import("child_process")
    const { promisify } = await import("util")
    const args = compute7zCompressArgs("7z", options)
    await promisify(execFile)(await getPath7za(), [...args, `-mmt=${threads}`, outFile, "."], { cwd: src })
    return fs.readFile(outFile)
  }

  test("differential-aware 7z output is identical at 1 and 4 threads, and matches today's 4-thread bytes", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir({ prefix: "lzma2-block" })
    // ~10 MB of compressible, deterministic text: more than two 4 MB blocks
    const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima"]
    let seed = 1
    const parts: Array<string> = []
    for (let size = 0; size < 10 * 1024 * 1024;) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      const word = `${words[seed % words.length]}${seed % 997} `
      parts.push(word)
      size += word.length
    }
    const src = await makeSrcDir(tmpDirPath, { "data.txt": parts.join("") })

    const pinned = configureDifferentialAwareArchiveOptions(
      {
        installTimeDecodable: true,
      },
      true
    )
    const unpinned: ArchiveOptions = { ...pinned, blockSize: undefined }
    const pinned1 = await pack7z(src, path.join(tmpDirPath, "pinned-1.7z"), pinned, 1)
    const pinned4 = await pack7z(src, path.join(tmpDirPath, "pinned-4.7z"), pinned, 4)
    const unpinned4 = await pack7z(src, path.join(tmpDirPath, "unpinned-4.7z"), unpinned, 4)
    const unpinned1 = await pack7z(src, path.join(tmpDirPath, "unpinned-1.7z"), unpinned, 1)

    // control: without the pin, one thread writes a different (solid) stream
    expect(unpinned1.equals(unpinned4)).toBe(false)
    expect(pinned1.equals(pinned4)).toBe(true)
    // the pin chooses the split 7-Zip already makes with 4+ threads, so those hosts see no change
    expect(pinned4.equals(unpinned4)).toBe(true)
  })
})

describe("Mac differential ASAR compression", () => {
  test("leaves opaque ASARs to the regular archiver", async ({ expect, tmpDir }) => {
    const root = await tmpDir.createTempDir()
    const member = path.join(root, "app.asar")
    const output = path.join(root, "seed.zip")
    await fs.writeFile(member, Buffer.alloc(1024 * 1024, 255))
    expect(await seedMacUpdateZip(output, root, member)).toBeNull()
    // ASAR framing whose header size passes the end of the file
    const overlong = Buffer.alloc(1024 * 1024)
    overlong.writeUInt32LE(4, 0)
    overlong.writeUInt32LE(2 * 1024 * 1024, 4)
    await fs.writeFile(member, overlong)
    expect(await seedMacUpdateZip(output, root, member)).toBeNull()
    // A prepackaged app can retain the ASAR Pickle framing around a custom header.
    const opaque = Buffer.alloc(1024 * 1024)
    opaque.writeUInt32LE(4, 0)
    opaque.writeUInt32LE(12, 4)
    opaque.writeUInt32LE(8, 8)
    opaque.writeUInt32LE(4, 12)
    opaque.write("wrap", 16)
    await fs.writeFile(member, opaque)
    expect(await seedMacUpdateZip(output, root, member)).toBeNull()
    const fallback = path.join(await tmpDir.createTempDir(), "mac", "update.zip")
    await archive("zip", fallback, root, { withoutDir: true, differentialAsarPath: member })
    expect(new AdmZip(fallback).readFile("app.asar")).toEqual(opaque)
    await expect(fs.stat(output)).rejects.toMatchObject({ code: "ENOENT" })
  })

  // An app.asar with one packed file of at least 1 MiB, followed by a small one: the writer isolates the large file, so its
  // compressed bytes are those of a stream that starts and ends with it (returned).
  async function createLargeMemberAsar(root: string, asarPath: string): Promise<Buffer> {
    const inputs = path.join(root, "asar-inputs")
    const large = Buffer.alloc(1024 * 1024, "unchanged large member")
    await fs.mkdir(inputs, { recursive: true })
    await fs.writeFile(path.join(inputs, "large"), large)
    await fs.writeFile(path.join(inputs, "tail"), "tail")
    await fs.mkdir(path.dirname(asarPath), { recursive: true })
    const asar = await dynamicImport<{ createPackage(src: string, dest: string): Promise<void> }>("@electron/asar")
    await asar.createPackage(inputs, asarPath)
    return deflateRawSync(large, { level: 6, finishFlush: zlibConstants.Z_FULL_FLUSH })
  }

  test("keeps the regular archiver for an ASAR without a packed file of at least 1 MiB", async ({ expect, tmpDir }) => {
    const root = await tmpDir.createTempDir()
    const inputs = path.join(root, "inputs")
    await fs.mkdir(inputs)
    // more than 1 MiB in total, but no single packed file reaches it
    for (let i = 0; i < 3; i++) {
      await fs.writeFile(path.join(inputs, `part${i}`), Buffer.alloc(512 * 1024, `part ${i}`))
    }
    const asarPath = path.join(root, "app", "app.asar")
    await fs.mkdir(path.dirname(asarPath))
    const asar = await dynamicImport<{ createPackage(src: string, dest: string): Promise<void> }>("@electron/asar")
    await asar.createPackage(inputs, asarPath)
    const output = path.join(root, "seed.zip")
    expect(await seedMacUpdateZip(output, path.join(root, "app"), asarPath)).toBeNull()
    await expect(fs.stat(output)).rejects.toMatchObject({ code: "ENOENT" })
  })

  test("declines an ASAR reached through a symlinked directory or with a timestamp outside the ZIP date range", async ({ expect, tmpDir }) => {
    const root = await tmpDir.createTempDir()
    const elsewhere = path.join(root, "elsewhere")
    await createLargeMemberAsar(root, path.join(elsewhere, "app.asar"))
    const archiveRoot = path.join(root, "archive")
    await fs.mkdir(archiveRoot)
    const output = path.join(root, "seed.zip")
    if (process.platform !== "win32") {
      // lstat of the ASAR itself sees a regular file; only its real path leaves the archived directory
      await fs.symlink(elsewhere, path.join(archiveRoot, "Resources"))
      expect(await seedMacUpdateZip(output, archiveRoot, path.join(archiveRoot, "Resources", "app.asar"))).toBeNull()
    }
    expect(await seedMacUpdateZip(output, archiveRoot, path.join(elsewhere, "app.asar"))).toBeNull()
    const inside = path.join(archiveRoot, "app.asar")
    await fs.copyFile(path.join(elsewhere, "app.asar"), inside)
    await fs.utimes(inside, new Date("1975-06-01T00:00:00Z"), new Date("1975-06-01T00:00:00Z"))
    expect(await seedMacUpdateZip(output, archiveRoot, inside)).toBeNull()
    await expect(fs.stat(output)).rejects.toMatchObject({ code: "ENOENT" })
    // the same file with a representable timestamp is isolated
    await fs.utimes(inside, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"))
    expect(await seedMacUpdateZip(output, archiveRoot, inside)).toBe("app.asar")
  })

  test("declines a missing ASAR or a directory, and leaves an ASAR of 4 GB or more (a ZIP64 member) to the regular archiver", async ({ expect, tmpDir }) => {
    const root = await tmpDir.createTempDir()
    const output = path.join(root, "seed.zip")
    const asarPath = path.join(root, "app.asar")
    expect(await seedMacUpdateZip(output, root, asarPath)).toBeNull()
    // a directory named like the ASAR (an unpacked app) is not read as one
    await fs.mkdir(asarPath)
    expect(await seedMacUpdateZip(output, root, asarPath)).toBeNull()
    await fs.rmdir(asarPath)
    if (process.platform !== "win32") {
      // a qualifying ASAR, extended (sparse) past the classic ZIP limit of the seed
      await createLargeMemberAsar(root, asarPath)
      await fs.truncate(asarPath, 4_000_000_000)
      expect(await seedMacUpdateZip(output, root, asarPath)).toBeNull()
    }
    await expect(fs.stat(output)).rejects.toMatchObject({ code: "ENOENT" })
  })

  test("declines member names 7-Zip would expand or renormalize, and packed files past the end of the ASAR", async ({ expect, tmpDir }) => {
    const root = await tmpDir.createTempDir()
    const output = path.join(root, "seed.zip")
    // the member is excluded from the 7-Zip run by name, so a wildcard or a name 7-Zip rewrites would exclude the wrong files.
    // Windows cannot create a file named with * or ?: the name is rejected before the file is read, so it need not exist there.
    for (const name of ["app*.asar", "app?.asar", "Re\u0301sumé.asar"]) {
      const asarPath = path.join(root, "archive", name)
      const isOnDisk = process.platform !== "win32" || !/[?*]/.test(name)
      if (isOnDisk) {
        await createLargeMemberAsar(root, asarPath)
      }
      expect(await seedMacUpdateZip(output, path.join(root, "archive"), asarPath)).toBeNull()
      if (isOnDisk) {
        await fs.rm(asarPath)
      }
    }
    // a header naming a large packed file beyond the end of a truncated ASAR
    const truncated = path.join(root, "archive", "app.asar")
    await createLargeMemberAsar(root, truncated)
    expect(await seedMacUpdateZip(output, path.join(root, "archive"), truncated)).toBe("app.asar")
    await fs.rm(output)
    // drops the small file after it and the last byte of the large one
    await fs.truncate(truncated, (await fs.stat(truncated)).size - "tail".length - 1)
    expect(await seedMacUpdateZip(output, path.join(root, "archive"), truncated)).toBeNull()
    await expect(fs.stat(output)).rejects.toMatchObject({ code: "ENOENT" })
  })

  test("uses the regular archiver for a stored ZIP and for a ZIP written inside the archived directory", async ({ expect, tmpDir }) => {
    const root = await tmpDir.createTempDir()
    const dir = path.join(root, "release")
    const name = "Example.app/Contents/Resources/app.asar"
    const asarPath = path.join(dir, name)
    const stableRegion = await createLargeMemberAsar(root, asarPath)

    const stored = path.join(root, "stored", "update.zip")
    await archive("zip", stored, dir, { withoutDir: true, compression: "store", differentialAsarPath: asarPath })
    const storedEntry = new AdmZip(stored).getEntry(name)!
    expect(storedEntry.header.method).toBe(0)
    expect(storedEntry.getData().equals(await fs.readFile(asarPath))).toBe(true)

    // a staging directory inside the archived directory would be packaged as an extra file
    const inside = path.join(dir, "update.zip")
    await archive("zip", inside, dir, { withoutDir: true, differentialAsarPath: asarPath })
    const zip = new AdmZip(inside)
    expect(zip.getEntries().filter(entry => entry.entryName.includes(".mac-update-zip-"))).toEqual([])
    const entry = zip.getEntry(name)!
    expect(entry.getData().equals(await fs.readFile(asarPath))).toBe(true)
    expect(entry.getCompressedData().includes(stableRegion)).toBe(false)
  })

  test("preserves bundle contents and isolates a large ASAR member across two updates", async ({ expect, tmpDir }) => {
    const root = await tmpDir.createTempDir()
    const dir = path.join(root, "release")
    const name = "Example β.app/Contents/Resources/app.asar"
    const asarPath = path.join(dir, name)
    const inputs = path.join(root, "inputs")
    const framework = "Example β.app/Contents/Frameworks/lib"
    const large = Buffer.alloc(1024 * 1024, "unchanged large member")
    await fs.mkdir(inputs)
    await fs.mkdir(path.dirname(asarPath), { recursive: true })
    await fs.mkdir(path.dirname(path.join(dir, framework)), { recursive: true })
    await fs.writeFile(path.join(dir, framework), "framework binary ".repeat(4000))
    await fs.writeFile(path.join(inputs, "b"), large)
    await fs.writeFile(path.join(inputs, "c"), "tail")
    await fs.writeFile(path.join(dir, "extra.txt"), "an extra distribution file")
    if (process.platform !== "win32") {
      await fs.symlink("lib", path.join(dir, framework + "-link"))
    }
    const asar = await dynamicImport<{ createPackage(src: string, dest: string): Promise<void> }>("@electron/asar")
    const stableRegion = deflateRawSync(large, { level: 6, finishFlush: zlibConstants.Z_FULL_FLUSH })
    for (const version of ["old", "new"]) {
      await fs.writeFile(path.join(inputs, "a"), version.repeat(version === "old" ? 100 : 8192))
      await asar.createPackage(inputs, asarPath)
      const normalZip = path.join(root, version + "-plain.zip")
      // An artifactName may place each ZIP in a directory that does not exist yet.
      const updatedZip = path.join(root, "artifacts", version, "update.zip")
      const options = { withoutDir: true, preserveSymlinks: true }
      await archive("zip", normalZip, dir, options)
      await archive("zip", updatedZip, dir, { ...options, differentialAsarPath: asarPath })
      const normal = new AdmZip(normalZip)
      const updated = new AdmZip(updatedZip)
      const names = (z: AdmZip) =>
        z
          .getEntries()
          .map(entry => entry.entryName)
          .sort()
      expect(names(updated)).toEqual(names(normal))
      expect(names(updated).filter(entry => entry.includes(".mac-update-zip-"))).toEqual([])
      const packed = updated.getEntry(name)!
      expect(packed.getData().equals(await fs.readFile(asarPath))).toBe(true)
      expect(packed.getCompressedData().includes(stableRegion)).toBe(true)
      expect(packed.header.method).toBe(8)
      for (const entry of normal.getEntries()) {
        const copy = updated.getEntry(entry.entryName)!
        // 7-Zip writes the Unix mode on macOS and Linux and DOS attributes on Windows, where the seed writes 0o644
        expect(copy.header.attr >>> 16).toBe(entry.entryName === name && process.platform === "win32" ? 0o100644 : entry.header.attr >>> 16)
        if (entry.entryName !== name) {
          expect(copy.getCompressedData().equals(entry.getCompressedData())).toBe(true)
        }
      }
    }
  })

  test("keeps the Unix mode of the ASAR, and writes 0o644 on a Windows host instead of the 0o666 Windows reports", async ({ expect, tmpDir }) => {
    const root = await tmpDir.createTempDir()
    const asarPath = path.join(root, "app.asar")
    await createLargeMemberAsar(root, asarPath)
    await fs.chmod(asarPath, 0o666)
    const mode = (await fs.stat(asarPath)).mode
    const seeded = path.join(root, "seed.zip")
    expect(await seedMacUpdateZip(seeded, root, asarPath)).toBe("app.asar")
    expect(new AdmZip(seeded).getEntry("app.asar")!.header.attr >>> 16).toBe(process.platform === "win32" ? 0o100644 : mode)
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!
    Object.defineProperty(process, "platform", { value: "win32", configurable: true })
    const fromWindows = path.join(root, "seed-windows.zip")
    try {
      expect(await seedMacUpdateZip(fromWindows, root, asarPath)).toBe("app.asar")
    } finally {
      Object.defineProperty(process, "platform", platform)
    }
    expect(new AdmZip(fromWindows).getEntry("app.asar")!.header.attr >>> 16).toBe(0o100644)
  })

  test("seeds the ASAR of an archive that keeps its top directory (withoutDir: false), the default for a Mac app", async ({ expect, tmpDir }) => {
    const root = await tmpDir.createTempDir()
    const appDir = path.join(root, "release", "Example.app")
    const name = "Example.app/Contents/Resources/app.asar"
    const asarPath = path.join(root, "release", name)
    const stableRegion = await createLargeMemberAsar(root, asarPath)
    await fs.writeFile(path.join(appDir, "Contents", "Info.plist"), "<plist/>")
    const normalZip = path.join(root, "plain.zip")
    const updatedZip = path.join(root, "artifacts", "update.zip")
    await archive("zip", normalZip, appDir)
    await archive("zip", updatedZip, appDir, { differentialAsarPath: asarPath })
    const names = (z: AdmZip) =>
      z
        .getEntries()
        .map(entry => entry.entryName)
        .sort()
    const updated = new AdmZip(updatedZip)
    expect(names(updated)).toEqual(names(new AdmZip(normalZip)))
    expect(names(updated)).toContain("Example.app/Contents/Info.plist")
    const packed = updated.getEntry(name)!
    expect(packed.getData().equals(await fs.readFile(asarPath))).toBe(true)
    expect(packed.getCompressedData().includes(stableRegion)).toBe(true)
  })

  test("publishes the whole archive for an output path relative to the working directory", async ({ expect, tmpDir }) => {
    const root = await tmpDir.createTempDir()
    const dir = path.join(root, "release")
    const name = "Example.app/Contents/Resources/app.asar"
    const asarPath = path.join(dir, name)
    const stableRegion = await createLargeMemberAsar(root, asarPath)
    await fs.writeFile(path.join(dir, "Example.app", "Contents", "Info.plist"), "<plist/>")
    // 7-Zip runs in the archived directory: a relative path must still name the ZIP the seed was written to
    const output = path.relative(process.cwd(), path.join(root, "artifacts", "update.zip"))
    expect(path.isAbsolute(output)).toBe(false)
    await archive("zip", output, path.relative(process.cwd(), dir), { withoutDir: true, differentialAsarPath: asarPath })
    const zip = new AdmZip(path.resolve(output))
    expect(
      zip
        .getEntries()
        .map(entry => entry.entryName)
        .sort()
    ).toEqual(["Example.app/", "Example.app/Contents/", "Example.app/Contents/Info.plist", "Example.app/Contents/Resources/", name])
    expect(zip.getEntry(name)!.getCompressedData().includes(stableRegion)).toBe(true)
  })
})
