import { createHash } from "crypto"
import { closeSync, existsSync, fstatSync, openSync, readFileSync } from "fs"
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "fs/promises"
import * as path from "path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { spawn, spawnSync } from "child_process"
import type { TmpDir } from "builder-util"
import { DebUpdater, NoOpLogger, PacmanUpdater, RpmUpdater } from "electron-updater"
import { CommandExitError } from "electron-updater/src/BaseUpdater"
import { CHECKED_INSTALL_SCRIPT, CheckedInstallError, ElevationDeniedError, runInstallPlan, runInstallPlanAsync } from "electron-updater/src/LinuxUpdater"
import type { AppAdapter } from "electron-updater/src/AppAdapter"

// pass-through: lets the spawn tests see how the command line reaches child_process
vi.mock("child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("child_process")>()
  return { ...actual, spawn: vi.fn(actual.spawn), spawnSync: vi.fn(actual.spawnSync) }
})

// pass-through as well: lets a test make fstatSync fail once the package is open
vi.mock("fs", async importOriginal => {
  const actual = await importOriginal<typeof import("fs")>()
  return { ...actual, openSync: vi.fn(actual.openSync), fstatSync: vi.fn(actual.fstatSync) }
})

/** How a wrapped helper's command string starts: bash with no startup files, an empty environment and a PATH of system directories only. */
const cleanRootShell = [`"/usr/bin/env`, "-i", "PATH=/usr/sbin:/usr/bin:/sbin:/bin", "/bin/bash", "--norc", "--noprofile", "-c"]

const UPDATE_ELEVATION_DOCS = "https://www.electron.build/docs/migration/v27-runtime-changes#linux-update-elevation"
const CHECKED_INSTALL_DOCS = "https://www.electron.build/docs/migration/v27-runtime-changes#linux-update-checked-copy"

const sha512Hex = (content: string): string => createHash("sha512").update(content).digest("hex")

/**
 * The download helper of an update whose package is `file`, written with `content` and verified with its sha512, as the install
 * uses it: pkexec and sudo get the package on stdin, opened from `file`, and its checksum for the checked install.
 */
async function downloadedPackage(file: string, content = "package") {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content)
  return {
    verifyDownloadedFilesSync: () => null,
    clearSync: vi.fn(),
    file,
    verifiedChecksum: { algorithm: "sha512", digest: sha512Hex(content) },
    downloadedFileInfo: { isAdminRightsRequired: false },
  }
}

/** The arguments pkexec (after its own options) or sudo gets for the checked install of `content`, a package with `extension`, with `command`. */
function checkedInstallArgs(content: string, extension: string, ...command: string[]): string[] {
  return ["/bin/sh", "-c", CHECKED_INSTALL_SCRIPT, "electron-updater", "sha512", sha512Hex(content), String(Buffer.byteLength(content)), `update.${extension}`, ...command]
}

/** The spawn helper of the async install, typed so that a mock implementation can return a promise. */
type AsyncSpawn = { spawnAsyncLog: (...args: unknown[]) => Promise<void> }

/** A failure of the elevation helper with `exitCode`, as the spawn helpers report it. */
function exitError(cmd: string, exitCode: number | null): CommandExitError {
  return new CommandExitError(`Command ${cmd} exited with code ${exitCode}`, cmd, exitCode, exitCode == null ? "SIGTERM" : null)
}

/** Makes pkexec, as /usr/bin/pkexec, the only elevation helper in the system directories, wherever the tests run. */
function pkexecOnly(target: object): void {
  vi.spyOn(target as any, "findTrustedCommand").mockImplementation((...args: unknown[]) => (args[0] === "pkexec" ? "/usr/bin/pkexec" : null))
}

const stubApp: AppAdapter = {
  name: "TestApp",
  version: "1.0.0",
  isPackaged: false,
  appUpdateConfigPath: "/tmp/app-update.yml",
  userDataPath: "/tmp",
  baseCachePath: "/tmp",
  whenReady: () => Promise.resolve(),
  relaunch: () => {},
  quit: () => {},
  onQuit: () => {},
}

describe("LinuxUpdater unit tests", { concurrent: false }, () => {
  let updater: DebUpdater

  beforeEach(() => {
    updater = new DebUpdater(null, stubApp)
    // Prevent all real subprocess execution
    vi.spyOn(updater as any, "spawnSyncLog").mockReturnValue("")
    delete process.env.ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete process.env.ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER
  })

  describe("detectPackageManager", () => {
    it("returns override when it passes regex and hasCommand finds it", () => {
      process.env.ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER = "dpkg"
      vi.spyOn(updater as any, "hasCommand").mockReturnValue(true)
      expect((updater as any).detectPackageManager(["apt", "dpkg"])).toBe("dpkg")
    })

    it("ignores unsafe-char override with a warning and falls through to pms detection", () => {
      process.env.ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER = "dpkg;rm -rf /"
      const hasCommandSpy = vi.spyOn(updater as any, "hasCommand").mockImplementation((cmd: unknown) => cmd === "apt")
      const warnSpy = vi.spyOn((updater as any).logger, "warn")
      const result = (updater as any).detectPackageManager(["dpkg", "apt"])
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("unsafe characters"))
      // fell through to normal pms detection — found "apt"
      expect(result).toBe("apt")
      // did NOT call hasCommand with the raw unsafe string
      expect(hasCommandSpy).not.toHaveBeenCalledWith("dpkg;rm -rf /")
    })

    it("ignores a pipe in override with a warning", () => {
      process.env.ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER = "dpkg|bash"
      const warnSpy = vi.spyOn((updater as any).logger, "warn")
      vi.spyOn(updater as any, "hasCommand").mockReturnValue(false)
      ;(updater as any).detectPackageManager(["dpkg"])
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("unsafe characters"))
    })

    it("ignores a dollar-sign override with a warning", () => {
      process.env.ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER = "$IFS"
      const warnSpy = vi.spyOn((updater as any).logger, "warn")
      vi.spyOn(updater as any, "hasCommand").mockReturnValue(false)
      ;(updater as any).detectPackageManager(["dpkg"])
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("unsafe characters"))
    })

    it("falls through to default when override passes regex but is not found on system", () => {
      process.env.ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER = "dpkg"
      vi.spyOn(updater as any, "hasCommand").mockReturnValue(false)
      const warnSpy = vi.spyOn((updater as any).logger, "warn")
      const result = (updater as any).detectPackageManager(["dpkg", "apt"])
      // returns pms[0] as the default fallback
      expect(result).toBe("dpkg")
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("No package manager found"))
    })

    it("skips override when env var is only whitespace", () => {
      process.env.ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER = "   "
      const hasCommandSpy = vi.spyOn(updater as any, "hasCommand").mockReturnValue(true)
      ;(updater as any).detectPackageManager(["apt"])
      // hasCommand should not be called with the whitespace-only value
      expect(hasCommandSpy).not.toHaveBeenCalledWith("")
      expect(hasCommandSpy).not.toHaveBeenCalledWith("   ")
    })

    it("returns first detected PM from priority list when no override is set", () => {
      vi.spyOn(updater as any, "hasCommand").mockImplementation((cmd: unknown) => cmd === "apt")
      expect((updater as any).detectPackageManager(["dpkg", "apt"])).toBe("apt")
    })

    it("returns first PM in list with a warning when none are found on system", () => {
      vi.spyOn(updater as any, "hasCommand").mockReturnValue(false)
      const warnSpy = vi.spyOn((updater as any).logger, "warn")
      const result = (updater as any).detectPackageManager(["dpkg", "apt"])
      expect(result).toBe("dpkg")
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("No package manager found"))
    })
  })

  describe("installerPath escaping", () => {
    const setRawPath = (rawPath: string) => {
      ;(updater as any).downloadedUpdateHelper = { file: rawPath }
    }

    it("returns null when no download helper is set", () => {
      expect((updater as any).installerPath).toBeNull()
    })

    it("leaves clean paths unchanged", () => {
      setRawPath("/tmp/update-1.0.2.deb")
      expect((updater as any).installerPath).toBe("/tmp/update-1.0.2.deb")
    })

    it("escapes spaces with backslash", () => {
      setRawPath("/tmp/my app/update.deb")
      expect((updater as any).installerPath).toBe("/tmp/my\\ app/update.deb")
    })

    it("escapes backslashes before other metacharacters", () => {
      setRawPath("/tmp/path\\with/file.deb")
      expect((updater as any).installerPath).toBe("/tmp/path\\\\with/file.deb")
    })

    it("escapes dollar signs to prevent variable expansion", () => {
      setRawPath("/tmp/$HOME/update.deb")
      expect((updater as any).installerPath).toBe("/tmp/\\$HOME/update.deb")
    })

    it("escapes backticks to prevent command substitution", () => {
      setRawPath("/tmp/`whoami`/update.deb")
      expect((updater as any).installerPath).toBe("/tmp/\\`whoami\\`/update.deb")
    })

    it("escapes semicolons to prevent command chaining", () => {
      setRawPath("/tmp/path;rm/update.deb")
      expect((updater as any).installerPath).toBe("/tmp/path\\;rm/update.deb")
    })

    it("escapes pipe characters to prevent command piping", () => {
      setRawPath("/tmp/path|bash/update.deb")
      expect((updater as any).installerPath).toBe("/tmp/path\\|bash/update.deb")
    })

    it("escapes double-quotes", () => {
      setRawPath('/tmp/path"quoted"/update.deb')
      expect((updater as any).installerPath).toBe('/tmp/path\\"quoted\\"/update.deb')
    })

    it("strips newline characters", () => {
      setRawPath("/tmp/update\ndeb")
      expect((updater as any).installerPath).toBe("/tmp/updatedeb")
    })

    it("strips carriage return characters", () => {
      setRawPath("/tmp/update\rdeb")
      expect((updater as any).installerPath).toBe("/tmp/updatedeb")
    })
  })

  describe("determineSudoCommand", () => {
    let systemDir: string
    let outsideDir: string

    beforeEach(async ({ tmpDir }) => {
      systemDir = await tmpDir.getTempDir({ prefix: "system-bin" })
      outsideDir = await tmpDir.getTempDir({ prefix: "user-bin" })
      await mkdir(systemDir, { recursive: true })
      await mkdir(outsideDir, { recursive: true })
      // the stand-ins' directory is the only system directory, and `command -v` finds no helper anywhere else
      vi.spyOn(updater as any, "trustedCommandDirs", "get").mockReturnValue([systemDir])
      vi.spyOn(updater as any, "hasCommand").mockReturnValue(false)
      updater.logger = new NoOpLogger()
    })

    async function installHelpers(dir: string, ...names: string[]): Promise<void> {
      for (const name of names) {
        await writeFile(path.join(dir, name), "#!/bin/sh\n", { mode: 0o755 })
      }
    }

    const determineSudoCommand = (): string => (updater as any).determineSudoCommand()

    it("prefers pkexec over the unmaintained helpers when both are installed", async () => {
      await installHelpers(systemDir, "pkexec", "gksudo")

      expect(determineSudoCommand()).toBe(path.join(systemDir, "pkexec"))
    })

    it("falls back to a legacy helper when polkit is not available", async () => {
      await installHelpers(systemDir, "gksudo")

      expect(determineSudoCommand()).toBe(path.join(systemDir, "gksudo"))
    })

    it("falls back to sudo when no graphical helper is installed", async () => {
      await installHelpers(systemDir, "sudo")

      expect(determineSudoCommand()).toBe(path.join(systemDir, "sudo"))
    })

    it("does not use a helper that is only in the user's PATH, and says so once", async () => {
      // `command -v pkexec` finds the one in the user's PATH, spawned by name it would get the user's password
      await installHelpers(outsideDir, "pkexec")
      await installHelpers(systemDir, "gksudo")
      vi.spyOn(updater as any, "hasCommand").mockImplementation((...args: unknown[]) => args[0] === "pkexec")
      const warn = vi.fn()
      updater.logger = { info() {}, warn, error() {} }

      expect(determineSudoCommand()).toBe(path.join(systemDir, "gksudo"))
      expect(determineSudoCommand()).toBe(path.join(systemDir, "gksudo"))

      expect(warn.mock.calls).toEqual([[`pkexec found in PATH is not used: electron-updater runs an elevation helper only from ${systemDir}. See ${UPDATE_ELEVATION_DOCS}`]])
    })

    it("fails when not even sudo is in the system directories, with a link to the migration guide", async () => {
      await installHelpers(outsideDir, "sudo")

      expect(() => determineSudoCommand()).toThrow(
        expect.objectContaining({
          message: `sudo not found in ${systemDir}: electron-updater runs elevation helpers and package managers only from these directories, not from elsewhere in PATH. See ${UPDATE_ELEVATION_DOCS}`,
          code: "ERR_UPDATER_ELEVATION_COMMAND_NOT_FOUND",
        })
      )
    })

    it.skipIf(process.platform === "win32")("uses a helper in the system directories whose symlink leads out of them", async () => {
      await installHelpers(outsideDir, "pkexec")
      await symlink(path.join(outsideDir, "pkexec"), path.join(systemDir, "pkexec"))
      await installHelpers(systemDir, "kdesudo")

      expect(determineSudoCommand()).toBe(path.join(systemDir, "pkexec"))
    })

    it.skipIf(process.platform === "win32")("falls back to a sudo in the system directories that is a symlink to a file outside them", async () => {
      await installHelpers(outsideDir, "sudo")
      await symlink(path.join(outsideDir, "sudo"), path.join(systemDir, "sudo"))

      expect(determineSudoCommand()).toBe(path.join(systemDir, "sudo"))
    })

    it.skipIf(process.platform === "win32")("falls back to a sudo reached through an alternatives symlink chain, as sudo-rs is", async ({ tmpDir }) => {
      // /usr/bin/sudo -> /etc/alternatives/sudo -> /usr/lib/cargo/bin/sudo
      const alternativesDir = await tmpDir.getTempDir({ prefix: "alternatives" })
      await mkdir(alternativesDir, { recursive: true })
      await installHelpers(outsideDir, "sudo")
      await symlink(path.join(outsideDir, "sudo"), path.join(alternativesDir, "sudo"))
      await symlink(path.join(alternativesDir, "sudo"), path.join(systemDir, "sudo"))

      expect(determineSudoCommand()).toBe(path.join(systemDir, "sudo"))
    })

    it("warns once per updater, when it installs, that pkexec is used although a legacy helper is installed too", async ({ tmpDir }) => {
      await installHelpers(systemDir, "pkexec", "kdesudo", "dpkg")
      const warn = vi.fn()
      const other = new DebUpdater(null, stubApp)
      vi.spyOn(other as any, "trustedCommandDirs", "get").mockReturnValue([systemDir])
      const downloaded = await downloadedPackage(path.join(await tmpDir.getTempDir({ prefix: "pending" }), "update-1.0.2.deb"))
      const spawnAsyncLogs = [updater, other].map(target => {
        target.logger = { info() {}, warn, error() {} }
        ;(target as any).downloadedUpdateHelper = downloaded
        vi.spyOn(target as any, "isRunningAsRoot").mockReturnValue(false)
        vi.spyOn(target as any, "spawnSyncLog").mockReturnValue("")
        vi.spyOn(target as any, "hasCommand").mockImplementation((...args: unknown[]) => args[0] === "dpkg")
        return vi.spyOn(target as any, "spawnAsyncLog").mockResolvedValue(undefined)
      })
      const options = { isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false }

      expect(await (updater as any).doInstallAsync(options)).toBe(true)
      expect(await (updater as any).doInstallAsync(options)).toBe(true)
      expect(await (other as any).doInstallAsync(options)).toBe(true)

      // the helpers each updater spawned: the pkexec of the system directories
      const pkexec = path.join(systemDir, "pkexec")
      expect(spawnAsyncLogs.map(spawnAsyncLog => spawnAsyncLog.mock.calls.map(([cmd]) => cmd))).toEqual([[pkexec, pkexec], [pkexec]])
      const warning = `electron-updater elevates the install with pkexec (polkit), which it tries first, so the authentication prompt comes from polkit; kdesudo is only used on systems without polkit. See ${UPDATE_ELEVATION_DOCS}`
      expect(warn.mock.calls).toEqual([[warning], [warning]])
    })

    it("does not announce anything when pkexec is the only helper", async () => {
      await installHelpers(systemDir, "pkexec")
      const warn = vi.fn()
      updater.logger = { info() {}, warn, error() {} }

      determineSudoCommand()

      expect(warn).not.toHaveBeenCalled()
    })

    it("does not announce a legacy helper that is only in the user's PATH, where it is never used", async () => {
      await installHelpers(systemDir, "pkexec")
      await installHelpers(outsideDir, "kdesudo")
      vi.spyOn(updater as any, "hasCommand").mockImplementation((...args: unknown[]) => args[0] === "kdesudo")
      const warn = vi.fn()
      updater.logger = { info() {}, warn, error() {} }

      expect(determineSudoCommand()).toBe(path.join(systemDir, "pkexec"))

      expect(warn).not.toHaveBeenCalled()
    })
  })

  describe("resolveTrustedCommand", () => {
    it("keeps an absolute path", () => {
      expect((updater as any).resolveTrustedCommand("/opt/bin/dpkg")).toBe("/opt/bin/dpkg")
    })

    it.skipIf(process.platform === "win32")("finds a command in the system directories", () => {
      expect(["/usr/bin/sh", "/bin/sh", "/usr/sbin/sh", "/sbin/sh"]).toContain((updater as any).resolveTrustedCommand("sh"))
    })

    it.skipIf(process.platform === "win32")("ignores the caller's PATH, which can hold user-writable directories", async ({ tmpDir }) => {
      const dir = await tmpDir.getTempDir({ prefix: "user-bin" })
      await mkdir(dir, { recursive: true })
      const name = "electron-updater-test-package-manager"
      await writeFile(path.join(dir, name), "#!/bin/sh\n", { mode: 0o755 })
      vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env.PATH ?? ""}`)
      try {
        expect(() => (updater as any).resolveTrustedCommand(name)).toThrow(`${name} not found in /usr/sbin:/usr/bin:/sbin:/bin`)
      } finally {
        vi.unstubAllEnvs()
      }
    })

    // file modes and symlinks are POSIX: Windows has no execute bit (X_OK checks only that the file exists), and creating a
    // symlink there needs a privilege, so only the tests that rely on neither run on Windows
    describe("in trusted directories", () => {
      const posixIt = it.skipIf(process.platform === "win32")

      let trustedDir: string
      let outsideDir: string

      beforeEach(async ({ tmpDir }) => {
        trustedDir = await tmpDir.getTempDir({ prefix: "trusted-bin" })
        outsideDir = await tmpDir.getTempDir({ prefix: "user-bin" })
        await mkdir(trustedDir, { recursive: true })
        await mkdir(outsideDir, { recursive: true })
        vi.spyOn(updater as any, "trustedCommandDirs", "get").mockReturnValue([trustedDir])
      })

      const resolve = (command: string): string => (updater as any).resolveTrustedCommand(command)

      it("finds an executable file", async () => {
        await writeFile(path.join(trustedDir, "dpkg"), "#!/bin/sh\n", { mode: 0o755 })
        expect(resolve("dpkg")).toBe(path.join(trustedDir, "dpkg"))
      })

      posixIt("follows a symlink to an executable file in a trusted directory", async () => {
        await writeFile(path.join(trustedDir, "dnf5"), "#!/bin/sh\n", { mode: 0o755 })
        await symlink("dnf5", path.join(trustedDir, "dnf"))
        expect(resolve("dnf")).toBe(path.join(trustedDir, "dnf"))
      })

      it.each(["sub/dpkg", "../dpkg", "./dpkg", "..", ".", ""])("rejects %j, which is not a bare command name", async command => {
        // a file the name would reach, if it were joined with the trusted directory
        await mkdir(path.join(trustedDir, "sub"), { recursive: true })
        await writeFile(path.join(trustedDir, "sub", "dpkg"), "#!/bin/sh\n", { mode: 0o755 })
        expect(() => resolve(command)).toThrow(
          expect.objectContaining({
            message: `${JSON.stringify(command)} is not a command name, it cannot be looked up in ${trustedDir}. See ${UPDATE_ELEVATION_DOCS}`,
            code: "ERR_UPDATER_ELEVATION_COMMAND_NOT_FOUND",
          })
        )
      })

      it("rejects a directory", async () => {
        await mkdir(path.join(trustedDir, "dpkg"))
        expect(() => resolve("dpkg")).toThrow(`dpkg not found in ${trustedDir}`)
      })

      posixIt("rejects a file that is not executable", async () => {
        await writeFile(path.join(trustedDir, "dpkg"), "#!/bin/sh\n", { mode: 0o644 })
        expect(() => resolve("dpkg")).toThrow(`dpkg not found in ${trustedDir}`)
      })

      it("rejects a missing command, with a link to the migration guide", () => {
        expect(() => resolve("dpkg")).toThrow(
          expect.objectContaining({
            message: `dpkg not found in ${trustedDir}: electron-updater runs elevation helpers and package managers only from these directories, not from elsewhere in PATH. See ${UPDATE_ELEVATION_DOCS}`,
            code: "ERR_UPDATER_ELEVATION_COMMAND_NOT_FOUND",
          })
        )
      })

      posixIt("follows a symlink to an executable file outside the trusted directories", async () => {
        await writeFile(path.join(outsideDir, "dpkg"), "#!/bin/sh\n", { mode: 0o755 })
        await symlink(path.join(outsideDir, "dpkg"), path.join(trustedDir, "dpkg"))
        expect(resolve("dpkg")).toBe(path.join(trustedDir, "dpkg"))
      })

      posixIt("rejects a symlink to a directory", async () => {
        await mkdir(path.join(outsideDir, "dpkg"))
        await symlink(path.join(outsideDir, "dpkg"), path.join(trustedDir, "dpkg"))
        expect(() => resolve("dpkg")).toThrow(`dpkg not found in ${trustedDir}`)
      })

      posixIt("rejects a symlink to a file that is not executable", async () => {
        await writeFile(path.join(outsideDir, "dpkg"), "#!/bin/sh\n", { mode: 0o644 })
        await symlink(path.join(outsideDir, "dpkg"), path.join(trustedDir, "dpkg"))
        expect(() => resolve("dpkg")).toThrow(`dpkg not found in ${trustedDir}`)
      })

      posixIt("rejects a dangling symlink", async () => {
        await symlink(path.join(outsideDir, "missing"), path.join(trustedDir, "dpkg"))
        expect(() => resolve("dpkg")).toThrow(`dpkg not found in ${trustedDir}`)
      })
    })
  })

  describe("async install", () => {
    const options = { isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false }
    const setRawPath = (rawPath: string) => {
      ;(updater as any).downloadedUpdateHelper = { verifyDownloadedFilesSync: () => null, file: rawPath }
    }
    /** A verified update whose package is a real file, which pkexec and sudo get on stdin. */
    const setDownloadedPackage = async (tmpDir: TmpDir, content = "package") => {
      const downloaded = await downloadedPackage(path.join(await tmpDir.getTempDir({ prefix: "pending dir" }), "update-1.0.2.deb"), content)
      ;(updater as any).downloadedUpdateHelper = downloaded
      return downloaded
    }

    beforeEach(() => {
      vi.spyOn(updater as any, "isRunningAsRoot").mockReturnValue(false)
      vi.spyOn(updater as any, "hasCommand").mockImplementation((...args: unknown[]) => args[0] === "dpkg")
      // independent of where the test machine has its elevation helpers and package managers
      pkexecOnly(updater)
      vi.spyOn(updater as any, "resolveTrustedCommand").mockImplementation((...args: unknown[]) => `/usr/bin/${args[0] as string}`)
    })

    it("runs the checked install with pkexec as argv, without a shell, and gives it the package on stdin", async ({ tmpDir }) => {
      await setDownloadedPackage(tmpDir, "deb package")
      const stdin: string[] = []
      const spawnAsyncLog = vi.spyOn(updater as unknown as AsyncSpawn, "spawnAsyncLog").mockImplementation(async (...args: unknown[]) => {
        stdin.push(readFileSync(args[4] as number, "utf8"))
      })

      expect(await (updater as any).doInstallAsync(options)).toBe(true)

      // the package path is not on the command line: root reads the package from stdin and installs its checked copy; pkexec
      // itself is the one of the system directories
      expect(spawnAsyncLog.mock.calls).toEqual([
        ["/usr/bin/pkexec", ["--disable-internal-agent", ...checkedInstallArgs("deb package", "deb", "/usr/bin/dpkg", "-i")], {}, false, expect.any(Number)],
      ])
      expect(stdin).toEqual(["deb package"])
    })

    it("runs the checked install with the sudo of the system directories as argv, without a shell", async ({ tmpDir }) => {
      await setDownloadedPackage(tmpDir)
      // no graphical helper: sudo, which resolveTrustedCommand finds as /usr/bin/sudo
      vi.spyOn(updater as any, "findTrustedCommand").mockReturnValue(null)
      const spawnAsyncLog = vi.spyOn(updater as any, "spawnAsyncLog").mockResolvedValue(undefined)

      expect(await (updater as any).doInstallAsync(options)).toBe(true)

      expect(spawnAsyncLog.mock.calls).toEqual([["/usr/bin/sudo", checkedInstallArgs("package", "deb", "/usr/bin/dpkg", "-i"), {}, false, expect.any(Number)]])
    })

    it("closes the package once the install ended", async ({ tmpDir }) => {
      await setDownloadedPackage(tmpDir)
      const fds: number[] = []
      vi.spyOn(updater as unknown as AsyncSpawn, "spawnAsyncLog").mockImplementation(async (...args: unknown[]) => {
        fds.push(args[4] as number)
        throw exitError("/usr/bin/pkexec", 65)
      })
      vi.spyOn(updater as any, "dispatchError").mockReturnValue(undefined)

      expect(await (updater as any).doInstallAsync(options)).toBe(false)

      expect(fds).toHaveLength(1)
      expect(() => fstatSync(fds[0])).toThrow(expect.objectContaining({ code: "EBADF" }))
    })

    it("reports a package manager that is not in the system directories with a link to the migration guide", async ({ tmpDir }) => {
      await setDownloadedPackage(tmpDir)
      // the real resolveTrustedCommand, with the system directories of pkexecOnly, which hold no package manager
      vi.spyOn(updater as any, "resolveTrustedCommand").mockRestore()
      const spawnAsyncLog = vi.spyOn(updater as any, "spawnAsyncLog").mockResolvedValue(undefined)
      const dispatchError = vi.spyOn(updater as any, "dispatchError").mockReturnValue(undefined)

      expect(await (updater as any).doInstallAsync({ isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false })).toBe(false)

      expect(spawnAsyncLog).not.toHaveBeenCalled()
      expect(dispatchError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: `apt-get not found in /usr/sbin:/usr/bin:/sbin:/bin: electron-updater runs elevation helpers and package managers only from these directories, not from elsewhere in PATH. See ${UPDATE_ELEVATION_DOCS}`,
          code: "ERR_UPDATER_ELEVATION_COMMAND_NOT_FOUND",
        })
      )
    })

    it("says once per updater that a wrapped helper runs the package manager in a clean environment", async () => {
      setRawPath("/tmp/update-1.0.2.deb")
      vi.spyOn(updater as any, "determineSudoCommand").mockReturnValue("/usr/bin/kdesudo")
      vi.spyOn(updater as any, "spawnAsyncLog").mockResolvedValue(undefined)
      const warn = vi.fn()
      updater.logger = { info() {}, warn, error() {} }

      expect(await (updater as any).doInstallAsync({ isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false })).toBe(true)
      expect(await (updater as any).doInstallAsync({ isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false })).toBe(true)

      expect(warn.mock.calls).toEqual([
        [
          `electron-updater runs the package manager under kdesudo by its absolute path in a clean environment (env -i, PATH=/usr/sbin:/usr/bin:/sbin:/bin), so the app's environment variables, proxy settings included, do not reach it; configure a proxy the package manager needs in its system configuration. See ${UPDATE_ELEVATION_DOCS}`,
        ],
      ])
    })

    it("keeps the wrapped command string and the escaped path for helpers that cannot take argv", async () => {
      setRawPath("/tmp/a b/update-1.0.2.deb")
      vi.spyOn(updater as any, "determineSudoCommand").mockReturnValue("kdesudo")
      const spawnAsyncLog = vi.spyOn(updater as any, "spawnAsyncLog").mockResolvedValue(undefined)

      await (updater as any).doInstallAsync({ isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false })

      // kdesudo takes a single command string, so the bash wrapper, the shell and the escaping stay, and nothing is passed on
      // stdin; dpkg is resolved in the system directories and runs in a clean environment
      expect(spawnAsyncLog).toHaveBeenCalledWith(
        "kdesudo",
        ["--comment", expect.any(String), "-c", ...cleanRootShell, `'/usr/bin/dpkg -i /tmp/a\\ b/update-1.0.2.deb'"`],
        {},
        true,
        undefined
      )
    })

    it("resolves the elevation helper once per install, for every command of the plan", async ({ tmpDir }) => {
      await setDownloadedPackage(tmpDir)
      const determineSudoCommand = vi.spyOn(updater as any, "determineSudoCommand")
      // dpkg fails: the checked install's exit code for a failing package manager
      const spawnAsyncLog = vi
        .spyOn(updater as any, "spawnAsyncLog")
        .mockRejectedValueOnce(exitError("/usr/bin/pkexec", 70))
        .mockResolvedValue(undefined)

      await (updater as any).doInstallAsync({ isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false })

      // dpkg, then the apt-get repair: two privileged commands, one helper resolution
      expect(spawnAsyncLog).toHaveBeenCalledTimes(2)
      expect(determineSudoCommand).toHaveBeenCalledTimes(1)
    })

    it("does not run a command that is not in the system directories", async ({ tmpDir }) => {
      await setDownloadedPackage(tmpDir)
      vi.spyOn(updater as any, "resolveTrustedCommand").mockImplementation((...args: unknown[]) => {
        throw new Error(`${args[0] as string} not found in /usr/sbin:/usr/bin:/sbin:/bin`)
      })
      const spawnAsyncLog = vi.spyOn(updater as any, "spawnAsyncLog").mockResolvedValue(undefined)
      const dispatchError = vi.spyOn(updater as any, "dispatchError").mockReturnValue(undefined)

      expect(await (updater as any).doInstallAsync({ isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false })).toBe(false)
      expect(spawnAsyncLog).not.toHaveBeenCalled()
      // like the wrapped form's `command not found`, a missing dpkg leads to the apt-get repair, which is not found either
      expect(dispatchError).toHaveBeenCalledWith(expect.objectContaining({ message: "apt-get not found in /usr/sbin:/usr/bin:/sbin:/bin" }))
    })

    it.each(["gksudo", "kdesudo", "beesu"])("does not run %s with a command that is not in the system directories", async helper => {
      setRawPath("/tmp/update-1.0.2.deb")
      vi.spyOn(updater as any, "determineSudoCommand").mockReturnValue(helper)
      vi.spyOn(updater as any, "resolveTrustedCommand").mockImplementation((...args: unknown[]) => {
        throw new Error(`${args[0] as string} not found in /usr/sbin:/usr/bin:/sbin:/bin`)
      })
      const spawnAsyncLog = vi.spyOn(updater as any, "spawnAsyncLog").mockResolvedValue(undefined)
      const dispatchError = vi.spyOn(updater as any, "dispatchError").mockReturnValue(undefined)

      expect(await (updater as any).doInstallAsync({ isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false })).toBe(false)
      // the root shell would otherwise look dpkg up in the user's PATH
      expect(spawnAsyncLog).not.toHaveBeenCalled()
      expect(dispatchError).toHaveBeenCalledWith(expect.objectContaining({ message: "apt-get not found in /usr/sbin:/usr/bin:/sbin:/bin" }))
    })

    it("never falls back to the blocking spawnSync path", async ({ tmpDir }) => {
      await setDownloadedPackage(tmpDir)
      const spawnSyncLog = vi.spyOn(updater as any, "spawnSyncLog").mockReturnValue("")
      vi.spyOn(updater as any, "spawnAsyncLog").mockResolvedValue(undefined)

      await (updater as any).doInstallAsync({ isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false })

      // only the non-privileged `command -v` probes may be synchronous
      const privileged = spawnSyncLog.mock.calls.filter(([cmd]) => cmd !== "command")
      expect(privileged).toEqual([])
    })

    it("repairs dependencies with apt-get when dpkg fails, as a separate authenticated command", async ({ tmpDir }) => {
      await setDownloadedPackage(tmpDir)
      // first call is the checked install of dpkg, which fails (70), second is the apt-get repair, which takes no package
      const spawnAsyncLog = vi
        .spyOn(updater as any, "spawnAsyncLog")
        .mockRejectedValueOnce(exitError("/usr/bin/pkexec", 70))
        .mockResolvedValue(undefined)

      await (updater as any).doInstallAsync({ isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false })

      expect(spawnAsyncLog.mock.calls.map(([, argv, , , stdin]: any) => [argv.slice(1), typeof stdin])).toEqual([
        [checkedInstallArgs("package", "deb", "/usr/bin/dpkg", "-i"), "number"],
        [["/usr/bin/apt-get", "install", "-f", "-y"], "undefined"],
      ])
    })

    it("reports the failure instead of relaunching when every command fails", async ({ tmpDir }) => {
      await setDownloadedPackage(tmpDir)
      vi.spyOn(updater as any, "spawnAsyncLog").mockRejectedValue(exitError("/usr/bin/pkexec", 70))
      const dispatchError = vi.spyOn(updater as any, "dispatchError").mockReturnValue(undefined)
      const relaunch = vi.spyOn((updater as any).app, "relaunch")

      const installed = await (updater as any).doInstallAsync({ isSilent: true, isForceRunAfter: true, isAdminRightsRequired: false })

      expect(installed).toBe(false)
      expect(dispatchError).toHaveBeenCalled()
      expect(relaunch).not.toHaveBeenCalled()
    })

    it("relaunches after a successful install when isForceRunAfter is set", async ({ tmpDir }) => {
      await setDownloadedPackage(tmpDir)
      vi.spyOn(updater as any, "spawnAsyncLog").mockResolvedValue(undefined)
      const relaunch = vi.spyOn((updater as any).app, "relaunch")

      const installed = await (updater as any).doInstallAsync({ isSilent: true, isForceRunAfter: true, isAdminRightsRequired: false })

      expect(installed).toBe(true)
      expect(relaunch).toHaveBeenCalledTimes(1)
    })

    it("reports an unsupported package manager override instead of running anything", async () => {
      setRawPath("/tmp/update-1.0.2.deb")
      process.env.ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER = "zypper"
      vi.spyOn(updater as any, "hasCommand").mockReturnValue(true)
      const spawnAsyncLog = vi.spyOn(updater as any, "spawnAsyncLog").mockResolvedValue(undefined)
      const dispatchError = vi.spyOn(updater as any, "dispatchError").mockReturnValue(undefined)

      const installed = await (updater as any).doInstallAsync({ isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false })

      expect(installed).toBe(false)
      expect(spawnAsyncLog).not.toHaveBeenCalled()
      expect(dispatchError).toHaveBeenCalledWith(expect.objectContaining({ message: "Package manager zypper not supported" }))
    })

    it("refreshes the pacman database and retries, like the synchronous path", async ({ tmpDir }) => {
      const pacman = new PacmanUpdater(null, stubApp)
      pacman.logger = new NoOpLogger()
      ;(pacman as any).downloadedUpdateHelper = await downloadedPackage(path.join(await tmpDir.getTempDir({ prefix: "pending" }), "update-1.0.2.pacman"))
      vi.spyOn(pacman as any, "isRunningAsRoot").mockReturnValue(true)
      vi.spyOn(pacman as any, "resolveTrustedCommand").mockImplementation((...args: unknown[]) => `/usr/bin/${String(args[0])}`)
      const spawnAsyncLog = vi
        .spyOn(pacman as any, "spawnAsyncLog")
        .mockRejectedValueOnce(exitError("/bin/sh", 70))
        .mockResolvedValue(undefined)

      const installed = await (pacman as any).doInstallAsync({ isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false })

      expect(installed).toBe(true)
      // running as root: no helper, argv without a shell, and the package through the checked install
      const [sh, ...checkedArgs] = checkedInstallArgs("package", "pacman", "/usr/bin/pacman", "-U", "--noconfirm")
      expect(spawnAsyncLog.mock.calls).toEqual([
        [sh, checkedArgs, {}, false, expect.any(Number)],
        ["/usr/bin/pacman", ["-Sy", "--noconfirm"], {}, false, undefined],
        [sh, checkedArgs, {}, false, expect.any(Number)],
      ])
    })

    // the plan's commands get the package the install took when it started, so a download that moves the download helper
    // while the -Sy prompt is open (a newer update, or a failed download that clears it) cannot make the retry install another file
    it.for([
      {
        title: "a newer update",
        change: (helper: any, newer: string) => {
          helper.file = newer
          helper.verifiedChecksum = { algorithm: "sha512", digest: sha512Hex("newer") }
        },
      },
      {
        title: "a download that clears the helper",
        change: (helper: any, _newer: string) => {
          helper.file = null
          helper.verifiedChecksum = null
        },
      },
    ])("keeps the pacman retry checked when $title moves the download helper during the retry", async ({ change }, { tmpDir }) => {
      const pacman = new PacmanUpdater(null, stubApp)
      pacman.logger = new NoOpLogger()
      const pending = await tmpDir.getTempDir({ prefix: "pending" })
      const helper = await downloadedPackage(path.join(pending, "update-1.0.2.pacman"))
      ;(pacman as any).downloadedUpdateHelper = helper
      vi.spyOn(pacman as any, "isRunningAsRoot").mockReturnValue(false)
      pkexecOnly(pacman)
      vi.spyOn(pacman as any, "resolveTrustedCommand").mockImplementation((...args: unknown[]) => `/usr/bin/${String(args[0])}`)
      const spawnAsyncLog = vi
        .spyOn(pacman as unknown as AsyncSpawn, "spawnAsyncLog")
        .mockRejectedValueOnce(exitError("/usr/bin/pkexec", 70))
        .mockImplementationOnce(() => {
          change(helper, path.join(pending, "update-1.0.3.pacman"))
          return Promise.resolve()
        })
        .mockResolvedValue(undefined)

      expect(await (pacman as any).doInstallAsync({ isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false })).toBe(true)

      const checked = ["--disable-internal-agent", ...checkedInstallArgs("package", "pacman", "/usr/bin/pacman", "-U", "--noconfirm")]
      expect(spawnAsyncLog.mock.calls).toEqual([
        ["/usr/bin/pkexec", checked, {}, false, expect.any(Number)],
        ["/usr/bin/pkexec", ["--disable-internal-agent", "/usr/bin/pacman", "-Sy", "--noconfirm"], {}, false, undefined],
        ["/usr/bin/pkexec", checked, {}, false, expect.any(Number)],
      ])
    })
  })

  describe("quitAndInstall with the async install", () => {
    function prepareDownloadedUpdate() {
      updater.logger = { info() {}, warn() {}, error: vi.fn() }
      ;(updater as any).downloadedUpdateHelper = { verifyDownloadedFilesSync: () => null, file: "/tmp/update-1.0.2.deb", downloadedFileInfo: { isAdminRightsRequired: false } }
    }

    const flush = () => new Promise(resolve => setImmediate(resolve))

    it("does not quit before the install finished", async () => {
      prepareDownloadedUpdate()
      let finishInstall: (isInstalled: boolean) => void = () => {}
      vi.spyOn(updater as any, "doInstallAsync").mockReturnValue(new Promise<boolean>(resolve => (finishInstall = resolve)))
      const quit = vi.spyOn((updater as any).app, "quit")

      updater.quitAndInstall({ isSilent: true })
      await flush()

      expect(quit).not.toHaveBeenCalled()
      expect((updater as any).quitAndInstallCalled).toBe(true)

      finishInstall(false)
      await flush()
      expect(quit).not.toHaveBeenCalled()
      expect((updater as any).quitAndInstallCalled).toBe(false)
    })

    it("is not left stuck when reporting the install failure throws", async () => {
      prepareDownloadedUpdate()
      vi.spyOn(updater as any, "doInstallAsync").mockRejectedValue(new Error("boom"))
      // an "error" listener that throws makes dispatchError throw, which installAsync cannot catch
      vi.spyOn(updater as any, "dispatchError").mockImplementation(() => {
        throw new Error("error listener failure")
      })
      const quit = vi.spyOn((updater as any).app, "quit")

      updater.quitAndInstall({ isSilent: true })
      await flush()

      expect(quit).not.toHaveBeenCalled()
      expect((updater as any).quitAndInstallCalled).toBe(false)
      expect(updater.logger?.error).toHaveBeenCalledWith(expect.stringContaining("Cannot install update"))
    })
  })

  describe("on-quit install", () => {
    const options = { isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false }

    function prepareDownloadedUpdate(rawPath: string) {
      ;(updater as any).downloadedUpdateHelper = { verifyDownloadedFilesSync: () => null, file: rawPath, downloadedFileInfo: { isAdminRightsRequired: false } }
    }

    /** A verified update whose package is a real file, which pkexec and sudo get on stdin. */
    async function prepareDownloadedPackage(tmpDir: TmpDir) {
      ;(updater as any).downloadedUpdateHelper = await downloadedPackage(path.join(await tmpDir.getTempDir({ prefix: "pending dir" }), "update-1.0.2.deb"))
    }

    function quitHandlerOf(target: DebUpdater): (exitCode: number) => void {
      let handler: ((exitCode: number) => void) | null = null
      ;(target as any).app = {
        ...stubApp,
        onQuit: (it: (exitCode: number) => void) => {
          handler = it
        },
      }
      ;(target as any).addQuitHandler()
      if (handler == null) {
        throw new Error("no quit handler registered")
      }
      return handler
    }

    beforeEach(() => {
      updater.logger = new NoOpLogger()
      vi.spyOn(updater as any, "isRunningAsRoot").mockReturnValue(false)
      vi.spyOn(updater as any, "hasCommand").mockImplementation((...args: unknown[]) => args[0] === "dpkg")
      pkexecOnly(updater)
      vi.spyOn(updater as any, "resolveTrustedCommand").mockImplementation((...args: unknown[]) => `/usr/bin/${args[0] as string}`)
    })

    it("runs the checked install with pkexec as argv when the app quits, without a shell, and gives it the package on stdin", async ({ tmpDir }) => {
      await prepareDownloadedPackage(tmpDir)
      const stdin: string[] = []
      const spawnSyncLog = vi.spyOn(updater as any, "spawnSyncLog").mockImplementation((...args: unknown[]) => {
        if (args[0] !== "command") {
          stdin.push(readFileSync(args[4] as number, "utf8"))
        }
        return ""
      })
      const doInstall = vi.spyOn(updater as any, "doInstall")

      quitHandlerOf(updater)(0)

      // the quit handler cannot await: the install stays synchronous, so the app exits only once pkexec returned
      expect(doInstall).toHaveBeenCalledTimes(1)
      const privileged = spawnSyncLog.mock.calls.filter(([cmd]) => cmd !== "command")
      expect(privileged).toEqual([["/usr/bin/pkexec", ["--disable-internal-agent", ...checkedInstallArgs("package", "deb", "/usr/bin/dpkg", "-i")], {}, false, expect.any(Number)]])
      expect(stdin).toEqual(["package"])
    })

    it("closes the package once the install ended", async ({ tmpDir }) => {
      await prepareDownloadedPackage(tmpDir)
      const fds: number[] = []
      vi.spyOn(updater as any, "spawnSyncLog").mockImplementation((...args: unknown[]) => {
        if (args[0] === "command") {
          return ""
        }
        fds.push(args[4] as number)
        throw exitError("/usr/bin/pkexec", 65)
      })
      vi.spyOn(updater as any, "dispatchError").mockReturnValue(undefined)

      expect((updater as any).doInstall(options)).toBe(false)

      expect(fds).toHaveLength(1)
      expect(() => fstatSync(fds[0])).toThrow(expect.objectContaining({ code: "EBADF" }))
    })

    it("spawns exactly what the async install spawns, for every command of the plan", async ({ tmpDir }) => {
      await prepareDownloadedPackage(tmpDir)
      // the checked install of dpkg fails (70), so the apt-get repair runs
      const spawnSyncLog = vi.spyOn(updater as any, "spawnSyncLog").mockImplementation((...args: unknown[]) => {
        if (args[0] !== "command" && (args[1] as string[]).includes("-i")) {
          throw exitError("/usr/bin/pkexec", 70)
        }
        return ""
      })
      const spawnAsyncLog = vi
        .spyOn(updater as any, "spawnAsyncLog")
        .mockRejectedValueOnce(exitError("/usr/bin/pkexec", 70))
        .mockResolvedValue(undefined)

      expect((updater as any).doInstall(options)).toBe(true)
      expect(await (updater as any).doInstallAsync(options)).toBe(true)

      // each install opens the package itself, so the descriptors differ
      const withoutFd = (calls: unknown[][]) => calls.map(([cmd, argv, env, useShell, stdin]) => [cmd, argv, env, useShell, typeof stdin])
      const privileged = spawnSyncLog.mock.calls.filter(([cmd]) => cmd !== "command")
      expect(privileged).toHaveLength(2)
      expect(withoutFd(privileged)).toEqual(withoutFd(spawnAsyncLog.mock.calls))
    })

    it("keeps the wrapped command string and the escaped path for helpers that cannot take argv", () => {
      prepareDownloadedUpdate("/tmp/a b/update-1.0.2.deb")
      vi.spyOn(updater as any, "determineSudoCommand").mockReturnValue("kdesudo")
      const spawnSyncLog = vi.spyOn(updater as any, "spawnSyncLog").mockReturnValue("")

      expect((updater as any).doInstall(options)).toBe(true)

      expect(spawnSyncLog.mock.calls.filter(([cmd]) => cmd !== "command")).toEqual([
        ["kdesudo", ["--comment", expect.any(String), "-c", ...cleanRootShell, `'/usr/bin/dpkg -i /tmp/a\\ b/update-1.0.2.deb'"`], {}, true, undefined],
      ])
    })

    it("bounds root's copy by the verified size, not by the size of the file at the package's path", async ({ tmpDir }) => {
      await prepareDownloadedPackage(tmpDir)
      const helper = (updater as any).downloadedUpdateHelper
      helper.verifiedSize = Buffer.byteLength("package")
      // a larger file in the package's place: root reads at most one byte more than the verified size
      await writeFile(helper.file, "package, and a lot more")
      const spawnSyncLog = vi.spyOn(updater as any, "spawnSyncLog").mockReturnValue("")

      expect((updater as any).doInstall(options)).toBe(true)

      expect(spawnSyncLog.mock.calls.filter(([cmd]) => cmd !== "command").map(([, args]) => args)).toEqual([
        ["--disable-internal-agent", ...checkedInstallArgs("package", "deb", "/usr/bin/dpkg", "-i")],
      ])
    })

    it("runs the checked install with /bin/sh as argv, without a helper, when running as root, and gives it the package on stdin", async ({ tmpDir }) => {
      await prepareDownloadedPackage(tmpDir)
      vi.spyOn(updater as any, "isRunningAsRoot").mockReturnValue(true)
      const spawnSyncLog = vi.spyOn(updater as any, "spawnSyncLog").mockReturnValue("")

      expect((updater as any).doInstall(options)).toBe(true)

      const [sh, ...shArgs] = checkedInstallArgs("package", "deb", "/usr/bin/dpkg", "-i")
      expect(spawnSyncLog.mock.calls.filter(([cmd]) => cmd !== "command")).toEqual([[sh, shArgs, {}, false, expect.any(Number)]])
    })

    it("does not run a command that is not in the system directories", async ({ tmpDir }) => {
      await prepareDownloadedPackage(tmpDir)
      vi.spyOn(updater as any, "resolveTrustedCommand").mockImplementation((...args: unknown[]) => {
        throw new Error(`${args[0] as string} not found in /usr/sbin:/usr/bin:/sbin:/bin`)
      })
      const spawnSyncLog = vi.spyOn(updater as any, "spawnSyncLog").mockReturnValue("")
      const dispatchError = vi.spyOn(updater as any, "dispatchError").mockReturnValue(undefined)

      expect((updater as any).doInstall(options)).toBe(false)
      expect(spawnSyncLog.mock.calls.filter(([cmd]) => cmd !== "command")).toEqual([])
      expect(dispatchError).toHaveBeenCalledWith(expect.objectContaining({ message: "apt-get not found in /usr/sbin:/usr/bin:/sbin:/bin" }))
    })
  })

  describe("an elevation the user refused", () => {
    const options = { isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false }

    /**
     * Installs a package with dpkg, elevated by `helper`, synchronously (on quit) or asynchronously; every privileged command
     * fails with `exitCode`. Returns the privileged commands run, the errors dispatched and the download helper.
     */
    async function install(tmpDir: TmpDir, mode: "sync" | "async", exitCode: number | null, helper = "pkexec") {
      const downloaded = await downloadedPackage(path.join(await tmpDir.getTempDir({ prefix: "pending" }), "update-1.0.2.deb"))
      ;(updater as any).downloadedUpdateHelper = downloaded
      vi.spyOn(updater as any, "determineSudoCommand").mockReturnValue(helper)
      const spawnSyncLog = vi.spyOn(updater as any, "spawnSyncLog").mockImplementation((...args: unknown[]) => {
        const [cmd] = args
        if (cmd === "command") {
          return ""
        }
        throw exitError(String(cmd), exitCode)
      })
      const spawnAsyncLog = vi.spyOn(updater as any, "spawnAsyncLog").mockRejectedValue(exitError(helper, exitCode))
      const dispatchError = vi.spyOn(updater as any, "dispatchError").mockReturnValue(undefined)
      const installed = mode === "sync" ? (updater as any).doInstall(options) : await (updater as any).doInstallAsync(options)
      const calls = mode === "sync" ? spawnSyncLog.mock.calls.filter(([cmd]) => cmd !== "command") : spawnAsyncLog.mock.calls
      const privileged = calls.map(([, argv]) => (Array.isArray(argv) ? argv.map(String) : []))
      return { installed, privileged, dispatchError, downloaded }
    }

    beforeEach(() => {
      updater.logger = new NoOpLogger()
      vi.spyOn(updater as any, "isRunningAsRoot").mockReturnValue(false)
      vi.spyOn(updater as any, "hasCommand").mockImplementation((...args: unknown[]) => args[0] === "dpkg")
      vi.spyOn(updater as any, "resolveTrustedCommand").mockImplementation((...args: unknown[]) => `/usr/bin/${String(args[0])}`)
    })

    describe.each(["sync", "async"] as const)("%s install", mode => {
      it.for([
        [126, "the authentication dialog was dismissed"],
        [127, "authorization was not obtained"],
      ] as const)("stops at pkexec exit code %i, without the apt-get repair, and reports it once", async ([exitCode, reason], { tmpDir }) => {
        const { installed, privileged, dispatchError } = await install(tmpDir, mode, exitCode)

        expect(installed).toBe(false)
        // a second authentication dialog for the repair would follow the dismissed one
        expect(privileged).toEqual([["--disable-internal-agent", ...checkedInstallArgs("package", "deb", "/usr/bin/dpkg", "-i")]])
        expect(dispatchError).toHaveBeenCalledTimes(1)
        const [[error]] = dispatchError.mock.calls
        expect(error).toBeInstanceOf(ElevationDeniedError)
        expect(error).toMatchObject({ exitCode, message: `Command pkexec exited with code ${exitCode} (${reason}), the update is not installed` })
      })

      it("repairs with apt-get when dpkg itself fails under pkexec (the checked install's exit code 70)", async ({ tmpDir }) => {
        const { installed, privileged, dispatchError } = await install(tmpDir, mode, 70)

        expect(installed).toBe(false)
        expect(privileged.map(argv => argv.slice(1))).toEqual([checkedInstallArgs("package", "deb", "/usr/bin/dpkg", "-i"), ["/usr/bin/apt-get", "install", "-f", "-y"]])
        expect(dispatchError).toHaveBeenCalledTimes(1)
        expect(dispatchError.mock.calls[0][0]).not.toBeInstanceOf(ElevationDeniedError)
      })

      it("repairs with apt-get when dpkg itself fails under sudo", async ({ tmpDir }) => {
        const { privileged, dispatchError } = await install(tmpDir, mode, 70, "sudo")

        expect(privileged).toHaveLength(2)
        expect(dispatchError.mock.calls[0][0]).not.toBeInstanceOf(CheckedInstallError)
      })

      // the wrapped helpers run dpkg without the checked install, and their 126 and 127 are /bin/bash's; they take only a POSIX installer
      // path, which a temp dir on Windows is not
      it.skipIf(process.platform === "win32").for([
        ["gksudo", 126],
        ["kdesudo", 127],
        ["beesu", 127],
      ] as const)("keeps the apt-get repair with %s, whose exit code %i cannot tell a refusal from a failed command", async ([helper, exitCode], { tmpDir }) => {
        const { privileged, dispatchError } = await install(tmpDir, mode, exitCode, helper)

        expect(privileged).toHaveLength(2)
        expect(dispatchError.mock.calls[0][0]).not.toBeInstanceOf(ElevationDeniedError)
      })

      it("keeps the apt-get repair when running as root, where the checked install ends a failing dpkg with 70", async ({ tmpDir }) => {
        vi.spyOn(updater as any, "isRunningAsRoot").mockReturnValue(true)
        const { privileged, dispatchError } = await install(tmpDir, mode, 70)

        expect(privileged).toHaveLength(2)
        expect(dispatchError.mock.calls[0][0]).not.toBeInstanceOf(ElevationDeniedError)
      })
    })

    it("stops the pacman retry as well", async ({ tmpDir }) => {
      const pacman = new PacmanUpdater(null, stubApp)
      pacman.logger = new NoOpLogger()
      ;(pacman as any).downloadedUpdateHelper = await downloadedPackage(path.join(await tmpDir.getTempDir({ prefix: "pending" }), "update-1.0.2.pacman"))
      vi.spyOn(pacman as any, "isRunningAsRoot").mockReturnValue(false)
      vi.spyOn(pacman as any, "determineSudoCommand").mockReturnValue("pkexec")
      vi.spyOn(pacman as any, "resolveTrustedCommand").mockImplementation((...args: unknown[]) => `/usr/bin/${String(args[0])}`)
      const spawnAsyncLog = vi.spyOn(pacman as any, "spawnAsyncLog").mockRejectedValue(exitError("pkexec", 126))
      const dispatchError = vi.spyOn(pacman as any, "dispatchError").mockReturnValue(undefined)

      expect(await (pacman as any).doInstallAsync(options)).toBe(false)
      expect(spawnAsyncLog).toHaveBeenCalledTimes(1)
      expect(dispatchError).toHaveBeenCalledWith(expect.any(ElevationDeniedError))
    })
  })

  describe("a checked install that does not get to a failing package manager", () => {
    const options = { isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false }

    /** Installs a package with dpkg through `helper`; the checked install fails with `failure`. */
    async function install(tmpDir: TmpDir, mode: "sync" | "async", failure: unknown, helper = "pkexec") {
      const downloaded = await downloadedPackage(path.join(await tmpDir.getTempDir({ prefix: "pending" }), "update-1.0.2.deb"))
      ;(updater as any).downloadedUpdateHelper = downloaded
      vi.spyOn(updater as any, "determineSudoCommand").mockReturnValue(helper)
      const spawnSyncLog = vi.spyOn(updater as any, "spawnSyncLog").mockImplementation((...args: unknown[]) => {
        if (args[0] === "command") {
          return ""
        }
        throw failure
      })
      const spawnAsyncLog = vi.spyOn(updater as any, "spawnAsyncLog").mockRejectedValue(failure)
      const dispatchError = vi.spyOn(updater as any, "dispatchError").mockReturnValue(undefined)
      const installed = mode === "sync" ? (updater as any).doInstall(options) : await (updater as any).doInstallAsync(options)
      const privileged = mode === "sync" ? spawnSyncLog.mock.calls.filter(([cmd]) => cmd !== "command") : spawnAsyncLog.mock.calls
      return { installed, privileged, dispatchError, downloaded }
    }

    beforeEach(() => {
      updater.logger = new NoOpLogger()
      vi.spyOn(updater as any, "isRunningAsRoot").mockReturnValue(false)
      vi.spyOn(updater as any, "hasCommand").mockImplementation((...args: unknown[]) => args[0] === "dpkg")
      vi.spyOn(updater as any, "resolveTrustedCommand").mockImplementation((...args: unknown[]) => `/usr/bin/${String(args[0])}`)
    })

    describe.each(["sync", "async"] as const)("%s install", mode => {
      it("removes the downloaded update when root's copy does not have the verified checksum (65), without the apt-get repair", async ({ tmpDir }) => {
        const { installed, privileged, dispatchError, downloaded } = await install(tmpDir, mode, exitError("/usr/bin/pkexec", 65))

        expect(installed).toBe(false)
        expect(privileged).toHaveLength(1)
        expect(downloaded.clearSync).toHaveBeenCalledTimes(1)
        expect(dispatchError).toHaveBeenCalledTimes(1)
        expect(dispatchError.mock.calls[0][0]).toMatchObject({
          code: "ERR_UPDATER_UPDATE_FILE_CHANGED",
          message: `The downloaded update is not installed: the package root read after the authentication prompt does not have the checksum the update was verified with. It is removed and will be downloaded again on the next update check. See ${CHECKED_INSTALL_DOCS}`,
        })
      })

      it("reports a missing sha512sum (69) as a command that is not found, and keeps the downloaded update", async ({ tmpDir }) => {
        const { privileged, dispatchError, downloaded } = await install(tmpDir, mode, exitError("/usr/bin/pkexec", 69))

        expect(privileged).toHaveLength(1)
        expect(downloaded.clearSync).not.toHaveBeenCalled()
        expect(dispatchError.mock.calls[0][0]).toMatchObject({
          code: "ERR_UPDATER_ELEVATION_COMMAND_NOT_FOUND",
          message: `Command /usr/bin/pkexec exited with code 69: the update is not installed, root checks the package with sha512sum or sha256sum, and could not find it in /usr/sbin:/usr/bin:/sbin:/bin. See ${CHECKED_INSTALL_DOCS}`,
        })
      })

      it.for([
        ["pkexec", 73, "root could not copy the package into a new directory in /var/tmp, or hash the copy (is the disk full?)"],
        ["pkexec", 74, "it was interrupted before the package manager ran"],
        // sudo after a failed authentication (a wrong password, or no terminal to ask for one), or with sudoers rules that do not allow /bin/sh
        [
          "sudo",
          1,
          "sudo did not run the install: the authentication failed, or sudoers does not let the user run /bin/sh. Without a terminal, sudo can ask for the password only through an askpass helper, named by SUDO_ASKPASS in the app's environment or by /etc/sudo.conf (sudo-rs uses one only with -A, which electron-updater does not pass); with pkexec and a polkit authentication agent, the update gets a graphical authentication prompt",
        ],
        // a code that is neither pkexec's refusal nor the script's, and one sudo does not end with itself
        ["pkexec", 1, "the elevation helper did not run the install"],
        ["sudo", 2, "the elevation helper did not run the install"],
      ] as const)("stops at %s exit code %s without the apt-get repair, and keeps the downloaded update", async ([helper, exitCode, reason], { tmpDir }) => {
        const { installed, privileged, dispatchError, downloaded } = await install(tmpDir, mode, exitError(`/usr/bin/${helper}`, exitCode), helper)

        expect(installed).toBe(false)
        expect(privileged).toHaveLength(1)
        expect(downloaded.clearSync).not.toHaveBeenCalled()
        expect(dispatchError).toHaveBeenCalledTimes(1)
        const [[error]] = dispatchError.mock.calls
        expect(error).toBeInstanceOf(CheckedInstallError)
        expect(error).toMatchObject({ message: `Command /usr/bin/${helper} exited with code ${exitCode}: the update is not installed, ${reason}. See ${CHECKED_INSTALL_DOCS}` })
      })

      // the script traps no KILL or QUIT, and a user can kill sudo: the package manager it started can still finish the install
      it.for(["pkexec", "sudo"])(
        "stops at %s killed by a signal without the apt-get repair, keeps the downloaded update, and says the outcome is not known",
        async (helper, { tmpDir }) => {
          const failure = new CommandExitError(`Command /usr/bin/${helper} exited with code null, signal SIGKILL`, `/usr/bin/${helper}`, null, "SIGKILL")
          const { installed, privileged, dispatchError, downloaded } = await install(tmpDir, mode, failure, helper)

          expect(installed).toBe(false)
          expect(privileged).toHaveLength(1)
          expect(downloaded.clearSync).not.toHaveBeenCalled()
          expect(dispatchError).toHaveBeenCalledTimes(1)
          const [[error]] = dispatchError.mock.calls
          expect(error).toBeInstanceOf(CheckedInstallError)
          expect(error).toMatchObject({
            exitCode: null,
            message: `Command /usr/bin/${helper} exited with code null, signal SIGKILL: the elevation helper was stopped by a signal, so it is not known whether the update was installed. See ${CHECKED_INSTALL_DOCS}`,
          })
        }
      )

      it("stops without the apt-get repair when the elevation helper cannot be started", async ({ tmpDir }) => {
        const { privileged, dispatchError } = await install(tmpDir, mode, Object.assign(new Error("spawn /usr/bin/pkexec EACCES"), { code: "EACCES" }))

        expect(privileged).toHaveLength(1)
        expect(dispatchError.mock.calls[0][0]).toBeInstanceOf(CheckedInstallError)
      })

      it("runs nothing, and no repair, when the update has no verified checksum", async ({ tmpDir }) => {
        ;(updater as any).downloadedUpdateHelper = {
          ...(await downloadedPackage(path.join(await tmpDir.getTempDir({ prefix: "pending" }), "update-1.0.2.deb"))),
          verifiedChecksum: null,
        }
        vi.spyOn(updater as any, "determineSudoCommand").mockReturnValue("pkexec")
        const spawnSyncLog = vi.spyOn(updater as any, "spawnSyncLog").mockReturnValue("")
        const spawnAsyncLog = vi.spyOn(updater as any, "spawnAsyncLog").mockResolvedValue(undefined)
        const dispatchError = vi.spyOn(updater as any, "dispatchError").mockReturnValue(undefined)

        const installed = mode === "sync" ? (updater as any).doInstall(options) : await (updater as any).doInstallAsync(options)

        expect(installed).toBe(false)
        // neither the checked install nor the apt-get repair
        expect([...spawnSyncLog.mock.calls.filter(([cmd]) => cmd !== "command"), ...spawnAsyncLog.mock.calls]).toEqual([])
        expect(dispatchError.mock.calls[0][0]).toBeInstanceOf(CheckedInstallError)
        expect(dispatchError.mock.calls[0][0]).toMatchObject({
          message: `The downloaded update is not installed: it has no verified checksum for root to check it with. See ${CHECKED_INSTALL_DOCS}`,
        })
      })

      it("closes the package and runs nothing when it cannot be read once it is open", async ({ tmpDir }) => {
        ;(updater as any).downloadedUpdateHelper = await downloadedPackage(path.join(await tmpDir.getTempDir({ prefix: "pending" }), "update-1.0.2.deb"))
        vi.spyOn(updater as any, "determineSudoCommand").mockReturnValue("pkexec")
        const spawnSyncLog = vi.spyOn(updater as any, "spawnSyncLog").mockReturnValue("")
        const spawnAsyncLog = vi.spyOn(updater as any, "spawnAsyncLog").mockResolvedValue(undefined)
        const dispatchError = vi.spyOn(updater as any, "dispatchError").mockReturnValue(undefined)
        vi.mocked(openSync).mockClear()
        vi.mocked(fstatSync).mockImplementationOnce(() => {
          throw Object.assign(new Error("EIO: i/o error, fstat"), { code: "EIO" })
        })

        const installed = mode === "sync" ? (updater as any).doInstall(options) : await (updater as any).doInstallAsync(options)

        expect(installed).toBe(false)
        expect([...spawnSyncLog.mock.calls.filter(([cmd]) => cmd !== "command"), ...spawnAsyncLog.mock.calls]).toEqual([])
        expect(dispatchError.mock.calls[0][0]).toBeInstanceOf(CheckedInstallError)
        expect(dispatchError.mock.calls[0][0]).toMatchObject({ message: expect.stringContaining("cannot be opened for the install (EIO: i/o error, fstat)") })
        const [fd] = vi.mocked(openSync).mock.results.map(result => result.value as number)
        expect(() => fstatSync(fd)).toThrow(expect.objectContaining({ code: "EBADF" }))
      })

      it("runs nothing when the downloaded package cannot be opened", async ({ tmpDir }) => {
        const pending = await tmpDir.getTempDir({ prefix: "pending" })
        ;(updater as any).downloadedUpdateHelper = { ...(await downloadedPackage(path.join(pending, "other.deb"))), file: path.join(pending, "missing.deb") }
        vi.spyOn(updater as any, "determineSudoCommand").mockReturnValue("pkexec")
        const spawnSyncLog = vi.spyOn(updater as any, "spawnSyncLog").mockReturnValue("")
        const spawnAsyncLog = vi.spyOn(updater as any, "spawnAsyncLog").mockResolvedValue(undefined)
        const dispatchError = vi.spyOn(updater as any, "dispatchError").mockReturnValue(undefined)

        const installed = mode === "sync" ? (updater as any).doInstall(options) : await (updater as any).doInstallAsync(options)

        expect(installed).toBe(false)
        expect([...spawnSyncLog.mock.calls.filter(([cmd]) => cmd !== "command"), ...spawnAsyncLog.mock.calls]).toEqual([])
        expect(dispatchError.mock.calls[0][0]).toBeInstanceOf(CheckedInstallError)
        expect(dispatchError.mock.calls[0][0]).toMatchObject({ message: expect.stringContaining(`${path.join(pending, "missing.deb")} cannot be opened for the install`) })
      })
    })
  })

  describe("an installer path the wrapped helpers cannot take", () => {
    const options = { isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false }

    // gksudo, kdesudo and beesu get the install command as one string that is parsed again (by gksu's own tokenizer, or
    // a shell): a quote in the path ends the quoting there, and the double-quoted wrapper drops the escape before ` and $
    const unsafePaths = ["/tmp/a';touch PWNED;'b.deb", "/tmp/a`touch${IFS}PWNED`b.deb", "/tmp/a;touch PWNED;b.deb", "/home/o'brien/.cache/x-updater/pending/x.deb"]

    /** Installs `rawPath` with dpkg, elevated by `helper`. Returns the privileged commands run and the errors dispatched. */
    async function install(mode: "sync" | "async", helper: string, rawPath: string) {
      ;(updater as any).downloadedUpdateHelper = { verifyDownloadedFilesSync: () => null, file: rawPath, downloadedFileInfo: { isAdminRightsRequired: false } }
      vi.spyOn(updater as any, "determineSudoCommand").mockReturnValue(helper)
      const spawnSyncLog = vi.spyOn(updater as any, "spawnSyncLog").mockReturnValue("")
      const spawnAsyncLog = vi.spyOn(updater as any, "spawnAsyncLog").mockResolvedValue(undefined)
      const dispatchError = vi.spyOn(updater as any, "dispatchError").mockReturnValue(undefined)
      const installed = mode === "sync" ? (updater as any).doInstall(options) : await (updater as any).doInstallAsync(options)
      const privileged = [...spawnSyncLog.mock.calls.filter(([cmd]) => cmd !== "command"), ...spawnAsyncLog.mock.calls]
      return { installed, privileged, dispatchError }
    }

    beforeEach(() => {
      updater.logger = new NoOpLogger()
      vi.spyOn(updater as any, "isRunningAsRoot").mockReturnValue(false)
      vi.spyOn(updater as any, "hasCommand").mockImplementation((...args: unknown[]) => args[0] === "dpkg")
      vi.spyOn(updater as any, "resolveTrustedCommand").mockImplementation((...args: unknown[]) => `/usr/bin/${String(args[0])}`)
    })

    describe.each(["sync", "async"] as const)("%s install", mode => {
      it.each(["gksudo", "kdesudo", "beesu"].flatMap(helper => unsafePaths.map(rawPath => [helper, rawPath])))(
        "does not run %s with %j, and reports why",
        async (helper, rawPath) => {
          const { installed, privileged, dispatchError } = await install(mode, helper, rawPath)

          expect(installed).toBe(false)
          expect(privileged).toEqual([])
          expect(dispatchError).toHaveBeenCalledTimes(1)
          expect(dispatchError.mock.calls[0][0]).toMatchObject({
            code: "ERR_UPDATER_UNSAFE_INSTALLER_PATH",
            message: expect.stringContaining(
              "so electron-updater does not install it. To install this update, install polkit (pkexec). See https://www.electron.build/docs/migration/v27-runtime-changes#linux-gksudo-kdesudo-and-beesu-refuse-unsafe-installer-paths"
            ),
          })
        }
      )

      // gksu's tokenizer drops the backslash before the space, so dpkg would get two arguments; how beesu parses it is not known
      it.each(["gksudo", "beesu"])("does not run %s with a space in the path", async helper => {
        const { installed, privileged, dispatchError } = await install(mode, helper, "/tmp/a b/update-1.0.2.deb")

        expect(installed).toBe(false)
        expect(privileged).toEqual([])
        expect(dispatchError.mock.calls[0][0]).toMatchObject({ code: "ERR_UPDATER_UNSAFE_INSTALLER_PATH" })
      })

      it.each([
        ["gksudo", ["--message", expect.any(String)]],
        ["beesu", []],
      ])("runs %s with letters, digits and punctuation that no parser of the command string treats specially, unchanged", async (helper, helperArgs) => {
        const rawPath = "/home/zoë/.cache/my-app-updater/pending/my_app-1.0.2+build.7,x86_64:a=b@c%d.deb"
        const { installed, privileged } = await install(mode, helper, rawPath)

        expect(installed).toBe(true)
        expect(privileged).toEqual([[helper, [...helperArgs, ...cleanRootShell, `'/usr/bin/dpkg -i ${rawPath}'"`], {}, true, undefined]])
      })

      // every UTF-8 byte of a non-ASCII character is 0x80 or above; ā (C4 81) and ™ (E2 84 A2) hold bytes that dash uses internally
      it.each([
        ["gksudo", ["--message", expect.any(String)]],
        ["kdesudo", ["--comment", expect.any(String), "-c"]],
        ["beesu", []],
      ])("runs %s with non-ASCII letters and symbols, unchanged", async (helper, helperArgs) => {
        const rawPath = "/home/zoë/.cache/acme™-updater/pending/Acme–O’Brien😀ā中.deb"
        const { installed, privileged } = await install(mode, helper, rawPath)

        expect(installed).toBe(true)
        expect(privileged).toEqual([[helper, [...helperArgs, ...cleanRootShell, `'/usr/bin/dpkg -i ${rawPath}'"`], {}, true, undefined]])
      })

      // controls (C0, DEL, C1 such as NEL), format characters (zero-width, bidi, BOM), a lone surrogate, and separators
      // (no-break and ideographic spaces, U+2028, U+2029), which a tokenizer splitting on Unicode whitespace splits on
      const refusedCharacters = ["\t", "\x01", "\x1b", "\x7f", "\u0085", "\u009b", "\u00a0", "\u3000", "\u2028", "\u2029", "\u200b", "\u202e", "\u2066", "\ufeff", "\ud800"]
      it.each(["gksudo", "kdesudo", "beesu"].flatMap(helper => refusedCharacters.map(character => [helper, character])))(
        "does not run %s with %j in the path",
        async (helper, character) => {
          const { installed, privileged, dispatchError } = await install(mode, helper, `/tmp/a${character}b.deb`)

          expect(installed).toBe(false)
          expect(privileged).toEqual([])
          expect(dispatchError.mock.calls[0][0]).toMatchObject({ code: "ERR_UPDATER_UNSAFE_INSTALLER_PATH" })
        }
      )

      it.for(["pkexec", "sudo"].flatMap(helper => unsafePaths.map(rawPath => [helper, rawPath])))(
        "gives %s the package at %j on stdin, and not its path",
        async ([helper, rawPath], { tmpDir }) => {
          // the same file name, in a real directory
          const file = path.join(await tmpDir.getTempDir({ prefix: "pending" }), path.basename(rawPath))
          const content = `package at ${rawPath}`
          const downloaded = await downloadedPackage(file, content)
          vi.spyOn(updater as any, "determineSudoCommand").mockReturnValue(helper)
          const stdin: string[] = []
          const read = (...args: unknown[]) => {
            if (args[0] !== "command") {
              stdin.push(readFileSync(args[4] as number, "utf8"))
            }
          }
          const spawnSyncLog = vi.spyOn(updater as any, "spawnSyncLog").mockImplementation((...args: unknown[]) => (read(...args), ""))
          const spawnAsyncLog = vi.spyOn(updater as unknown as AsyncSpawn, "spawnAsyncLog").mockImplementation(async (...args: unknown[]) => read(...args))
          ;(updater as any).downloadedUpdateHelper = downloaded

          const installed = mode === "sync" ? (updater as any).doInstall(options) : await (updater as any).doInstallAsync(options)

          expect(installed).toBe(true)
          const privileged = [...spawnSyncLog.mock.calls.filter(([cmd]) => cmd !== "command"), ...spawnAsyncLog.mock.calls]
          expect(privileged).toEqual([
            [helper, [...(helper === "pkexec" ? ["--disable-internal-agent"] : []), ...checkedInstallArgs(content, "deb", "/usr/bin/dpkg", "-i")], {}, false, expect.any(Number)],
          ])
          expect(stdin).toEqual([content])
        }
      )
    })

    // the command line goes through the real shells; kdesudo and the package managers are stand-ins
    describe.skipIf(process.platform === "win32")("run through the shells", () => {
      afterEach(() => {
        vi.unstubAllEnvs()
      })

      const elevationHelpers = ["pkexec", "gksudo", "kdesudo", "beesu", "sudo"]

      /**
       * A DebUpdater that installs `rawPathIn(dir)` with dpkg, elevated by kdesudo; `dir` holds the stand-ins and their log.
       * The user's PATH starts with a copy of every elevation helper that only leaves a PWNED mark in `dir` and fails, so a
       * helper spawned by name instead of the kdesudo of the system directories never reaches a real one.
       */
      async function prepare(tmpDir: TmpDir, rawPathIn: (dir: string) => string) {
        const dir = await tmpDir.getTempDir({ prefix: "wrapped-helper" })
        await mkdir(dir, { recursive: true })
        // kdesudo --comment <comment> -c <command> runs `sudo sh -c <command>`
        await writeFile(path.join(dir, "kdesudo"), `#!/bin/sh\n[ "$1" = --comment ] && [ "$3" = -c ] || exit 64\nexec sh -c "$4"\n`, { mode: 0o755 })
        // the package managers log the arguments they get, one per line, and the environment they run in
        for (const name of ["dpkg", "apt-get"]) {
          await writeFile(path.join(dir, name), `#!/bin/sh\nprintf '%s\\n' "$(basename "$0")" "$@" >> "$(dirname "$0")/commands.log"\nenv > "$(dirname "$0")/env.log"\n`, {
            mode: 0o755,
          })
        }
        const userBin = await tmpDir.getTempDir({ prefix: "user-bin" })
        await mkdir(userBin, { recursive: true })
        for (const name of elevationHelpers) {
          await writeFile(path.join(userBin, name), `#!/bin/sh\ntouch "${dir}/PWNED"\nexit 1\n`, { mode: 0o755 })
        }
        vi.stubEnv("PATH", `${userBin}${path.delimiter}${process.env.PATH ?? ""}`)
        const target = new DebUpdater(null, stubApp)
        target.logger = new NoOpLogger()
        ;(target as any).downloadedUpdateHelper = { verifyDownloadedFilesSync: () => null, file: rawPathIn(dir), downloadedFileInfo: { isAdminRightsRequired: false } }
        vi.spyOn(target as any, "isRunningAsRoot").mockReturnValue(false)
        vi.spyOn(target as any, "hasCommand").mockImplementation((...args: unknown[]) => args[0] === "dpkg")
        // the stand-ins' directory is the only system directory: the helper is its kdesudo, found there and not in PATH
        vi.spyOn(target as any, "trustedCommandDirs", "get").mockReturnValue([dir])
        const dispatchError = vi.spyOn(target as any, "dispatchError").mockReturnValue(undefined)
        const commandsRun = () => readFile(path.join(dir, "commands.log"), "utf8").catch(() => "")
        const rootEnv = () => readFile(path.join(dir, "env.log"), "utf8").catch(() => "")
        return { dir, target, dispatchError, commandsRun, rootEnv }
      }

      describe.each(["sync", "async"] as const)("%s install", mode => {
        const install = (target: DebUpdater): Promise<boolean> => (mode === "sync" ? Promise.resolve((target as any).doInstall(options)) : (target as any).doInstallAsync(options))

        it("gets dpkg a path with a space and punctuation as one argument", async ({ tmpDir }) => {
          const rawPathIn = (dir: string) => path.join(dir, "My Cache", "my_app-1.0.2+build.7,x86_64:a=b@c%d.deb")
          const { dir, target, commandsRun } = await prepare(tmpDir, rawPathIn)

          expect(await install(target)).toBe(true)
          expect(await commandsRun()).toBe(`dpkg\n-i\n${rawPathIn(dir)}\n`)
        })

        it("gets dpkg a path with non-ASCII letters and symbols as one argument, unchanged", async ({ tmpDir }) => {
          const rawPathIn = (dir: string) => path.join(dir, "Acme™ Cache", "Acme – O’Brien 😀 ā中.deb")
          const { dir, target, commandsRun } = await prepare(tmpDir, rawPathIn)

          expect(await install(target)).toBe(true)
          expect(await commandsRun()).toBe(`dpkg\n-i\n${rawPathIn(dir)}\n`)
        })

        it("does not run a command that the path carries", async ({ tmpDir }) => {
          const { dir, target, dispatchError, commandsRun } = await prepare(tmpDir, dir => `${dir}/a';touch ${dir}/PWNED;'b.deb`)

          const installed = await install(target)

          expect(await readdir(dir)).not.toContain("PWNED")
          expect(await commandsRun()).toBe("")
          expect(installed).toBe(false)
          expect(dispatchError.mock.calls[0][0]).toMatchObject({ code: "ERR_UPDATER_UNSAFE_INSTALLER_PATH" })
        })

        it("runs the dpkg of the system directories, not one in the user's PATH", async ({ tmpDir }) => {
          const { dir, target, commandsRun } = await prepare(tmpDir, dir => path.join(dir, "update-1.0.2.deb"))
          const userBin = await tmpDir.getTempDir({ prefix: "user-bin" })
          await mkdir(userBin, { recursive: true })
          await writeFile(path.join(userBin, "dpkg"), `#!/bin/sh\ntouch "${dir}/PWNED"\n`, { mode: 0o755 })
          vi.stubEnv("PATH", `${userBin}${path.delimiter}${process.env.PATH ?? ""}`)

          expect(await install(target)).toBe(true)
          expect(await readdir(dir)).not.toContain("PWNED")
          expect(await commandsRun()).toBe(`dpkg\n-i\n${path.join(dir, "update-1.0.2.deb")}\n`)
        })

        it("elevates with the kdesudo of the system directories, not with a helper in the user's PATH", async ({ tmpDir }) => {
          const { dir, target, commandsRun } = await prepare(tmpDir, dir => path.join(dir, "update-1.0.2.deb"))
          // what `command -v` finds: dpkg, and the helpers planted in the user's PATH, where, spawned by name, one would get
          // the user's password
          vi.spyOn(target as any, "hasCommand").mockImplementation((...args: unknown[]) => args[0] === "dpkg" || elevationHelpers.includes(String(args[0])))

          expect(await install(target)).toBe(true)
          expect(await readdir(dir)).not.toContain("PWNED")
          expect(await commandsRun()).toBe(`dpkg\n-i\n${path.join(dir, "update-1.0.2.deb")}\n`)
        })

        it("runs dpkg in a clean environment, with a PATH of system directories only", async ({ tmpDir }) => {
          const { dir, target, rootEnv } = await prepare(tmpDir, dir => path.join(dir, "update-1.0.2.deb"))
          // a non-interactive bash sources BASH_ENV before it runs its command
          await writeFile(path.join(dir, "bash-env"), `touch "${dir}/PWNED"\n`)
          vi.stubEnv("BASH_ENV", path.join(dir, "bash-env"))
          vi.stubEnv("ENV", path.join(dir, "bash-env"))
          vi.stubEnv("LD_LIBRARY_PATH", dir)
          vi.stubEnv("PYTHONPATH", dir)

          expect(await install(target)).toBe(true)
          expect(await readdir(dir)).not.toContain("PWNED")
          const env = (await rootEnv()).split("\n")
          expect(env).toContain("PATH=/usr/sbin:/usr/bin:/sbin:/bin")
          expect(env.filter(line => /^(BASH_ENV|ENV|LD_LIBRARY_PATH|PYTHONPATH)=/.test(line))).toEqual([])
        })
      })
    })
  })

  // the script itself, run by /bin/sh as the current user: the copy, the hash and the stand-in package manager need no root
  describe.skipIf(process.platform === "win32")("CHECKED_INSTALL_SCRIPT", () => {
    /**
     * Runs the script with stdin opened from a package with the content `actual`, checked against the checksum of `expected`.
     * The package manager is a stand-in that copies the file it is given to `installed`, notes the file's path and the listing of
     * its directory, and exits with `packageManagerExitCode`.
     */
    async function run(tmpDir: TmpDir, actual: string, options: { expected?: string; algorithm?: "sha512" | "sha256"; size?: number; packageManagerExitCode?: number } = {}) {
      const dir = await tmpDir.getTempDir({ prefix: "checked-install" })
      await mkdir(dir, { recursive: true })
      const packageFile = path.join(dir, "update-1.0.2.deb")
      await writeFile(packageFile, actual)
      const expected = options.expected ?? actual
      const algorithm = options.algorithm ?? "sha512"
      const installed = path.join(dir, "installed")
      const packageManager = [
        "/bin/sh",
        "-c",
        `cat "$1" > "$0" && printf '%s' "$1" > "$0.path" && ls -ld "$(dirname "$1")" > "$0.dir" && exit ${options.packageManagerExitCode ?? 0}`,
        installed,
      ]
      const digest = createHash(algorithm).update(expected).digest("hex")
      const fd = openSync(packageFile, "r")
      try {
        const result = spawnSync(
          "/bin/sh",
          ["-c", CHECKED_INSTALL_SCRIPT, "electron-updater", algorithm, digest, String(options.size ?? Buffer.byteLength(expected)), "update.deb", ...packageManager],
          {
            stdio: [fd, "pipe", "pipe"],
            encoding: "utf8",
          }
        )
        const read = (file: string) => readFile(file, "utf8").catch(() => null)
        return { status: result.status, stderr: result.stderr, installed: await read(installed), copy: await read(`${installed}.path`), copyDir: await read(`${installed}.dir`) }
      } finally {
        closeSync(fd)
      }
    }

    it("installs a copy of the package from a new directory in /var/tmp that only its owner can use, and removes the directory", async ({ tmpDir }) => {
      const { status, installed, copy, copyDir } = await run(tmpDir, "deb package")

      expect(status).toBe(0)
      expect(installed).toBe("deb package")
      expect(copy).toMatch(/^\/var\/tmp\/electron-updater\.[A-Za-z0-9]{10}\/update\.deb$/)
      // ls marks extended attributes (@ on macOS), an ACL (+) or a security context (.) after the mode
      expect(copyDir).toMatch(/^drwx------[@+.]? /)
      expect(existsSync(path.dirname(copy!))).toBe(false)
    })

    it("does not install a package with other content (65)", async ({ tmpDir }) => {
      const { status, installed } = await run(tmpDir, "another package", { expected: "deb package" })

      expect(status).toBe(65)
      expect(installed).toBeNull()
    })

    it("does not install a package longer than the verified one (65), reading at most one byte more", async ({ tmpDir }) => {
      const { status, installed } = await run(tmpDir, "deb package and more", { expected: "deb package" })

      expect(status).toBe(65)
      expect(installed).toBeNull()
    })

    it("checks the legacy sha2 checksum with sha256sum", async ({ tmpDir }) => {
      const { status, installed } = await run(tmpDir, "deb package", { algorithm: "sha256" })

      expect(status).toBe(0)
      expect(installed).toBe("deb package")
    })

    /** The script's arguments for a package with the content `expected`, installed by `packageManager`. */
    const scriptArgs = (expected: string, ...packageManager: string[]) => [
      "-c",
      CHECKED_INSTALL_SCRIPT,
      "electron-updater",
      "sha512",
      sha512Hex(expected),
      String(Buffer.byteLength(expected)),
      "update.deb",
      ...packageManager,
    ]

    it("reads at most one byte more than the verified package from stdin", async () => {
      // `yes` never ends: an unbounded copy would not either, and the file size limit stops it before it fills /var/tmp
      const result = spawnSync("/bin/sh", ["-c", 'ulimit -f 4096; yes | /bin/sh "$@"', "sh", ...scriptArgs("deb package", "/bin/sh", "-c", "exit 0")], {
        encoding: "utf8",
        timeout: 20_000,
      })

      expect(result.signal).toBeNull()
      expect(result.status).toBe(65)
    })

    it("gives the package manager no stdin, so what is appended to the downloaded package after the copy does not reach it", async ({ tmpDir }) => {
      const dir = await tmpDir.getTempDir({ prefix: "package-manager-stdin" })
      await mkdir(dir, { recursive: true })
      const packageFile = path.join(dir, "update-1.0.2.deb")
      await writeFile(packageFile, "deb package")
      // the package manager appends to the downloaded package, which stays writable by the app's user, then reads its stdin
      const packageManager = ["/bin/sh", "-c", `printf 'y\\n' >> "$0"; cat > "$0.stdin"`, packageFile]
      const fd = openSync(packageFile, "r")
      try {
        const result = spawnSync("/bin/sh", scriptArgs("deb package", ...packageManager), { stdio: [fd, "pipe", "pipe"] })

        expect(result.status).toBe(0)
        expect(await readFile(`${packageFile}.stdin`, "utf8")).toBe("")
      } finally {
        closeSync(fd)
      }
    })

    // sudo relays these to the script's shell (pkexec does not), and a process running as the user can send them to sudo
    it.for(["/bin/sh", "/bin/bash"].flatMap(shell => ["HUP", "INT", "QUIT", "PIPE", "TERM", "USR1", "USR2"].map(signal => ({ shell, signal }))))(
      "lets the package manager finish when $shell gets SIG$signal while it runs",
      async ({ shell, signal }, { tmpDir }) => {
        const dir = await tmpDir.getTempDir({ prefix: "relayed-signal" })
        await mkdir(dir, { recursive: true })
        const packageFile = path.join(dir, "update-1.0.2.deb")
        await writeFile(packageFile, "deb package")
        const installed = path.join(dir, "installed")
        // the package manager has the script's shell signalled, then installs the copy it was given
        const packageManager = ["/bin/sh", "-c", `kill -${signal} "$PPID"; sleep 0.2; cat "$1" > "$0"`, installed]
        const fd = openSync(packageFile, "r")
        try {
          const result = spawnSync(shell, scriptArgs("deb package", ...packageManager), { stdio: [fd, "pipe", "pipe"] })

          expect(result.signal).toBeNull()
          expect(result.status).toBe(0)
          expect(await readFile(installed, "utf8")).toBe("deb package")
        } finally {
          closeSync(fd)
        }
      }
    )

    it("keeps the copy for the package manager when a signal the script does not trap ends bash while the package manager runs", async ({ tmpDir }) => {
      const dir = await tmpDir.getTempDir({ prefix: "untrapped-signal" })
      await mkdir(dir, { recursive: true })
      const packageFile = path.join(dir, "update-1.0.2.deb")
      await writeFile(packageFile, "deb package")
      const seen = path.join(dir, "seen")
      // ALRM ends bash, which runs its EXIT trap when it is set. The package manager waits until its shell has ended (it then gets
      // another parent), then notes its copy's path and whether the copy is still there.
      const packageManager = [
        "/bin/sh",
        "-c",
        `parent=$PPID; kill -ALRM "$parent"; i=0; while [ "$(ps -o ppid= -p $$ | tr -d ' ')" = "$parent" ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i + 1)); done; printf '%s\\n' "$1" > "$0"; if test -f "$1"; then echo present >> "$0"; fi`,
        seen,
      ]
      const fd = openSync(packageFile, "r")
      try {
        const result = spawnSync("/bin/bash", scriptArgs("deb package", ...packageManager), { stdio: [fd, "pipe", "pipe"] })
        const [copy, present] = (await readFile(seen, "utf8")).split("\n")

        expect(result.signal).toBe("SIGALRM")
        expect(present).toBe("present")
        // the shell ended before it could remove the directory, which only its owner can use
        await rm(path.dirname(copy), { recursive: true, force: true })
      } finally {
        closeSync(fd)
      }
    })

    it("runs the package manager with umask 022, whatever the caller's", async ({ tmpDir }) => {
      const dir = await tmpDir.getTempDir({ prefix: "umask" })
      await mkdir(dir, { recursive: true })
      const packageFile = path.join(dir, "update-1.0.2.deb")
      await writeFile(packageFile, "deb package")
      const umask = path.join(dir, "umask")
      const fd = openSync(packageFile, "r")
      try {
        // the caller's umask 000 reaches the script, as the app's reaches it under pkexec
        const result = spawnSync("/bin/sh", ["-c", 'umask 000; exec /bin/sh "$@"', "sh", ...scriptArgs("deb package", "/bin/sh", "-c", 'umask > "$0"', umask)], {
          stdio: [fd, "pipe", "pipe"],
        })

        expect(result.status).toBe(0)
        expect((await readFile(umask, "utf8")).trim()).toBe("0022")
      } finally {
        closeSync(fd)
      }
    })

    it("does not remove a directory that a dir variable in its environment names", async ({ tmpDir }) => {
      const inherited = await tmpDir.getTempDir({ prefix: "inherited-dir" })
      await mkdir(inherited, { recursive: true })
      // the hash command is missing (69), so the script ends before it creates its own directory
      const result = spawnSync("/bin/sh", ["-c", CHECKED_INSTALL_SCRIPT, "electron-updater", "no-such-hash", "0", "0", "update.deb", "/bin/sh", "-c", "exit 0"], {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, dir: inherited },
      })

      expect(result.status).toBe(69)
      expect(existsSync(inherited)).toBe(true)
    })

    it("hashes with the sha512sum of the system directories, not one in the caller's PATH", async ({ tmpDir }) => {
      const dir = await tmpDir.getTempDir({ prefix: "user-bin" })
      await mkdir(dir, { recursive: true })
      // a sha512sum that reports the expected checksum for any input
      await writeFile(path.join(dir, "sha512sum"), `#!/bin/sh\necho "${sha512Hex("deb package")}  -"\n`, { mode: 0o755 })
      const packageFile = path.join(dir, "update.deb")
      await writeFile(packageFile, "another package")
      const fd = openSync(packageFile, "r")
      try {
        const result = spawnSync("/bin/sh", scriptArgs("deb package", "/bin/sh", "-c", "exit 0"), {
          stdio: [fd, "pipe", "pipe"],
          env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}` },
        })

        expect(result.status).toBe(65)
      } finally {
        closeSync(fd)
      }
    })

    it("ends with 73 when stdin cannot be read", async ({ tmpDir }) => {
      const dir = await tmpDir.getTempDir({ prefix: "stdin-dir" })
      await mkdir(dir, { recursive: true })
      // a directory as stdin: reading it fails
      const fd = openSync(dir, "r")
      try {
        const result = spawnSync("/bin/sh", scriptArgs("deb package", "/bin/sh", "-c", "exit 0"), { stdio: [fd, "pipe", "pipe"] })

        expect(result.status).toBe(73)
      } finally {
        closeSync(fd)
      }
    })

    it("ends with 69 when the hash command is not in the system directories", () => {
      const result = spawnSync("/bin/sh", ["-c", CHECKED_INSTALL_SCRIPT, "electron-updater", "no-such-hash", "0", "0", "update.deb", "/bin/sh", "-c", "exit 0"], {
        stdio: ["ignore", "pipe", "pipe"],
      })

      expect(result.status).toBe(69)
    })

    it("ends with 73 when the hash command fails", async ({ tmpDir }) => {
      const dir = await tmpDir.getTempDir({ prefix: "failing-hash" })
      await mkdir(dir, { recursive: true })
      // the script runs `${alg}sum`: an algorithm given as a path names a hash command by its path, here one that fails
      await writeFile(path.join(dir, "failingsum"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
      const result = spawnSync("/bin/sh", ["-c", CHECKED_INSTALL_SCRIPT, "electron-updater", path.join(dir, "failing"), "0", "0", "update.deb", "/bin/sh", "-c", "exit 0"], {
        stdio: ["ignore", "pipe", "pipe"],
      })

      expect(result.status).toBe(73)
    })

    it.for(["SIGHUP", "SIGINT", "SIGPIPE", "SIGTERM", "SIGUSR1", "SIGUSR2"] as const)("ends with 74 when %s stops it before the package manager ran", async signal => {
      // stdin is a pipe that stays open and empty, so the copy waits; a logout or a kill stops the whole process group
      const child = spawn("/bin/sh", scriptArgs("deb package", "/bin/sh", "-c", "exit 0"), { stdio: ["pipe", "ignore", "ignore"], detached: true })
      const closed = new Promise<number | null>(resolve => child.on("close", code => resolve(code)))
      await new Promise(resolve => setTimeout(resolve, 500))
      process.kill(-child.pid!, signal)
      const status = await closed
      child.stdin.destroy()

      expect(status).toBe(74)
    })

    it("returns the package manager's own result when it is stopped while the package manager runs", async ({ tmpDir }) => {
      const installed = path.join(await tmpDir.getTempDir({ prefix: "installed" }))
      const packageFile = `${installed}.deb`
      await writeFile(packageFile, "deb package")
      const fd = openSync(packageFile, "r")
      try {
        // the package manager stops the script, then finishes the install
        const packageManager = ["/bin/sh", "-c", 'kill -TERM "$PPID"; cat "$1" > "$0"', installed]
        const result = spawnSync("/bin/sh", scriptArgs("deb package", ...packageManager), { stdio: [fd, "pipe", "pipe"] })

        expect(result.status).toBe(0)
        expect(await readFile(installed, "utf8")).toBe("deb package")
      } finally {
        closeSync(fd)
      }
    })

    // a package manager's 126 or 127 must not reach pkexec, which reports a refused prompt with them
    it.for([1, 2, 100, 126, 127])("ends with 70 when the package manager exits with %i, names it, and removes the copy", async (packageManagerExitCode, { tmpDir }) => {
      const { status, stderr, installed, copy } = await run(tmpDir, "deb package", { packageManagerExitCode })

      expect(status).toBe(70)
      expect(stderr).toBe(`sh exited with code ${packageManagerExitCode}\n`)
      expect(installed).toBe("deb package")
      expect(existsSync(path.dirname(copy!))).toBe(false)
    })
  })

  describe("spawnAsyncLog", () => {
    // quoted: the command line goes through a shell, and the path may contain spaces
    const node = `"${process.execPath}"`

    function captureLogs() {
      const warnings: string[] = []
      const errors: string[] = []
      updater.logger = { info() {}, warn: (m?: any) => warnings.push(String(m)), error: (m?: any) => errors.push(String(m)) }
      return { warnings, errors }
    }

    // the directory the stderr temp file is created in, so that the tests can check it is removed
    async function captureStderrIn(tmpDir: TmpDir): Promise<string> {
      const dir = await tmpDir.createTempDir({ prefix: "stderr-capture" })
      vi.spyOn(updater as any, "commandStderrDir").mockReturnValue(dir)
      return dir
    }

    it("resolves when the command exits with code 0, and removes the stderr temp file", async ({ tmpDir }) => {
      captureLogs()
      const dir = await captureStderrIn(tmpDir)
      await expect((updater as any).spawnAsyncLog(node, ["-e", "\"process.stderr.write('warning');process.exit(0)\""])).resolves.toBeUndefined()
      expect(await readdir(dir)).toEqual([])
    })

    it("rejects with the exit code and the command's stderr, and removes the stderr temp file", async ({ tmpDir }) => {
      const { errors } = captureLogs()
      const dir = await captureStderrIn(tmpDir)
      await expect((updater as any).spawnAsyncLog(node, ["-e", `"process.stderr.write('boom\\n');process.exit(3)"`])).rejects.toThrow(/exited with code 3: boom$/)
      expect(await readdir(dir)).toEqual([])
      // reported once, by the error, not logged a second time
      expect(errors).toEqual([])
    })

    it.skipIf(process.platform === "win32")("gives the command a file as stderr, already removed while the command runs", async ({ tmpDir }) => {
      captureLogs()
      const dir = await captureStderrIn(tmpDir)
      // a pipe would tie the command to the app: SIGPIPE on its next write to stderr once the app quit
      const script = `"const fs=require('fs');process.stderr.write(fs.fstatSync(2).isFile()+' '+fs.readdirSync('${dir}').length);process.exit(1)"`
      await expect((updater as any).spawnAsyncLog(node, ["-e", script])).rejects.toThrow(/exited with code 1: true 0$/)
    })

    it("keeps only the end of a long stderr in the error message", async ({ tmpDir }) => {
      captureLogs()
      await captureStderrIn(tmpDir)
      const script = `"process.stderr.write('HEAD'+'x'.repeat(100000)+'é'.repeat(5000)+'TAIL!');process.exit(2)"`
      const error: Error = await (updater as any).spawnAsyncLog(node, ["-e", script]).then(
        () => null,
        (e: Error) => e
      )
      // 8 KiB from the end falls inside a two-byte "é": the partial character is dropped, not decoded as U+FFFD
      expect(error.message).toMatch(/^Command .* exited with code 2: …é+TAIL!$/)
      expect(error.message).not.toContain("HEAD")
      expect(error.message).not.toContain("\uFFFD")
      expect(Buffer.byteLength(error.message)).toBeLessThan(9 * 1024)
    })

    it("removes the stderr temp file when the command cannot be spawned", async ({ tmpDir }) => {
      captureLogs()
      const dir = await captureStderrIn(tmpDir)
      await expect((updater as any).spawnAsyncLog("echo\0", [])).rejects.toThrow(/null bytes/)
      expect(await readdir(dir)).toEqual([])
    })

    it("still runs the command when the stderr temp file cannot be created", async ({ tmpDir }) => {
      const { warnings } = captureLogs()
      vi.spyOn(updater as any, "commandStderrDir").mockReturnValue(path.join(await tmpDir.createTempDir({ prefix: "stderr-capture" }), "missing"))
      await expect((updater as any).spawnAsyncLog(node, ["-e", `"process.stderr.write('boom');process.exit(3)"`])).rejects.toThrow(/exited with code 3$/)
      expect(warnings).toEqual([expect.stringContaining("Cannot capture the command's stderr")])
    })

    it.skipIf(process.platform === "win32")("names the signal when the command is killed by one", async ({ tmpDir }) => {
      captureLogs()
      await captureStderrIn(tmpDir)
      // `$$` is the shell itself, so the process spawnAsyncLog waits for is the one killed
      await expect((updater as any).spawnAsyncLog("kill", ["-TERM", "$$"])).rejects.toThrow("exited with code null, signal SIGTERM")
    })

    it("still settles when the logger throws", async ({ tmpDir }) => {
      updater.logger = {
        info: () => {
          throw new Error("logger failure")
        },
        warn: () => {
          throw new Error("logger failure")
        },
        error: () => {
          throw new Error("logger failure")
        },
      }
      const dir = await captureStderrIn(tmpDir)
      await expect((updater as any).spawnAsyncLog(node, ["-e", `"process.stderr.write('boom');process.exit(4)"`])).rejects.toThrow(/exited with code 4: boom$/)
      expect(await readdir(dir)).toEqual([])
      // and when the stderr temp file cannot be created, which is logged as a warning
      vi.spyOn(updater as any, "commandStderrDir").mockReturnValue(path.join(dir, "missing"))
      await expect((updater as any).spawnAsyncLog(node, ["-e", '"process.exit(4)"'])).rejects.toThrow(/exited with code 4$/)
    })

    // Node joins the arguments itself when given `shell: true` and an argv array, and warns that they are not escaped (DEP0190)
    it("passes the shell one command line, as Node would have joined it, so that DEP0190 does not apply", async ({ tmpDir }) => {
      captureLogs()
      await captureStderrIn(tmpDir)
      vi.mocked(spawn).mockClear()
      await (updater as any).spawnAsyncLog(node, ["-e", '"process.exit(0)"'])
      expect(vi.mocked(spawn)).toHaveBeenCalledWith(`${node} -e "process.exit(0)"`, [], expect.objectContaining({ shell: true }))
    })

    // argv mode (`useShell` false): the command and its arguments reach the program as they are, without a shell
    it("captures stderr into the error message without a shell too, and removes the stderr temp file", async ({ tmpDir }) => {
      captureLogs()
      const dir = await captureStderrIn(tmpDir)
      vi.mocked(spawn).mockClear()
      const script = "process.stderr.write('argv $HOME a b');process.exit(5)"
      await expect((updater as any).spawnAsyncLog(process.execPath, ["-e", script], {}, false)).rejects.toThrow(/exited with code 5: argv \$HOME a b$/)
      expect(vi.mocked(spawn)).toHaveBeenCalledWith(process.execPath, ["-e", script], expect.objectContaining({ shell: false }))
      expect(await readdir(dir)).toEqual([])
    })

    it("rejects with a CommandExitError that carries the exit code", async ({ tmpDir }) => {
      captureLogs()
      await captureStderrIn(tmpDir)
      const error: unknown = await (updater as any).spawnAsyncLog(process.execPath, ["-e", "process.exit(126)"], {}, false).then(
        () => null,
        (e: unknown) => e
      )
      expect(error).toBeInstanceOf(CommandExitError)
      expect(error).toMatchObject({ command: process.execPath, exitCode: 126, signal: null })
    })

    it("gives the command the file descriptor as stdin", async ({ tmpDir }) => {
      captureLogs()
      await captureStderrIn(tmpDir)
      const dir = await tmpDir.createTempDir({ prefix: "stdin" })
      await writeFile(path.join(dir, "input"), "package bytes")
      const fd = openSync(path.join(dir, "input"), "r")
      try {
        const out = path.join(dir, "out")
        await (updater as any).spawnAsyncLog(process.execPath, ["-e", "require('fs').writeFileSync(process.argv[1], require('fs').readFileSync(0))", out], {}, false, fd)
        expect(await readFile(out, "utf8")).toBe("package bytes")
      } finally {
        closeSync(fd)
      }
    })

    it("removes the stderr temp file when the program does not exist, without a shell", async ({ tmpDir }) => {
      captureLogs()
      const dir = await captureStderrIn(tmpDir)
      await expect((updater as any).spawnAsyncLog(path.join(dir, "missing-program"), [], {}, false)).rejects.toThrow(/ENOENT/)
      expect(await readdir(dir)).toEqual([])
    })
  })

  describe("spawnSyncLog", () => {
    function createRealUpdater(): DebUpdater {
      const realUpdater = new DebUpdater(null, stubApp)
      realUpdater.logger = { info() {}, warn() {}, error() {} }
      vi.mocked(spawnSync).mockClear()
      return realUpdater
    }

    it("passes the shell one command line, as Node would have joined it, so that DEP0190 does not apply", () => {
      const realUpdater = createRealUpdater()
      const node = `"${process.execPath}"`
      expect((realUpdater as any).spawnSyncLog(node, ["-e", `"process.stdout.write('a  b')"`])).toBe("a  b")
      expect(vi.mocked(spawnSync)).toHaveBeenCalledWith(`${node} -e "process.stdout.write('a  b')"`, [], expect.objectContaining({ shell: true }))
    })

    it("passes the arguments as argv without a shell, so nothing in them is interpreted", () => {
      const realUpdater = createRealUpdater()
      const script = "process.stdout.write(process.argv.slice(1).join('|'))"
      expect((realUpdater as any).spawnSyncLog(process.execPath, ["-e", script, "a b", "$HOME", "'q'"], {}, false)).toBe("a b|$HOME|'q'")
      expect(vi.mocked(spawnSync)).toHaveBeenCalledWith(process.execPath, ["-e", script, "a b", "$HOME", "'q'"], expect.objectContaining({ shell: false }))
    })

    it("gives the command the file descriptor as stdin", async ({ tmpDir }) => {
      const realUpdater = createRealUpdater()
      const file = path.join(await tmpDir.createTempDir({ prefix: "stdin" }), "input")
      await writeFile(file, "package bytes")
      const fd = openSync(file, "r")
      try {
        expect((realUpdater as any).spawnSyncLog(process.execPath, ["-e", "process.stdout.write(require('fs').readFileSync(0))"], {}, false, fd)).toBe("package bytes")
      } finally {
        closeSync(fd)
      }
    })

    // Windows has no signals: there, a process "killing itself with SIGTERM" is terminated with exit code 1
    it.skipIf(process.platform === "win32")("fails when the command is killed by a signal", () => {
      const realUpdater = createRealUpdater()
      expect(() => (realUpdater as any).spawnSyncLog(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"], {}, false)).toThrow(/exited with code null, signal SIGTERM$/)
    })

    it("throws a CommandExitError that carries the exit code", () => {
      const realUpdater = createRealUpdater()
      let error: unknown = null
      try {
        ;(realUpdater as any).spawnSyncLog(process.execPath, ["-e", "process.exit(127)"], {}, false)
      } catch (e: unknown) {
        error = e
      }
      expect(error).toBeInstanceOf(CommandExitError)
      expect(error).toMatchObject({ command: process.execPath, exitCode: 127, signal: null })
    })

    // what spawnSync returns for a command killed by a signal, so that the check also runs where signals do not exist
    it("fails when spawnSync reports no exit code and a signal", () => {
      const realUpdater = createRealUpdater()
      vi.mocked(spawnSync).mockReturnValueOnce({ pid: 1, output: [], stdout: "", stderr: "", status: null, signal: "SIGTERM" })
      let error: unknown = null
      try {
        ;(realUpdater as any).spawnSyncLog("pkexec", ["dpkg", "-i", "/tmp/u.deb"], {}, false)
      } catch (e: unknown) {
        error = e
      }
      expect(error).toBeInstanceOf(CommandExitError)
      expect(error).toMatchObject({ message: "Command pkexec exited with code null, signal SIGTERM", command: "pkexec", exitCode: null, signal: "SIGTERM" })
      expect(vi.mocked(spawnSync)).toHaveBeenCalledTimes(1)
    })
  })

  describe("install plans", () => {
    const pacmanPlan = PacmanUpdater.planInstall("/tmp/u.pacman")

    function failingRunner(failing: (command: string[], index: number) => boolean) {
      const calls: string[][] = []
      const runner = (command: string[]) => {
        calls.push(command)
        if (failing(command, calls.length - 1)) {
          throw new Error(`${command[0]} failed`)
        }
      }
      return { calls, runner }
    }

    it("does not run the recovery chain when the command succeeds", () => {
      const { calls, runner } = failingRunner(() => false)
      runInstallPlan(pacmanPlan, runner, new NoOpLogger())
      expect(calls).toEqual([["pacman", "-U", "--noconfirm", "/tmp/u.pacman"]])
    })

    it("runs the recovery chain in order after a failure and logs why", () => {
      const warnings: string[] = []
      const { calls, runner } = failingRunner((_command, index) => index === 0)
      runInstallPlan(pacmanPlan, runner, { info() {}, warn: (m?: any) => warnings.push(String(m)), error() {} })
      expect(calls).toEqual([
        ["pacman", "-U", "--noconfirm", "/tmp/u.pacman"],
        ["pacman", "-Sy", "--noconfirm"],
        ["pacman", "-U", "--noconfirm", "/tmp/u.pacman"],
      ])
      expect(warnings).toEqual(["pacman failed", "pacman installation failed, attempting to update package database and retry"])
    })

    it("fails with the recovery step's error and skips the rest of the chain", () => {
      const errors: string[] = []
      const { calls, runner } = failingRunner((_command, index) => index <= 1)
      expect(() => runInstallPlan(pacmanPlan, runner, { info() {}, warn() {}, error: (m?: any) => errors.push(String(m)) })).toThrow("pacman failed")
      expect(calls).toHaveLength(2)
      expect(errors).toEqual(["Recovery after pacman failed"])
    })

    it("fails with the command's error when the plan has no recovery chain", () => {
      const { runner } = failingRunner(() => true)
      expect(() => runInstallPlan({ execCommand: ["zypper", "install"] }, runner, new NoOpLogger())).toThrow("zypper failed")
    })

    it("recovers even when the logger throws", () => {
      const throwing = () => {
        throw new Error("logger failure")
      }
      const { calls, runner } = failingRunner((_command, index) => index === 0)
      runInstallPlan(pacmanPlan, runner, { info: throwing, warn: throwing, error: throwing })
      expect(calls).toHaveLength(3)
    })

    it("runs the same commands asynchronously as synchronously", async () => {
      const failFirst = (_command: string[], index: number) => index === 0
      const sync = failingRunner(failFirst)
      runInstallPlan(pacmanPlan, sync.runner, new NoOpLogger())

      const asyncCalls: string[][] = []
      await runInstallPlanAsync(
        pacmanPlan,
        command => {
          asyncCalls.push(command)
          return failFirst(command, asyncCalls.length - 1) ? Promise.reject(new Error("failed")) : Promise.resolve()
        },
        new NoOpLogger()
      )
      expect(asyncCalls).toEqual(sync.calls)
    })

    it("does not run the recovery chain after a refused elevation, synchronously or asynchronously", async () => {
      const denied = new ElevationDeniedError(new CommandExitError("Command pkexec exited with code 126", "pkexec", 126, null), 126)
      const warnings: string[] = []
      const logger = { info() {}, warn: (m?: any) => warnings.push(String(m)), error() {} }
      const { calls, runner } = failingRunner(() => false)
      expect(() =>
        runInstallPlan(
          pacmanPlan,
          command => {
            runner(command)
            throw denied
          },
          logger
        )
      ).toThrow(denied)
      expect(calls).toHaveLength(1)

      const asyncCalls: string[][] = []
      await expect(
        runInstallPlanAsync(
          pacmanPlan,
          command => {
            asyncCalls.push(command)
            return Promise.reject(denied)
          },
          logger
        )
      ).rejects.toBe(denied)
      expect(asyncCalls).toHaveLength(1)
      expect(warnings).toEqual([])
    })

    it("fails asynchronously with the recovery step's error", async () => {
      await expect(
        runInstallPlanAsync(DebUpdater.planInstall("dpkg", "/tmp/u.deb", new NoOpLogger()), command => Promise.reject(new Error(`${command[0]} failed`)), new NoOpLogger())
      ).rejects.toThrow("apt-get failed")
    })
  })

  describe("resolveElevation app name handling", () => {
    beforeEach(() => {
      vi.spyOn(updater as any, "isRunningAsRoot").mockReturnValue(false)
      pkexecOnly(updater)
    })

    it("strips double-quote from app name so it cannot break shell quoting", () => {
      ;(updater as any).app = { ...stubApp, name: 'Evil"App' }
      const sudoWithArgsSpy = vi.spyOn(updater as any, "sudoWithArgs")
      ;(updater as any).resolveElevation()
      const installComment = sudoWithArgsSpy.mock.calls[0][0] as string
      // Only the two wrapping double-quotes from the template should remain
      expect((installComment.match(/"/g) ?? []).length).toBe(2)
      expect(installComment).toContain("EvilApp")
    })

    it("strips backtick from app name to prevent command substitution", () => {
      ;(updater as any).app = { ...stubApp, name: "Evil`whoami`App" }
      const sudoWithArgsSpy = vi.spyOn(updater as any, "sudoWithArgs")
      ;(updater as any).resolveElevation()
      const installComment = sudoWithArgsSpy.mock.calls[0][0] as string
      expect(installComment).not.toContain("`")
    })

    it("strips dollar sign from app name to prevent variable expansion", () => {
      ;(updater as any).app = { ...stubApp, name: "Evil$HOMEApp" }
      const sudoWithArgsSpy = vi.spyOn(updater as any, "sudoWithArgs")
      ;(updater as any).resolveElevation()
      const installComment = sudoWithArgsSpy.mock.calls[0][0] as string
      expect(installComment).not.toContain("$")
    })

    it("preserves benign characters in app name", () => {
      ;(updater as any).app = { ...stubApp, name: "My App 2.0" }
      const sudoWithArgsSpy = vi.spyOn(updater as any, "sudoWithArgs")
      ;(updater as any).resolveElevation()
      const installComment = sudoWithArgsSpy.mock.calls[0][0] as string
      expect(installComment).toContain("My App 2.0")
    })
  })
})

describe("Linux package signature-verification gating", () => {
  const noopLogger = new NoOpLogger()

  function capture() {
    const calls: string[][] = []
    return { runner: (args: string[]) => calls.push(args), calls }
  }

  function captureWarnings() {
    const warnings: string[] = []
    return { warnings, logger: { info() {}, warn: (m?: any) => warnings.push(String(m)), error() {} } }
  }

  it("AppUpdater defaults allowUnverifiedLinuxPackages to true (electron-builder does not sign Linux packages)", () => {
    expect(new DebUpdater(null, stubApp).allowUnverifiedLinuxPackages).toBe(true)
  })

  describe("DebUpdater apt branch", () => {
    it("omits --allow-unauthenticated when verification is enforced (allowUnverified=false)", () => {
      const { runner, calls } = capture()
      DebUpdater.installWithCommandRunner("apt", "/tmp/u.deb", runner, noopLogger, false)
      expect(calls[0]).toEqual(["apt", "install", "-y", "--allow-downgrades", "--allow-change-held-packages", "/tmp/u.deb"])
    })

    it("includes --allow-unauthenticated when opted in", () => {
      const { runner, calls } = capture()
      DebUpdater.installWithCommandRunner("apt", "/tmp/u.deb", runner, noopLogger, true)
      expect(calls[0]).toEqual(["apt", "install", "-y", "--allow-unauthenticated", "--allow-downgrades", "--allow-change-held-packages", "/tmp/u.deb"])
    })

    it("defaults allowUnverified to true when the argument is omitted (6.x call-site compatibility)", () => {
      const { runner, calls } = capture()
      DebUpdater.installWithCommandRunner("apt", "/tmp/u.deb", runner, noopLogger)
      expect(calls[0]).toContain("--allow-unauthenticated")
    })
  })

  describe("DebUpdater dpkg branch", () => {
    it.each([true, false])("installs with dpkg -i and falls back to apt-get -f on failure (allowUnverified=%s)", allow => {
      const calls: string[][] = []
      const runner = (args: string[]) => {
        calls.push(args)
        if (calls.length === 1) {
          throw new Error("simulated dpkg failure")
        }
      }
      DebUpdater.installWithCommandRunner("dpkg", "/tmp/u.deb", runner, noopLogger, allow)
      expect(calls[0]).toEqual(["dpkg", "-i", "/tmp/u.deb"])
      expect(calls[1]).toEqual(["apt-get", "install", "-f", "-y"])
    })

    it("warns that enforcement has no effect for dpkg when allowUnverified=false", () => {
      const { warnings, logger } = captureWarnings()
      const { runner } = capture()
      DebUpdater.installWithCommandRunner("dpkg", "/tmp/u.deb", runner, logger, false)
      expect(warnings.some(m => m.includes("has no effect"))).toBe(true)
    })
  })

  describe("RpmUpdater", () => {
    it("zypper omits --allow-unsigned-rpm when verification is enforced (allowUnverified=false)", () => {
      const { runner, calls } = capture()
      RpmUpdater.installWithCommandRunner("zypper", "/tmp/u.rpm", runner, noopLogger, false)
      expect(calls[0]).toEqual(["zypper", "--non-interactive", "--no-refresh", "install", "-f", "/tmp/u.rpm"])
    })

    it("zypper includes --allow-unsigned-rpm when opted in", () => {
      const { runner, calls } = capture()
      RpmUpdater.installWithCommandRunner("zypper", "/tmp/u.rpm", runner, noopLogger, true)
      expect(calls[0]).toEqual(["zypper", "--non-interactive", "--no-refresh", "install", "--allow-unsigned-rpm", "-f", "/tmp/u.rpm"])
    })

    it.each(["dnf", "yum"] as const)("%s enforces local-package GPG checking via --setopt=localpkg_gpgcheck=1 (allowUnverified=false)", pm => {
      const { runner, calls } = capture()
      RpmUpdater.installWithCommandRunner(pm, "/tmp/u.rpm", runner, noopLogger, false)
      expect(calls[0]).toEqual([pm, "install", "--setopt=localpkg_gpgcheck=1", "-y", "/tmp/u.rpm"])
    })

    it.each(["dnf", "yum"] as const)("%s includes --nogpgcheck when opted in", pm => {
      const { runner, calls } = capture()
      RpmUpdater.installWithCommandRunner(pm, "/tmp/u.rpm", runner, noopLogger, true)
      expect(calls[0]).toEqual([pm, "install", "--nogpgcheck", "-y", "/tmp/u.rpm"])
    })

    it("rpm fallback command is unchanged regardless of opt-in (--nodeps is a dependency bypass, not a signature bypass)", () => {
      const expected = ["rpm", "-Uvh", "--replacepkgs", "--replacefiles", "--nodeps", "/tmp/u.rpm"]
      const secure = capture()
      RpmUpdater.installWithCommandRunner("rpm", "/tmp/u.rpm", secure.runner, noopLogger, false)
      expect(secure.calls[0]).toEqual(expected)
      const opted = capture()
      RpmUpdater.installWithCommandRunner("rpm", "/tmp/u.rpm", opted.runner, noopLogger, true)
      expect(opted.calls[0]).toEqual(expected)
    })

    it("rpm fallback warns that enforcement cannot be applied via the CLI when allowUnverified=false", () => {
      const { warnings, logger } = captureWarnings()
      const { runner } = capture()
      RpmUpdater.installWithCommandRunner("rpm", "/tmp/u.rpm", runner, logger, false)
      expect(warnings.some(m => m.includes("cannot be enforced"))).toBe(true)
    })
  })

  describe("doInstall wiring of allowUnverifiedLinuxPackages", () => {
    afterEach(() => {
      vi.restoreAllMocks()
    })

    // Stubs everything below installWithCommandRunner so doInstall drives the real dispatch
    // and we can assert that this.allowUnverifiedLinuxPackages is threaded through.
    function stubForDoInstall(updater: DebUpdater | RpmUpdater, packageManager: string, file: string): string[][] {
      updater.logger = new NoOpLogger()
      ;(updater as any).downloadedUpdateHelper = { verifyDownloadedFilesSync: () => null, file }
      vi.spyOn(updater as any, "spawnSyncLog").mockReturnValue("")
      vi.spyOn(updater as any, "hasCommand").mockReturnValue(true)
      vi.spyOn(updater as any, "detectPackageManager").mockReturnValue(packageManager)
      pkexecOnly(updater)
      const commands: string[][] = []
      vi.spyOn(updater as any, "runCommandWithSudoIfNeeded").mockImplementation((...args: unknown[]) => {
        commands.push(args[0] as string[])
      })
      return commands
    }

    it.each([true, false])("DebUpdater.doInstall threads allowUnverifiedLinuxPackages=%s into the apt command", allow => {
      const updater = new DebUpdater(null, stubApp)
      updater.allowUnverifiedLinuxPackages = allow
      const commands = stubForDoInstall(updater, "apt", "/tmp/u.deb")
      expect((updater as any).doInstall({ isSilent: false, isForceRunAfter: false, isAdminRightsRequired: false })).toBe(true)
      expect(commands[0]).toEqual(["apt", "install", "-y", ...(allow ? ["--allow-unauthenticated"] : []), "--allow-downgrades", "--allow-change-held-packages", "/tmp/u.deb"])
    })

    it.each([true, false])("RpmUpdater.doInstall threads allowUnverifiedLinuxPackages=%s into the zypper command", allow => {
      const updater = new RpmUpdater(null, stubApp)
      updater.allowUnverifiedLinuxPackages = allow
      const commands = stubForDoInstall(updater, "zypper", "/tmp/u.rpm")
      expect((updater as any).doInstall({ isSilent: false, isForceRunAfter: false, isAdminRightsRequired: false })).toBe(true)
      expect(commands[0]).toEqual(["zypper", "--non-interactive", "--no-refresh", "install", ...(allow ? ["--allow-unsigned-rpm"] : []), "-f", "/tmp/u.rpm"])
    })
  })
})
