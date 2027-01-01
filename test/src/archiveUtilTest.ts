import { archive, ArchiveOptions, compute7zCompressArgs, setZipEntryTime, shouldPreserveSymlinks } from "app-builder-lib/src/targets/archive"
import { configureDifferentialAwareArchiveOptions } from "app-builder-lib/src/targets/differentialUpdateInfoBuilder"
import { Platform } from "app-builder-lib/src/core"
import * as fs from "fs/promises"
import * as path from "path"
import { isDeepStrictEqual } from "util"
import { afterEach, ExpectStatic, vi } from "vitest"
import { listArchiveEntries, listArchiveEntryMethods, listArchiveFolderRanges, listArchiveMethods, NON_DECODABLE_NSIS_FILTER, readZipEntries } from "./helpers/archiveHelper"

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
    await expect(archive("7z", path.join(tmpDirPath, "traversal.7z"), dir, { withoutDir: true, storedPaths: ["resources/../../secret"] })).rejects.toThrow(
      "path traversal sequence"
    )
  })

  // the macOS update zip with extraDistFiles stores "<product name>.app/Contents/Resources/app.asar", and a product may be named "Foo..Bar"
  test("a name with two dots in a stored path is not a traversal", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const storedPath = "Foo..Bar.app/Contents/Resources/app.asar"
    const dir = await makeSrcDir(tmpDirPath, { [storedPath]: "asar-payload-".repeat(2000), "extra.txt": "extra ".repeat(500) })
    const outFile = path.join(tmpDirPath, "dotted.zip")
    await archive("zip", outFile, dir, { withoutDir: true, storedPaths: [storedPath] })

    const methods = Object.fromEntries((await readZipEntries(outFile)).filter(it => !it.name.endsWith("/")).map(it => [it.name, it.method]))
    expect(methods).toEqual({ "extra.txt": 8, [storedPath]: 0 })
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

// ─── archive() — fixedTimestamps (zip entries without a modification time) ───
// A zip entry's time sits in its local header, in front of its data, and again in the central directory. With real
// times a rebuild of unchanged files differs at every entry; ArchiveTarget turns them off for the macOS update zip
// when mac.differentialPackage is "store-asar".

describe("archive() fixedTimestamps", { concurrent: false }, () => {
  const appFiles = {
    "Contents/Info.plist": "plist ".repeat(500),
    "Contents/MacOS/app": "binary ".repeat(3000),
    "Contents/Resources/app.asar": "asar-payload-".repeat(2000),
  }
  const storedPath = "Contents/Resources/app.asar"
  // what 7-Zip writes for an entry without a time: time 0 and the first DOS date, 1980-01-01
  const NO_ZIP_TIME = [0, 0x21, 0, 0x21]

  /** Builds `name` from `dir` after dating every file and directory of it `date`, as a rebuild at that time would. */
  async function archiveDatedAt(dir: string, outFile: string, date: Date, options: ArchiveOptions): Promise<Buffer> {
    for (const entry of await fs.readdir(dir, { recursive: true })) {
      await fs.utimes(path.join(dir, entry), date, date)
    }
    await fs.utimes(dir, date, date)
    await archive("zip", outFile, dir, options)
    return fs.readFile(outFile)
  }

  test("-mtm=off is passed for zip only", ({ expect }) => {
    expect(compute7zCompressArgs("zip", { fixedTimestamps: true })).toContain("-mtm=off")
    expect(compute7zCompressArgs("zip", {})).not.toContain("-mtm=off")
    // gzip, xz and bzip2 reject the switch
    expect(compute7zCompressArgs("gzip", { fixedTimestamps: true, isRegularFile: true })).not.toContain("-mtm=off")
  })

  test("no entry carries a time, the stored member is stored and the rest deflated", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const dir = await makeSrcDir(tmpDirPath, appFiles)
    const outFile = path.join(tmpDirPath, "fixed.zip")
    await archive("zip", outFile, dir, { storedPaths: [storedPath], fixedTimestamps: true, preserveSymlinks: true })

    const entries = await readZipEntries(outFile)
    expect(entries.map(it => it.name)).toEqual([
      "src/",
      "src/Contents/",
      "src/Contents/Info.plist",
      "src/Contents/MacOS/",
      "src/Contents/MacOS/app",
      "src/Contents/Resources/",
      // appended by the second pass: the last entry, right before the central directory
      "src/Contents/Resources/app.asar",
    ])
    // in the central directory and in the local header, of the compressed pass and of the append pass
    expect(entries.filter(it => !isDeepStrictEqual(it.times, NO_ZIP_TIME)).map(it => [it.name, it.times])).toEqual([])
    const methods = Object.fromEntries(entries.filter(it => !it.name.endsWith("/")).map(it => [it.name, it.method]))
    expect(methods).toEqual({ "src/Contents/Info.plist": 8, "src/Contents/MacOS/app": 8, "src/Contents/Resources/app.asar": 0 })

    // the stored member's bytes sit verbatim where its entry says
    const asar = await fs.readFile(path.join(dir, storedPath))
    const stored = entries[entries.length - 1]
    expect(stored.compressedSize).toBe(asar.length)
    expect((await fs.readFile(outFile)).subarray(stored.dataOffset, stored.dataOffset + stored.compressedSize).equals(asar)).toBe(true)
  })

  // On macOS a directory whose path is not NFC-normalized is zipped by /usr/bin/zip (7za mangles such names), which can neither
  // drop the times nor append a stored member: the options fail instead of being ignored.
  test.ifMac("fails with the native zip fallback", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const dir = await makeSrcDir(path.join(tmpDirPath, "Cafe\u0301"), appFiles)
    await expect(archive("zip", path.join(tmpDirPath, "fixed.zip"), dir, { fixedTimestamps: true })).rejects.toThrow("not supported with the native zip fallback")
    await expect(archive("zip", path.join(tmpDirPath, "stored.zip"), dir, { storedPaths: [storedPath] })).rejects.toThrow("not supported with the native zip fallback")
    // without them the fallback zips as before
    await archive("zip", path.join(tmpDirPath, "plain.zip"), dir, {})
    expect((await readZipEntries(path.join(tmpDirPath, "plain.zip"))).length).toBeGreaterThan(0)
  })

  test("a rebuild at another time is byte-identical, and is not without fixedTimestamps", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const dir = await makeSrcDir(tmpDirPath, appFiles)
    const first = new Date("2026-01-02T03:04:06Z")
    const second = new Date("2027-05-06T07:08:10Z")

    const fixed: ArchiveOptions = { storedPaths: [storedPath], fixedTimestamps: true }
    expect((await archiveDatedAt(dir, path.join(tmpDirPath, "a.zip"), first, fixed)).equals(await archiveDatedAt(dir, path.join(tmpDirPath, "b.zip"), second, fixed))).toBe(true)

    const dated: ArchiveOptions = { storedPaths: [storedPath] }
    const datedFirst = await archiveDatedAt(dir, path.join(tmpDirPath, "c.zip"), first, dated)
    const datedSecond = await archiveDatedAt(dir, path.join(tmpDirPath, "d.zip"), second, dated)
    expect(datedFirst.length).toBe(datedSecond.length)
    expect(datedFirst.equals(datedSecond)).toBe(false)
    const datedEntries = await readZipEntries(path.join(tmpDirPath, "d.zip"))
    expect(datedEntries.filter(it => it.times[1] > NO_ZIP_TIME[1] && it.times[3] > NO_ZIP_TIME[3])).toHaveLength(datedEntries.length)
  })
})

// ─── setZipEntryTime ─────────────────────────────────────────────────────────
// Gives one entry of a fixedTimestamps zip its date back: ArchiveTarget dates the `.app` directory entry of the macOS
// update zip, because LaunchServices only reads an updated app's Info.plist again when the bundle's date changed.

describe("setZipEntryTime", { concurrent: false }, () => {
  const date = new Date(2026, 10, 30, 13, 37, 42)
  // DOS words of `date`: time (13 << 11 | 37 << 5 | 42 / 2), date ((2026 - 1980) << 9 | 11 << 5 | 30)
  const dosWords = [0x6cb5, 0x5d7e]

  async function makeZip(tmpDirPath: string, files: Record<string, string>): Promise<string> {
    const outFile = path.join(tmpDirPath, "out.zip")
    await archive("zip", outFile, await makeSrcDir(tmpDirPath, files), { fixedTimestamps: true })
    return outFile
  }

  test("dates the entry in its central directory record and local header, and nothing else", async ({ expect, tmpDir }) => {
    const outFile = await makeZip(await tmpDir.createTempDir(), { "Contents/Info.plist": "plist ".repeat(500), "Contents/a.txt": "a" })
    const before = await fs.readFile(outFile)
    await setZipEntryTime(outFile, "src/", date)

    const entries = await readZipEntries(outFile)
    expect(entries.find(it => it.name === "src/")?.times).toEqual([...dosWords, ...dosWords])
    expect(entries.filter(it => it.name !== "src/").every(it => it.times.every((word, index) => word === (index % 2 === 0 ? 0 : 0x21)))).toBe(true)
    const after = await fs.readFile(outFile)
    expect(after.length).toBe(before.length)
    // two 4-byte time fields
    expect(after.filter((byte, index) => byte !== before[index]).length).toBeLessThanOrEqual(8)
    // still a zip 7-Zip reads
    expect(await listArchiveEntries(outFile)).toContain("src/Contents/Info.plist")
  })

  test("finds the entry in a zip64 archive (more than 65,535 entries)", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const src = path.join(tmpDirPath, "src")
    await fs.mkdir(path.join(src, "many"), { recursive: true })
    for (let i = 0; i < 65_600; i += 400) {
      await Promise.all(Array.from({ length: 400 }, (_, j) => fs.writeFile(path.join(src, "many", `f${i + j}`), "")))
    }
    const outFile = path.join(tmpDirPath, "out.zip")
    await archive("zip", outFile, src, { fixedTimestamps: true })
    // the classic end record cannot hold the entry count
    const data = await fs.readFile(outFile)
    expect(data.readUInt16LE(data.length - 22 + 10)).toBe(0xffff)

    await setZipEntryTime(outFile, "src/many/", date)
    const patched = await fs.readFile(outFile)
    const changed: Array<number> = []
    patched.forEach((byte, index) => {
      if (byte !== data[index]) {
        changed.push(index)
      }
    })
    // the local header of the second entry (after "src/": 30 bytes + its 4-byte name) and its central directory record
    const local = 34
    expect(changed.slice(0, 4)).toEqual([local + 10, local + 11, local + 12, local + 13])
    expect(patched.readUInt16LE(local + 10)).toBe(dosWords[0])
    expect(patched.readUInt16LE(local + 12)).toBe(dosWords[1])
    expect(changed).toHaveLength(8)
  })

  test("throws for an entry the zip does not have, and for a file that is not a zip", async ({ expect, tmpDir }) => {
    const tmpDirPath = await tmpDir.createTempDir()
    const outFile = await makeZip(tmpDirPath, { "a.txt": "a" })
    const before = await fs.readFile(outFile)
    await expect(setZipEntryTime(outFile, "src/missing/", date)).rejects.toThrow("no such entry")
    expect((await fs.readFile(outFile)).equals(before)).toBe(true)

    const notZip = path.join(tmpDirPath, "not.zip")
    await fs.writeFile(notZip, "not a zip, but longer than an end of central directory record")
    await expect(setZipEntryTime(notZip, "src/", date)).rejects.toThrow("not a zip archive")
    await fs.writeFile(notZip, "short")
    await expect(setZipEntryTime(notZip, "src/", date)).rejects.toThrow("not a zip archive")
  })

  // a DOS date starts in 1980: an earlier one (a bundle dated to the Unix epoch by a reproducible-build step) does not fit its 7 year bits
  test("dates an entry before 1980 in 1980", async ({ expect, tmpDir }) => {
    const outFile = await makeZip(await tmpDir.createTempDir(), { "a.txt": "a" })
    await setZipEntryTime(outFile, "src/", new Date(1975, 5, 15, 12, 0, 0))
    // 12:00:00, and 1980-06-15: (0 << 9) | (6 << 5) | 15
    const entry = (await readZipEntries(outFile)).find(it => it.name === "src/")
    expect(entry?.times).toEqual([0x6000, 0x00cf, 0x6000, 0x00cf])
  })

  test("finds no entry in an empty zip, which is shorter than a zip64 locator and an end record", async ({ expect, tmpDir }) => {
    const emptyZip = path.join(await tmpDir.createTempDir(), "empty.zip")
    // only the end of central directory record: no entries, no directory, no comment
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    await fs.writeFile(emptyZip, end)
    await expect(setZipEntryTime(emptyZip, "src/", date)).rejects.toThrow("no such entry")
    expect((await fs.readFile(emptyZip)).equals(end)).toBe(true)
  })

  test("does not write when the entry's local header is not where its record says", async ({ expect, tmpDir }) => {
    const outFile = await makeZip(await tmpDir.createTempDir(), { "a.txt": "a" })
    const data = await fs.readFile(outFile)
    // as for an entry past 4 GiB, whose record holds 0xffffffff and a zip64 extra field: here, the record of "src/" points at "src/a.txt"
    const record = data.readUInt32LE(data.length - 22 + 16)
    data.writeUInt32LE(34, record + 42)
    await fs.writeFile(outFile, data)
    await expect(setZipEntryTime(outFile, "src/", date)).rejects.toThrow("local header is not at 34")
    expect((await fs.readFile(outFile)).equals(data)).toBe(true)
  })
})
