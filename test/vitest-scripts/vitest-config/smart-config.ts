import * as path from "path"

export type TargetPlatform = "darwin" | "win32" | "linux" | "current"
export type SupportedPlatforms = Exclude<TargetPlatform, "current">

export const TEST_ROOT = "test/src"

/**
 * The `TEST_FILES` override as a list of trimmed, non-empty filename substrings, or `undefined` when it is unset or
 * blank. A blank value is not an override: docker/run-tests.sh always passes `-e TEST_FILES="${TEST_FILES:-}"`, so inside
 * the container an unset variable arrives as `""` — and `"".split(",")` would yield `[""]`, which `name.includes("")`
 * matches for every directory entry (helpers, shell scripts, dockerfiles …). Every reader of `TEST_FILES` goes through
 * this helper so they agree on what "no override" means. Read on each call so tests can stub the variable.
 */
export function getTestFilesOverride(): string[] | undefined {
  const tokens = (process.env.TEST_FILES ?? "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean)
  return tokens.length > 0 ? tokens : undefined
}

/**
 * Basename globs (without `.ts`) of the four test-file classes vitest admits when there is no `TEST_FILES` override:
 * `*Test` / `*test` (unit-level) and `*.e2e` / `*__e2e` (installer-reading, see isE2eTestFile in file-discovery.ts).
 * With an override, run-vitest.ts expands each token instead (see buildIncludeGlobs there).
 */
export const DEFAULT_TEST_FILE_GLOBS: ReadonlyArray<string> = ["*Test", "*test", "*.e2e", "*__e2e"]

/**
 * Which class of test files discovery admits (see file-discovery.ts):
 *  - `all`  (default) — every `*Test.ts` plus every e2e file (`*.e2e.ts`, generated `*__e2e.ts`)
 *  - `unit` — only `*Test.ts`: tests that stop once the app directory is assembled (dir targets,
 *             `afterPackTestHook`, `effectiveOptionComputed`, thrown-config tests)
 *  - `e2e`  — only the e2e files: tests that build the installer / archive and read it back
 *
 * `TEST_FILES` is an explicit override and always wins over the mode.
 */
export type TestMode = "all" | "unit" | "e2e"
const TEST_MODES: ReadonlyArray<TestMode> = ["all", "unit", "e2e"]
const rawTestMode = process.env.TEST_MODE?.trim() || "all"
if (!TEST_MODES.includes(rawTestMode as TestMode)) {
  throw new Error(`Invalid TEST_MODE "${rawTestMode}" — expected one of ${TEST_MODES.join(", ")}`)
}
export const TEST_MODE = rawTestMode as TestMode

export const CACHE_FILE = process.env.VITEST_SMART_CACHE_FILE || path.resolve(__dirname, "_vitest-smart-cache.json")

// The smart reporter, cache, and sequencer are data-collection plumbing. Their per-test
// progress lines, in-progress heartbeat, cache load/save chatter, and plan dump duplicate
// vitest's default reporter and interleave with its output (especially failure summaries),
// so they're silent by default. Set SMART_REPORTER_VERBOSE=true to restore them for local
// debugging. Cache-collection and sorting still run regardless of this flag.
export const SMART_REPORTER_VERBOSE = process.env.SMART_REPORTER_VERBOSE !== "false" && !process.env.CI

export const DEFAULT_FILE_MS = 2 * 60 * 1000
// Wall-clock budget of one CI shard. The workflow's wall time is already set by its longest fixed jobs (the e2e auto-updater and
// flatpak jobs take 20-40 min), so shards that fill this budget don't lengthen a run; they only need fewer runners.
export const DEFAULT_TARGET_MS = 30 * 60 * 1000
export const TARGET_MS = Number(process.env.VITEST_TARGET_MS) || DEFAULT_TARGET_MS
export const SAFEGUARD_MAX_SHARDS = 20

/**
 * How a CI shard runs its files on each platform's runner: `workers` test files at once (vitest `maxWorkers`; tests inside a file still
 * run one after another), which the shard planner counts as `speedup` times the work per shard. The speed-ups are measured: on the
 * first full CI run with parallel files, Linux shards (4 cores) finished ~1.6x faster, Windows ones (4 cores) ~1.45x and macOS ones
 * (3 cores, 3 files at once) only ~1.1-1.2x, as the files compete for the runner's cores and disk. Retune from the shard wall times
 * the plan reports, not from the cached file durations, which are averages over the last few runs (SMART_CACHE_HISTORY_RUNS).
 *
 * The planner job (smart-shard-count.ts) sizes every platform's matrix from this table, and each shard job re-plans with it, so it is the
 * single source for both. Runners: macos-26 (3 cores, 7 GB), ubuntu-24.04 and windows-latest (4 cores, 16 GB).
 */
export const CI_PARALLELISM: Record<SupportedPlatforms, { readonly workers: number; readonly speedup: number }> = {
  darwin: { workers: 2, speedup: 1.1 },
  linux: { workers: 4, speedup: 1.5 },
  win32: { workers: 4, speedup: 1.4 },
}

/**
 * Heavy tests (`describe.heavy` / `test.heavy`) run one at a time across all workers of a shard (vitest-heavy-mutex.ts), so a shard
 * takes at least as long as its heavy files together. Capping that at the full TARGET_MS keeps every shard within its budget; a lower cap
 * only adds runners (Windows, where half the work is heavy, would need ~40% more), since the run's wall time is set by its
 * longest fixed jobs (see DEFAULT_TARGET_MS).
 */
export const HEAVY_TARGET_MS = TARGET_MS

/**
 * How many past runs the cached average of a test or file counts for at most (vitest-smart-reporter.ts): each new run moves it by
 * 1 / (SMART_CACHE_HISTORY_RUNS + 1) of the difference, so the shard plan follows a file that got faster or slower within a few runs
 * instead of being diluted by every run since the cache was last reset. The `runs` and `fails` counters keep counting for the fail ratio.
 */
export const SMART_CACHE_HISTORY_RUNS = 4

/**
 * Test files vitest runs at once on this machine: `VITEST_MAX_WORKERS` when set, else the platform's CI_PARALLELISM in a smart-sharded
 * CI shard, and one file at a time otherwise. A run scoped with TEST_FILES is one of the dedicated jobs (e2e auto-updater, updater,
 * snap, flatpak) that install packages and apps machine-wide (`pacman -Sy`, /opt/TestApp, …) from several files, so it keeps running
 * them one after another, like a local run (the easiest to debug).
 */
export function getMaxWorkers(platform: SupportedPlatforms): number {
  const override = Number(process.env.VITEST_MAX_WORKERS)
  if (Number.isInteger(override) && override > 0) {
    return override
  }
  return process.env.CI && getTestFilesOverride() == null ? CI_PARALLELISM[platform].workers : 1
}

export const SHARD_INDEX = process.env.VITEST_SHARD_INDEX != null ? Number(process.env.VITEST_SHARD_INDEX) : null

/**
 * The exact smart cache snapshot the CI shard planner restored, as written by fetch-smart-cache.ts:
 * `<artifact-name>@<run-id>`, or `none` when the planner had no cache. Shard jobs restore this exact
 * snapshot so their in-job plan matches the matrix the planner sized.
 */
export type SmartCacheSource = { kind: "none" } | { kind: "artifact"; name: string; runId: number }

export function parseSmartCacheSource(source: string): SmartCacheSource {
  const value = source.trim()
  if (value === "none") {
    return { kind: "none" }
  }
  const at = value.lastIndexOf("@")
  const name = value.slice(0, at)
  const runId = Number(value.slice(at + 1))
  if (at <= 0 || !Number.isInteger(runId) || runId <= 0) {
    throw new Error(`Invalid smart cache source "${source}" (expected "<artifact-name>@<run-id>" or "none")`)
  }
  return { kind: "artifact", name, runId }
}

export const PLATFORM = process.platform as SupportedPlatforms

export const IS_MAC = PLATFORM === "darwin"
export const IS_WIN = PLATFORM === "win32"
export const IS_LINUX = PLATFORM === "linux"

export const UNSTABLE_FAIL_RATIO = 0.2
// Add here broken tests to exclude from smart sharding
// TODO: FIX ALL OF THESE 😅
export const skippedTests = process.env.SKIPPED_TESTS?.split(",")
  .map(s => s.trim())
  .filter(Boolean) || [
  // Runs in the "Test Flatpak" job (TEST_FILES=flatpak, which bypasses this list — see collectTests in
  // file-discovery.ts). Kept out of the docker Linux shards, where it would only `describe.ifEnv`-skip: that skip
  // still records a ~0 ms run for linux/flatpak.e2e.ts under the same `linux` cache key as the real run, and
  // merge-smart-cache.ts keeps whichever equal-runs artifact it reads first, making shard estimates nondeterministic.
  "flatpak.e2e",
  // These tests are run separately due to different docker images used for testing, and they are currently unstable in the CI environment
  // Test via `./test/src/linux/test-snap.sh`
  // "snapHeavy.e2e",
  // "snapTest",
  // General instability tests are below
  // None currently, but this is where we would add any test that is currently unstable in the CI environment and needs to be excluded from smart sharding until it can be fixed.
]
export const skipPerOSTests: Record<SupportedPlatforms, string[]> = {
  darwin: ["fpm.e2e"],
  // Linux e2e suites that only do work in the distro/AppImage images of the "Test e2e Auto Updater Linux" jobs (and,
  // for blackboxInstallTest's flatpak case, the "Test Flatpak" job), which select them by TEST_FILES (bypassing this
  // list — see collectTests in file-discovery.ts). In the docker Linux shards every test skips in milliseconds, yet the
  // shards were budgeted the e2e jobs' recorded durations under the same `linux` cache key (~30 min in total). File
  // tokens, not the `linux-pm` directory: the skip check also runs on directory names, and would hide the files from
  // TEST_FILES runs too.
  linux: [
    "blackboxInstallTest",
    "blackboxUpdateTest",
    "blackboxUpdateLinuxNextLaunch",
    "blackboxUpdateLinuxSignedManifest",
    "blackboxUpdateLinuxKeyRotation",
    "blackboxLinux__appimage",
    "blackboxUpdateAppImageRules",
    "blackboxUpdateAppImageDowngrade",
  ],
  win32: [],
}
