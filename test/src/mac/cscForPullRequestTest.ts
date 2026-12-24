import { isSignAllowed, macSigningUnavailableError } from "app-builder-lib/src/codeSign/mac/macCodeSign.js"
import { log } from "builder-util"
import { isCscForPullRequest } from "app-builder-lib/src/util/flags.js"
import { afterEach, beforeEach, describe, test, vi } from "vitest"

const PULL_REQUEST_ENV = ["GITHUB_BASE_REF", "TRAVIS_PULL_REQUEST", "CIRCLE_PULL_REQUEST", "BITRISE_PULL_REQUEST", "APPVEYOR_PULL_REQUEST_NUMBER", "CSC_FOR_PULL_REQUEST"]
const DOCS = "https://www.electron.build/docs/migration/v27-build-changes#csc-for-pull-request-true"
// log.once key of the rule a pull-request build states when CSC_FOR_PULL_REQUEST is set to a value other than true
const IGNORED_VALUE_NOTICE = "ignored-csc-for-pull-request"

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!

beforeEach(() => {
  // CI may run this as a pull-request build: start from a macOS host on a build that is not one
  for (const name of PULL_REQUEST_ENV) {
    vi.stubEnv(name, undefined)
  }
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true })
  log.resetLimits(IGNORED_VALUE_NOTICE)
})

afterEach(() => {
  Object.defineProperty(process, "platform", originalPlatform)
  vi.unstubAllEnvs()
  log.resetLimits(IGNORED_VALUE_NOTICE)
})

describe("CSC_FOR_PULL_REQUEST", () => {
  test.for(["true", " true "])("%j signs a pull-request build", (value, { expect }) => {
    vi.stubEnv("GITHUB_BASE_REF", "main")
    vi.stubEnv("CSC_FOR_PULL_REQUEST", value)
    expect(isCscForPullRequest()).toBe(true)
    expect(isSignAllowed(false)).toBe(true)
    expect(macSigningUnavailableError("the macOS app", "-c.forceCodeSigning=false")).toBeNull()
  })

  // a CI template that maps an unset variable into the environment exports an empty value
  test.for(["", "  ", "1", "false"])("%j does not sign a pull-request build", (value, { expect }) => {
    vi.stubEnv("GITHUB_BASE_REF", "main")
    vi.stubEnv("CSC_FOR_PULL_REQUEST", value)
    expect(isCscForPullRequest()).toBe(false)
    expect(isSignAllowed(false)).toBe(false)
  })

  test("unset does not sign a pull-request build", ({ expect }) => {
    vi.stubEnv("GITHUB_BASE_REF", "main")
    expect(isCscForPullRequest()).toBe(false)
    expect(isSignAllowed(false)).toBe(false)
  })

  test("the forceCodeSigning error of a pull-request build states the rule with its docs link", ({ expect }) => {
    vi.stubEnv("GITHUB_BASE_REF", "main")
    vi.stubEnv("CSC_FOR_PULL_REQUEST", "1")
    const error = macSigningUnavailableError("the macOS app", "-c.forceCodeSigning=false")
    expect(error?.message).toContain("Only CSC_FOR_PULL_REQUEST=true signs a pull-request build")
    expect(error?.message).toContain(DOCS)
  })
})

describe("ignored CSC_FOR_PULL_REQUEST value", () => {
  // signDmg asks isSignAllowed(false): a pull-request build that skips signing a prepackaged app's DMG states the rule too
  test.for(["", "  ", "1"])("%j states the rule once per process, also when the caller prints no skip warning", (value, { expect }) => {
    vi.stubEnv("GITHUB_BASE_REF", "main")
    vi.stubEnv("CSC_FOR_PULL_REQUEST", value)
    expect(isSignAllowed(false)).toBe(false)
    expect(log.once(IGNORED_VALUE_NOTICE).isExhausted).toBe(true)
  })

  test("not stated for false, a deliberate off", ({ expect }) => {
    vi.stubEnv("GITHUB_BASE_REF", "main")
    vi.stubEnv("CSC_FOR_PULL_REQUEST", "false")
    expect(isSignAllowed(false)).toBe(false)
    expect(log.once(IGNORED_VALUE_NOTICE).isExhausted).toBe(false)
  })

  test("not stated when the variable is unset", ({ expect }) => {
    vi.stubEnv("GITHUB_BASE_REF", "main")
    expect(isSignAllowed(false)).toBe(false)
    expect(log.once(IGNORED_VALUE_NOTICE).isExhausted).toBe(false)
  })

  test("not stated when the variable is true", ({ expect }) => {
    vi.stubEnv("GITHUB_BASE_REF", "main")
    vi.stubEnv("CSC_FOR_PULL_REQUEST", "true")
    expect(isSignAllowed(false)).toBe(true)
    expect(log.once(IGNORED_VALUE_NOTICE).isExhausted).toBe(false)
  })

  test("not stated outside a pull-request build", ({ expect }) => {
    vi.stubEnv("CSC_FOR_PULL_REQUEST", "1")
    expect(isSignAllowed(false)).toBe(true)
    expect(log.once(IGNORED_VALUE_NOTICE).isExhausted).toBe(false)
  })
})
