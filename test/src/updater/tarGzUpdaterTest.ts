import { spawn, spawnSync } from "child_process"
import { extractedApp, extractTarGz, extractTarGzSync } from "electron-updater/src/tarGzExtractor"
import { removeTarGzUpdateLeftovers, resolveTarGzInstallRoot, TAR_GZ_SWAP_SCRIPT, tarGzInstallAccessError } from "electron-updater/src/TarGzUpdater"
import { chmod, lstat, mkdir, readdir, readFile, readlink, realpath, stat, symlink, utimes, writeFile } from "fs/promises"
import { existsSync } from "fs"
import * as path from "path"
import { gzipSync } from "zlib"

interface TarEntry {
  readonly name: string
  /** `0` file (default), `1` hard link, `2` symbolic link, `5` directory, `6` FIFO, `x` pax header, `L` GNU long name */
  readonly type?: string
  readonly data?: string | Buffer
  readonly linkname?: string
  readonly mode?: number
  /** a ustar prefix (POSIX names longer than 100 bytes) */
  readonly prefix?: string
}

type TmpDirFixture = { getTempDir: (options: { prefix: string }) => Promise<string> }

/** A new, empty directory of the test's temp dir. */
async function newDir(tmpDir: TmpDirFixture, prefix: string): Promise<string> {
  const dir = await tmpDir.getTempDir({ prefix })
  await mkdir(dir, { recursive: true })
  return dir
}

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, "0") + "\0"
}

/** A tar header: written by hand, so that entries any tar writer refuses to create (absolute, `..`, escaping links) can be tested. */
function tarHeader({ name, type = "0", data = "", linkname = "", mode = 0o644, prefix = "" }: TarEntry, corruptChecksum = false): Buffer {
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
  let length = body.length + 1
  while (`${length}${body}`.length !== length) {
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

  it("requires the app's executable as an executable file", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(
      tmpDir,
      tarOf([
        { name: "app/", type: "5", mode: 0o755 },
        { name: "app/TestApp", data: "not executable", mode: 0o644 },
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

  it("takes the extraction directory as the app when the files are at the top level", async ({ tmpDir, expect }) => {
    const { staging, file } = await layout(tmpDir, tarOf([{ name: "TestApp", data: "x", mode: 0o755 }]))
    extractTarGzSync(file, staging)
    expect(extractedApp(staging, "TestApp")).toBe(staging)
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
    await mkdir(path.join(`${install}.old`, "resources"), { recursive: true })
    const stale = path.join(dir, ".TestApp.update-stale")
    const recent = path.join(dir, ".TestApp.update-recent")
    const other = path.join(dir, ".Other.update-stale")
    for (const it of [stale, recent, other]) {
      await mkdir(it)
    }
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000)
    await utimes(stale, hourAgo, hourAgo)
    await utimes(other, hourAgo, hourAgo)
    const logged: Array<string> = []
    await removeTarGzUpdateLeftovers(install, { info: (message: string) => logged.push(message) })
    expect((await readdir(dir)).sort()).toEqual([".Other.update-stale", ".TestApp.update-recent", "TestApp"])
    expect(logged).toHaveLength(2)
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

function runSwap(args: { pid: number; install: string; staged: string; staging: string; relaunch: boolean; timeout?: number }): Promise<SwapResult> {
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
        "--no-sandbox",
        "a b",
      ],
      { stdio: ["ignore", "ignore", "pipe"] }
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
    expect(existsSync(staging)).toBe(false)
    expect(await waitFor(launched)).toBe(true)
    expect((await readFile(launched, "utf8")).trim()).toBe("new --no-sandbox a b --updated")
  })

  it("does not relaunch the app when told not to", async ({ tmpDir, expect }) => {
    const { install, staging, staged, launched, version } = await swapLayout(tmpDir)
    expect((await runSwap({ pid: exitedPid(), install, staged, staging, relaunch: false })).status).toBe(0)
    expect(await version(install)).toBe("new")
    expect(await waitFor(launched)).toBe(false)
  })

  it("removes a leftover previous version first", async ({ tmpDir, expect }) => {
    const { install, staging, staged, version } = await swapLayout(tmpDir)
    await mkdir(`${install}.old`)
    await writeFile(path.join(`${install}.old`, "version"), "older")
    expect((await runSwap({ pid: exitedPid(), install, staged, staging, relaunch: false })).status).toBe(0)
    expect(await version(`${install}.old`)).toBe("old")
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
    expect(await version(staged)).toBe("new")
    expect(existsSync(`${install}.old`)).toBe(false)
  })

  it("rolls back and relaunches the installed version when the update cannot be moved into place", async ({ tmpDir, expect }) => {
    const { install, staging, launched, version } = await swapLayout(tmpDir)
    const result = await runSwap({ pid: exitedPid(), install, staged: path.join(staging, "missing"), staging, relaunch: true })
    expect(result.status).toBe(6)
    expect(result.stderr).toContain("rolling back")
    expect(await version(install)).toBe("old")
    expect(existsSync(`${install}.old`)).toBe(false)
    expect(await waitFor(launched)).toBe(true)
    expect((await readFile(launched, "utf8")).trim()).toBe("old --no-sandbox a b")
  })

  it("changes nothing when the install cannot be moved aside", async ({ tmpDir, expect }) => {
    const { dir, staging, staged, version } = await swapLayout(tmpDir)
    const result = await runSwap({ pid: exitedPid(), install: path.join(dir, "missing"), staged, staging, relaunch: false })
    expect(result.status).toBe(5)
    expect(await version(staged)).toBe("new")
    expect((await lstat(staging)).isDirectory()).toBe(true)
  })
})
