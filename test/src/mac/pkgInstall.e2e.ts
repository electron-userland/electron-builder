// Installs the pkg the `pkg` target builds the way a device management tool (its agent, or a shell script run by launchd) does:
// as root, from the command line, with no signed-in user behind it: `sudo env -i PATH=… installer -pkg <file> -target /`. Then
// checks what macOS made of it: the receipt, the installed Info.plist, the environment of the postinstall script, an upgrade over
// a running copy, a downgrade, and where the app goes when a stray copy of it is on the disk. macArchive.e2e.ts builds and expands
// pkgs but never installs one.
//
// Behavior that device management admins trip over is recorded here as it is today (snapshots), not changed: the pkg is
// relocatable by default, a downgrade keeps the newer app, and a prerelease version reaches CFBundleShortVersionString. Signature,
// trusted timestamp and staple checks need signing credentials, so they run only where the signing environment variables are set
// and are skipped in this repository's CI; the unsigned pkg the first test builds, and the app it installs, are their known-bad cases.
//
// Refs #10758

import { parsePlistFile, PlistObject } from "app-builder-lib/internal"
import { hashFile } from "builder-util-runtime"
import { spawn } from "child_process"
import { isCI } from "ci-info"
import { Arch, DIR_TARGET, Platform, PkgOptions } from "electron-builder"
import { existsSync } from "fs"
import { chmod, mkdir, readdir, readFile, writeFile } from "fs/promises"
import { homedir } from "os"
import * as path from "path"
import { TmpDir } from "temp-file"
import { setTimeout as sleep } from "timers/promises"
import { afterEach, beforeEach, ExpectStatic, vi } from "vitest"
import { app, EXTENDED_TIMEOUT } from "../helpers/packTester"

const options = { timeout: EXTENDED_TIMEOUT } as const

const PRODUCT_NAME = "EB Pkg E2E"
const PACKAGE_NAME = "eb-pkg-e2e"
// the pkg identifier (pkgbuild --identifier) and, filtered, the CFBundleIdentifier: the same string for this id
const APP_ID = "build.electron.test.pkg.install"
const APPLICATIONS_APP = path.join("/Applications", `${PRODUCT_NAME}.app`)
// A fixed path, so that the cleanup before a test also removes what an aborted run left. /Users/Shared is indexed by Spotlight,
// unlike the temp dir of the test.
const STRAY_DIR = "/Users/Shared/eb-pkg-e2e-stray"
const STRAY_APP = path.join(STRAY_DIR, `${PRODUCT_NAME}.app`)
// what a launchd job of a device management agent has: no HOME, no USER, no SUDO_USER
const MDM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin"
const LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

const SIGNING_ENV = ["CSC_LINK", "CSC_INSTALLER_LINK"]
// any one of the documented notarization credentials (see MacTargetHelper.getNotarizeOptions)
const NOTARIZATION_ENV = ["APPLE_API_KEY", "APPLE_ID", "APPLE_KEYCHAIN_PROFILE"]
// the rest of what the signing and notarization steps read, stubbed out for the unsigned builds
const OTHER_SIGNING_ENV = [
  "CSC_NAME",
  "CSC_KEY_PASSWORD",
  "CSC_INSTALLER_KEY_PASSWORD",
  "APPLE_APP_SPECIFIC_PASSWORD",
  "APPLE_TEAM_ID",
  "APPLE_API_KEY_ID",
  "APPLE_API_ISSUER",
  "APPLE_KEYCHAIN",
]
const hasSigningEnv = SIGNING_ENV.every(name => !!process.env[name])
const hasNotarizationEnv = hasSigningEnv && NOTARIZATION_ENV.some(name => !!process.env[name])

interface CommandResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

/**
 * `signal`: the signal of the test (`context.signal`), aborted when the test times out. vitest does not wait for the body of a
 * timed-out test, so without it an install or a Spotlight wait could still be running when the next test starts. Commands that
 * the cleanup hooks run pass none.
 */
function run(file: string, args: ReadonlyArray<string>, signal?: AbortSignal): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    // not even started: spawn with an aborted signal starts the process before it kills it
    if (signal?.aborted) {
      reject(new Error(`${file} not started: the test was aborted`))
      return
    }
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"], signal })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
    child.on("error", reject)
    child.on("close", code => resolve({ code, stdout, stderr }))
  })
}

function describeResult(command: string, result: CommandResult): string {
  return `${command} exited with ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
}

/** `sudo -n`: never waits for a password, so a developer machine without passwordless sudo fails at once */
function sudo(args: ReadonlyArray<string>, signal?: AbortSignal): Promise<CommandResult> {
  return run("sudo", ["-n", ...args], signal)
}

/**
 * Installs `pkg` as a device management tool does: root, the command line, and an environment with nothing but PATH in it.
 * `extraEnv` puts variables back, for the control runs that show what a signed-in user's environment changes.
 */
function installAsMdm(signal: AbortSignal, pkg: string, extraEnv: Readonly<Record<string, string>> = {}): Promise<CommandResult> {
  const env = Object.entries({ PATH: MDM_PATH, ...extraEnv }).map(([name, value]) => `${name}=${value}`)
  return sudo(["env", "-i", ...env, "/usr/sbin/installer", "-verboseR", "-pkg", pkg, "-target", "/"], signal)
}

async function expectInstalled(expect: ExpectStatic, signal: AbortSignal, pkg: string, extraEnv?: Readonly<Record<string, string>>): Promise<void> {
  const result = await installAsMdm(signal, pkg, extraEnv)
  expect(result.code, describeResult(`installer -pkg ${pkg}`, result)).toBe(0)
}

interface Receipt {
  readonly packageId: string
  readonly version: string
  readonly volume: string
  readonly location: string
}

/** The receipt `installer` left for the package, or null when there is none */
async function readReceipt(): Promise<Receipt | null> {
  const result = await run("pkgutil", ["--pkg-info", APP_ID])
  if (result.code !== 0) {
    return null
  }
  const fields = new Map<string, string>()
  for (const line of result.stdout.split("\n")) {
    const index = line.indexOf(": ")
    if (index > 0) {
      fields.set(line.substring(0, index).trim(), line.substring(index + 2).trim())
    }
  }
  return {
    packageId: fields.get("package-id") ?? "",
    version: fields.get("version") ?? "",
    volume: fields.get("volume") ?? "",
    location: fields.get("location") ?? "",
  }
}

interface BundleInfo {
  readonly bundleId: string
  readonly shortVersion: string
  readonly bundleVersion: string
}

async function readBundleInfo(appPath: string): Promise<BundleInfo | null> {
  const file = path.join(appPath, "Contents", "Info.plist")
  if (!existsSync(file)) {
    return null
  }
  const info = await parsePlistFile<PlistObject>(file)
  const text = (key: string) => {
    const value = info[key]
    return typeof value === "string" ? value : `<${key} is not a string: ${JSON.stringify(value)}>`
  }
  return { bundleId: text("CFBundleIdentifier"), shortVersion: text("CFBundleShortVersionString"), bundleVersion: text("CFBundleVersion") }
}

/** The version a device management inventory compares: dot-separated integers, as in CFBundleShortVersionString of the apps that ship with macOS */
function isDotSeparatedIntegers(version: string): boolean {
  return /^\d+(\.\d+){0,2}$/.test(version)
}

/** The receipt and the installed Info.plist agree on the bundle identifier and the version, as an inventory reads them */
async function expectReceiptMatchesBundle(expect: ExpectStatic, version: string): Promise<void> {
  const receipt = await readReceipt()
  expect(receipt).toEqual({
    packageId: APP_ID,
    version,
    volume: "/",
    location: "Applications",
  })
  const bundle = await readBundleInfo(APPLICATIONS_APP)
  expect(bundle == null ? null : { bundleId: bundle.bundleId, shortVersion: bundle.shortVersion }).toEqual({ bundleId: receipt?.packageId, shortVersion: receipt?.version })
}

/** Every bundle of the product directly in /Applications: an upgrade must not leave "EB Pkg E2E 2.app" or the like */
async function productBundlesInApplications(): Promise<Array<string>> {
  return (await readdir("/Applications")).filter(name => name.startsWith(PRODUCT_NAME)).sort()
}

interface Signature {
  /** `pkgutil --check-signature`: signed by a Developer ID Installer certificate that chains to Apple */
  readonly pkgSignedByDeveloperId: boolean
  readonly pkgTrustedTimestamp: boolean
  /** `stapler validate`: a notarization ticket is stapled to the pkg */
  readonly pkgStapled: boolean
}

async function checkPkgSignature(pkg: string): Promise<Signature> {
  const signature = await run("pkgutil", ["--check-signature", pkg])
  const stapler = await run("xcrun", ["stapler", "validate", pkg])
  return {
    pkgSignedByDeveloperId: signature.code === 0 && /Status: signed by a developer certificate issued by Apple/.test(signature.stdout),
    pkgTrustedTimestamp: signature.code === 0 && /Signed with a trusted timestamp/.test(signature.stdout),
    pkgStapled: stapler.code === 0,
  }
}

interface AppSignature {
  readonly valid: boolean
  readonly developerId: boolean
  /** a secure timestamp from the timestamp server of the certificate issuer (`Timestamp=`), not just the signing time of the machine (`Signed Time=`) */
  readonly secureTimestamp: boolean
}

async function checkAppSignature(appPath: string): Promise<AppSignature> {
  const verify = await run("codesign", ["--verify", "--deep", "--strict", appPath])
  // codesign -d writes the details to stderr
  const details = await run("codesign", ["-dvv", appPath])
  return {
    valid: verify.code === 0,
    developerId: /^Authority=Developer ID Application: /m.test(details.stderr),
    secureTimestamp: /^Timestamp=/m.test(details.stderr),
  }
}

/** The installed app is signed for distribution: the whole bundle verifies, by a Developer ID Application certificate, with a secure timestamp */
function isSignedForDistribution(signature: AppSignature): boolean {
  return signature.valid && signature.developerId && signature.secureTimestamp
}

/**
 * Gatekeeper accepts the pkg for installation because of its Developer ID signature (`source=Developer ID` or `source=Notarized
 * Developer ID`). An exit code of 0 alone is not enough: with assessments turned off (`spctl --master-disable`), spctl accepts
 * any pkg, with `override=security disabled` in place of the source.
 */
async function gatekeeperAcceptsInstall(pkg: string): Promise<boolean> {
  // spctl writes the assessment to stderr
  const result = await run("spctl", ["--assess", "--type", "install", "-vv", pkg])
  console.log(describeResult(`spctl --assess --type install ${pkg}`, result))
  return result.code === 0 && /^source=(Notarized )?Developer ID$/m.test(result.stderr)
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** A postinstall that writes what it ran as, and with which environment, to `recordFile` */
function recordingPostinstall(recordFile: string): string {
  return `#!/bin/sh
{
  echo "uid=$(id -u)"
  echo "home=\${HOME-<unset>}"
  echo "user=\${USER-<unset>}"
  echo "sudo_user=\${SUDO_USER-<unset>}"
  echo "install_location=$2"
} > ${shellQuote(recordFile)}
chmod 644 ${shellQuote(recordFile)}
`
}

// The known-bad case of the "no user HOME" check: a script that writes per-user state into the HOME of the person it expects to
// have double-clicked the pkg. In a device management install there is no such HOME, and the script fails the install.
const NEEDS_USER_HOME_POSTINSTALL = `#!/bin/sh
case "$HOME" in
  /Users/*) mkdir -p "$HOME/Library/Application Support/${PRODUCT_NAME}" ;;
  *) echo "postinstall: no user HOME (HOME=\${HOME-<unset>})" >&2; exit 1 ;;
esac
`

function parseRecord(text: string): Record<string, string> {
  const record: Record<string, string> = {}
  for (const line of text.split("\n")) {
    const index = line.indexOf("=")
    if (index > 0) {
      record[line.substring(0, index)] = line.substring(index + 1)
    }
  }
  return record
}

interface BuildOptions {
  readonly version: string
  readonly pkg?: PkgOptions
  readonly postinstall?: string
}

interface BuiltPkg {
  readonly file: string
  /** sha512 of app.asar in the app the pkg was made from: it differs between versions */
  readonly asarHash: string
}

/** Builds the pkg of the product at `version` and keeps it in the temp dir of the test (the project dir is removed after the build) */
async function buildPkg(expect: ExpectStatic, tmpDir: TmpDir, build: BuildOptions): Promise<BuiltPkg> {
  let built: BuiltPkg | null = null
  await app(
    expect,
    {
      targets: Platform.MAC.createTarget("pkg", Arch.arm64),
      config: {
        appId: APP_ID,
        productName: PRODUCT_NAME,
        extraMetadata: { name: PACKAGE_NAME, version: build.version },
        pkg: build.pkg,
      },
    },
    {
      signedMac: false,
      projectDirCreated: async projectDir => {
        if (build.postinstall != null) {
          const scriptsDir = path.join(projectDir, "build", "pkg-scripts")
          await mkdir(scriptsDir, { recursive: true })
          const script = path.join(scriptsDir, "postinstall")
          await writeFile(script, build.postinstall)
          await chmod(script, 0o755)
        }
      },
      packed: async context => {
        const pkgName = (await readdir(context.outDir)).find(it => it.endsWith(".pkg"))
        if (pkgName == null) {
          throw new Error(`no .pkg in ${context.outDir}`)
        }
        const file = path.join(await tmpDir.createTempDir({ prefix: `pkg-${build.version}` }), pkgName)
        // ditto, not a rename: the temp dir may be on another volume, and ditto keeps the extended attributes
        await expectSuccess(expect, "ditto", [path.join(context.outDir, pkgName), file])
        built = {
          file,
          asarHash: await hashFile(path.join(context.getResources(Platform.MAC, Arch.arm64), "app.asar")),
        }
      },
    }
  )
  if (built == null) {
    throw new Error(`the build of ${PRODUCT_NAME} ${build.version} made no pkg`)
  }
  return built
}

/** Builds the app alone (dir target) and copies it to `destination` */
async function buildAppCopy(expect: ExpectStatic, version: string, destination: string): Promise<void> {
  await app(
    expect,
    {
      targets: Platform.MAC.createTarget(DIR_TARGET, Arch.arm64),
      config: {
        appId: APP_ID,
        productName: PRODUCT_NAME,
        extraMetadata: { name: PACKAGE_NAME, version },
      },
    },
    {
      signedMac: false,
      packed: async context => {
        await expectSuccess(expect, "ditto", [path.dirname(context.getContent(Platform.MAC, Arch.arm64)), destination])
      },
    }
  )
}

async function expectSuccess(expect: ExpectStatic, file: string, args: ReadonlyArray<string>, signal?: AbortSignal): Promise<CommandResult> {
  const result = await run(file, args, signal)
  expect(result.code, describeResult(`${file} ${args.join(" ")}`, result)).toBe(0)
  return result
}

/** Starts the installed app as the user running the test and waits until Electron is ready. The fixture app opens no window then. */
async function launchApp(
  appPath: string,
  signal: AbortSignal
): Promise<{
  readonly pid: number
  readonly isRunning: () => boolean
  readonly stop: () => void
}> {
  const executable = path.join(appPath, "Contents", "MacOS", PRODUCT_NAME)
  const child = spawn(executable, [], {
    env: { ...process.env, SNAP_LAUNCH_TEST: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    signal,
  })
  let exited = false
  child.on("exit", () => (exited = true))
  await new Promise<void>((resolve, reject) => {
    let output = ""
    const timer = setTimeout(() => reject(new Error(`${executable} was not ready within 60 s:\n${output}`)), 60_000)
    const onData = (chunk: Buffer) => {
      output += chunk.toString()
      if (output.includes("ELECTRON_READY:")) {
        clearTimeout(timer)
        resolve()
      }
    }
    child.on("error", error => {
      clearTimeout(timer)
      reject(error)
    })
    child.stdout.on("data", onData)
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()))
    child.on("exit", code => {
      clearTimeout(timer)
      reject(new Error(`${executable} exited with ${code} before it was ready:\n${output}`))
    })
  })
  const pid = child.pid
  if (pid == null) {
    throw new Error(`${executable} has no pid`)
  }
  return { pid, isRunning: () => !exited, stop: () => child.kill("SIGKILL") }
}

/** Where the product is on the disk now, by version (null: not there) */
async function locateVersions(): Promise<Record<string, string | null>> {
  return {
    "/Applications": (await readBundleInfo(APPLICATIONS_APP))?.shortVersion ?? null,
    "stray copy": (await readBundleInfo(STRAY_APP))?.shortVersion ?? null,
  }
}

async function spotlightIndexingEnabled(): Promise<boolean> {
  const status = await run("mdutil", ["-s", "/"])
  return /Indexing enabled/.test(status.stdout)
}

/** Waits until Spotlight finds a bundle with the product's identifier at `appPath` */
async function waitForSpotlight(appPath: string, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await run("mdimport", [appPath], signal)
    const found = await run("mdfind", [`kMDItemCFBundleIdentifier == '${APP_ID}'`], signal)
    if (found.stdout.split("\n").includes(appPath)) {
      return true
    }
    await sleep(2000, undefined, { signal })
  }
  return false
}

/**
 * Removes everything the tests install: running copies, the app in /Applications, the stray copy, the receipt, and the
 * LaunchServices registrations. Never throws, so a failed step does not keep the others, or the hooks after it, from running.
 */
async function removeInstalledState(): Promise<void> {
  const steps: Array<[string, ReadonlyArray<string>]> = [
    ["pkill", ["-9", "-f", `/${PRODUCT_NAME}.app/Contents/MacOS/`]],
    [LSREGISTER, ["-u", APPLICATIONS_APP]],
    [LSREGISTER, ["-u", STRAY_APP]],
    ["sudo", ["-n", "rm", "-rf", APPLICATIONS_APP, STRAY_DIR]],
    // the per-user state the known-bad postinstall writes when it runs with a user HOME
    ["sudo", ["-n", "rm", "-rf", path.join(homedir(), "Library", "Application Support", PRODUCT_NAME)]],
    ["sudo", ["-n", "pkgutil", "--forget", APP_ID]],
  ]
  for (const [file, args] of steps) {
    // a step that cannot start (a missing tool) must not keep the others from running
    await run(file, args).catch((e: unknown) => console.warn(`cleanup: ${file} ${args.join(" ")} failed: ${String(e)}`))
  }
}

// These tests build pkgs without signing: the environment of a developer may have signing credentials and identities in the
// keychain, and only the gated test below is about signatures.
function stubUnsignedBuild(): void {
  for (const name of [...SIGNING_ENV, ...NOTARIZATION_ENV, ...OTHER_SIGNING_ENV]) {
    vi.stubEnv(name, undefined)
  }
  vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", "false")
}

// heavy: the tests install into the same /Applications path, and only one `installer` runs on a machine at a time.
// arm64 only: the builds are arm64, to launch the app natively, and the snapshots name the arch.
describe.heavy.ifMac.ifEnv(process.arch === "arm64")("pkg install as a device management tool runs it", () => {
  let cleanupNeeded = false

  // Nothing of the product is installed before a test (an aborted earlier run can leave it) or after it, pass, fail or time out.
  // The cleanup is a hook, not a `finally` in the test: vitest awaits hooks before the next test starts, but not the body of a
  // test that timed out (the commands of that body stop through its signal, see run()).
  beforeEach(async context => {
    // installer -target / needs root. The hosted macOS CI runners have passwordless sudo; a developer machine may not,
    // and there these tests are skipped instead of waiting for a password. In CI, a missing sudo is a failure.
    if (!isCI && (await sudo(["true"])).code !== 0) {
      context.skip()
    }
    cleanupNeeded = true
    await removeInstalledState()
  })

  afterEach(async () => {
    // the vitest config does not set `unstubEnvs`: without this, the signing variables the unsigned tests remove stay removed
    // for the signed test
    vi.unstubAllEnvs()
    if (cleanupNeeded) {
      cleanupNeeded = false
      await removeInstalledState()
    }
  })

  test("installs as root without a user session: receipt, Info.plist and the postinstall environment", options, async ({ expect, tmpDir, signal }) => {
    stubUnsignedBuild()
    const recordFile = path.join(await tmpDir.createTempDir({ prefix: "postinstall-record" }), "record.txt")
    const pkg = await buildPkg(expect, tmpDir, {
      version: "1.0.0",
      postinstall: recordingPostinstall(recordFile),
    })

    // the unsigned pkg is the known-bad case of the pkg checks of the gated signed test below
    expect(await checkPkgSignature(pkg.file)).toEqual({
      pkgSignedByDeveloperId: false,
      pkgTrustedTimestamp: false,
      pkgStapled: false,
    })
    expect(await gatekeeperAcceptsInstall(pkg.file)).toBe(false)

    // installer(8) as root installs an unsigned pkg: nothing on this path checks the signature, the device management tool must
    await expectInstalled(expect, signal, pkg.file)
    await expectReceiptMatchesBundle(expect, "1.0.0")
    expect(await hashFile(path.join(APPLICATIONS_APP, "Contents", "Resources", "app.asar"))).toBe(pkg.asarHash)
    expect(await productBundlesInApplications()).toEqual([`${PRODUCT_NAME}.app`])

    // The installed unsigned app is the known-bad case of the app check of the signed test. It is not plain unsigned: the
    // Electron binaries come signed, and electron-builder signs the Electron Framework again ad hoc after it embeds the ASAR
    // integrity digest. What codesign makes of it is recorded as it is today; the check is that it is not signed for distribution.
    const appSignature = await checkAppSignature(APPLICATIONS_APP)
    expect(appSignature).toMatchSnapshot()
    expect(isSignedForDistribution(appSignature)).toBe(false)

    expect(existsSync(recordFile), "the postinstall script ran").toBe(true)
    const record = parseRecord(await readFile(recordFile, "utf8"))
    console.log(`postinstall environment of an install as a device management tool runs it: ${JSON.stringify(record)}`)
    expect(record.uid).toBe("0")
    // whatever installer puts there, it is not the HOME of the user who started the test, and sudo left no trace
    expect(record.home).not.toBe(homedir())
    expect(record.sudo_user).toBe("<unset>")
    expect(record.install_location).toBe("/Applications")
  })

  // The check above has teeth only if an install that needs the HOME of a signed-in user fails here. The control run with the HOME
  // and USER of the user shows that the environment, not the script, makes the difference.
  test("a postinstall that needs a user HOME fails the install (known-bad)", options, async ({ expect, tmpDir, signal }) => {
    stubUnsignedBuild()
    const pkg = await buildPkg(expect, tmpDir, {
      version: "1.0.0",
      postinstall: NEEDS_USER_HOME_POSTINSTALL,
    })

    const asMdm = await installAsMdm(signal, pkg.file)
    expect(asMdm.code, describeResult("installer -pkg (as a device management tool)", asMdm)).not.toBe(0)

    await removeInstalledState()
    const user = process.env.USER ?? path.basename(homedir())
    await expectInstalled(expect, signal, pkg.file, {
      HOME: homedir(),
      USER: user,
    })
    expect(existsSync(path.join(homedir(), "Library", "Application Support", PRODUCT_NAME))).toBe(true)
  })

  // The device management tool does not ask the user to quit the app (must-close works in Installer.app only), so an upgrade lands
  // on a running copy. The downgrade starts where the upgrade ends (1.0.1 installed), so one test covers both.
  test("upgrade over a running copy, then a downgrade", options, async ({ expect, tmpDir, signal }) => {
    stubUnsignedBuild()
    const oldPkg = await buildPkg(expect, tmpDir, { version: "1.0.0" })
    const newPkg = await buildPkg(expect, tmpDir, { version: "1.0.1" })
    expect(newPkg.asarHash).not.toBe(oldPkg.asarHash)

    await expectInstalled(expect, signal, oldPkg.file)
    await expectReceiptMatchesBundle(expect, "1.0.0")

    const running = await launchApp(APPLICATIONS_APP, signal)
    try {
      // the scenario of the test: the 1.0.0 process is running when installer starts
      expect(running.isRunning(), "the 1.0.0 app is running when the upgrade starts").toBe(true)
      await expectInstalled(expect, signal, newPkg.file)
      await expectReceiptMatchesBundle(expect, "1.0.1")
      expect(await hashFile(path.join(APPLICATIONS_APP, "Contents", "Resources", "app.asar"))).toBe(newPkg.asarHash)
      expect(await productBundlesInApplications()).toEqual([`${PRODUCT_NAME}.app`])
      // Recorded as it is today: whether installer left the old process running (it does not quit apps)
      expect({ oldProcessRunningAfterUpgrade: running.isRunning() }).toMatchSnapshot()
    } finally {
      running.stop()
    }

    // Recorded as it is today: what a downgrade does to the receipt and to the app.
    const downgrade = await installAsMdm(signal, oldPkg.file)
    console.log(describeResult("installer -pkg (downgrade)", downgrade))
    expect({
      installerExitCode: downgrade.code,
      receiptVersion: (await readReceipt())?.version ?? null,
      installedVersion: (await readBundleInfo(APPLICATIONS_APP))?.shortVersion ?? null,
    }).toMatchSnapshot()
    expect(await productBundlesInApplications()).toEqual([`${PRODUCT_NAME}.app`])
  })

  // pkgbuild makes a component relocatable unless told otherwise, and electron-builder keeps that default (pkg.isRelocatable): when
  // a bundle with the same identifier is somewhere else on the disk, installer upgrades it there instead of installing into
  // /Applications (#4753, #5135). Installer finds the copy through Spotlight, so the test makes sure Spotlight has it first.
  test("relocation: a stray copy of the app is present", options, async ({ expect, tmpDir, signal, onTestFinished }) => {
    stubUnsignedBuild()
    if (!(await spotlightIndexingEnabled())) {
      // The hosted macOS CI runners turn Spotlight indexing off. It is turned off again in a hook, which vitest awaits
      // before the next test also when this one times out.
      onTestFinished(async () => {
        const restore = await sudo(["mdutil", "-i", "off", "/"])
        if (restore.code !== 0) {
          console.warn(describeResult("sudo mdutil -i off / (restoring Spotlight indexing)", restore))
        }
      })
      await expectSuccess(expect, "sudo", ["-n", "mdutil", "-i", "on", "/"], signal)
    }
    const relocatablePkg = await buildPkg(expect, tmpDir, {
      version: "1.0.1",
    })
    const fixedPkg = await buildPkg(expect, tmpDir, {
      version: "1.0.1",
      pkg: { isRelocatable: false },
    })
    // an older copy of the app outside /Applications, as a person who copied it somewhere, or a build output, leaves one
    const strayCopy = path.join(await tmpDir.createTempDir({ prefix: "stray-copy" }), `${PRODUCT_NAME}.app`)
    await buildAppCopy(expect, "1.0.0", strayCopy)

    const placeStrayCopy = async () => {
      await mkdir(STRAY_DIR, { recursive: true })
      await expectSuccess(expect, "ditto", [strayCopy, STRAY_APP], signal)
      await run(LSREGISTER, ["-f", STRAY_APP], signal)
      expect(await waitForSpotlight(STRAY_APP, 180_000, signal), `Spotlight finds ${STRAY_APP}`).toBe(true)
    }

    // the default: recorded as it is today, with where the receipt points (what an inventory reads after the install)
    await placeStrayCopy()
    await expectInstalled(expect, signal, relocatablePkg.file)
    expect({ ...(await locateVersions()), receiptLocation: (await readReceipt())?.location ?? null }).toMatchSnapshot()

    // isRelocatable: false is the check: /Applications gets the app, the stray copy is left alone
    await removeInstalledState()
    await placeStrayCopy()
    await expectInstalled(expect, signal, fixedPkg.file)
    expect(await locateVersions()).toEqual({
      "/Applications": "1.0.1",
      "stray copy": "1.0.0",
    })
    await expectReceiptMatchesBundle(expect, "1.0.1")
  })

  // package.json `version` becomes CFBundleShortVersionString and the receipt version as it is. Device management inventories
  // compare dot-separated integers. Recorded as it is today.
  test("a prerelease version reaches CFBundleShortVersionString", options, async ({ expect, tmpDir, signal }) => {
    stubUnsignedBuild()
    const pkg = await buildPkg(expect, tmpDir, {
      version: "1.2.0-beta.1",
    })
    await expectInstalled(expect, signal, pkg.file)

    const bundle = await readBundleInfo(APPLICATIONS_APP)
    const receiptVersion = (await readReceipt())?.version ?? null
    expect({
      CFBundleShortVersionString: bundle?.shortVersion,
      CFBundleVersion: bundle?.bundleVersion,
      receiptVersion,
      dotSeparatedIntegers: bundle == null ? null : isDotSeparatedIntegers(bundle.shortVersion),
    }).toMatchSnapshot()
    // the check, with its known-good case: a release version passes it
    expect(isDotSeparatedIntegers("1.2.0")).toBe(true)
  })

  // Needs a Developer ID Application certificate (CSC_LINK) and a Developer ID Installer certificate (CSC_INSTALLER_LINK); the
  // staple and Gatekeeper checks also need notarization credentials. None of these are in this repository's CI. The known-bad
  // cases, the unsigned pkg and the app it installs, are checked in the first test.
  test.ifEnv(hasSigningEnv)("signed pkg: signature, trusted timestamp and staple", options, async ({ expect, tmpDir, signal }) => {
    const pkg = await buildPkg(expect, tmpDir, { version: "1.0.0" })

    const signature = await checkPkgSignature(pkg.file)
    expect(signature.pkgSignedByDeveloperId).toBe(true)
    expect(signature.pkgTrustedTimestamp).toBe(true)
    expect(signature.pkgStapled).toBe(hasNotarizationEnv)
    if (hasNotarizationEnv) {
      expect(await gatekeeperAcceptsInstall(pkg.file)).toBe(true)
    }

    await expectInstalled(expect, signal, pkg.file)
    await expectReceiptMatchesBundle(expect, "1.0.0")
    const appSignature = await checkAppSignature(APPLICATIONS_APP)
    expect(appSignature).toEqual({
      valid: true,
      developerId: true,
      secureTimestamp: true,
    })
    expect(isSignedForDistribution(appSignature)).toBe(true)
  })
})
