import { test as baseTest, describe as baseDescribe, beforeEach, expect, vi } from "vitest"
import { ConditionalSuiteAPI, ConditionalTestAPI } from "../typings/vitest.d.ts"

// EPIPE is normal when a CI pipe closes before all output is flushed; suppress it.
for (const stream of [process.stdout, process.stderr] as NodeJS.WriteStream[]) {
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "EPIPE") {
      throw err
    }
  })
}

const isWindows = process.platform === "win32"
const isMac = process.platform === "darwin"
const isLinux = process.platform === "linux"

type Meta = Record<string, any>

function copyProps(to: any, from: any) {
  for (const key of Reflect.ownKeys(from)) {
    if (key === "length" || key === "name") {
      continue
    }
    if (key in to) {
      continue
    }
    const d = Object.getOwnPropertyDescriptor(from, key)
    if (d) {
      Object.defineProperty(to, key, d)
    }
  }
}

function createChainable(baseFn: any, meta: Meta = {}, shouldSkip = false): any {
  const wrapped: any = (name: string, ...rest: any[]) => {
    const target = shouldSkip ? baseFn.skip : baseFn

    const body = rest.pop()
    if (typeof body !== "function") {
      throw new Error(`test/describe "${name}" registered without a function body — the legacy (name, fn, timeout) signature is not supported; use test(name, { timeout }, fn)`)
    }
    const options = typeof rest[0] === "object" ? rest[0] : {}

    const finalMeta = { ...(options.meta ?? {}), ...meta }

    // Important: Pass through ALL options including timeout, retries, etc.
    // Don't wrap the body - let vitest-heavy-mutex.ts handle mutex via hooks
    const finalOptions = { ...options, meta: finalMeta }

    return target(name, finalOptions, body)
  }

  copyProps(wrapped, baseFn)

  const chain = (metaAdd: Meta, skipAdd: boolean) => createChainable(baseFn, { ...meta, ...metaAdd }, shouldSkip || skipAdd)

  const add = (prop: string, metaAdd: Meta, skipAdd: boolean) => {
    if (Object.prototype.hasOwnProperty.call(wrapped, prop)) {
      return
    }

    Object.defineProperty(wrapped, prop, {
      enumerable: true,
      configurable: false,
      get: () => chain(metaAdd, skipAdd),
    })
  }

  // Custom operators
  add("heavy", { heavy: true }, false)

  add("ifMac", { platform: "mac" }, !isMac)
  add("ifNotMac", { platformNot: "mac" }, isMac)

  add("ifWindows", { platform: "win" }, !isWindows)
  add("ifNotWindows", { platformNot: "win" }, isWindows)

  add("ifLinux", { platform: "linux" }, !isLinux)
  add("ifNotLinux", { platformNot: "linux" }, isLinux)

  // Run where wine-based Windows tooling works: native Windows and Linux (wine).
  // Skip on macOS — Catalina+ blocks 32-bit Wine and CI runners have no wine/VM available.
  add("ifWindowsOrWine", { platform: "win-or-wine" }, isMac)

  wrapped.ifEnv = (envKey: boolean | string | undefined) => {
    let condition = false
    if (typeof envKey === "boolean") {
      condition = envKey
    } else if (typeof envKey === "string") {
      const v = process.env[envKey]
      condition = !!v && v !== "0" && v.toLowerCase() !== "false"
    }
    return chain({ envCondition: true }, !condition)
  }

  wrapped.ifLazyTrue = async (fn: () => boolean | Promise<boolean>) => {
    const condition = await fn()
    return chain({ lazyCondition: true }, !condition)
  }

  return wrapped
}

export const test: ConditionalTestAPI = createChainable(baseTest)
export const describe: ConditionalSuiteAPI = createChainable(baseDescribe)
export const skip: ConditionalTestAPI = createChainable(baseTest.skip)

// Make test available globally for compatibility
;(globalThis as any).test = test
;(globalThis as any).it = test
;(globalThis as any).describe = describe

// The default copyright ("Copyright © <year> <author>") reads the current year. Pin it, so that snapshots of it don't change every January
// and a test that runs over New Year doesn't build with one year and assert the next. Only the year: vi.setSystemTime() would also stop
// Date.now(), which lock timeouts rely on. Set before each test, because many test files call vi.restoreAllMocks().
beforeEach(() => {
  vi.spyOn(Date.prototype, "getFullYear").mockReturnValue(2026)
})

export { expect }
