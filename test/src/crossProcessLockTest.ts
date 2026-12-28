import { randomBytes } from "crypto"
import * as fs from "fs/promises"
import * as path from "path"
import { afterEach, describe, expect, test, vi } from "vitest"
import { CrossProcessFileLock } from "../vitest-scripts/vitest-config/cross-process-file-lock"
import { crossProcessLockPath, withCrossProcessLock } from "./helpers/crossProcessLock"

const lockName = () => `test-${randomBytes(6).toString("hex")}`

async function makeOld(file: string, ageMs: number) {
  const then = new Date(Date.now() - ageMs)
  await fs.utimes(file, then, then)
}

describe("withCrossProcessLock", () => {
  test("holders of the same lock take turns", async () => {
    const name = lockName()
    const events: string[] = []
    const hold = (id: string) =>
      withCrossProcessLock(name, async () => {
        events.push(`${id} start`)
        await new Promise(resolve => setTimeout(resolve, 300))
        events.push(`${id} end`)
      })
    await Promise.all([hold("a"), hold("b")])
    // either may get the lock first, but the other starts only after it ends
    const first = events[0].split(" ")[0]
    const second = first === "a" ? "b" : "a"
    expect(events).toEqual([`${first} start`, `${first} end`, `${second} start`, `${second} end`])
  })

  test("the lock is released when the task throws", async () => {
    const name = lockName()
    await expect(withCrossProcessLock(name, () => Promise.reject(new Error("boom")))).rejects.toThrow("boom")
    await expect(fs.access(crossProcessLockPath(name))).rejects.toThrow()
    await expect(withCrossProcessLock(name, () => Promise.resolve("again"))).resolves.toBe("again")
  })

  test("taking a held lock again in the same call chain throws instead of waiting for itself", async () => {
    const name = lockName()
    const other = lockName()
    await expect(withCrossProcessLock(name, () => withCrossProcessLock(other, () => withCrossProcessLock(name, () => Promise.resolve("nested"))))).rejects.toThrow(
      /already held by this call chain/
    )
    // a different lock may nest, and the lock is free again afterwards
    await expect(withCrossProcessLock(name, () => withCrossProcessLock(other, () => Promise.resolve("nested")))).resolves.toBe("nested")
    await expect(fs.access(crossProcessLockPath(name))).rejects.toThrow()
  })

  test("a lock left over by a crashed worker is taken over", async () => {
    const name = lockName()
    const lockPath = crossProcessLockPath(name)
    await fs.mkdir(lockPath)
    const longAgo = new Date(Date.now() - 60 * 60 * 1000)
    await fs.utimes(lockPath, longAgo, longAgo)
    await expect(withCrossProcessLock(name, () => Promise.resolve("taken over"))).resolves.toBe("taken over")
  })
})

describe("CrossProcessFileLock (heavy-test mutex)", () => {
  test("only the holder removes the lock, so another worker's release cannot free it", async ({ tmpDir }) => {
    const file = path.join(await tmpDir.createTempDir({ prefix: "heavy-lock" }), "heavy.lock")
    const holder = new CrossProcessFileLock(file)
    const other = new CrossProcessFileLock(file)
    expect(holder.tryAcquire()).toBe(true)
    expect(other.tryAcquire()).toBe(false)

    // what a worker exiting after a short file does
    other.release()
    expect(holder.isHeld()).toBe(true)
    expect(other.tryAcquire()).toBe(false)

    holder.release()
    expect(other.tryAcquire()).toBe(true)
    other.release()
  })

  test("a lock its holder stopped touching is taken over", async ({ tmpDir }) => {
    const file = path.join(await tmpDir.createTempDir({ prefix: "heavy-lock" }), "heavy.lock")
    const crashed = new CrossProcessFileLock(file, 60_000)
    expect(crashed.tryAcquire()).toBe(true)
    // a crash ends the heartbeat thread with the process, and nothing releases the lock
    await (crashed as any).heartbeat.terminate()
    await makeOld(file, 2 * 60_000)

    const next = new CrossProcessFileLock(file, 60_000)
    expect(next.tryAcquire()).toBe(true)
    expect(crashed.isHeld()).toBe(false)
    next.release()
  })

  test("a holder whose thread is blocked in a long synchronous step keeps its lock", async ({ tmpDir }) => {
    const file = path.join(await tmpDir.createTempDir({ prefix: "heavy-lock" }), "heavy.lock")
    const holder = new CrossProcessFileLock(file, 3000, 100)
    expect(holder.tryAcquire()).toBe(true)
    // The heartbeat thread is a new isolate, which a loaded runner can be slow to start and to schedule: the block starts once it has
    // touched the lock, and the stale window leaves it 3 s between two touches (the heavy-test mutex's own leaves minutes). Without the
    // heartbeat the lock is older than that when the block ends.
    const acquiredAt = (await fs.stat(file)).mtimeMs
    await vi.waitFor(async () => expect((await fs.stat(file)).mtimeMs).toBeGreaterThan(acquiredAt), { timeout: 60_000, interval: 20 })
    // like execFileSync of an installer: this thread runs nothing for longer than the stale window
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000)

    const other = new CrossProcessFileLock(file, 3000, 100)
    expect(other.tryAcquire()).toBe(false)
    expect(holder.isHeld()).toBe(true)
    holder.release()
  })

  test("only one waiter takes over a stale lock: one that finds the takeover guard taken leaves the lock alone", async ({ tmpDir }) => {
    const file = path.join(await tmpDir.createTempDir({ prefix: "heavy-lock" }), "heavy.lock")
    await fs.writeFile(file, "crashed-owner")
    await makeOld(file, 2 * 60_000)
    // another waiter is in the middle of its takeover
    await fs.writeFile(`${file}.takeover`, "")

    const waiter = new CrossProcessFileLock(file, 60_000)
    expect(waiter.tryAcquire()).toBe(false)
    expect(await fs.readFile(file, "utf8")).toBe("crashed-owner")

    // a guard left by a waiter that crashed mid-takeover goes stale too
    await makeOld(`${file}.takeover`, 60_000)
    expect(waiter.tryAcquire()).toBe(true)
    expect(waiter.isHeld()).toBe(true)
    waiter.release()
  })
})

// On Windows a lock that its holder is just removing fails with EPERM, not EEXIST, until the removal completes.
describe("a lock that is being removed (Windows EPERM)", () => {
  const originalPlatform = process.platform
  const eperm = () => Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })

  function setPlatform(value: NodeJS.Platform) {
    Object.defineProperty(process, "platform", { value, configurable: true })
  }

  afterEach(() => {
    setPlatform(originalPlatform)
    vi.useRealTimers()
    vi.doUnmock("fs")
    vi.doUnmock("fs/promises")
    vi.resetModules()
  })

  // the modules are loaded anew with an open/mkdir that fails as told: `failure` gets the number of the attempt and returns the error, or
  // null to let the attempt through (a vitest setup file has already loaded CrossProcessFileLock)
  type Failure = (attempt: number) => Error | null
  const firstAttempt: Failure = attempt => (attempt === 1 ? eperm() : null)
  // it clears in the end, so that a lock that never gives up fails the test at once
  const many: Failure = attempt => (attempt > 100 ? null : eperm())
  // as many EPERMs, but never two in a row
  const alternating: Failure = attempt => (attempt > 200 ? null : attempt % 2 === 0 ? Object.assign(new Error("EEXIST"), { code: "EEXIST" }) : eperm())

  async function importFileLock(failure: Failure = firstAttempt) {
    vi.resetModules()
    let attempt = 0
    vi.doMock("fs", async importOriginal => {
      const actual = await importOriginal<typeof import("fs")>()
      const openSync = (...args: Parameters<typeof actual.openSync>) => {
        const error = failure(++attempt)
        if (error != null) {
          throw error
        }
        return actual.openSync(...args)
      }
      return { ...actual, openSync }
    })
    return (await import("../vitest-scripts/vitest-config/cross-process-file-lock")).CrossProcessFileLock
  }

  async function importDirLock(failure: Failure = firstAttempt) {
    vi.resetModules()
    let attempt = 0
    vi.doMock("fs/promises", async importOriginal => {
      const actual = await importOriginal<typeof import("fs/promises")>()
      const mkdir = async (...args: Parameters<typeof actual.mkdir>) => {
        const error = failure(++attempt)
        if (error != null) {
          throw error
        }
        return actual.mkdir(...args)
      }
      return { ...actual, mkdir }
    })
    return (await import("./helpers/crossProcessLock")).withCrossProcessLock
  }

  function poll(lock: CrossProcessFileLock, times: number): boolean {
    for (let i = 0; i < times; i++) {
      if (lock.tryAcquire()) {
        return true
      }
    }
    return false
  }

  test("the heavy-test mutex counts it as held and gets it on the next try", async ({ tmpDir }) => {
    const file = path.join(await tmpDir.createTempDir({ prefix: "heavy-lock" }), "heavy.lock")
    const lock = new (await importFileLock())(file)
    setPlatform("win32")
    expect(lock.tryAcquire()).toBe(false)
    expect(lock.tryAcquire()).toBe(true)
    lock.release()
  })

  test("the heavy-test mutex throws EPERM on other platforms", async ({ tmpDir }) => {
    const file = path.join(await tmpDir.createTempDir({ prefix: "heavy-lock" }), "heavy.lock")
    const lock = new (await importFileLock())(file)
    setPlatform("linux")
    expect(() => lock.tryAcquire()).toThrow("EPERM")
  })

  test("the heavy-test mutex throws an EPERM that does not clear", async ({ tmpDir }) => {
    const file = path.join(await tmpDir.createTempDir({ prefix: "heavy-lock" }), "heavy.lock")
    const lock = new (await importFileLock(many))(file)
    setPlatform("win32")
    expect(() => poll(lock, 101)).toThrow("EPERM")
  })

  test("the heavy-test mutex keeps waiting for a lock that changes hands", async ({ tmpDir }) => {
    const file = path.join(await tmpDir.createTempDir({ prefix: "heavy-lock" }), "heavy.lock")
    const lock = new (await importFileLock(alternating))(file)
    setPlatform("win32")
    expect(poll(lock, 201)).toBe(true)
    lock.release()
  })

  test("withCrossProcessLock waits for it", async () => {
    const withLock = await importDirLock()
    setPlatform("win32")
    await expect(withLock(lockName(), () => Promise.resolve("done"))).resolves.toBe("done")
  })

  test("withCrossProcessLock throws an EPERM that does not clear", async () => {
    const withLock = await importDirLock(many)
    setPlatform("win32")
    vi.useFakeTimers({ toFake: ["setTimeout"] }).setTimerTickMode("nextTimerAsync")
    await expect(withLock(lockName(), () => Promise.resolve("done"))).rejects.toThrow("EPERM")
  })

  test("withCrossProcessLock keeps waiting for a lock that changes hands", async () => {
    const withLock = await importDirLock(alternating)
    setPlatform("win32")
    vi.useFakeTimers({ toFake: ["setTimeout"] }).setTimerTickMode("nextTimerAsync")
    await expect(withLock(lockName(), () => Promise.resolve("done"))).resolves.toBe("done")
  })

  test("withCrossProcessLock throws EPERM on other platforms", async () => {
    const withLock = await importDirLock()
    setPlatform("linux")
    await expect(withLock(lockName(), () => Promise.resolve("done"))).rejects.toThrow("EPERM")
  })
})
