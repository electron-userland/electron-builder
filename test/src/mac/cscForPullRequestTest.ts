import { ignoredCscForPullRequestNotice, isSignAllowed, macSigningUnavailableError, resetIgnoredCscForPullRequestNotice } from "app-builder-lib/src/codeSign/mac/macCodeSign.js"
import { isCscForPullRequest } from "app-builder-lib/src/util/flags.js"
import { afterEach, beforeEach, describe, test, vi } from "vitest"

const PULL_REQUEST_ENV = ["GITHUB_BASE_REF", "TRAVIS_PULL_REQUEST", "CIRCLE_PULL_REQUEST", "BITRISE_PULL_REQUEST", "APPVEYOR_PULL_REQUEST_NUMBER", "CSC_FOR_PULL_REQUEST"]
const DOCS = "https://www.electron.build/docs/migration/v27-build-changes#csc-for-pull-request-true"

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!

beforeEach(() => {
  // CI may run this as a pull-request build: start from a macOS host on a build that is not one
  for (const name of PULL_REQUEST_ENV) {
    vi.stubEnv(name, undefined)
  }
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true })
  resetIgnoredCscForPullRequestNotice()
})

afterEach(() => {
  Object.defineProperty(process, "platform", originalPlatform)
  vi.unstubAllEnvs()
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

describe("ignoredCscForPullRequestNotice", () => {
  test.for(["", "1", "false"])("%j gets the rule with its docs link, once per process", (value, { expect }) => {
    vi.stubEnv("CSC_FOR_PULL_REQUEST", value)
    const notice = ignoredCscForPullRequestNotice()
    expect(notice).toContain("Only CSC_FOR_PULL_REQUEST=true signs a pull-request build")
    expect(notice).toContain(DOCS)
    expect(ignoredCscForPullRequestNotice()).toBeNull()
  })

  test("nothing when the variable is unset", ({ expect }) => {
    expect(ignoredCscForPullRequestNotice()).toBeNull()
  })

  test("nothing when the variable is true", ({ expect }) => {
    vi.stubEnv("CSC_FOR_PULL_REQUEST", "true")
    expect(ignoredCscForPullRequestNotice()).toBeNull()
  })
})
