import { AllPublishOptions, newError } from "builder-util-runtime"
import { accessSync, closeSync, constants as fsConstants, fstatSync, openSync, statSync } from "fs"
import * as path from "path"
import { AppAdapter } from "./AppAdapter.js"
import { BaseUpdater, CommandExitError, InstallOptions } from "./BaseUpdater.js"
import { Logger } from "./types.js"
import { nonThrowingLogger } from "./util.js"

// Matches safe package manager names: alphanumeric, hyphens, underscores only.
// Rejects names with shell metacharacters that could cause command injection.
const SAFE_PM_REGEX = /^[a-zA-Z0-9_-]+$/

/**
 * Where the elevation helper and the privileged command it runs are looked up. Node and the elevation helper resolve a
 * relative program name with the caller's PATH, which can hold user-writable directories (`~/.local/bin`): a program
 * planted there would get the user's password, or run as root once the user authenticates. A relative name is resolved in
 * these system directories instead.
 */
const TRUSTED_COMMAND_DIRS: readonly string[] = ["/usr/sbin", "/usr/bin", "/sbin", "/bin"]

/** Ends every message about how a deb, rpm or pacman update is elevated: the v27 migration section. */
const UPDATE_ELEVATION_DOCS = "https://www.electron.build/docs/migration/v27-runtime-changes#linux-update-elevation"

/** Ends every message about the checked install of {@link CHECKED_INSTALL_SCRIPT}: the v27 migration section. */
const CHECKED_INSTALL_DOCS = "https://www.electron.build/docs/migration/v27-runtime-changes#linux-update-checked-copy"

/** The exit codes of {@link CHECKED_INSTALL_SCRIPT} other than the package manager's success. */
const CHECKED_INSTALL_EXIT = {
  /** The copy does not have the verified checksum. Nothing was installed. */
  packageChanged: 65,
  /** `sha512sum` (or `sha256sum`) is not in the system directories. Nothing was installed. */
  noHashCommand: 69,
  /** The package manager ran and failed: the plan's recovery chain may repair what it left. */
  packageManagerFailed: 70,
  /** No new directory in /var/tmp, or the copy could not be written there or hashed. Nothing was installed. */
  noCopy: 73,
  /** Interrupted before the package manager ran. Nothing was installed. */
  interrupted: 74,
} as const

/**
 * Run as root with `/bin/sh -c` to install a deb, rpm or pacman update: by pkexec or sudo, or directly by an app that runs as
 * root. The package comes on stdin, from a descriptor the app opened before the authentication prompt. Root copies at most
 * `size + 1` bytes of it into a new directory that only root can write, hashes the copy, and installs the copy only when it has
 * the checksum the update was verified with, so the package manager installs the bytes root checked. Arguments: the hash
 * algorithm (`sha512`, or `sha256` for update info that only has the legacy `sha2`), the expected hex digest, the size (the
 * verified one where the update info has it), the copy's file name (with the extension the package managers look at), then the
 * package manager command, to which the path of the copy is appended. The package manager runs with umask 022 and gets
 * `/dev/null` as stdin, not the package's descriptor, which reads whatever is appended to the downloaded package after the copy.
 *
 * A signal that sudo relays (HUP, INT, QUIT, TERM, USR1, USR2) ends the script with 74 before the package manager runs, and is
 * ignored while it runs. The directory is removed when the package manager has returned, not by the EXIT trap: a shell that a
 * signal ends while the package manager runs (bash runs its EXIT trap then) leaves the copy to the package manager, still in its
 * directory, which only root can write.
 *
 * The exit code tells the outcomes apart, see {@link CHECKED_INSTALL_EXIT}. A failing package manager always ends it with 70,
 * so a 126 or 127 means only that pkexec did not run the script (see {@link elevationDenial}).
 */
export const CHECKED_INSTALL_SCRIPT = `# electron-updater: install the checked copy of the update
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 022
alg=$1 sum=$2 size=$3 name=$4
shift 4
dir=
trap 'test -z "$dir" || rm -rf -- "$dir"' EXIT
trap 'exit ${CHECKED_INSTALL_EXIT.interrupted}' HUP INT QUIT PIPE TERM USR1 USR2
command -v "\${alg}sum" > /dev/null || exit ${CHECKED_INSTALL_EXIT.noHashCommand}
dir=$(mktemp -d /var/tmp/electron-updater.XXXXXXXXXX) || exit ${CHECKED_INSTALL_EXIT.noCopy}
head -c "$((size + 1))" > "$dir/$name" || exit ${CHECKED_INSTALL_EXIT.noCopy}
actual=$("\${alg}sum" < "$dir/$name") || exit ${CHECKED_INSTALL_EXIT.noCopy}
test "\${actual%% *}" = "$sum" || exit ${CHECKED_INSTALL_EXIT.packageChanged}
trap : HUP INT QUIT PIPE TERM USR1 USR2
trap - EXIT
"$@" "$dir/$name" < /dev/null
code=$?
rm -rf -- "$dir"
test "$code" -eq 0 || { echo "\${1##*/} exited with code $code" >&2; exit ${CHECKED_INSTALL_EXIT.packageManagerFailed}; }
`

/**
 * The downloaded package of an install and what root checks it with: taken once, when the install starts, so that a download
 * that moves the download helper while the install runs (a newer update, a failed download that clears it) cannot change which
 * file a command of the plan gets as the package, or the checksum root compares the copy with.
 */
export interface CheckedPackage {
  readonly path: string
  /** `null` when the update info has no checksum: the install then ends before any command runs as root. */
  readonly checksum: { readonly algorithm: "sha512" | "sha256"; readonly digest: string } | null
  /** The verified size, `null` when the update info has none. */
  readonly size: number | null
}

/** The downloaded package, opened for a checked install: see {@link CHECKED_INSTALL_SCRIPT}. */
interface PackageInput {
  /** Passed to the elevation helper as stdin; closed by whoever opened it. */
  readonly fd: number
  readonly size: number
  readonly checksum: { readonly algorithm: "sha512" | "sha256"; readonly digest: string }
}

/**
 * Whether `candidate`, a path in a trusted directory, is an executable regular file, symlinks followed. Trust comes from
 * the directory the command is found in: only root can create or change an entry in a trusted directory, so a symlink
 * there (`/bin` → `/usr/bin` on merged-/usr systems, `/usr/bin/sudo` → `/etc/alternatives/sudo` → sudo-rs) was put
 * there by root, and checking where it leads adds nothing. A command planted in a user-writable directory of PATH is
 * never looked up.
 */
function isTrustedExecutable(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) {
      return false
    }
    accessSync(candidate, fsConstants.X_OK)
    return true
  } catch {
    // missing, a dangling symlink, or not executable
    return false
  }
}

/**
 * How an install runs a privileged command, resolved once per install so that the installer path
 * escaping and the way the command is spawned cannot disagree.
 * - `root`: no elevation needed; the command is spawned directly, as argv.
 * - `argv`: the helper (pkexec, sudo) takes the command as an argv array, so no shell and no escaping are involved.
 * - `wrapped`: the helper (gksudo, kdesudo, beesu) takes a single command string: `/bin/bash --norc --noprofile -c '…'` and an escaped path.
 *
 * `package` is the package the install took when it started (see {@link CheckedPackage}); without it, as for a subclass that
 * runs its own commands, the download helper's current file is the package.
 */
export type Elevation =
  | { readonly kind: "root"; readonly package?: CheckedPackage }
  | { readonly kind: "argv"; readonly helper: string[]; readonly package?: CheckedPackage }
  | { readonly kind: "wrapped"; readonly helper: string[] }

/**
 * The installer paths that can be passed to a `wrapped` helper: characters that none of the parsers of its command string
 * treats specially. These are ASCII letters, digits and `._/+,:=@%-`, and every non-ASCII character except the controls,
 * format characters (bidi and zero-width ones among them), surrogates, private-use and unassigned code points (`\p{C}`)
 * and the separators (`\p{Z}`: Unicode spaces, U+2028 and U+2029). The UTF-8 bytes of a non-ASCII character are all 0x80
 * or above, which no shell treats specially; a separator is refused as a tokenizer that splits on Unicode whitespace
 * would split the path there.
 */
const WRAPPED_SAFE_PATH = /^(?:[A-Za-z0-9._/+,:=@%-]|[^\p{C}\p{Z}\p{ASCII}])+$/u
/** {@link WRAPPED_SAFE_PATH} and a space, which kdesudo's `sh -c` keeps in one word once it is backslash-escaped. */
const KDESUDO_SAFE_PATH = /^(?:[A-Za-z0-9._/+,:=@% -]|[^\p{C}\p{Z}\p{ASCII}])+$/u
const UNSAFE_INSTALLER_PATH_DOCS = "https://www.electron.build/docs/migration/v27-runtime-changes#linux-gksudo-kdesudo-and-beesu-refuse-unsafe-installer-paths"

/**
 * Throws when `rawPath` cannot be passed to `helper`, a `wrapped` elevation helper. The install command reaches it as one
 * string that is parsed several times: by the `/bin/sh -c` of `shell: true`, inside the double-quoted wrapper (where `\$`
 * and `` \` `` lose their backslash), then by gksu's own tokenizer (which drops every backslash and splits on spaces) or
 * kdesudo's `sh -c`, then by the root `/bin/bash`. No escaping is right for all of them, so the path may only hold characters
 * that none of them treats specially. How beesu parses the string is not known, so it gets no space either.
 */
function checkWrappedInstallerPath(helper: string, rawPath: string): void {
  const safePath = /kdesudo/i.test(helper) ? KDESUDO_SAFE_PATH : WRAPPED_SAFE_PATH
  if (!safePath.test(rawPath)) {
    throw newError(
      `${helper} takes the install command as a single string, and the installer path ${JSON.stringify(rawPath)} contains characters that cannot be passed through it safely, so electron-updater does not install it. To install this update, install polkit (pkexec). See ${UNSAFE_INSTALLER_PATH_DOCS}`,
      "ERR_UPDATER_UNSAFE_INSTALLER_PATH"
    )
  }
}

/**
 * The commands that install a package, declared once per package manager so that the synchronous on-quit install
 * and the asynchronous one run exactly the same thing.
 *
 * `execCommand` runs first. Only if it fails, the `recoveryChain` runs, step by step; each step is itself a plan that
 * can declare its own recovery. The install fails when `execCommand` fails without a recovery chain, or when a step of
 * the recovery chain fails. A command the elevation helper refused to run ({@link ElevationDeniedError}) ends the
 * install at once, without recovery.
 */
export interface InstallPlan {
  /** The command and its arguments. */
  readonly execCommand: string[]
  /** Logged when {@link execCommand} failed, before the {@link recoveryChain} runs. */
  readonly recoveryMessage?: string
  /** Run in order, only when {@link execCommand} failed. */
  readonly recoveryChain?: InstallPlan[]
}

/**
 * A privileged command that did not run because the elevation helper refused to run it: the authentication dialog
 * was dismissed, or authorization was not obtained. Ends the {@link InstallPlan} without its recovery chain, which would
 * only show the authentication dialog again.
 */
export class ElevationDeniedError extends Error {
  constructor(
    /** The helper's failure, as {@link BaseUpdater.spawnSyncLog} or {@link BaseUpdater.spawnAsyncLog} reported it. */
    readonly commandError: CommandExitError,
    /** The helper's exit code: 126 or 127, see {@link elevationDenial}. */
    readonly exitCode: number
  ) {
    super(`${commandError.message} (${exitCode === 126 ? "the authentication dialog was dismissed" : "authorization was not obtained"}), the update is not installed`)
    this.name = "ElevationDeniedError"
  }
}

/**
 * The {@link ElevationDeniedError} that `error` stands for, or `null` when the command itself failed.
 *
 * Only pkexec, in the `argv` mode where it runs the command itself, reports a refusal with exit codes of its own
 * (pkexec(1)): 126 when the authentication dialog was dismissed, 127 when the caller is not authorized, the authentication
 * failed or pkexec failed itself. Otherwise it exits with the code of the command it ran: either a package manager run by its
 * absolute path without a shell (none of dpkg, apt, apt-get, dnf, yum, zypper, rpm and pacman exits with 126 or 127), or
 * {@link CHECKED_INSTALL_SCRIPT}, which ends a failing package manager with 70 and its own failures with other codes, so a
 * shell's 126 or 127 (not executable, command not found) never reaches pkexec.
 *
 * sudo exits with 1 when it does not run the command (a failed authentication, sudoers rules, no terminal to ask for the
 * password on), a code a package manager it runs directly can exit with too, so this returns null for sudo: in the checked
 * install, where a failing package manager ends with 70, {@link checkedInstallFailure} ends the install at sudo's 1 without
 * the recovery chain. gksudo, kdesudo and beesu run the command through `/bin/bash`, where 126 and 127 are the shell's:
 * they do not tell a refusal apart from a failed command, so their failures keep running the recovery chain.
 */
function elevationDenial(error: unknown, elevation: Elevation): ElevationDeniedError | null {
  if (elevation.kind !== "argv" || !(error instanceof CommandExitError)) {
    return null
  }
  const [helper] = elevation.helper
  if (helper == null || !/pkexec/i.test(helper)) {
    return null
  }
  return error.exitCode === 126 || error.exitCode === 127 ? new ElevationDeniedError(error, error.exitCode) : null
}

/**
 * A checked install (see {@link CHECKED_INSTALL_SCRIPT}) that ended before a package manager ran and failed: the package could
 * not be opened, the copy root read does not have the verified checksum, root could not hash or copy it, or the elevation
 * helper did not run the script (sudo after a wrong password, for example). Nothing was installed, unless the elevation helper
 * was killed by a signal after the package manager started, which can then still finish the install. The {@link InstallPlan}
 * ends without its recovery chain: the recovery runs only after a package manager ran and failed.
 */
export class CheckedInstallError extends Error {
  constructor(
    message: string,
    /** The elevation helper's exit code, `null` when it was not started or was killed by a signal. */
    readonly exitCode: number | null,
    /** The `ERR_UPDATER_…` code, as `newError` sets it. */
    readonly code?: string
  ) {
    super(message)
    this.name = "CheckedInstallError"
  }
}

/**
 * What a failure of the elevation helper that ran a checked install stands for. A package manager that ran and failed (70) is
 * passed on as it is, so that the plan's recovery runs, as for a package manager started without the script; every other
 * failure, a helper that could not be started included, is a {@link CheckedInstallError}.
 */
function checkedInstallFailure(error: unknown): unknown {
  if (!(error instanceof CommandExitError)) {
    return new CheckedInstallError(`${errorMessage(error)}: the update is not installed, the elevation helper could not be started. See ${CHECKED_INSTALL_DOCS}`, null)
  }
  if (error.exitCode === CHECKED_INSTALL_EXIT.packageManagerFailed) {
    return error
  }
  if (error.exitCode == null) {
    // KILL cannot be trapped: a package manager the script started can still finish the install after the helper was killed
    return new CheckedInstallError(
      `${error.message}: the elevation helper was stopped by a signal, so it is not known whether the update was installed. See ${CHECKED_INSTALL_DOCS}`,
      null
    )
  }
  const notInstalled = (reason: string, code?: string) =>
    new CheckedInstallError(`${error.message}: the update is not installed, ${reason}. See ${CHECKED_INSTALL_DOCS}`, error.exitCode, code)
  switch (error.exitCode) {
    case CHECKED_INSTALL_EXIT.packageChanged:
      return new CheckedInstallError(
        `The downloaded update is not installed: the package root read after the authentication prompt does not have the checksum the update was verified with. It is removed and will be downloaded again on the next update check. See ${CHECKED_INSTALL_DOCS}`,
        error.exitCode,
        "ERR_UPDATER_UPDATE_FILE_CHANGED"
      )
    case CHECKED_INSTALL_EXIT.noHashCommand:
      return notInstalled(
        `root checks the package with sha512sum or sha256sum, and could not find it in ${TRUSTED_COMMAND_DIRS.join(":")}`,
        "ERR_UPDATER_ELEVATION_COMMAND_NOT_FOUND"
      )
    case CHECKED_INSTALL_EXIT.noCopy:
      return notInstalled("root could not copy the package into a new directory in /var/tmp, or hash the copy (is the disk full?)")
    case CHECKED_INSTALL_EXIT.interrupted:
      return notInstalled("it was interrupted before the package manager ran")
    default:
      // sudo's own failures end with 1: a failed authentication, sudoers rules, or no terminal (and no askpass helper) to ask for the password on
      return notInstalled(
        path.basename(error.command) === "sudo" && error.exitCode === 1
          ? "sudo did not run the install: the authentication failed, or sudoers does not let the user run /bin/sh. Without a terminal, sudo can ask for the password only through an askpass helper, named by SUDO_ASKPASS in the app's environment or by /etc/sudo.conf (sudo-rs uses one only with -A, which electron-updater does not pass); with pkexec and a polkit authentication agent, the update gets a graphical authentication prompt"
          : "the elevation helper did not run the install"
      )
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Walks an {@link InstallPlan}: yields each command to run, and expects a failed command to be reported back with
 * `throw()`. The recovery logic lives here only, so {@link runInstallPlan} and {@link runInstallPlanAsync} differ in
 * nothing but whether they await the command.
 */
function* installPlanCommands(plan: InstallPlan, logger: Logger): Generator<string[], void, void> {
  try {
    yield plan.execCommand
  } catch (error: unknown) {
    const recoveryChain = plan.recoveryChain ?? []
    // the recovery steps are elevated as well: after a dismissed dialog, they would only show it again
    if (recoveryChain.length === 0 || error instanceof ElevationDeniedError || error instanceof CheckedInstallError) {
      throw error
    }
    logger.warn(errorMessage(error))
    logger.warn(plan.recoveryMessage ?? `${plan.execCommand[0]} failed, attempting recovery`)
    try {
      for (const step of recoveryChain) {
        yield* installPlanCommands(step, logger)
      }
    } catch (recoveryError: unknown) {
      logger.error(`Recovery after ${plan.execCommand[0]} failed`)
      throw recoveryError
    }
  }
}

/** Runs an {@link InstallPlan} synchronously, for the on-quit path where an async install cannot be awaited. */
export function runInstallPlan(plan: InstallPlan, commandRunner: (commandWithArgs: string[]) => unknown, logger: Logger): void {
  const commands = installPlanCommands(plan, nonThrowingLogger(logger))
  let next = commands.next()
  while (!next.done) {
    let failure: { error: unknown } | null = null
    try {
      commandRunner(next.value)
    } catch (error: unknown) {
      failure = { error }
    }
    next = failure == null ? commands.next() : commands.throw(failure.error)
  }
}

/** {@link runInstallPlan} for a command runner that does not block the main process. */
export async function runInstallPlanAsync(plan: InstallPlan, commandRunner: (commandWithArgs: string[]) => Promise<unknown>, logger: Logger): Promise<void> {
  const commands = installPlanCommands(plan, nonThrowingLogger(logger))
  let next = commands.next()
  while (!next.done) {
    let failure: { error: unknown } | null = null
    try {
      await commandRunner(next.value)
    } catch (error: unknown) {
      failure = { error }
    }
    next = failure == null ? commands.next() : commands.throw(failure.error)
  }
}

/** Narrows a detected package manager name to the ones a target supports. */
export function isSupportedPackageManager<T extends string>(packageManager: string, supported: readonly T[]): packageManager is T {
  return (supported as readonly string[]).includes(packageManager)
}

export abstract class LinuxUpdater extends BaseUpdater {
  constructor(options?: AllPublishOptions | null, app?: AppAdapter) {
    super(options, app)
  }

  // doInstall runs the install plan to its end before it returns, so the install on quit can run from will-quit
  protected get isQuitCancellable(): boolean {
    return true
  }

  /**
   * Returns true if the current process is running as root.
   */
  protected isRunningAsRoot(): boolean {
    return process.getuid?.() === 0
  }

  /**
   * Sanitizes the installer path for use with shell:true spawn calls.
   * Backslash-escapes metacharacters that have special meaning in POSIX shell.
   * Note: this is not enough for the command string of a wrapped helper (gksudo, kdesudo, beesu), so an install with one
   * of those refuses a path with an ASCII character other than letters, digits, `._/+,:=@%-` and, for kdesudo, a space,
   * or with a non-ASCII control, format or separator character (see {@link WRAPPED_SAFE_PATH}).
   */
  protected get installerPath(): string | null {
    const raw = super.installerPath
    if (raw == null) {
      return null
    }
    return raw
      .replace(/\\/g, "\\\\") // must come first
      .replace(/([`$!" ;|&()<>])/g, "\\$1")
      .replace(/[\n\r]/g, "")
  }

  /**
   * The installer path as downloaded. {@link installerPath} escapes shell metacharacters, which is only
   * correct when the command goes through a shell — passed as an argv element, the escapes would reach the
   * package manager literally.
   */
  protected get rawInstallerPath(): string | null {
    return super.installerPath
  }

  /**
   * Runs a privileged command synchronously, for the on-quit install: the app exits as soon as the quit handler returns,
   * so the command has to have finished by then. Spawned exactly as {@link runCommandWithSudoIfNeededAsync} spawns it.
   */
  protected runCommandWithSudoIfNeeded(commandWithArgs: string[], elevation: Elevation): void {
    const packageInput = this.openPackageInput(commandWithArgs, elevation)
    try {
      const { cmd, args, useShell } = this.elevatedCommand(commandWithArgs, elevation, packageInput)
      try {
        this.spawnSyncLog(cmd, args, {}, useShell, packageInput?.fd)
      } catch (error: unknown) {
        throw elevationDenial(error, elevation) ?? (packageInput == null ? error : checkedInstallFailure(error))
      }
    } finally {
      if (packageInput != null) {
        closeSync(packageInput.fd)
      }
    }
  }

  /**
   * The download helper's current package, with the checksum and size it was verified with; `null` when there is none.
   * {@link prepareInstall} takes it once per install (see {@link CheckedPackage}).
   */
  private currentPackage(): CheckedPackage | null {
    const packagePath = this.rawInstallerPath
    const helper = this.downloadedUpdateHelper
    return packagePath == null ? null : { path: packagePath, checksum: helper?.verifiedChecksum ?? null, size: helper?.verifiedSize ?? null }
  }

  /**
   * Opens the downloaded package for a checked install of `commandWithArgs`, the command that installs it (its last argument is
   * the package's path), when pkexec, sudo or an app that runs as root runs it; `null` for any other command or elevation. See
   * {@link CHECKED_INSTALL_SCRIPT}. The caller closes the descriptor.
   */
  private openPackageInput(commandWithArgs: string[], elevation: Elevation): PackageInput | null {
    if (elevation.kind === "wrapped") {
      return null
    }
    const checkedPackage = elevation.package ?? this.currentPackage()
    if (checkedPackage == null || commandWithArgs[commandWithArgs.length - 1] !== checkedPackage.path) {
      return null
    }
    const { checksum } = checkedPackage
    if (checksum == null) {
      throw new CheckedInstallError(`The downloaded update is not installed: it has no verified checksum for root to check it with. See ${CHECKED_INSTALL_DOCS}`, null)
    }
    let fd: number | null = null
    try {
      fd = openSync(checkedPackage.path, "r")
      // the verified size, where the update info has one, bounds root's copy: the file at the path may have been replaced by a larger one
      return { fd, size: checkedPackage.size ?? fstatSync(fd).size, checksum }
    } catch (e: unknown) {
      if (fd != null) {
        closeSync(fd)
      }
      throw new CheckedInstallError(
        `The downloaded update is not installed: ${checkedPackage.path} cannot be opened for the install (${errorMessage(e)}). See ${CHECKED_INSTALL_DOCS}`,
        null
      )
    }
  }

  private installComment(): string {
    // Strip characters that could break shell quoting in the sudo dialog comment string
    const safeName = this.app.name.replace(/["`$\\!\n\r;|&<>(){}*?[\]#~]/g, "")
    return `"${safeName} would like to update"`
  }

  private commandWrapperFor(sudo: string[]): string {
    // some sudo commands dont want the command to be wrapped in " quotes
    return this.takesArgv(sudo[0]) ? "" : `"`
  }

  /** Whether the elevation helper runs an argv array rather than a single command string. */
  private takesArgv(sudo: string): boolean {
    // the helper is the absolute path determineSudoCommand found, such as /usr/bin/sudo
    return /pkexec/i.test(sudo) || path.basename(sudo) === "sudo"
  }

  /** Determines once per install how {@link runCommandWithSudoIfNeeded} and {@link runCommandWithSudoIfNeededAsync} run privileged commands. */
  protected resolveElevation(): Elevation {
    if (this.isRunningAsRoot()) {
      this.log.info("Running as root, no need to use sudo")
      return { kind: "root" }
    }
    const helper = this.sudoWithArgs(this.installComment())
    this.log.info(`Running as non-root user, using sudo to install: ${helper}`)
    return { kind: this.takesArgv(helper[0]) ? "argv" : "wrapped", helper }
  }

  /** Where {@link resolveTrustedCommand} looks up a command name: {@link TRUSTED_COMMAND_DIRS}. Overridden by tests only. */
  protected get trustedCommandDirs(): readonly string[] {
    return TRUSTED_COMMAND_DIRS
  }

  /**
   * Resolves a relative command name in {@link trustedCommandDirs}, for an elevation helper or a command it runs: the first
   * executable regular file of that name, symlinks followed. Only a bare name is looked up: one with a `/`, `.` and `..` would reach outside those directories. Throws when
   * it is not found there; the install plan treats that as a failed command.
   */
  protected resolveTrustedCommand(command: string): string {
    if (path.isAbsolute(command)) {
      return command
    }
    const dirs = this.trustedCommandDirs
    if (command.length === 0 || command === "." || command === ".." || command.includes("/") || command.includes("\0")) {
      throw newError(
        `${JSON.stringify(command)} is not a command name, it cannot be looked up in ${dirs.join(":")}. See ${UPDATE_ELEVATION_DOCS}`,
        "ERR_UPDATER_ELEVATION_COMMAND_NOT_FOUND"
      )
    }
    const resolved = this.findTrustedCommand(command)
    if (resolved == null) {
      throw newError(
        `${command} not found in ${dirs.join(":")}: electron-updater runs elevation helpers and package managers only from these directories, not from elsewhere in PATH. See ${UPDATE_ELEVATION_DOCS}`,
        "ERR_UPDATER_ELEVATION_COMMAND_NOT_FOUND"
      )
    }
    return resolved
  }

  /**
   * The first executable regular file named `command`, a bare command name, in {@link trustedCommandDirs}, symlinks
   * followed; `null` when there is none.
   */
  private findTrustedCommand(command: string): string | null {
    for (const dir of this.trustedCommandDirs) {
      const candidate = path.join(dir, command)
      if (isTrustedExecutable(candidate)) {
        return candidate
      }
    }
    return null
  }

  /**
   * The program, arguments and shell use that run `commandWithArgs` with `elevation`. The synchronous (on-quit) and the
   * asynchronous install both spawn what this returns, so the authentication dialog shows the same command for both.
   *
   * The helper is spawned by the absolute path {@link determineSudoCommand} found in the system directories, and every command
   * of the plan by the absolute path {@link resolveTrustedCommand} finds, also in an app that runs as root.
   *
   * pkexec and sudo take an argv array, so the installer path needs no escaping and no `shell: true` deprecation applies. The
   * command that installs the downloaded package runs {@link CHECKED_INSTALL_SCRIPT} with `/bin/sh -c` and gets the package on
   * stdin (`packageInput`), not its path; the other commands of the plan run as they are, without a shell, so pkexec's dialog
   * shows them (`/usr/bin/apt-get install -f -y`). An app that runs as root runs the same commands without a helper, the
   * downloaded package through the same script. gksudo, kdesudo and beesu take the command as a single string, so
   * those keep the wrapped form, which goes through a shell. Its root command runs the package manager by the absolute path
   * {@link resolveTrustedCommand} found, and `env -i` starts `/bin/bash` with an empty environment but for a PATH of
   * {@link TRUSTED_COMMAND_DIRS}: whatever of the app's environment the helper passes on to root (`BASH_ENV`, which
   * `bash -c` sources, `ENV`, `LD_PRELOAD`, `PYTHONPATH` …) reaches neither the shell nor the package manager.
   * `--norc --noprofile` keep it that way: with SHLVL unset and stdin a socket, as it is under `spawnSync`, bash takes
   * itself for a shell started by a remote shell daemon and sources `~/.bashrc` and, where it is built with one, the
   * system bashrc (`/etc/bash.bashrc`, `/etc/bashrc`), which may set PATH and other variables again.
   */
  protected elevatedCommand(commandWithArgs: string[], elevation: Elevation, packageInput: PackageInput | null = null): { cmd: string; args: string[]; useShell: boolean } {
    const [command, ...args] = commandWithArgs
    // root installs its checked copy, whose path the script appends in place of the package's path (the last argument)
    const rootArgv = (input: PackageInput | null): string[] => {
      if (input == null) {
        return [this.resolveTrustedCommand(command), ...args]
      }
      const { checksum, size } = input
      const name = `update${path.extname(args[args.length - 1] ?? "")}`
      return [
        "/bin/sh",
        "-c",
        CHECKED_INSTALL_SCRIPT,
        "electron-updater",
        checksum.algorithm,
        checksum.digest,
        String(size),
        name,
        this.resolveTrustedCommand(command),
        ...args.slice(0, -1),
      ]
    }
    if (elevation.kind === "root") {
      const [cmd, ...rootArgs] = rootArgv(packageInput)
      return { cmd, args: rootArgs, useShell: false }
    }

    const [sudo, ...sudoArgs] = elevation.helper
    if (elevation.kind === "argv") {
      return { cmd: sudo, args: [...sudoArgs, ...rootArgv(packageInput)], useShell: false }
    }

    const wrapper = this.commandWrapperFor(elevation.helper)
    const rootCommand = [this.resolveTrustedCommand(command), ...args].join(" ")
    const cleanEnv = ["-i", `PATH=${TRUSTED_COMMAND_DIRS.join(":")}`]
    return { cmd: sudo, args: [...sudoArgs, `${wrapper}/usr/bin/env`, ...cleanEnv, "/bin/bash", "--norc", "--noprofile", "-c", `'${rootCommand}'${wrapper}`], useShell: true }
  }

  /** {@link runCommandWithSudoIfNeeded} without blocking the main process while the elevation dialog is open. */
  protected async runCommandWithSudoIfNeededAsync(commandWithArgs: string[], elevation: Elevation): Promise<void> {
    const packageInput = this.openPackageInput(commandWithArgs, elevation)
    try {
      const { cmd, args, useShell } = this.elevatedCommand(commandWithArgs, elevation, packageInput)
      try {
        await this.spawnAsyncLog(cmd, args, {}, useShell, packageInput?.fd)
      } catch (error: unknown) {
        throw elevationDenial(error, elevation) ?? (packageInput == null ? error : checkedInstallFailure(error))
      }
    } finally {
      if (packageInput != null) {
        closeSync(packageInput.fd)
      }
    }
  }

  /**
   * The {@link InstallPlan} that installs the downloaded package at `installerPath`. Throws when the package cannot
   * be installed on this system (no supported package manager).
   */
  protected abstract resolveInstallPlan(installerPath: string): InstallPlan

  /**
   * Resolves once per install how its commands are elevated, and the plan they run. The installer path is only escaped
   * when the commands go through the `/bin/bash` wrapper; as an argv element the escapes would reach the package
   * manager literally. Throws when the package cannot be installed, or when its path cannot be passed safely to a wrapped
   * helper.
   */
  private prepareInstall(): { elevation: Elevation; plan: InstallPlan } {
    const resolved = this.resolveElevation()
    // the package is taken here, in the same synchronous run as the check before the install, for every command of the plan
    const checkedPackage = this.currentPackage()
    const elevation: Elevation = resolved.kind === "wrapped" || checkedPackage == null ? resolved : { ...resolved, package: checkedPackage }
    const rawInstallerPath = this.rawInstallerPath
    const installerPath = elevation.kind === "wrapped" ? this.installerPath : rawInstallerPath
    if (installerPath == null || rawInstallerPath == null) {
      throw new Error("No update filepath provided, can't quit and install")
    }
    if (elevation.kind === "argv") {
      this.limitedLogger("checked-install").info(
        `A deb, rpm or pacman update is installed with ${path.basename(elevation.helper[0])} through /bin/sh: root copies the package into a new directory only root can write, checks the copy's checksum and installs the copy. The polkit (pkexec) authentication dialog therefore names /bin/sh, and polkit or sudoers rules that name the package manager do not apply to the install; a rule for /bin/sh must not take their place. See ${CHECKED_INSTALL_DOCS}`
      )
    }
    if (elevation.kind === "wrapped") {
      checkWrappedInstallerPath(elevation.helper[0], rawInstallerPath)
      this.limitedLogger("wrapped-helper-clean-environment").warn(
        `electron-updater runs the package manager under ${path.basename(elevation.helper[0])} by its absolute path in a clean environment (env -i, PATH=${TRUSTED_COMMAND_DIRS.join(":")}), so the app's environment variables, proxy settings included, do not reach it; configure a proxy the package manager needs in its system configuration. See ${UPDATE_ELEVATION_DOCS}`
      )
    }
    return { elevation, plan: this.resolveInstallPlan(installerPath) }
  }

  private finishInstall(options: InstallOptions): boolean {
    if (options.isForceRunAfter) {
      this.app.relaunch()
    }
    return true
  }

  // must be sync (on-quit install)
  protected doInstall(options: InstallOptions): boolean {
    if (this.installerPath == null) {
      this.dispatchError(new Error("No update filepath provided, can't quit and install"))
      return false
    }
    try {
      const { elevation, plan } = this.prepareInstall()
      if (!this.verifyDownloadedUpdateBeforeInstall()) {
        return false
      }
      runInstallPlan(plan, commandWithArgs => this.runCommandWithSudoIfNeeded(commandWithArgs, elevation), this.log)
    } catch (error: unknown) {
      // on quit, an "error" listener that shows the error has no window left to show it in: the updater's own "error"
      // listener logs it, as for the async install
      this.reportInstallFailure(error)
      return false
    }
    return this.finishInstall(options)
  }

  /** {@link doInstall} without blocking the main process while the elevation dialog is open. */
  protected async doInstallAsync(options: InstallOptions): Promise<boolean> {
    if (this.installerPath == null) {
      this.dispatchError(new Error("No update filepath provided, can't quit and install"))
      return false
    }
    try {
      const { elevation, plan } = this.prepareInstall()
      if (!this.verifyDownloadedUpdateBeforeInstall()) {
        return false
      }
      await runInstallPlanAsync(plan, commandWithArgs => this.runCommandWithSudoIfNeededAsync(commandWithArgs, elevation), this.log)
    } catch (error: unknown) {
      this.reportInstallFailure(error)
      return false
    }
    return this.finishInstall(options)
  }

  /** Emits `error` for a failed install; a checked install whose copy does not have the verified checksum also removes the downloaded update. */
  private reportInstallFailure(error: unknown): void {
    if (error instanceof CheckedInstallError && error.exitCode === CHECKED_INSTALL_EXIT.packageChanged) {
      this.rejectDownloadedUpdate(error)
    } else {
      this.dispatchError(error instanceof Error ? error : new Error(String(error)))
    }
  }

  protected sudoWithArgs(installComment: string): string[] {
    const sudo = this.determineSudoCommand()
    const command = [sudo]
    if (/kdesudo/i.test(sudo)) {
      command.push("--comment", installComment)
      command.push("-c")
    } else if (/gksudo/i.test(sudo)) {
      command.push("--message", installComment)
    } else if (/pkexec/i.test(sudo)) {
      command.push("--disable-internal-agent")
    }
    return command
  }

  protected hasCommand(cmd: string): boolean {
    try {
      this.spawnSyncLog(`command`, ["-v", cmd])
      return true
    } catch {
      return false
    }
  }

  /**
   * The absolute path of the elevation helper, found in {@link trustedCommandDirs} like the package manager: spawned by a
   * bare name, it would be looked up in the user's PATH, where a planted helper would get the user's password. Throws when
   * not even sudo is there.
   */
  protected determineSudoCommand(): string {
    // pkexec first: it is the maintained, polkit-based mechanism, it is the only helper here that takes an
    // argv array (so the install runs the checked copy and the path needs no escaping), and it works under
    // Wayland. gksudo and kdesudo are unmaintained and were removed from Debian and Ubuntu; they stay as
    // fallbacks for systems without polkit.
    const sudos = ["pkexec", "gksudo", "kdesudo", "beesu"]
    for (const sudo of sudos) {
      const helper = this.findTrustedCommand(sudo)
      if (helper != null) {
        if (sudo === "pkexec") {
          this.announceSkippedLegacyHelpers()
        }
        return helper
      }
      // a helper found only outside the trusted directories is skipped, with a warning
      if (this.hasCommand(sudo)) {
        this.limitedLogger(`elevation-helper-outside-system-directories ${sudo}`).warn(
          `${sudo} found in PATH is not used: electron-updater runs an elevation helper only from ${this.trustedCommandDirs.join(":")}. See ${UPDATE_ELEVATION_DOCS}`
        )
      }
    }
    return this.resolveTrustedCommand("sudo")
  }

  private legacyHelpersChecked = false

  // once per updater: on a system that also has gksudo or kdesudo, the authentication prompt comes from polkit
  private announceSkippedLegacyHelpers(): void {
    if (this.legacyHelpersChecked) {
      return
    }
    this.legacyHelpersChecked = true
    const installed = ["gksudo", "kdesudo"].filter(helper => this.findTrustedCommand(helper) != null)
    if (installed.length !== 0) {
      this.log.warn(
        `electron-updater elevates the install with pkexec (polkit), which it tries first, so the authentication prompt comes from polkit; ${installed.join(" and ")} ${installed.length === 1 ? "is" : "are"} only used on systems without polkit. See ${UPDATE_ELEVATION_DOCS}`
      )
    }
  }

  /**
   * Detects the package manager to use based on the available commands.
   * Allows overriding the default behavior by setting the ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER environment variable.
   * If the environment variable is set, it will be used directly. (This is useful for testing each package manager logic path.)
   * Otherwise, it checks for the presence of the specified package manager commands in the order provided.
   * @param pms - An array of package manager commands to check for, in priority order.
   * @returns The detected package manager command or "unknown" if none are found.
   */
  protected detectPackageManager(pms: string[]): string {
    let availablePMs = pms
    const pmOverride = process.env.ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER?.trim()
    if (pmOverride) {
      if (!SAFE_PM_REGEX.test(pmOverride)) {
        this.log.warn(`ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER "${pmOverride}" contains unsafe characters. Ignoring override.`)
      } else {
        availablePMs = [pmOverride]
      }
    }
    // Check for the package manager in the order of priority
    for (const pm of availablePMs) {
      if (this.hasCommand(pm)) {
        return pm
      }
    }
    // return the first/default package manager in the original list if none are found, this will throw upstream for proper logging
    const searchList = pmOverride ? `ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER override "${pmOverride}", ` : ""
    const defaultPM = pms[0]
    this.log.warn(`No package manager found in the list: ${searchList}${pms.join(", ")}. Utilizing default: ${defaultPM}`)
    return defaultPM
  }
}
