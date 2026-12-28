import { AllPublishOptions, newError } from "builder-util-runtime"
import { spawn } from "child_process"
import type { Stats } from "fs"
import * as path from "path"
import { AppAdapter } from "./AppAdapter.js"
import { DownloadUpdateOptions } from "./AppUpdater.js"
import { BaseUpdater, InstallOptions } from "./BaseUpdater.js"
import { findFile, UPDATE_FILE_TYPE_HINT } from "./providers/Provider.js"
import { archiveFs, extractedApp, extractTarGz, extractTarGzSync, TAR_GZ_UPDATE_DOCS } from "./tarGzExtractor.js"
import { DOWNLOAD_PROGRESS, DownloadExecutorResult, Logger, ResolvedUpdateFileInfo } from "./types.js"

// the install holds the app's app.asar, which Electron's fs would read as an archive, see archiveFs
const { accessSync, closeSync, constants: fsConstants, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } = archiveFs
const { lstat, readdir, rm } = archiveFs.promises

/**
 * What the archive of the installed version put into the install: a JSON array of every path in it, relative to the install, with `/`
 * separators. Written by electron-builder's `tar.gz` target with `linux.tarGzAutoUpdate`.
 */
const PACKAGE_FILES = "resources/package-files.json"

/** Marks `<install>.old` as made by the swap helper: written into the install right before it is moved aside. */
const REPLACED_MARKER = ".electron-updater-replaced"

/** How many files that are not the app's own an error names. */
const MAX_REPORTED_FILES = 5

/** Runs {@link TAR_GZ_SWAP_SCRIPT}: by absolute path, so that PATH cannot choose it. */
const SHELL = "/bin/sh"

/** How long the swap helper waits for the app to exit before it gives up, leaving the install as it is. */
const SWAP_TIMEOUT_SECONDS = 120

/**
 * A staging folder older than this is left over from an update that did not complete (the helper gave up, the machine went down) and is
 * removed at the next start. Well above {@link SWAP_TIMEOUT_SECONDS}: a younger one may be the one a helper is about to move into place.
 */
const STALE_STAGING_MS = 10 * 60 * 1000

/**
 * The swap helper, run by `/bin/sh` once the app quits, detached from it. A shell script rather than Node with
 * `ELECTRON_RUN_AS_NODE`: an app built with the `runAsNode` fuse disabled (a common hardening) would start itself instead.
 * Every path is a positional parameter, never part of the script, so no command is built from a path:
 *
 * `$1` the PID of the app, `$2` the install directory, `$3` the extracted app directory, `$4` the staging directory that holds it,
 * `$5` the executable's name, `$6` `1` to relaunch the app, `$7` how many seconds to wait for the app to exit, `$8` `1` when the app had
 * a `PATH`, `$9` that `PATH`, then the arguments the app is relaunched with (those it was started with, as Electron's `app.relaunch()`
 * does; `--updated` is added after a successful swap).
 *
 * The helper runs with `PATH=/usr/bin:/bin`, so that its own commands (`mv`, `rm`, `date`, `sleep`) come from the system directories;
 * the relaunched app gets the app's `PATH` back (`$8`, `$9`), and else the environment of the app.
 *
 * It waits for the app to exit (without killing it), then marks the install ({@link REPLACED_MARKER}), renames it to `<install>.old` and
 * the extracted app to the install. When the second rename fails, the first one is undone, so the installed version still starts. The
 * helper deletes nothing of the user's: the updater removed its own `<install>.old` before, so one that exists now is not touched. Exit
 * codes: 3 the app did not exit in time, 4 `<install>.old` exists, 5 the install cannot be moved aside, 6 the update cannot be moved into
 * place (rolled back), 7 the rollback failed too. After 4, 5 and 6 it relaunches the installed version, and after 3 to 6 it removes the
 * staging directory. After 7 it leaves everything as it is: the installed version is in `<install>.old`. The app removes `<install>.old` and stale staging directories at its next start.
 *
 * The existence checks before the two renames are not atomic with them: a directory that appears in between makes `mv` move into it.
 * Only the same user can create one there (a folder every user can write to is refused), and `mv -T` is not in every `mv`.
 * @internal
 */
export const TAR_GZ_SWAP_SCRIPT = `
pid=$1 install=$2 staged=$3 staging=$4 executable=$5 relaunch=$6 timeout=$7 app_has_path=$8 app_path=$9
shift 9
old="$install.old"
log() { printf 'electron-updater tar.gz swap: %s\\n' "$*" >&2; }
start_app() {
  (
    if [ "$app_has_path" = 1 ]; then PATH=$app_path; export PATH; else unset PATH; fi
    exec "$@" </dev/null >/dev/null 2>&1
  ) &
}
# the installed version is in place: remove the update, and give the user their app back
not_installed() {
  status=$1
  shift
  rm -rf -- "$staging"
  if [ "$relaunch" = 1 ]; then start_app "$install/$executable" "$@"; fi
  exit "$status"
}
deadline=$(( $(date +%s) + timeout ))
while kill -0 "$pid" 2>/dev/null; do
  if [ "$(date +%s)" -ge "$deadline" ]; then
    log "the app (pid $pid) did not exit within $timeout seconds: the update is not installed"
    rm -rf -- "$staging"
    exit 3
  fi
  sleep 0.2 2>/dev/null || sleep 1
done
if [ -e "$old" ] || [ -L "$old" ]; then
  log "$old exists: the update is not installed"
  not_installed 4 "$@"
fi
marker="$install/${REPLACED_MARKER}"
if ! ( : > "$marker" ) || ! mv -- "$install" "$old"; then
  rm -f -- "$marker"
  log "cannot move $install aside: the update is not installed"
  not_installed 5 "$@"
fi
if [ -e "$install" ] || [ -L "$install" ] || ! mv -- "$staged" "$install"; then
  log "cannot move the update into $install: rolling back"
  if [ -e "$install" ] || [ -L "$install" ] || ! mv -- "$old" "$install"; then
    log "cannot roll back: the installed version is in $old"
    exit 7
  fi
  rm -f -- "$marker"
  not_installed 6 "$@"
fi
rmdir -- "$staging" 2>/dev/null
if [ "$relaunch" = 1 ]; then start_app "$install/$executable" "$@" --updated; fi
`

/** The prefix of the staging directories next to the install `installRoot`. */
function stagingPrefix(installRoot: string): string {
  return path.join(path.dirname(installRoot), `.${path.basename(installRoot)}.update-`)
}

/**
 * The directory of the install that runs `executable`: the directory that contains it, resolved by realpath, so that a symbolic link to
 * the install (or to a directory on the way) is not what gets replaced. The update replaces this whole directory, and the next start
 * removes the previous one with everything in it.
 * @internal
 */
export function resolveTarGzInstallRoot(executable: string): string {
  const dir = path.dirname(executable)
  try {
    return realpathSync.native(dir)
  } catch (e: unknown) {
    throw newError(
      `Cannot locate the tar.gz install of the app: ${dir} cannot be resolved (${e instanceof Error ? e.message : String(e)}). See ${TAR_GZ_UPDATE_DOCS}`,
      "ERR_UPDATER_TAR_GZ_INSTALL_NOT_FOUND"
    )
  }
}

/**
 * Why the install `installRoot` cannot be replaced by the current user, or `null` when it can: the update is extracted next to it and
 * swapped in with renames, which needs write access to its parent directory. An install the user cannot write to (an administrator's
 * `/opt` folder, a read-only mount) should be a deb, rpm or pacman package. Also refused, because the renames would fail or not be safe:
 * - a parent that everyone can write to (`/tmp`): between the two renames, another user could put a folder of their own in the install's place;
 * - an install of another user (one that was extracted or updated with `sudo`): its previous version could not be removed;
 * - an install that is a mount point (a container volume), which cannot be renamed.
 * @internal
 */
export function tarGzInstallAccessError(installRoot: string): Error | null {
  const parent = path.dirname(installRoot)
  if (parent === installRoot) {
    return newError(`The tar.gz install of the app cannot be updated: it runs from the filesystem root. See ${TAR_GZ_UPDATE_DOCS}`, "ERR_UPDATER_TAR_GZ_INSTALL_NOT_WRITABLE")
  }
  try {
    accessSync(parent, fsConstants.W_OK | fsConstants.X_OK)
  } catch (e: unknown) {
    return newError(
      `The tar.gz install of the app in ${installRoot} cannot be updated: the current user cannot write to ${parent} (${e instanceof Error ? e.message : String(e)}), ` +
        `where the update is extracted and swapped in. Install the app into a folder the user owns, or use the deb, rpm or pacman target for installs that need administrator rights. See ${TAR_GZ_UPDATE_DOCS}`,
      "ERR_UPDATER_TAR_GZ_INSTALL_NOT_WRITABLE"
    )
  }
  const refuse = (reason: string, code: string) => newError(`The tar.gz install of the app in ${installRoot} cannot be updated: ${reason}. See ${TAR_GZ_UPDATE_DOCS}`, code)
  let install: Stats
  let parentStats: Stats
  try {
    install = statSync(installRoot)
    parentStats = statSync(parent)
  } catch (e: unknown) {
    return refuse(`it cannot be read (${e instanceof Error ? e.message : String(e)})`, "ERR_UPDATER_TAR_GZ_INSTALL_NOT_WRITABLE")
  }
  if ((parentStats.mode & 0o002) !== 0) {
    return refuse(
      `every user can write to ${parent}, so another user could replace the app during the update. Move the app into a folder that only its user can write to`,
      "ERR_UPDATER_TAR_GZ_INSTALL_SHARED_FOLDER"
    )
  }
  if (install.uid !== process.getuid?.()) {
    return refuse(
      `it belongs to another user (uid ${install.uid}), so its files could not be removed. Extract it again as the user who runs the app, without sudo`,
      "ERR_UPDATER_TAR_GZ_INSTALL_NOT_WRITABLE"
    )
  }
  if (install.dev !== parentStats.dev) {
    return refuse("it is a mount point, which cannot be replaced", "ERR_UPDATER_TAR_GZ_INSTALL_NOT_WRITABLE")
  }
  return null
}

/**
 * Why an update would leave an app that does not start, or `null`: where the system does not let users create namespaces (as Ubuntu 24.04
 * does by default), Chromium needs `chrome-sandbox` to belong to root with the setuid bit, which someone set by hand after the archive was
 * extracted. The update, extracted by the user, cannot have either.
 * @internal
 */
export function tarGzSandboxError(installRoot: string): Error | null {
  const helper = lstatSync(path.join(installRoot, "chrome-sandbox"), { throwIfNoEntry: false })
  if (helper == null || helper.uid !== 0 || (helper.mode & 0o4000) === 0) {
    return null
  }
  return newError(
    `The tar.gz install of the app in ${installRoot} cannot be updated: its chrome-sandbox belongs to root and has the setuid bit, which the update would not have, so the ` +
      `updated app would not start on this system. Install the new version by hand and set up its chrome-sandbox again, or use the deb, rpm or pacman package. See ${TAR_GZ_UPDATE_DOCS}`,
    "ERR_UPDATER_TAR_GZ_SETUID_SANDBOX"
  )
}

/** The paths {@link PACKAGE_FILES} lists, or `null` without a valid list. */
function readPackageFiles(installRoot: string): ReadonlySet<string> | null {
  try {
    const paths: unknown = JSON.parse(readFileSync(path.join(installRoot, PACKAGE_FILES), "utf8"))
    return Array.isArray(paths) && paths.every((it): it is string => typeof it === "string") ? new Set(paths) : null
  } catch {
    return null
  }
}

/**
 * What makes `installRoot` more than the app, or `null` when it holds nothing but the app. The update replaces the whole directory of
 * the executable and the previous one is deleted, so an archive that was extracted straight into a folder with other files (`~/Downloads`)
 * would take those with it. Only what the archive of the installed version lists is the app's: anything else, or an install without that
 * list, must not be replaced or removed.
 */
function foreignContent(installRoot: string): string | null {
  const files = readPackageFiles(installRoot)
  if (files == null) {
    return `${PACKAGE_FILES}, which lists the files of the app, is missing or not valid`
  }
  const others: Array<string> = []
  // links are not followed: a rename moves, and a removal removes, the link and not what it leads to
  const directories = [""]
  try {
    for (let dir = directories.pop(); dir !== undefined && others.length < MAX_REPORTED_FILES; dir = directories.pop()) {
      for (const entry of readdirSync(path.join(installRoot, dir), { withFileTypes: true })) {
        const file = path.posix.join(dir, entry.name)
        if (files.has(file)) {
          if (entry.isDirectory()) {
            directories.push(file)
          }
        } else if (file !== REPLACED_MARKER || !entry.isFile()) {
          others.push(file)
        }
      }
    }
  } catch (e: unknown) {
    return `it cannot be read (${e instanceof Error ? e.message : String(e)})`
  }
  return others.length === 0 ? null : `it holds files that are not the app's: ${others.slice(0, MAX_REPORTED_FILES).join(", ")}`
}

/**
 * Why the install `installRoot` must not be replaced, or `null` when it holds nothing but the app (see {@link foreignContent}).
 * @internal
 */
export function tarGzInstallContentError(installRoot: string): Error | null {
  const reason = foreignContent(installRoot)
  return reason == null
    ? null
    : newError(
        `The tar.gz install of the app in ${installRoot} cannot be updated: the update replaces this whole folder, and ${reason}. ` +
          `Keep the app in a folder of its own. See ${TAR_GZ_UPDATE_DOCS}`,
        "ERR_UPDATER_TAR_GZ_INSTALL_HAS_OTHER_FILES"
      )
}

/**
 * Why `<install>.old`, which the update needs as the name of the previous version, must stay, or `null` when there is none or it can be
 * removed: only one that the swap helper made ({@link REPLACED_MARKER}) and that holds nothing but the app.
 */
function previousVersionError(installRoot: string): Error | null {
  const old = `${installRoot}.old`
  if (lstatSync(old, { throwIfNoEntry: false }) == null) {
    return null
  }
  const isMarked = lstatSync(old).isDirectory() && lstatSync(path.join(old, REPLACED_MARKER), { throwIfNoEntry: false })?.isFile() === true
  const reason = isMarked ? foreignContent(old) : "electron-updater did not create it"
  return reason == null
    ? null
    : newError(
        `The tar.gz install of the app in ${installRoot} cannot be updated: the update needs the name ${old}, which exists and is kept: ${reason}. ` +
          `Move or remove it. See ${TAR_GZ_UPDATE_DOCS}`,
        "ERR_UPDATER_TAR_GZ_PREVIOUS_VERSION_KEPT"
      )
}

/**
 * Moves an `<install>.old` that {@link previousVersionError} lets go into a staging directory of its own, for the caller to remove, or
 * returns `null` without one. Moved first, so that a removal that is interrupted, or runs twice, does not leave a part of it under that name.
 */
function setPreviousVersionAside(installRoot: string): string | null {
  const old = `${installRoot}.old`
  if (lstatSync(old, { throwIfNoEntry: false }) == null) {
    return null
  }
  const dir = mkdtempSync(stagingPrefix(installRoot))
  try {
    renameSync(old, path.join(dir, "previous"))
  } catch (e: unknown) {
    rmSync(dir, { recursive: true, force: true })
    throw e
  }
  return dir
}

/**
 * What the start of an app installed from a tar.gz archive removes: `<install>.old`, the previous version that the last update left (kept
 * when it is not the updater's or holds other files, see {@link previousVersionError}), and the staging directories of updates that did not
 * complete, once they are older than {@link STALE_STAGING_MS} (a younger one may be the one a helper is about to move into place).
 * @internal
 */
export async function removeTarGzUpdateLeftovers(installRoot: string, log: Pick<Logger, "info">): Promise<void> {
  const kept = previousVersionError(installRoot)
  if (kept != null) {
    log.info(kept.message)
  } else {
    const previous = setPreviousVersionAside(installRoot)
    if (previous != null) {
      log.info(`Removing the previous version ${installRoot}.old`)
      await rm(previous, { recursive: true, force: true })
    }
  }
  const prefix = stagingPrefix(installRoot)
  const parent = path.dirname(prefix)
  for (const name of await readdir(parent)) {
    const staging = path.join(parent, name)
    if (!staging.startsWith(prefix)) {
      continue
    }
    const stats = await lstat(staging).catch(() => null)
    if (stats != null && stats.isDirectory() && Date.now() - stats.mtimeMs > STALE_STAGING_MS) {
      log.info(`Removing the staging directory ${staging} of an update that did not complete`)
      await rm(staging, { recursive: true, force: true })
    }
  }
}

/**
 * Updates an app installed from the Linux `tar.gz` target, into a folder the user can write to: electron-builder writes
 * `resources/package-type` = `tar.gz` into the archive when `linux.tarGzAutoUpdate` is set.
 *
 * The install is the whole directory that contains the executable (see {@link resolveTarGzInstallRoot}): everything in it is replaced, so
 * an install that holds anything but the app is not updated (see {@link tarGzInstallContentError}).
 * The archive is downloaded and verified as any update, extracted into a staging directory next to the install (by Node, with the
 * entry checks of `TarExtractor`), and swapped in by a detached helper ({@link TAR_GZ_SWAP_SCRIPT}) once the app exited. The next start
 * removes the previous version (`<install>.old`) and stale staging directories.
 */
export class TarGzUpdater extends BaseUpdater {
  constructor(options?: AllPublishOptions | null, app?: AppAdapter) {
    super(options, app)
    // a tick after ready, so that the logger the app sets right after creating the updater is used
    void this.app
      .whenReady()
      .then(() => new Promise<void>(resolve => setImmediate(resolve)))
      .then(() => (this.app.isPackaged ? removeTarGzUpdateLeftovers(resolveTarGzInstallRoot(process.execPath), this.log) : undefined))
      .catch((e: unknown) => this.log.warn(`Cannot remove the leftovers of a previous tar.gz update: ${e instanceof Error ? e.message : String(e)}`))
  }

  // the swap needs no elevation, so the automatic install at startup is allowed
  protected get isAutoInstallOnNextLaunchSupported(): boolean {
    return true
  }

  protected findUpdateFile(files: Array<ResolvedUpdateFileInfo>): ResolvedUpdateFileInfo | null | undefined {
    return findFile(files, "tar.gz")
  }

  /** The install directory, or an error that says why it cannot be updated. */
  private resolveInstall(): { readonly installRoot: string } | { readonly error: Error } {
    let installRoot: string
    try {
      installRoot = resolveTarGzInstallRoot(process.execPath)
    } catch (e: unknown) {
      return { error: e instanceof Error ? e : new Error(String(e)) }
    }
    const error = tarGzInstallAccessError(installRoot) ?? tarGzSandboxError(installRoot) ?? tarGzInstallContentError(installRoot) ?? previousVersionError(installRoot)
    return error == null ? { installRoot } : { error }
  }

  /*** @private */
  protected doDownloadUpdate(downloadUpdateOptions: DownloadUpdateOptions): Promise<DownloadExecutorResult> {
    const provider = downloadUpdateOptions.updateInfoAndProvider.provider
    const fileInfo = this.findUpdateFile(provider.resolveFiles(downloadUpdateOptions.updateInfoAndProvider.info))
    if (fileInfo == null) {
      return Promise.reject(
        newError(
          `No .tar.gz file in the files of update ${downloadUpdateOptions.updateInfoAndProvider.info.version}. ${UPDATE_FILE_TYPE_HINT}`,
          "ERR_UPDATER_UPDATE_FILE_NOT_FOUND"
        )
      )
    }
    // before the download: an install that cannot be replaced is not worth downloading an update for
    const install = this.resolveInstall()
    if ("error" in install) {
      return Promise.reject(install.error)
    }
    return this.executeDownload({
      fileExtension: "tar.gz",
      fileInfo,
      downloadUpdateOptions,
      task: async (updateFile, downloadOptions) => {
        if (this.listenerCount(DOWNLOAD_PROGRESS) > 0) {
          downloadOptions.onProgress = it => this.emitDownloadProgress(it)
        }
        await this.httpExecutor.download(fileInfo.url, updateFile, downloadOptions)
      },
    })
  }

  /** The update file and the install it replaces, once the update is verified again; `null` when it must not be installed. */
  private prepareInstall(): { readonly installerPath: string; readonly installRoot: string } | null {
    const installerPath = this.installerPath
    if (installerPath == null) {
      this.dispatchError(new Error("No update filepath provided, can't quit and install"))
      return null
    }
    if (!this.verifyDownloadedUpdateBeforeInstall()) {
      return null
    }
    const install = this.resolveInstall()
    if ("error" in install) {
      throw install.error
    }
    const previous = setPreviousVersionAside(install.installRoot)
    if (previous != null) {
      rmSync(previous, { recursive: true, force: true })
    }
    return { installerPath, installRoot: install.installRoot }
  }

  // the install on quit cannot wait: the archive is decompressed in memory
  protected doInstall(options: InstallOptions): boolean {
    const prepared = this.prepareInstall()
    if (prepared == null) {
      return false
    }
    const staging = mkdtempSync(stagingPrefix(prepared.installRoot))
    try {
      extractTarGzSync(prepared.installerPath, staging)
      this.startSwap(prepared.installRoot, staging, options)
    } catch (e: unknown) {
      rmSync(staging, { recursive: true, force: true })
      throw e
    }
    return true
  }

  protected async doInstallAsync(options: InstallOptions): Promise<boolean> {
    const prepared = this.prepareInstall()
    if (prepared == null) {
      return false
    }
    const staging = mkdtempSync(stagingPrefix(prepared.installRoot))
    try {
      await extractTarGz(prepared.installerPath, staging)
      this.startSwap(prepared.installRoot, staging, options)
    } catch (e: unknown) {
      rmSync(staging, { recursive: true, force: true })
      throw e
    }
    return true
  }

  /** Checks the extracted app and starts the helper that swaps it in once the app exited. */
  private startSwap(installRoot: string, staging: string, options: InstallOptions): void {
    const executableName = path.basename(process.execPath)
    const appDir = extractedApp(staging, executableName)

    try {
      accessSync(SHELL, fsConstants.X_OK)
    } catch (e: unknown) {
      throw newError(
        `The tar.gz update is not installed: ${SHELL}, which swaps it in, cannot be run (${e instanceof Error ? e.message : String(e)}). See ${TAR_GZ_UPDATE_DOCS}`,
        "ERR_UPDATER_TAR_GZ_SWAP_FAILED"
      )
    }
    const appPath = process.env.PATH
    const args = [
      String(process.pid),
      installRoot,
      appDir,
      staging,
      executableName,
      options.isForceRunAfter ? "1" : "0",
      String(SWAP_TIMEOUT_SECONDS),
      appPath == null ? "0" : "1",
      appPath ?? "",
      // the script adds --updated: once, also for a session that was itself relaunched by an update
      ...process.argv.slice(1).filter(it => it !== "--updated"),
    ]
    this.log.info(`Swapping the tar.gz update into ${installRoot} once the app exited`)
    const stderr = this.openSwapLog()
    try {
      const child = spawn(SHELL, ["-c", TAR_GZ_SWAP_SCRIPT, "electron-updater-tar-gz-swap", ...args], {
        detached: true,
        stdio: ["ignore", "ignore", stderr ?? "ignore"],
        // the helper's own commands come from the system directories; it gives the relaunched app this PATH back (see TAR_GZ_SWAP_SCRIPT)
        env: { ...process.env, PATH: "/usr/bin:/bin" },
      })
      child.on("error", error => this.log.error(`The tar.gz swap helper failed: ${error.message}`))
      child.unref()
    } finally {
      if (stderr != null) {
        closeSync(stderr)
      }
    }
  }

  /** The file the helper writes why it failed to, in the updater cache; `null` when there is none. Never throws. */
  private openSwapLog(): number | null {
    const cacheDir = this.downloadedUpdateHelper?.cacheDir
    if (cacheDir == null) {
      return null
    }
    try {
      return openSync(path.join(cacheDir, "tar-gz-swap.log"), "w", 0o600)
    } catch (e: unknown) {
      this.log.warn(`Cannot open the log of the tar.gz swap helper: ${e instanceof Error ? e.message : String(e)}`)
      return null
    }
  }
}
