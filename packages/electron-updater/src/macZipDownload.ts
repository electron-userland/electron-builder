import { CancellationError, DownloadOptions, hashFile, HttpError, newError, UpdateFileInfo } from "builder-util-runtime"
import { createHash } from "crypto"
import { lstat, mkdir, mkdtemp, readdir, rename, rm, rmdir } from "fs/promises"
import * as path from "path"
import type { ElectronHttpExecutor } from "./electronHttpExecutor.js"
import type { ResolvedUpdateFileInfo } from "./types.js"

export async function getMacZipCheckpoint(cacheDir: string, { sha512, size }: UpdateFileInfo): Promise<string | null> {
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 || typeof sha512 !== "string" || !/^(?:[a-f\d]{128}|[A-Za-z\d+/]{86}==)$/i.test(sha512)) {
    return null
  }

  const directory = path.join(cacheDir, "mac-zip-partials")
  await removeExpiredCheckpoints(directory)
  const key = createHash("sha256").update(`${size}:${sha512}`).digest("hex")
  return path.join(directory, `${key}.part`)
}

export async function downloadMacZip(
  executor: Pick<ElectronHttpExecutor, "download">,
  asset: ResolvedUpdateFileInfo,
  destination: string,
  options: DownloadOptions,
  checkpoint: string | null
): Promise<void> {
  const { sha512, size } = asset.info
  if (checkpoint == null || size == null) {
    await executor.download(asset.url, destination, options)
    return
  }

  const directory = path.dirname(checkpoint)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const workingDirectory = await mkdtemp(path.join(directory, "download-"))
  const partial = path.join(workingDirectory, "update.zip")
  try {
    // Claim the partial before writing so two updater processes cannot append to the same file.
    try {
      await rename(checkpoint, partial)
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error
      }
    }
    const offset = await partialSize(partial)
    const encoding = sha512.length === 128 ? "hex" : "base64"
    const expectedHash = encoding === "hex" ? sha512.toLowerCase() : sha512
    let verified = false
    if (offset > 0 && offset <= size) {
      try {
        if (offset < size) {
          const ownHeaders = { ...options.ownHeaders, Range: `bytes=${offset}-`, "Accept-Encoding": "identity" }
          await executor.download(asset.url, partial, {
            ...options,
            headers: { ...options.headers, ...ownHeaders },
            ownHeaders,
            resume: { offset, size },
          })
        }
        verified = (await partialSize(partial)) === size && (await hashFile(partial, "sha512", encoding)) === expectedHash
      } catch (error) {
        if (
          !hasCode(error, "ERR_UPDATER_INVALID_DOWNLOAD_RANGE") &&
          !hasCode(error, "ERR_UPDATER_DOWNLOAD_SIZE_EXCEEDED") &&
          !(error instanceof HttpError && error.statusCode === 416)
        ) {
          throw error
        }
      }
    }
    if (!verified) {
      await rm(partial, { force: true })
      await executor.download(asset.url, partial, options)
      if ((await partialSize(partial)) !== size) {
        throw newError(
          `The macOS update ZIP does not match its declared size of ${size} bytes. Publish the ZIP and latest-mac.yml from the same build. ` +
            "See https://www.electron.build/docs/migration/v27-runtime-changes#full-downloads-stop-at-the-declared-size",
          "ERR_UPDATER_DOWNLOAD_SIZE_MISMATCH"
        )
      }
    }
    if (options.cancellationToken.cancelled) {
      throw new CancellationError()
    }
    await rename(partial, destination)
  } catch (error) {
    if (hasCode(error, "ERR_UPDATER_REQUEST_TIMEOUT")) {
      const bytes = await partialSize(partial)
      if (bytes > 0 && bytes <= size) {
        await rename(partial, checkpoint).catch(() => {})
      }
    }
    throw error
  } finally {
    await rm(workingDirectory, { recursive: true, force: true }).catch(() => {})
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code
}

async function partialSize(file: string): Promise<number> {
  try {
    const entry = await lstat(file)
    return entry.isFile() ? entry.size : 0
  } catch (error) {
    if (!hasCode(error, "ENOENT")) {
      throw error
    }
    return 0
  }
}

async function removeExpiredCheckpoints(directory: string): Promise<void> {
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000
  for (const entry of await readdir(directory).catch(() => [])) {
    const workDir = /^download-[a-zA-Z0-9]{6}$/.test(entry)
    if (!workDir && !/^[a-f\d]{64}\.part$/.test(entry)) {
      continue
    }
    const file = path.join(directory, entry)
    const info = await lstat(file).catch(() => null)
    if (info == null || info.mtimeMs >= cutoff) {
      continue
    }
    if (!workDir && info.isFile()) {
      await rm(file, { force: true }).catch(() => {})
    } else if (workDir && info.isDirectory()) {
      // A crash can leave a working directory behind. Writes update the ZIP's mtime, not its parent's.
      const partial = path.join(file, "update.zip")
      const zip = await lstat(partial).catch(() => null)
      if (zip?.isFile() && zip.mtimeMs < cutoff) {
        await rm(partial, { force: true }).catch(() => {})
      }
      // Only remove empty directories. Never recursively remove another downloader's files.
      await rmdir(file).catch(() => {})
    }
  }
}
