import { afterEach, vi } from "vitest"
import * as childProcess from "child_process"
import { spawn, spawnSync } from "child_process"
import type { AppAdapter } from "electron-updater/src/AppAdapter"
import { ELF_MACHINES } from "electron-updater/src/elf"
import { extractedApp, extractTarGz, extractTarGzSync, TarGzLimits } from "electron-updater/src/tarGzExtractor"
import {
  removeTarGzUpdateLeftovers,
  resolveTarGzInstallRoot,
  TAR_GZ_SWAP_SCRIPT,
  TarGzUpdater,
  tarGzInstallAccessError,
  tarGzInstallContentError,
  tarGzSandboxError,
} from "electron-updater/src/TarGzUpdater"
import { chmod, mkdir, readdir, readFile, readlink, realpath, rm, stat, symlink, utimes, writeFile } from "fs/promises"
import * as fs from "fs"
import { existsSync } from "fs"
import * as path from "path"
import { gzipSync } from "zlib"

// pass-through: lets the updater tests make an access check fail (also as root), the extraction tests change the file system right before
// a file is opened, and the updater tests see how the swap helper is started
vi.mock("fs", async importOriginal => {
  const actual = await importOriginal<typeof import("fs")>()
  return {
    ...actual,
    accessSync: vi.fn(actual.accessSync),
    closeSync: vi.fn(actual.closeSync),
    openSync: vi.fn(actual.openSync),
    renameSync: vi.fn(actual.renameSync),
    statSync: vi.fn(actual.statSync),
    lstatSync: vi.fn(actual.lstatSync),
    fsyncSync: vi.fn(actual.fsyncSync),
  }
})
vi.mock("child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("child_process")>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

interface TarEntry {
  readonly name: string
  /** `0` file (default), `1` hard link, `2` symbolic link, `5` directory, `6` FIFO, `x` pax header, `L` GNU long name */
  readonly type?: string
  readonly data?: string | Buffer
  readonly linkname?: string
  readonly mode?: number
  /** a ustar prefix (POSIX names longer than 100 bytes) */
  readonly prefix?: string
  /** changes the header before its checksum is computed, for fields no tar writer would write */
  readonly patch?: (header: Buffer) => void
}

type TmpDirFixture = { getTempDir: (options: { prefix: string }) => Promise<string> }

/** A new, empty directory of the test's temp dir. */
async function newDir(tmpDir: TmpDirFixture, prefix: string): Promise<string> {
  const dir = await tmpDir.getTempDir({ prefix })
  await mkdir(dir, { recursive: true })
  return dir
}

/** The header of a little-endian ELF executable for `machine`. */
function elf(machine: number): Buffer {
  const header = Buffer.alloc(64)
  header.write("\x7fELF\x02\x01", "latin1")
  header.writeUInt16LE(machine, 18)
  return header
}

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, "0") + "\0"
}

/** A tar header: written by hand, so that entries any tar writer refuses to create (absolute, `..`, escaping links) can be tested. */
function tarHeader({ name, type = "0", data = "", linkname = "", mode = 0o644, prefix = "", patch }: TarEntry, corruptChecksum = false): Buffer {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, "utf8")
  header.write(octal(mode, 8), 100, "latin1")
  header.write(octal(0, 8), 108, "latin1")
  header.write(octal(0, 8), 116, "latin1")
  header.write(octal(Buffer.byteLength(data), 12), 124, "latin1")
  header.write(octal(0, 12), 136, "latin1")
  header.write(" ".repeat(8), 148, "latin1")
  header.write(type, 156, "latin1")
  header.write(linkname, 157, 100, "utf8")
  header.write("ustar\0", 257, "latin1")
  header.write("00", 263, "latin1")
  header.write(prefix, 345, 155, "utf8")
  patch?.(header)
  let checksum = header.reduce((sum, byte) => sum + byte, 0)
  if (corruptChecksum) {
    checksum++
  }
  header.write(octal(checksum, 7) + " ", 148, "latin1")
  return header
}

function tarOf(entries: ReadonlyArray<TarEntry>, { end = true }: { end?: boolean } = {}): Buffer {
  const blocks: Array<Buffer> = []
  for (const entry of entries) {
    blocks.push(tarHeader(entry))
    const data = typeof entry.data === "string" || entry.data == null ? Buffer.from(entry.data ?? "") : entry.data
    if (data.length > 0) {
      blocks.push(data, Buffer.alloc((512 - (data.length % 512)) % 512))
    }
  }
  if (end) {
    blocks.push(Buffer.alloc(1024))
  }
  return Buffer.concat(blocks)
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`
  let length = Buffer.byteLength(body) + 1
  while (Buffer.byteLength(`${length}${body}`) !== length) {
    length++
  }
  return `${length}${body}`
}

/** A test layout: `<dir>/staging` is where the archive is extracted, `<dir>/outside` a directory next to it that nothing may reach. */
async function layout(tmpDir: TmpDirFixture, archive: Buffer) {
  const dir = await newDir(tmpDir, "tar-gz")
  const staging = path.join(dir, "staging")
  const outside = path.join(dir, "outside")
  await mkdir(staging)
  await mkdir(outside)
  await writeFile(path.join(outside, "secret"), "secret")
  const file = path.join(dir, "update.tar.gz")
  await writeFile(file, gzipSync(archive))
  return { dir, staging, outside, file }
}

const APP: ReadonlyArray<TarEntry> = [
  { name: "app-1.0.1/", type: "5", mode: 0o755 },
  { name: "app-1.0.1/TestApp", data: "#!/bin/sh\necho new\n", mode: 0o4755 },
  { name: "app-1.0.1/resources/", type: "5", mode: 0o755 },
  { name: "app-1.0.1/resources/package-type", data: "tar.gz" },
  { name: "app-1.0.1/libfoo.so.1", data: "lib" },
  { name: "app-1.0.1/libfoo.so", type: "2", linkname: "libfoo.so.1" },
  { name: "app-1.0.1/chrome_crashpad_handler", type: "1", linkname: "app-1.0.1/libfoo.so.1" },
]

describe.ifLinux("TarGzUpdater extraction", () => {
  it.for([
    { name: "in memory", extract: (file: string, dir: string) => Promise.resolve(extractTarGzSync(file, dir)) },
    { name: "streamed", extract: extractTarGz },
  ])("extracts files, directories and links ($name)", async ({ extract }, { tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, tarOf(APP))
    await extract(file, staging)
    const appDir = extractedApp(staging, "TestApp")
    expect(appDir).toBe(path.join(staging, "app-1.0.1"))
    expect(await readFile(path.join(appDir, "resources", "package-type"), "utf8")).toBe("tar.gz")
    expect(await readlink(path.join(appDir, "libfoo.so"))).toBe("libfoo.so.1")
    expect((await stat(path.join(appDir, "chrome_crashpad_handler"))).ino).toBe((await stat(path.join(appDir, "libfoo.so.1"))).ino)
    // the permission bits stay, the setuid bit does not
    expect((await stat(path.join(appDir, "TestApp"))).mode & 0o7777).toBe(0o755)
  })

  it("reads long names from a pax header, a GNU long name and a ustar prefix", async ({ tmpDir, expect }) => {
    const long = "d".repeat(120)
    const pax = paxRecord("path", `app/${long}/pax-file`)
    const { staging, file } = await layout(
      tmpDir,
      tarOf([
        { name: "PaxHeader", type: "x", data: pax },
        { name: "ignored", data: "pax" },
        { name: "././@LongLink", type: "L", data: `app/${long}/gnu-file\0` },
        { name: "ignored", data: "gnu" },
        { name: "ustar-file", prefix: `app/${long}`, data: "ustar" },
      ])
    )
    await extract(file, staging)
    expect(await readFile(path.join(staging, "app", long, "pax-file"), "utf8")).toBe("pax")
    expect(await readFile(path.join(staging, "app", long, "gnu-file"), "utf8")).toBe("gnu")
    expect(await readFile(path.join(staging, "app", long, "ustar-file"), "utf8")).toBe("ustar")
    expect(await readdir(staging)).toEqual(["app"])
  })

  async function extract(file: string, staging: string) {
    extractTarGzSync(file, staging)
  }

  async function expectRejected(expect: any, file: string, staging: string, message: string | RegExp) {
    const error: any = await extractTarGz(file, staging).then(
      () => null,
      (e: unknown) => e
    )
    expect(error?.message).toMatch(message)
    expect(error?.code).toBe("ERR_UPDATER_INVALID_UPDATE_FILE")
  }

  it("rejects an absolute entry path", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, tarOf([{ name: "/tmp/absolute-entry", data: "x" }]))
    await expectRejected(expect, file, staging, "has an absolute path")
    expect(await readdir(staging)).toEqual([])
  })

  it('rejects a ".." segment', async ({ tmpDir, expect }) => {
    const { staging, outside, file } = await layout(tmpDir, tarOf([{ name: "app/../../outside/escaped", data: "x" }]))
    await expectRejected(expect, file, staging, 'has a ".." segment')
    expect(existsSync(path.join(outside, "escaped"))).toBe(false)
  })

  it.for([
    { name: "a relative target", linkname: "../../outside" },
    { name: "an absolute target", linkname: "/etc" },
  ])("rejects a symbolic link with $name outside the staging directory", async ({ linkname }, { tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, tarOf([{ name: "app/link", type: "2", linkname }]))
    await expectRejected(expect, file, staging, "points to")
    expect(existsSync(path.join(staging, "app", "link"))).toBe(false)
  })

  // `escape` points inside when it is written (`self` does not exist yet), and outside once `self` points to the staging directory itself
  const REDIRECTED: ReadonlyArray<TarEntry> = [
    { name: "escape", type: "2", linkname: "self/../outside" },
    { name: "self", type: "2", linkname: "." },
  ]

  it("rejects a symbolic link that a later entry redirects outside", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, tarOf(REDIRECTED))
    await expectRejected(expect, file, staging, /symbolic link escape resolves to .*outside/)
  })

  it("does not write through a symbolic link that a later entry redirected outside", async ({ tmpDir, expect }) => {
    const { staging, outside, file } = await layout(tmpDir, tarOf([...REDIRECTED, { name: "escape/written", data: "x" }]))
    await expectRejected(expect, file, staging, /is written through a symbolic link to .*outside/)
    expect(existsSync(path.join(outside, "written"))).toBe(false)
  })

  it.for([
    { name: "leaves the app one level below its top directory", linkname: "../outside-of-install" },
    { name: "leaves the app and comes back by its name in the staging directory", linkname: "../app-1.0.1/libfoo.so.1" },
    { name: "leaves the app through a link to the app directory", linkname: "self/../outside-of-install" },
  ])("rejects a symbolic link that $name", async ({ linkname }, { tmpDir, expect }) => {
    // the app directory becomes the install: "<install>/data" would point next to the install, or into a directory the install does not have
    const { staging, file } = await layout(tmpDir, tarOf([...APP, { name: "app-1.0.1/self", type: "2", linkname: "." }, { name: "app-1.0.1/data", type: "2", linkname }]))
    await expectRejected(expect, file, staging, /symbolic link app-1\.0\.1\/data resolves to .*, outside the app/)
  })

  it("keeps symbolic links that stay inside the app, also through other links and to a path that does not exist", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(
      tmpDir,
      tarOf([
        ...APP,
        { name: "app-1.0.1/lib/", type: "5", mode: 0o755 },
        { name: "app-1.0.1/lib/up", type: "2", linkname: "../libfoo.so.1" },
        { name: "app-1.0.1/self", type: "2", linkname: "." },
        { name: "app-1.0.1/through", type: "2", linkname: "self/lib/../resources/package-type" },
        { name: "app-1.0.1/dangling", type: "2", linkname: "lib/missing/file" },
      ])
    )
    await extractTarGz(file, staging)
    const appDir = extractedApp(staging, "TestApp")
    expect(await readFile(path.join(appDir, "lib", "up"), "utf8")).toBe("lib")
    expect(await readFile(path.join(appDir, "through"), "utf8")).toBe("tar.gz")
    expect(await readlink(path.join(appDir, "dangling"))).toBe("lib/missing/file")
  })

  it("writes into a directory without write permission and keeps its owner's permissions", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(
      tmpDir,
      tarOf([
        { name: "app/", type: "5", mode: 0o755 },
        { name: "app/read-only/", type: "5", mode: 0o555 },
        { name: "app/read-only/file", data: "x" },
      ])
    )
    await extractTarGz(file, staging)
    expect(await readFile(path.join(staging, "app", "read-only", "file"), "utf8")).toBe("x")
    // owner rwx stays, so that the next update can move and remove the install
    expect((await stat(path.join(staging, "app", "read-only"))).mode & 0o777).toBe(0o755)
  })

  it("gives neither the group nor others write access", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(
      tmpDir,
      tarOf([
        { name: "app/", type: "5", mode: 0o777 },
        { name: "app/TestApp", data: "x", mode: 0o777 },
      ])
    )
    extractTarGzSync(file, staging)
    expect((await stat(path.join(staging, "app"))).mode & 0o7777).toBe(0o755)
    expect((await stat(path.join(staging, "app", "TestApp"))).mode & 0o7777).toBe(0o755)
  })

  it("writes every file and directory to the disk", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(
      tmpDir,
      tarOf([
        { name: "app/empty", data: "" },
        { name: "app/dir/", type: "5", mode: 0o755 },
        { name: "app/dir/file", data: "x" },
      ])
    )
    const synced: Array<string> = []
    const real = vi.mocked(fs.fsyncSync).getMockImplementation()
    vi.mocked(fs.fsyncSync).mockImplementation(fd => {
      synced.push(path.relative(staging, fs.readlinkSync(`/proc/self/fd/${fd}`)))
      real?.(fd)
    })
    extractTarGzSync(file, staging)
    vi.mocked(fs.fsyncSync).mockReset()
    expect(synced.sort()).toEqual(["", "app", "app/dir", "app/dir/file", "app/empty"])
  })

  it("takes a link with a long name and a long target from GNU headers in either order", async ({ tmpDir, expect }) => {
    const name = "n".repeat(130)
    const target = "t".repeat(130)
    const long = (type: string, data: string): TarEntry => ({ name: "././@LongLink", type, data: `${data}\0` })
    const { staging, file } = await layout(
      tmpDir,
      tarOf([
        long("K", target),
        long("L", `app/a${name}`),
        { name: `app/a${name}`.substring(0, 100), type: "2", linkname: target.substring(0, 100) },
        long("L", `app/b${name}`),
        long("K", target),
        { name: `app/b${name}`.substring(0, 100), type: "2", linkname: target.substring(0, 100) },
        // a global header does not take the name either
        { name: "pax", type: "x", data: paxRecord("path", "app/pax") },
        { name: "global", type: "g", data: paxRecord("comment", "x") },
        { name: "short", data: "" },
      ])
    )
    extractTarGzSync(file, staging)
    expect(await readlink(path.join(staging, "app", `a${name}`))).toBe(target)
    expect(await readlink(path.join(staging, "app", `b${name}`))).toBe(target)
    expect(await readdir(path.join(staging, "app"))).toContain("pax")
  })

  it.for([
    { name: "an entry name", entry: { name: `${"d/".repeat(128)}f`, data: "" } },
    { name: "a link target", entry: { name: "app/link", type: "2", linkname: "x" }, linkpath: "d/".repeat(128) },
  ])("rejects $name of too many segments", async ({ entry, linkpath }, { tmpDir, expect }) => {
    const header: Array<TarEntry> = [{ name: "pax", type: "x", data: linkpath == null ? paxRecord("path", entry.name) : paxRecord("linkpath", linkpath) }]
    const { staging, file } = await layout(tmpDir, tarOf([...header, { ...entry, name: entry.name.substring(0, 100) }]))
    expect(() => extractTarGzSync(file, staging)).toThrow(/more than 128 segments/)
  })

  it("counts directories that no entry creates", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, tarOf([{ name: "a/b/c/file", data: "" }]))
    expect(() => extractTarGzSync(file, staging, { maxSize: 1024 * 1024, maxEntries: 3 })).toThrow(/more than 3 entries/)
  })

  it('rejects a link with a ".." below a path that does not exist yet', async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(
      tmpDir,
      tarOf([
        { name: "app/", type: "5", mode: 0o755 },
        { name: "app/link", type: "2", linkname: "missing/../inside" },
      ])
    )
    expect(() => extractTarGzSync(file, staging)).toThrow(/below a path that does not exist/)
  })

  it("closes the file of a truncated archive once", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, tarOf([{ name: "app/file", data: "x".repeat(2000) }]).subarray(0, 1024))
    const closeSync = vi.mocked(fs.closeSync)
    closeSync.mockClear()
    expect(() => extractTarGzSync(file, staging)).toThrow(/truncated/)
    const closed = closeSync.mock.results.filter(it => it.type === "throw")
    expect(closed).toEqual([])
  })

  it("rejects a hard link to a file outside the staging directory", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, tarOf([...REDIRECTED, { name: "hard", type: "1", linkname: "escape/secret" }]))
    await expectRejected(expect, file, staging, /hard link "hard" names "escape\/secret", which resolves to .*outside/)
    expect(existsSync(path.join(staging, "hard"))).toBe(false)
  })

  it("rejects a hard link to an entry that does not exist", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, tarOf([{ name: "hard", type: "1", linkname: "missing" }]))
    await expectRejected(expect, file, staging, "which is not an earlier entry")
  })

  it("rejects a FIFO", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, tarOf([{ name: "fifo", type: "6" }]))
    await expectRejected(expect, file, staging, 'is of type "6"')
  })

  it("rejects a header with a wrong checksum", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, Buffer.concat([tarHeader({ name: "file" }, true), Buffer.alloc(1024)]))
    await expectRejected(expect, file, staging, "wrong checksum")
  })

  it("rejects a truncated archive", async ({ tmpDir, expect }) => {
    const archive = tarOf([{ name: "file", data: "x".repeat(1000) }], { end: false })
    const { staging, file } = await layout(tmpDir, archive.subarray(0, 1024))
    await expectRejected(expect, file, staging, "truncated")
  })

  it("rejects a file that is not gzipped", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, Buffer.alloc(0))
    await writeFile(file, "not gzip")
    await expectRejected(expect, file, staging, "cannot be decompressed")
    expect(() => extractTarGzSync(file, staging)).toThrow("cannot be decompressed")
  })

  it("drops the setgid and sticky bits of a directory", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, tarOf([{ name: "app/", type: "5", mode: 0o3755 }]))
    await extractTarGz(file, staging)
    expect((await stat(path.join(staging, "app"))).mode & 0o7777).toBe(0o755)
  })

  it("rejects a NUL character in an entry name", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(
      tmpDir,
      tarOf([
        { name: "PaxHeader", type: "x", data: paxRecord("path", "app/a\0b") },
        { name: "ignored", data: "x" },
      ])
    )
    await expectRejected(expect, file, staging, "has a NUL character in its name")
  })

  it("rejects an entry after an end-of-archive block", async ({ tmpDir, expect }) => {
    const archive = Buffer.concat([tarOf([{ name: "first", data: "x" }], { end: false }), Buffer.alloc(512), tarOf([{ name: "hidden", data: "x" }])])
    const { staging, file } = await layout(tmpDir, archive)
    await expectRejected(expect, file, staging, "an entry follows an end-of-archive block")
    expect(existsSync(path.join(staging, "hidden"))).toBe(false)
  })

  it("rejects an extended header that is larger than 1 MiB", async ({ tmpDir, expect }) => {
    const pax = paxRecord("comment", "x".repeat(1024 * 1024))
    const { staging, file } = await layout(
      tmpDir,
      tarOf([
        { name: "PaxHeader", type: "x", data: pax },
        { name: "file", data: "x" },
      ])
    )
    await expectRejected(expect, file, staging, "an extended header is too large")
  })

  it.for([
    { name: "a length that is not a number", pax: "abc path=file\n" },
    // without the check, a length of 0 never moves on to the next record
    { name: "a length of 0", pax: "0 path=file\n" },
    { name: "a length past its end", pax: "99 path=file\n" },
    { name: "bytes after the last record", pax: `${paxRecord("path", "file")}trailing` },
  ])("rejects a pax extended header with $name", async ({ pax }, { tmpDir, expect }) => {
    const { staging, file } = await layout(
      tmpDir,
      tarOf([
        { name: "PaxHeader", type: "x", data: pax },
        { name: "ignored", data: "x" },
      ])
    )
    await expectRejected(expect, file, staging, "a pax extended header is malformed")
    expect(await readdir(staging)).toEqual([])
  })

  it.for(["1e1", "0x0a", ""])("rejects a pax size that is not decimal digits (%j)", async (size, { tmpDir, expect }) => {
    const { staging, file } = await layout(
      tmpDir,
      tarOf([
        { name: "PaxHeader", type: "x", data: paxRecord("size", size) },
        { name: "file", data: "0123456789" },
      ])
    )
    await expectRejected(expect, file, staging, "a pax extended header has a malformed size")
  })

  it("takes the size of an entry from a pax header", async ({ tmpDir, expect }) => {
    // the header itself says 0: the pax size is what is read
    const archive = Buffer.concat([
      tarOf([{ name: "PaxHeader", type: "x", data: paxRecord("size", "10") }], { end: false }),
      tarHeader({ name: "file" }),
      Buffer.from("0123456789"),
      Buffer.alloc(502 + 1024),
    ])
    const { staging, file } = await layout(tmpDir, archive)
    await extractTarGz(file, staging)
    expect(await readFile(path.join(staging, "file"), "utf8")).toBe("0123456789")
  })

  it("rejects a malformed octal number field", async ({ tmpDir, expect }) => {
    // parseInt would read "0000644" and ignore the rest
    const { staging, file } = await layout(tmpDir, tarOf([{ name: "file", data: "x", patch: header => header.write("0000644x", 100, "latin1") }]))
    await expectRejected(expect, file, staging, 'a tar header has a malformed number field ("0000644x")')
  })

  it.for([
    { name: "a file", entry: { name: "app", data: "x" } },
    { name: "a symbolic link", entry: { name: "app", type: "2", linkname: "other" } },
  ])("rejects $name that replaces a directory", async ({ entry }, { tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, tarOf([{ name: "app/", type: "5", mode: 0o755 }, { name: "app/kept", data: "x" }, entry]))
    await expectRejected(expect, file, staging, 'the entry "app" replaces a directory')
    expect(await readFile(path.join(staging, "app", "kept"), "utf8")).toBe("x")
  })

  it.for([
    { name: "a file", entry: { name: "app", data: "x" } },
    { name: "a symbolic link to a directory", entry: { name: "app", type: "2", linkname: "real" } },
  ])("rejects a directory entry over $name", async ({ entry }, { tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, tarOf([{ name: "real/", type: "5", mode: 0o755 }, entry, { name: "app/", type: "5", mode: 0o755 }]))
    await expectRejected(expect, file, staging, 'the directory entry "app/" replaces a file or a link')
  })

  it.for([
    { name: "a file", entries: [{ name: "file", data: "x" }] },
    {
      name: "a symbolic link to a file",
      entries: [
        { name: "file", data: "x" },
        { name: "link", type: "2", linkname: "file" },
      ],
    },
  ])("rejects an entry written below $name", async ({ entries }, { tmpDir, expect }) => {
    const parent = entries[entries.length - 1].name
    const { staging, file } = await layout(tmpDir, tarOf([...entries, { name: `${parent}/below`, data: "x" }]))
    await expectRejected(expect, file, staging, `the entry "${parent}/below" is written below a file`)
  })

  it.for([
    { name: "a dangling symbolic link", entries: [{ name: "link", type: "2", linkname: "missing" }] },
    {
      name: "a symbolic link loop",
      entries: [
        { name: "link", type: "2", linkname: "other" },
        { name: "other", type: "2", linkname: "link" },
      ],
    },
  ])("rejects an entry written through $name", async ({ entries }, { tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, tarOf([...entries, { name: "link/file", data: "x" }]))
    await expectRejected(expect, file, staging, 'the entry "link/file" is written through a symbolic link that leads nowhere')
    expect(existsSync(path.join(staging, "missing"))).toBe(false)
  })

  it.for([
    { name: "the root directory", linkname: "./" },
    { name: "a directory", linkname: "dir" },
  ])("rejects a hard link to $name", async ({ linkname }, { tmpDir, expect }) => {
    const { staging, file } = await layout(
      tmpDir,
      tarOf([
        { name: "dir/", type: "5", mode: 0o755 },
        { name: "hard", type: "1", linkname },
      ])
    )
    await expectRejected(expect, file, staging, `the hard link "hard" names ${JSON.stringify(linkname)}, which is not a file`)
    expect(existsSync(path.join(staging, "hard"))).toBe(false)
  })

  it.for([
    { name: "an empty target", linkname: "" },
    { name: "a NUL character in its target", linkname: "a\0b" },
    // inside the staging directory when it is written, but the staging directory is not where the install is
    { name: "an absolute target inside the staging directory", linkname: null },
  ])("rejects a symbolic link with $name", async ({ linkname }, { tmpDir, expect }) => {
    const { staging, file: archiveFile } = await layout(tmpDir, Buffer.alloc(0))
    const target = linkname ?? path.join(await realpath(staging), "app", "file")
    await writeFile(
      archiveFile,
      gzipSync(
        tarOf([
          { name: "app/", type: "5", mode: 0o755 },
          { name: "app/file", data: "x" },
          { name: "PaxHeader", type: "x", data: paxRecord("linkpath", target) },
          { name: "app/link", type: "2" },
        ])
      )
    )
    await expectRejected(expect, archiveFile, staging, `the symbolic link "app/link" points to ${JSON.stringify(target)}, outside the update`)
    expect(existsSync(path.join(staging, "app", "link"))).toBe(false)
  })

  it("does not write through a symbolic link that appears where a file is about to be created", async ({ tmpDir, expect }) => {
    const { staging, outside, file } = await layout(tmpDir, tarOf([{ name: "raced", data: "written" }]))
    const secret = path.join(outside, "secret")
    const openSync = vi.mocked(fs.openSync)
    const realOpenSync = openSync.getMockImplementation()
    if (realOpenSync == null) {
      throw new Error("fs.openSync is not mocked")
    }
    const raced = path.join(await realpath(staging), "raced")
    // another process puts a link where the file is about to be created, after the checks and before the open
    openSync.mockImplementation((target, flags, mode) => {
      if (target === raced) {
        fs.symlinkSync(secret, raced)
      }
      return realOpenSync(target, flags ?? "r", mode)
    })
    try {
      await expect(extractTarGz(file, staging)).rejects.toThrow(expect.objectContaining({ code: "EEXIST" }))
    } finally {
      openSync.mockImplementation(realOpenSync)
    }
    expect(await readlink(raced)).toBe(secret)
    expect(await readFile(secret, "utf8")).toBe("secret")
  })

  const EXTRACTS = [
    { name: "in memory", inMemory: true, extract: (file: string, dir: string, limits: TarGzLimits) => Promise.resolve().then(() => extractTarGzSync(file, dir, limits)) },
    { name: "streamed", inMemory: false, extract: extractTarGz },
  ]

  /** Three entries: 3584 bytes once decompressed. */
  const THREE_ENTRIES: ReadonlyArray<TarEntry> = [
    { name: "app/", type: "5", mode: 0o755 },
    { name: "app/a", data: "a" },
    { name: "app/b", data: "b" },
  ]

  it.for(EXTRACTS)("rejects an archive larger than the size limit once decompressed ($name)", async ({ extract, inMemory }, { tmpDir, expect }) => {
    const archive = tarOf(THREE_ENTRIES)
    const { staging, file } = await layout(tmpDir, archive)
    const error: any = await extract(file, staging, { maxSize: archive.length - 1, maxEntries: 100 }).catch((e: unknown) => e)
    expect(error?.code).toBe("ERR_UPDATER_INVALID_UPDATE_FILE")
    expect(error?.message).toContain(`it is larger than ${archive.length - 1} bytes once decompressed`)
    // in memory, the archive is not decompressed beyond the limit: nothing is written
    if (inMemory) {
      expect(await readdir(staging)).toEqual([])
    }
    // exactly at the limit
    const atLimit = path.join(staging, "..", "at-limit")
    await mkdir(atLimit)
    await extract(file, atLimit, { maxSize: archive.length, maxEntries: 100 })
    expect(await readFile(path.join(atLimit, "app", "b"), "utf8")).toBe("b")
  })

  it("decompresses in memory up to the largest Buffer when the size limit is above it", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, tarOf([{ name: "file", data: "x" }]))
    extractTarGzSync(file, staging, { maxSize: 2 ** 53, maxEntries: 100 })
    expect(await readFile(path.join(staging, "file"), "utf8")).toBe("x")
  })

  it.for(EXTRACTS)("rejects an archive with more entries than the limit ($name)", async ({ extract }, { tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, tarOf(THREE_ENTRIES))
    const error: any = await extract(file, staging, { maxSize: 1024 * 1024, maxEntries: 2 }).catch((e: unknown) => e)
    expect(error?.code).toBe("ERR_UPDATER_INVALID_UPDATE_FILE")
    expect(error?.message).toContain("it has more than 2 entries")
    expect(existsSync(path.join(staging, "app", "b"))).toBe(false)
    const atLimit = path.join(staging, "..", "at-limit")
    await mkdir(atLimit)
    await extract(file, atLimit, { maxSize: 1024 * 1024, maxEntries: 3 })
    expect(await readFile(path.join(atLimit, "app", "b"), "utf8")).toBe("b")
  })

  it("requires the app's executable as an executable file", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(
      tmpDir,
      tarOf([
        { name: "app/", type: "5", mode: 0o755 },
        { name: "app/TestApp", data: "#!/bin/sh\n", mode: 0o644 },
        { name: "app/Linked", type: "2", linkname: "TestApp" },
      ])
    )
    extractTarGzSync(file, staging)
    expect(() => extractedApp(staging, "Missing")).toThrow("does not contain the app's executable Missing")
    // as root, access(X_OK) only needs one execute bit: none is set
    expect(() => extractedApp(staging, "TestApp")).toThrow("does not contain the app's executable TestApp")
    await chmod(path.join(staging, "app", "TestApp"), 0o755)
    expect(() => extractedApp(staging, "Linked")).toThrow("does not contain the app's executable Linked")
    expect(extractedApp(staging, "TestApp")).toBe(path.join(staging, "app"))
  })

  it.for([
    { name: "an ELF executable for this machine", content: elf(ELF_MACHINES[process.arch] ?? 0), error: null },
    { name: "an ELF executable for another architecture", content: elf(0xffff), error: "is for another architecture" },
    { name: "a script", content: Buffer.from("#!/bin/sh\n"), error: null },
    { name: "neither", content: Buffer.from("not an executable file"), error: "is neither an ELF executable nor a script" },
    { name: "an empty file", content: Buffer.alloc(0), error: "is neither an ELF executable nor a script" },
  ])("the app's executable is $name", async ({ content, error }, { tmpDir, expect }) => {
    const dir = await newDir(tmpDir, "tar-gz-elf")
    await writeFile(path.join(dir, "TestApp"), content, { mode: 0o755 })
    await writeFile(path.join(dir, "other"), "")
    if (error == null) {
      expect(extractedApp(dir, "TestApp")).toBe(dir)
    } else {
      expect(() => extractedApp(dir, "TestApp")).toThrow(expect.objectContaining({ code: "ERR_UPDATER_INVALID_UPDATE_FILE", message: expect.stringContaining(error) }))
    }
  })

  it("takes the extraction directory as the app when the files are at the top level", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, tarOf([{ name: "TestApp", data: "#!/bin/sh\n", mode: 0o755 }]))
    extractTarGzSync(file, staging)
    expect(extractedApp(staging, "TestApp")).toBe(staging)
  })
})

const MARKER = ".electron-updater-replaced"

/** Makes `stat` report `file` with `stats` instead of its own, which only root could give it. */
function changeStats(stat: any, file: string, stats: Partial<fs.Stats>): void {
  const real = stat.getMockImplementation()
  stat.mockImplementation((it: any, options: any) => (it === file ? Object.assign(real(it, options), stats) : real(it, options)))
}

/** Fills `root` as the archive of the installed version does: an executable, a link and the list of everything the archive holds. */
async function writeApp(root: string): Promise<void> {
  await mkdir(path.join(root, "resources"), { recursive: true })
  await writeFile(path.join(root, "TestApp"), "#!/bin/sh\n", { mode: 0o755 })
  await symlink("TestApp", path.join(root, "link"))
  await writeFile(path.join(root, "resources", "package-files.json"), JSON.stringify(["TestApp", "link", "resources", "resources/package-files.json"]))
}

describe.ifLinux("TarGzUpdater install contents", () => {
  it("accepts an install that holds only the app, also with files missing", async ({ tmpDir, expect }) => {
    const root = await newDir(tmpDir, "tar-gz-own")
    await writeApp(root)
    expect(tarGzInstallContentError(root)).toBeNull()
    await rm(path.join(root, "link"))
    expect(tarGzInstallContentError(root)).toBeNull()
  })

  it.for([
    { name: "a file next to the executable", other: "taxes.pdf" },
    { name: "a file in a folder of the app", other: "resources/plugin.js" },
    { name: "a folder, named without what is in it", other: "photos", isFolder: true },
    { name: "a folder with the name of the marker", other: MARKER, isFolder: true },
  ])("refuses an install with $name", async ({ other, isFolder }, { tmpDir, expect }) => {
    const root = await newDir(tmpDir, "tar-gz-others")
    await writeApp(root)
    if (isFolder) {
      await mkdir(path.join(root, other))
      await writeFile(path.join(root, other, "inside"), "")
    } else {
      await writeFile(path.join(root, other), "")
    }
    const error = tarGzInstallContentError(root)
    expect(error).toEqual(expect.objectContaining({ code: "ERR_UPDATER_TAR_GZ_INSTALL_HAS_OTHER_FILES" }))
    expect(error?.message).toContain(`not the app's: ${other}. `)
  })

  it("names a few of many files", async ({ tmpDir, expect }) => {
    const root = await newDir(tmpDir, "tar-gz-many")
    await writeApp(root)
    await Promise.all(Array.from({ length: 20 }, (_, i) => writeFile(path.join(root, `mine-${i}`), "")))
    expect(tarGzInstallContentError(root)?.message.match(/mine-/g)).toHaveLength(5)
  })

  it("does not follow a link of the app to a folder", async ({ tmpDir, expect }) => {
    const dir = await newDir(tmpDir, "tar-gz-link")
    const root = path.join(dir, "TestApp")
    await writeApp(root)
    await mkdir(path.join(dir, "elsewhere"))
    await writeFile(path.join(dir, "elsewhere", "mine"), "")
    await rm(path.join(root, "link"))
    await symlink("../elsewhere", path.join(root, "link"))
    expect(tarGzInstallContentError(root)).toBeNull()
  })

  it.for([null, "not json", '{"TestApp":true}', '["TestApp",1]'])("refuses an install without a valid file list (%j)", async (list, { tmpDir, expect }) => {
    const root = await newDir(tmpDir, "tar-gz-no-list")
    await writeApp(root)
    const file = path.join(root, "resources", "package-files.json")
    await (list == null ? rm(file) : writeFile(file, list))
    expect(tarGzInstallContentError(root)?.message).toContain("resources/package-files.json, which lists the files of the app, is missing or not valid")
  })
})

describe.ifLinux("TarGzUpdater install directory", () => {
  it("is the real directory of the executable", async ({ tmpDir, expect }) => {
    const dir = await newDir(tmpDir, "tar-gz-root")
    const real = path.join(dir, "TestApp-1.0.0")
    await mkdir(real)
    await writeFile(path.join(real, "TestApp"), "")
    await symlink(real, path.join(dir, "TestApp"))
    expect(resolveTarGzInstallRoot(path.join(dir, "TestApp", "TestApp"))).toBe(await realpath(real))
  })

  it("cannot be located when the executable's directory does not exist", ({ expect }) => {
    expect(() => resolveTarGzInstallRoot("/nonexistent-tar-gz-install/TestApp")).toThrow(expect.objectContaining({ code: "ERR_UPDATER_TAR_GZ_INSTALL_NOT_FOUND" }))
  })

  it("can be updated when its parent is writable", async ({ tmpDir, expect }) => {
    const dir = await newDir(tmpDir, "tar-gz-writable")
    await mkdir(path.join(dir, "TestApp"))
    expect(tarGzInstallAccessError(path.join(dir, "TestApp"))).toBeNull()
  })

  it("cannot be updated at the filesystem root", ({ expect }) => {
    expect(tarGzInstallAccessError("/")).toEqual(expect.objectContaining({ code: "ERR_UPDATER_TAR_GZ_INSTALL_NOT_WRITABLE", message: expect.stringContaining("filesystem root") }))
  })

  it("cannot be updated when its parent cannot be accessed", ({ expect }) => {
    expect(tarGzInstallAccessError("/nonexistent-tar-gz-parent/TestApp")).toEqual(
      expect.objectContaining({
        code: "ERR_UPDATER_TAR_GZ_INSTALL_NOT_WRITABLE",
        message: expect.stringContaining("https://www.electron.build/docs/features/auto-update#linux-targz"),
      })
    )
  })

  it("cannot be updated in a folder that every user can write to", async ({ tmpDir, expect }) => {
    const dir = await newDir(tmpDir, "tar-gz-shared")
    await mkdir(path.join(dir, "TestApp"))
    // as /tmp: the sticky bit does not protect a name that is free for a moment
    await chmod(dir, 0o1777)
    expect(tarGzInstallAccessError(path.join(dir, "TestApp"))).toEqual(expect.objectContaining({ code: "ERR_UPDATER_TAR_GZ_INSTALL_SHARED_FOLDER" }))
  })

  it.for([
    { name: "that belongs to another user", stats: { uid: (process.getuid?.() ?? 0) + 1 }, message: "belongs to another user" },
    { name: "that is a mount point", stats: { dev: -1 }, message: "mount point" },
  ])("cannot be updated in an install $name", async ({ stats, message }, { tmpDir, expect }) => {
    const install = path.join(await newDir(tmpDir, "tar-gz-foreign"), "TestApp")
    await mkdir(install)
    changeStats(vi.mocked(fs.statSync), install, stats)
    const error = tarGzInstallAccessError(install)
    vi.mocked(fs.statSync).mockReset()
    expect(error).toEqual(expect.objectContaining({ code: "ERR_UPDATER_TAR_GZ_INSTALL_NOT_WRITABLE", message: expect.stringContaining(message) }))
  })

  it.for([
    { name: "root's with the setuid bit", stats: { uid: 0, mode: 0o104755 }, refused: true },
    { name: "root's without it", stats: { uid: 0, mode: 0o100755 }, refused: false },
    { name: "the user's", stats: { uid: 1000, mode: 0o104755 }, refused: false },
    { name: "missing", stats: null, refused: false },
  ])("a chrome-sandbox that is $name: refused = $refused", async ({ stats, refused }, { tmpDir, expect }) => {
    const install = await newDir(tmpDir, "tar-gz-sandbox")
    const helper = path.join(install, "chrome-sandbox")
    if (stats != null) {
      await writeFile(helper, "")
      changeStats(vi.mocked(fs.lstatSync), helper, stats)
    }
    const error = tarGzSandboxError(install)
    vi.mocked(fs.lstatSync).mockReset()
    expect(error).toEqual(refused ? expect.objectContaining({ code: "ERR_UPDATER_TAR_GZ_SETUID_SANDBOX" }) : null)
  })

  // root may write to any directory
  test.ifEnv(process.getuid?.() !== 0)("cannot be updated when its parent is read-only", async ({ tmpDir, expect }) => {
    const dir = await newDir(tmpDir, "tar-gz-read-only")
    const parent = path.join(dir, "parent")
    await mkdir(path.join(parent, "TestApp"), { recursive: true })
    await chmod(parent, 0o555)
    try {
      expect(tarGzInstallAccessError(path.join(parent, "TestApp"))?.message).toContain("cannot write to")
    } finally {
      await chmod(parent, 0o755)
    }
  })
})

describe.ifLinux("TarGzUpdater leftovers", () => {
  it("removes the previous version and stale staging directories at the next start, not a staging directory in use", async ({ tmpDir, expect }) => {
    const dir = await newDir(tmpDir, "tar-gz-leftovers")
    const install = path.join(dir, "TestApp")
    await mkdir(path.join(install, "resources"), { recursive: true })
    await writeApp(`${install}.old`)
    await writeFile(path.join(`${install}.old`, MARKER), "")
    const stale = path.join(dir, ".TestApp.update-stale")
    const recent = path.join(dir, ".TestApp.update-recent")
    const other = path.join(dir, ".Other.update-stale")
    for (const it of [stale, recent, other]) {
      await mkdir(it)
    }
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000)
    await utimes(stale, hourAgo, hourAgo)
    await utimes(other, hourAgo, hourAgo)
    await removeTarGzUpdateLeftovers(install, { info: () => undefined })
    expect((await readdir(dir)).sort()).toEqual([".Other.update-stale", ".TestApp.update-recent", "TestApp"])
  })

  it.for([
    { name: "that the updater did not make", prepare: (old: string) => rm(path.join(old, MARKER)) },
    { name: "that files were put into since", prepare: (old: string) => writeFile(path.join(old, "late.txt"), "mine") },
  ])("keeps an <install>.old $name", async ({ prepare }, { tmpDir, expect }) => {
    const dir = await newDir(tmpDir, "tar-gz-kept")
    const old = path.join(dir, "TestApp.old")
    await writeApp(old)
    await writeFile(path.join(old, MARKER), "")
    await prepare(old)
    await removeTarGzUpdateLeftovers(path.join(dir, "TestApp"), { info: () => undefined })
    expect(await readdir(dir)).toEqual(["TestApp.old"])
  })

  it("leaves nothing behind when <install>.old cannot be moved", async ({ tmpDir, expect }) => {
    const dir = await newDir(tmpDir, "tar-gz-stuck")
    await writeApp(path.join(dir, "TestApp.old"))
    await writeFile(path.join(dir, "TestApp.old", MARKER), "")
    vi.mocked(fs.renameSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" })
    })
    await expect(removeTarGzUpdateLeftovers(path.join(dir, "TestApp"), { info: () => undefined })).rejects.toThrow("EACCES")
    expect(await readdir(dir)).toEqual(["TestApp.old"])
  })

  it("does nothing without leftovers", async ({ tmpDir, expect }) => {
    const dir = await newDir(tmpDir, "tar-gz-no-leftovers")
    await mkdir(path.join(dir, "TestApp"))
    await removeTarGzUpdateLeftovers(path.join(dir, "TestApp"), { info: () => undefined })
    expect(await readdir(dir)).toEqual(["TestApp"])
  })
})

interface SwapResult {
  readonly status: number | null
  readonly stderr: string
}

interface SwapArgs {
  readonly pid: number
  readonly install: string
  readonly staged: string
  readonly staging: string
  readonly relaunch: boolean
  readonly timeout?: number
  /** the PATH of the app, `null` for none; the PATH of the tests by default */
  readonly appPath?: string | null
  /** a directory put first on the helper's own PATH, for commands that stand in for mv */
  readonly binDir?: string
}

function runSwap(args: SwapArgs): Promise<SwapResult> {
  const appPath = args.appPath === undefined ? (process.env.PATH ?? null) : args.appPath
  return new Promise((resolve, reject) => {
    const child = spawn(
      "/bin/sh",
      [
        "-c",
        TAR_GZ_SWAP_SCRIPT,
        "swap",
        String(args.pid),
        args.install,
        args.staged,
        args.staging,
        "TestApp",
        args.relaunch ? "1" : "0",
        String(args.timeout ?? 30),
        appPath == null ? "0" : "1",
        appPath ?? "",
        "--no-sandbox",
        "a b",
      ],
      // as the updater starts it
      { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, PATH: args.binDir == null ? "/usr/bin:/bin" : `${args.binDir}:/usr/bin:/bin` } }
    )
    let stderr = ""
    child.stderr.on("data", data => (stderr += data.toString()))
    child.on("error", reject)
    child.on("close", status => resolve({ status, stderr }))
  })
}

/** The PID of a process that has exited. */
function exitedPid(): number {
  const result = spawnSync("/bin/sh", ["-c", "echo $$"], { encoding: "utf8" })
  return Number(result.stdout.trim())
}

async function waitFor(file: string): Promise<boolean> {
  for (let i = 0; i < 50; i++) {
    if (existsSync(file)) {
      return true
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return false
}

describe.ifLinux("TarGzUpdater swap helper", () => {
  /** An install of version "old" and an extracted update of version "new"; the executable writes its arguments to `<dir>/launched`. */
  async function swapLayout(tmpDir: TmpDirFixture) {
    const dir = await newDir(tmpDir, "tar-gz-swap")
    const install = path.join(dir, "TestApp")
    const staging = path.join(dir, ".TestApp.update-test")
    const staged = path.join(staging, "testapp-1.0.1")
    const launched = path.join(dir, "launched")
    for (const [root, version] of [
      [install, "old"],
      [staged, "new"],
    ]) {
      await mkdir(root, { recursive: true })
      await writeFile(path.join(root, "version"), version)
      await writeFile(path.join(root, "TestApp"), `#!/bin/sh\necho "${version} $*" > '${launched}'\n`, { mode: 0o755 })
    }
    const version = async (root: string) => await readFile(path.join(root, "version"), "utf8").catch(() => null)
    return { dir, install, staging, staged, launched, version }
  }

  /**
   * A directory with an `mv` that runs the real one, then runs `script` with the source and destination as `$1` and `$2` (an exit status
   * other than 0 is the status of the mv), so that a test can make a rename fail or something appear between the renames.
   */
  async function mvWrapper(tmpDir: TmpDirFixture, script: string): Promise<string> {
    const binDir = await newDir(tmpDir, "tar-gz-bin")
    await writeFile(path.join(binDir, "mv"), `#!/bin/sh\n[ "$1" = -- ] && shift\nsrc=$1 dst=$2\n${script}\n`, { mode: 0o755 })
    return binDir
  }

  it("swaps the update in once the app exited, and relaunches it with its arguments and --updated", async ({ tmpDir, expect }) => {
    const { install, staging, staged, launched, version } = await swapLayout(tmpDir)
    const app = spawn("sleep", ["1"])
    const started = Date.now()
    const result = await runSwap({ pid: app.pid ?? 0, install, staged, staging, relaunch: true })
    expect(result).toEqual({ status: 0, stderr: "" })
    // it waited for the app
    expect(Date.now() - started).toBeGreaterThanOrEqual(800)
    expect(await version(install)).toBe("new")
    expect(await version(`${install}.old`)).toBe("old")
    // lets the next start remove it
    expect(existsSync(path.join(`${install}.old`, MARKER))).toBe(true)
    expect(existsSync(path.join(install, MARKER))).toBe(false)
    expect(existsSync(staging)).toBe(false)
    expect(await waitFor(launched)).toBe(true)
    expect((await readFile(launched, "utf8")).trim()).toBe("new --no-sandbox a b --updated")
  })

  it.for([
    { name: "the app's PATH", appPath: "/opt/app-tools/bin:/usr/bin:/bin", expected: "/opt/app-tools/bin:/usr/bin:/bin" },
    { name: "no PATH when the app had none", appPath: null, expected: "<unset>" },
  ])("relaunches the app with $name, not the helper's", async ({ appPath, expected }, { tmpDir, expect }) => {
    const { install, staging, staged, launched } = await swapLayout(tmpDir)
    // Node, not a shell script: a shell sets a PATH of its own when it has none
    const script = `require("fs").writeFileSync(${JSON.stringify(launched)}, process.env.PATH ?? "<unset>")`
    await writeFile(path.join(staged, "TestApp"), `#!${process.execPath}\n${script}\n`, { mode: 0o755 })
    expect((await runSwap({ pid: exitedPid(), install, staged, staging, relaunch: true, appPath })).status).toBe(0)
    expect(await waitFor(launched)).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(await readFile(launched, "utf8")).toBe(expected)
  })

  it("does not relaunch the app when told not to", async ({ tmpDir, expect }) => {
    const { install, staging, staged, launched, version } = await swapLayout(tmpDir)
    expect((await runSwap({ pid: exitedPid(), install, staged, staging, relaunch: false })).status).toBe(0)
    expect(await version(install)).toBe("new")
    expect(await waitFor(launched)).toBe(false)
  })

  it("changes nothing and relaunches the installed version when <install>.old exists", async ({ tmpDir, expect }) => {
    const { install, staging, staged, launched, version } = await swapLayout(tmpDir)
    await mkdir(`${install}.old`)
    await writeFile(path.join(`${install}.old`, "version"), "mine")
    const result = await runSwap({ pid: exitedPid(), install, staged, staging, relaunch: true })
    expect(result.status).toBe(4)
    expect(existsSync(staging)).toBe(false)
    expect(await waitFor(launched)).toBe(true)
    expect((await readFile(launched, "utf8")).trim()).toBe("old --no-sandbox a b")
    expect(result.stderr).toContain(`${install}.old exists`)
    expect(await version(`${install}.old`)).toBe("mine")
    expect(await version(install)).toBe("old")
    expect(existsSync(path.join(install, MARKER))).toBe(false)
  })

  it("gives up, changing nothing, when the app does not exit in time", async ({ tmpDir, expect }) => {
    const { install, staging, staged, version } = await swapLayout(tmpDir)
    const app = spawn("sleep", ["30"])
    try {
      const result = await runSwap({ pid: app.pid ?? 0, install, staged, staging, relaunch: true, timeout: 1 })
      expect(result.status).toBe(3)
      expect(result.stderr).toContain("did not exit within 1 seconds")
    } finally {
      app.kill()
    }
    expect(await version(install)).toBe("old")
    expect(existsSync(staging)).toBe(false)
    expect(existsSync(`${install}.old`)).toBe(false)
  })

  it("rolls back and relaunches the installed version when the update cannot be moved into place", async ({ tmpDir, expect }) => {
    const { install, staging, launched, version } = await swapLayout(tmpDir)
    const result = await runSwap({ pid: exitedPid(), install, staged: path.join(staging, "missing"), staging, relaunch: true })
    expect(result.status).toBe(6)
    expect(result.stderr).toContain("rolling back")
    expect(await version(install)).toBe("old")
    expect(existsSync(`${install}.old`)).toBe(false)
    expect(existsSync(path.join(install, MARKER))).toBe(false)
    expect(await waitFor(launched)).toBe(true)
    expect((await readFile(launched, "utf8")).trim()).toBe("old --no-sandbox a b")
  })

  it("does not move the update into an install that reappeared after it was moved aside", async ({ tmpDir, expect }) => {
    const { install, staging, staged, version } = await swapLayout(tmpDir)
    // a directory at the install path: a plain mv would move the update into it, as a subdirectory
    const binDir = await mvWrapper(tmpDir, `/bin/mv -- "$src" "$dst" || exit $?\nif [ "$src" = '${install}' ]; then mkdir -- "$src"; fi`)
    const result = await runSwap({ pid: exitedPid(), install, staged, staging, relaunch: false, binDir })
    expect(result.status).toBe(7)
    expect(result.stderr).toContain("cannot roll back")
    expect(await readdir(install)).toEqual([])
    expect(await version(staged)).toBe("new")
    expect(await version(`${install}.old`)).toBe("old")
  })

  it("leaves the installed version in <install>.old and exits with 7 when the rollback fails", async ({ tmpDir, expect }) => {
    const { install, staging, staged, launched, version } = await swapLayout(tmpDir)
    // only the install can be moved: the update cannot be moved into place, nor the install back
    const binDir = await mvWrapper(tmpDir, `if [ "$src" != '${install}' ]; then exit 1; fi\nexec /bin/mv -- "$src" "$dst"`)
    const result = await runSwap({ pid: exitedPid(), install, staged, staging, relaunch: true, binDir })
    expect(result.status).toBe(7)
    expect(result.stderr).toContain(`cannot roll back: the installed version is in ${install}.old`)
    expect(existsSync(install)).toBe(false)
    expect(await version(`${install}.old`)).toBe("old")
    expect(await version(staged)).toBe("new")
    // nothing to relaunch
    expect(await waitFor(launched)).toBe(false)
  })

  it("changes nothing when the install cannot be moved aside", async ({ tmpDir, expect }) => {
    const { dir, staging, staged } = await swapLayout(tmpDir)
    const result = await runSwap({ pid: exitedPid(), install: path.join(dir, "missing"), staged, staging, relaunch: false })
    expect(result.status).toBe(5)
    expect(existsSync(staging)).toBe(false)
  })

  it("relaunches an install that it cannot move aside, without the marker", async ({ tmpDir, expect }) => {
    const { install, staging, staged, launched, version } = await swapLayout(tmpDir)
    const result = await runSwap({ pid: exitedPid(), install, staged, staging, relaunch: true, binDir: await mvWrapper(tmpDir, "exit 1") })
    expect(result.status).toBe(5)
    expect(await version(install)).toBe("old")
    expect(existsSync(path.join(install, MARKER))).toBe(false)
    expect(await waitFor(launched)).toBe(true)
    expect((await readFile(launched, "utf8")).trim()).toBe("old --no-sandbox a b")
  })
})

describe.ifLinux("TarGzUpdater", { concurrent: false }, () => {
  const realAccessSync = vi.mocked(fs.accessSync).getMockImplementation()

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    // also drops a captureSpawn that no install used
    vi.mocked(childProcess.spawn).mockReset()
    vi.mocked(fs.lstatSync).mockReset()
    vi.mocked(fs.accessSync).mockImplementation((file, mode) => realAccessSync?.(file, mode))
  })

  function stubApp(isPackaged = false): AppAdapter {
    return {
      name: "TestApp",
      version: "1.0.0",
      isPackaged,
      appUpdateConfigPath: "/nonexistent/app-update.yml",
      userDataPath: "/nonexistent",
      baseCachePath: "/nonexistent",
      whenReady: () => Promise.resolve(),
      relaunch: () => undefined,
      quit: () => undefined,
      onQuit: () => undefined,
    }
  }

  /** An install `<dir>/TestApp-1.0.0` whose executable `TestApp` is what process.execPath names. */
  async function install(tmpDir: TmpDirFixture) {
    const dir = await newDir(tmpDir, "tar-gz-updater")
    const installRoot = path.join(dir, "TestApp-1.0.0")
    await writeApp(installRoot)
    vi.spyOn(process, "execPath", "get").mockReturnValue(path.join(installRoot, "TestApp"))
    return { dir, installRoot }
  }

  /**
   * An updater whose downloaded update is the archive `archive`; `verificationFailure` is what the check of the downloaded update right
   * before the install finds (`null`: nothing, the update is unchanged).
   */
  async function updaterWithUpdate(dir: string, archive: Buffer, verificationFailure: string | null = null) {
    const file = path.join(dir, "cache", "update.tar.gz")
    await mkdir(path.dirname(file))
    await writeFile(file, gzipSync(archive))
    const updater = new TarGzUpdater(null, stubApp())
    const clearSync = vi.fn()
    ;(updater as any).downloadedUpdateHelper = { file, cacheDir: path.dirname(file), verifyDownloadedFilesSync: () => verificationFailure, clearSync }
    return Object.assign(updater, { clearSync })
  }

  /** Makes the access check of `file` fail with EACCES, as for a user without the permission. */
  function denyAccess(file: string): void {
    vi.mocked(fs.accessSync).mockImplementation((it, mode) => {
      if (it === file) {
        throw Object.assign(new Error(`EACCES: permission denied, access '${file}'`), { code: "EACCES" })
      }
      realAccessSync?.(it, mode)
    })
  }

  function downloadOptions() {
    const fileInfo = { url: new URL("https://example.com/TestApp-1.0.1.tar.gz"), info: { url: "TestApp-1.0.1.tar.gz", sha512: "sha512" } }
    return { updateInfoAndProvider: { info: { version: "1.0.1" }, provider: { resolveFiles: () => [fileInfo] } } }
  }

  /** The staging directories next to the install. */
  async function stagingDirs(dir: string): Promise<Array<string>> {
    return (await readdir(dir)).filter(it => it.startsWith(".TestApp-1.0.0.update-"))
  }

  /** Records the swap helper's spawn instead of starting it. */
  function captureSpawn() {
    const calls: Array<{ command: string; args: ReadonlyArray<string>; options: childProcess.SpawnOptions }> = []
    vi.mocked(childProcess.spawn).mockImplementationOnce(((command: string, args: ReadonlyArray<string>, options: childProcess.SpawnOptions) => {
      calls.push({ command, args, options })
      return { on: () => undefined, unref: () => undefined }
    }) as any)
    return calls
  }

  it("fails before the download when the user cannot write to the install's parent", async ({ tmpDir, expect }) => {
    const { dir } = await install(tmpDir)
    denyAccess(await realpath(dir))
    const updater = new TarGzUpdater(null, stubApp())
    const executeDownload = vi.spyOn(updater as any, "executeDownload")
    const error: any = await (updater as any).doDownloadUpdate(downloadOptions()).catch((e: unknown) => e)
    expect(error?.code).toBe("ERR_UPDATER_TAR_GZ_INSTALL_NOT_WRITABLE")
    expect(error?.message).toContain("https://www.electron.build/docs/features/auto-update#linux-targz")
    expect(executeDownload).not.toHaveBeenCalled()
  })

  it("downloads the update when the user can write to the install's parent", async ({ tmpDir, expect }) => {
    await install(tmpDir)
    const updater = new TarGzUpdater(null, stubApp())
    const executeDownload = vi.spyOn(updater as any, "executeDownload").mockResolvedValue([])
    await (updater as any).doDownloadUpdate(downloadOptions())
    expect(executeDownload).toHaveBeenCalledWith(expect.objectContaining({ fileExtension: "tar.gz" }))
  })

  it.for([
    {
      name: "the install holds other files",
      prepare: (installRoot: string) => writeFile(path.join(installRoot, "taxes.pdf"), "mine"),
      code: "ERR_UPDATER_TAR_GZ_INSTALL_HAS_OTHER_FILES",
    },
    { name: "<install>.old is not the updater's", prepare: (installRoot: string) => mkdir(`${installRoot}.old`), code: "ERR_UPDATER_TAR_GZ_PREVIOUS_VERSION_KEPT" },
    {
      name: "the update would lose the setuid chrome-sandbox",
      prepare: async (installRoot: string) => {
        await writeFile(path.join(installRoot, "chrome-sandbox"), "")
        changeStats(vi.mocked(fs.lstatSync), path.join(installRoot, "chrome-sandbox"), { uid: 0, mode: 0o104755 })
      },
      code: "ERR_UPDATER_TAR_GZ_SETUID_SANDBOX",
    },
  ])("neither downloads nor installs an update when $name", async ({ prepare, code }, { tmpDir, expect }) => {
    const { dir, installRoot } = await install(tmpDir)
    const updater = await updaterWithUpdate(dir, tarOf(APP))
    await prepare(installRoot)
    const before = await readdir(dir)
    const executeDownload = vi.spyOn(updater as any, "executeDownload")
    const calls = captureSpawn()
    await expect((updater as any).doDownloadUpdate(downloadOptions())).rejects.toThrow(expect.objectContaining({ code }))
    // files may be put there after the download
    await expect((updater as any).doInstallAsync({ isSilent: false, isForceRunAfter: true, isAdminRightsRequired: false })).rejects.toThrow(expect.objectContaining({ code }))
    expect(executeDownload).not.toHaveBeenCalled()
    expect(calls).toEqual([])
    expect(await readdir(dir)).toEqual(before)
  })

  it("removes the previous version of the last update before it installs", async ({ tmpDir, expect }) => {
    const { dir, installRoot } = await install(tmpDir)
    await writeApp(`${installRoot}.old`)
    await writeFile(path.join(`${installRoot}.old`, MARKER), "")
    const updater = await updaterWithUpdate(dir, tarOf(APP))
    const calls = captureSpawn()
    expect(await (updater as any).doInstallAsync({ isSilent: false, isForceRunAfter: true, isAdminRightsRequired: false })).toBe(true)
    expect(calls).toHaveLength(1)
    expect(existsSync(`${installRoot}.old`)).toBe(false)
    // only the one of this update
    expect(await stagingDirs(dir)).toHaveLength(1)
  })

  const INSTALLS = [
    {
      name: "in memory, on quit",
      install: (updater: any, isForceRunAfter = true) => Promise.resolve().then(() => updater.doInstall({ isSilent: false, isForceRunAfter, isAdminRightsRequired: false })),
    },
    { name: "streamed", install: (updater: any, isForceRunAfter = true) => updater.doInstallAsync({ isSilent: false, isForceRunAfter, isAdminRightsRequired: false }) },
  ]

  it.for(INSTALLS.flatMap(it => [true, false].map(isForceRunAfter => ({ ...it, isForceRunAfter }))))(
    "starts the swap helper with the install, the update and the relaunch ($name, isForceRunAfter: $isForceRunAfter)",
    async ({ install: doInstall, isForceRunAfter }, { tmpDir, expect }) => {
      const { dir, installRoot } = await install(tmpDir)
      vi.spyOn(process, "argv", "get").mockReturnValue(["/opt/TestApp/TestApp", "--no-sandbox", "--updated", "a b"])
      vi.stubEnv("PATH", "/opt/app-tools/bin:/usr/bin")
      const updater = await updaterWithUpdate(dir, tarOf(APP))
      const calls = captureSpawn()
      expect(await doInstall(updater, isForceRunAfter)).toBe(true)
      const [staging] = await stagingDirs(dir)
      expect(calls).toHaveLength(1)
      const { command, args, options } = calls[0]
      expect(command).toBe("/bin/sh")
      expect(args.slice(0, 3)).toEqual(["-c", TAR_GZ_SWAP_SCRIPT, "electron-updater-tar-gz-swap"])
      expect(args.slice(3)).toEqual([
        String(process.pid),
        installRoot,
        path.join(dir, staging, "app-1.0.1"),
        path.join(dir, staging),
        "TestApp",
        isForceRunAfter ? "1" : "0",
        "120",
        "1",
        "/opt/app-tools/bin:/usr/bin",
        // --updated once: the helper adds it
        "--no-sandbox",
        "a b",
      ])
      expect(options).toEqual(expect.objectContaining({ detached: true, env: expect.objectContaining({ PATH: "/usr/bin:/bin" }) }))
    }
  )

  it("tells the swap helper that the app has no PATH", async ({ tmpDir, expect }) => {
    const { dir } = await install(tmpDir)
    vi.stubEnv("PATH", undefined)
    const updater = await updaterWithUpdate(dir, tarOf(APP))
    const calls = captureSpawn()
    expect(await (updater as any).doInstallAsync({ isSilent: false, isForceRunAfter: true, isAdminRightsRequired: false })).toBe(true)
    expect(calls[0].args.slice(10, 12)).toEqual(["0", ""])
  })

  it.for(INSTALLS)("removes the staging directory when the update cannot be extracted ($name)", async ({ install: doInstall }, { tmpDir, expect }) => {
    const { dir } = await install(tmpDir)
    const updater = await updaterWithUpdate(dir, tarOf([{ name: "/absolute", data: "x" }]))
    const calls = captureSpawn()
    await expect(doInstall(updater)).rejects.toThrow(expect.objectContaining({ code: "ERR_UPDATER_INVALID_UPDATE_FILE" }))
    expect(await stagingDirs(dir)).toEqual([])
    expect(calls).toEqual([])
  })

  it.for(INSTALLS)("does not install an update that changed since it was downloaded ($name)", async ({ install: doInstall }, { tmpDir, expect }) => {
    const { dir } = await install(tmpDir)
    const updater = await updaterWithUpdate(dir, tarOf(APP), "update.tar.gz changed since it was verified")
    const errors: Array<any> = []
    updater.on("error", (e: unknown) => errors.push(e))
    const calls = captureSpawn()
    expect(await doInstall(updater)).toBe(false)
    expect(await stagingDirs(dir)).toEqual([])
    expect(calls).toEqual([])
    expect(errors).toEqual([expect.objectContaining({ code: "ERR_UPDATER_UPDATE_FILE_CHANGED", message: expect.stringContaining("update.tar.gz changed since it was verified") })])
    // removed, to be downloaded again
    expect(updater.clearSync).toHaveBeenCalledOnce()
  })

  it("removes the staging directory when /bin/sh cannot run the swap helper", async ({ tmpDir, expect }) => {
    const { dir } = await install(tmpDir)
    denyAccess("/bin/sh")
    const updater = await updaterWithUpdate(dir, tarOf(APP))
    const calls = captureSpawn()
    await expect((updater as any).doInstallAsync({ isSilent: false, isForceRunAfter: true, isAdminRightsRequired: false })).rejects.toThrow(
      expect.objectContaining({ code: "ERR_UPDATER_TAR_GZ_SWAP_FAILED" })
    )
    expect(await stagingDirs(dir)).toEqual([])
    expect(calls).toEqual([])
  })

  it("does not install when the install's parent is no longer writable", async ({ tmpDir, expect }) => {
    const { dir } = await install(tmpDir)
    const updater = await updaterWithUpdate(dir, tarOf(APP))
    denyAccess(await realpath(dir))
    const calls = captureSpawn()
    await expect((updater as any).doInstallAsync({ isSilent: false, isForceRunAfter: true, isAdminRightsRequired: false })).rejects.toThrow(
      expect.objectContaining({ code: "ERR_UPDATER_TAR_GZ_INSTALL_NOT_WRITABLE" })
    )
    expect(await stagingDirs(dir)).toEqual([])
    expect(calls).toEqual([])
  })

  it.for([
    { isPackaged: true, removed: true },
    { isPackaged: false, removed: false },
  ])("removes the previous version at start only in a packaged app (isPackaged: $isPackaged)", async ({ isPackaged, removed }, { tmpDir, expect }) => {
    const { installRoot } = await install(tmpDir)
    await writeApp(`${installRoot}.old`)
    await writeFile(path.join(`${installRoot}.old`, MARKER), "")
    new TarGzUpdater(null, stubApp(isPackaged))
    // removal starts a tick after ready
    for (let i = 0; i < 50 && existsSync(`${installRoot}.old`); i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(existsSync(`${installRoot}.old`)).toBe(!removed)
  })
})
