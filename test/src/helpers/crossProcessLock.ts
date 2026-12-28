import { AsyncLocalStorage } from "async_hooks"
import { createHash } from "crypto"
import { mkdir, rm, stat } from "fs/promises"
import { tmpdir } from "os"
import * as path from "path"

// A lock older than this is left over from a crashed worker and is taken over.
const STALE_LOCK_MS = 30 * 60 * 1000
const POLL_MS = 250
// A removal completes within milliseconds, so an EPERM that outlasts this many polls is a real one (5 s).
const MAX_EPERM_POLLS = 20

// Scoped to this checkout, like the heavy-test lock in vitest-heavy-mutex.ts, so runs from different checkouts don't wait on each other.
const projectHash = createHash("md5").update(process.cwd()).digest("hex").slice(0, 8)

// The names of the locks the current async call chain holds: a nested take of one of them would wait for itself until it goes stale.
const heldLocks = new AsyncLocalStorage<ReadonlySet<string>>()

export function crossProcessLockPath(name: string): string {
  return path.join(tmpdir(), `vitest-lock-${projectHash}-${name}`)
}

/**
 * Runs `task` while holding the named lock, which every vitest worker process of this checkout shares: for a machine-wide resource that
 * only some steps of a test touch, where marking the whole test heavy would serialize far more than needed. The lock is a directory,
 * because creating one is atomic on every platform. The lock is not re-entrant: taking it again inside `task` throws instead of deadlocking.
 */
export async function withCrossProcessLock<T>(name: string, task: () => Promise<T>): Promise<T> {
  const held = heldLocks.getStore() ?? new Set<string>()
  if (held.has(name)) {
    throw new Error(`the cross-process lock "${name}" is already held by this call chain and is not re-entrant`)
  }
  const lockPath = crossProcessLockPath(name)
  let epermPolls = 0
  for (;;) {
    try {
      await mkdir(lockPath)
      break
    } catch (e: any) {
      if (e.code === "EEXIST") {
        epermPolls = 0
      } else if (e.code !== "EPERM" || process.platform !== "win32" || ++epermPolls > MAX_EPERM_POLLS) {
        // on Windows, a lock directory that is just being removed (its holder released it) fails with EPERM instead
        throw e
      }
    }
    const lockStat = await stat(lockPath).catch(() => null)
    if (lockStat != null && Date.now() - lockStat.mtimeMs > STALE_LOCK_MS) {
      await rm(lockPath, { recursive: true, force: true })
      continue
    }
    await new Promise(resolve => setTimeout(resolve, POLL_MS))
  }
  try {
    return await heldLocks.run(new Set([...held, name]), task)
  } finally {
    await rm(lockPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

/**
 * Runs `task` while no other worker rewrites the user's keychain search list: createKeychain (macCodeSign.ts) reads the list and writes it
 * back with its temporary keychain added, and delete-keychain removes one, so two workers doing so at once can drop each other's keychain
 * and fail to find their identity. Every test that creates or removes a real keychain, or builds signed on macOS, takes this lock.
 */
export function withMacKeychainLock<T>(task: () => Promise<T>): Promise<T> {
  return withCrossProcessLock("mac-keychain", task)
}

/**
 * Runs `task` while no other worker adds a certificate to or removes one from `Cert:\LocalMachine\Root`, or signs with the certificate
 * of windowsSignedFixture.ts or reads such a signature back in an assertion. Several test files install a self-signed certificate with the
 * same subject into that machine-wide store and remove it again in afterAll; a file that signs or reads back a signature while another
 * changes the store intermittently fails with "UnknownError Cannot find the requested object" (CRYPT_E_NOT_FOUND). Not covered: the
 * verification inside the blackbox NSIS Authenticode update (runNsisAuthenticodeTest), which runs in the updated app.
 */
export function withWindowsMachineRootLock<T>(task: () => Promise<T>): Promise<T> {
  return withCrossProcessLock("windows-machine-root", task)
}
