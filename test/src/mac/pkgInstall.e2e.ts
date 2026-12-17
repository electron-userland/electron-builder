// Installs the pkg the `pkg` target builds the way a device management tool (Jamf, Intune, a shell script run by launchd) does:
// as root, from the command line, with no signed-in user behind it: `sudo env -i PATH=… installer -pkg <file> -target /`. Then
// checks what macOS made of it: the receipt, the installed Info.plist, the environment of the postinstall script, an upgrade over
// a running copy, a downgrade, and where the app goes when a stray copy of it is on the disk. macArchive.e2e.ts builds and expands
// pkgs but never installs one.
//
// Behavior that device management admins trip over is recorded here as it is today (snapshots), not changed: the pkg is
// relocatable by default, a downgrade keeps the newer app, and a prerelease version reaches CFBundleShortVersionString. Signature,
// trusted timestamp and staple checks need signing credentials, so they run only where the signing environment variables are set
// and are skipped in this repository's CI; the unsigned pkg every other test builds is their known-bad case.
//
// Refs #10758

import { parsePlistFile, PlistObject } from "app-builder-lib/internal";
import { hashFile } from "builder-util-runtime";
import { spawn } from "child_process";
import { isCI } from "ci-info";
import { Arch, DIR_TARGET, Platform, PkgOptions } from "electron-builder";
import { existsSync } from "fs";
import { chmod, mkdir, readdir, readFile, writeFile } from "fs/promises";
import { homedir } from "os";
import * as path from "path";
import { TmpDir } from "temp-file";
import { beforeEach, ExpectStatic, vi } from "vitest";
import { app, EXTENDED_TIMEOUT } from "../helpers/packTester";

const options = { timeout: EXTENDED_TIMEOUT } as const;

const PRODUCT_NAME = "EB Pkg E2E";
const PACKAGE_NAME = "eb-pkg-e2e";
// the pkg identifier (pkgbuild --identifier) and, filtered, the CFBundleIdentifier: the same string for this id
const APP_ID = "build.electron.test.pkg.install";
const APPLICATIONS_APP = path.join("/Applications", `${PRODUCT_NAME}.app`);
// A fixed path, so that the cleanup before a test also removes what an aborted run left. /Users/Shared is indexed by Spotlight,
// unlike the temp dir of the test.
const STRAY_DIR = "/Users/Shared/eb-pkg-e2e-stray";
const STRAY_APP = path.join(STRAY_DIR, `${PRODUCT_NAME}.app`);
// what a launchd job of a device management agent has: no HOME, no USER, no SUDO_USER
const MDM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

const SIGNING_ENV = ["CSC_LINK", "CSC_INSTALLER_LINK"];
// any one of the documented notarization credentials (see MacTargetHelper.getNotarizeOptions)
const NOTARIZATION_ENV = [
  "APPLE_API_KEY",
  "APPLE_ID",
  "APPLE_KEYCHAIN_PROFILE",
];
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
];
const hasSigningEnv = SIGNING_ENV.every((name) => !!process.env[name]);
const hasNotarizationEnv =
  hasSigningEnv && NOTARIZATION_ENV.some((name) => !!process.env[name]);

interface CommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function run(
  file: string,
  args: ReadonlyArray<string>,
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function describeResult(command: string, result: CommandResult): string {
  return `${command} exited with ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
}

/** `sudo -n`: never waits for a password, so a developer machine without passwordless sudo fails at once */
function sudo(args: ReadonlyArray<string>): Promise<CommandResult> {
  return run("sudo", ["-n", ...args]);
}

/**
 * Installs `pkg` as a device management tool does: root, the command line, and an environment with nothing but PATH in it.
 * `extraEnv` puts variables back, for the control runs that show what a signed-in user's environment changes.
 */
function installAsMdm(
  pkg: string,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<CommandResult> {
  const env = Object.entries({ PATH: MDM_PATH, ...extraEnv }).map(
    ([name, value]) => `${name}=${value}`,
  );
  return sudo([
    "env",
    "-i",
    ...env,
    "/usr/sbin/installer",
    "-verboseR",
    "-pkg",
    pkg,
    "-target",
    "/",
  ]);
}

async function expectInstalled(
  expect: ExpectStatic,
  pkg: string,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<void> {
  const result = await installAsMdm(pkg, extraEnv);
  expect(result.code, describeResult(`installer -pkg ${pkg}`, result)).toBe(0);
}

interface Receipt {
  readonly packageId: string;
  readonly version: string;
  readonly volume: string;
  readonly location: string;
}

/** The receipt `installer` left for the package, or null when there is none */
async function readReceipt(): Promise<Receipt | null> {
  const result = await run("pkgutil", ["--pkg-info", APP_ID]);
  if (result.code !== 0) {
    return null;
  }
  const fields = new Map<string, string>();
  for (const line of result.stdout.split("\n")) {
    const index = line.indexOf(": ");
    if (index > 0) {
      fields.set(
        line.substring(0, index).trim(),
        line.substring(index + 2).trim(),
      );
    }
  }
  return {
    packageId: fields.get("package-id") ?? "",
    version: fields.get("version") ?? "",
    volume: fields.get("volume") ?? "",
    location: fields.get("location") ?? "",
  };
}

interface BundleInfo {
  readonly bundleId: string;
  readonly shortVersion: string;
  readonly bundleVersion: string;
}

async function readBundleInfo(appPath: string): Promise<BundleInfo | null> {
  const file = path.join(appPath, "Contents", "Info.plist");
  if (!existsSync(file)) {
    return null;
  }
  const info = await parsePlistFile<PlistObject>(file);
  return {
    bundleId: String(info.CFBundleIdentifier),
    shortVersion: String(info.CFBundleShortVersionString),
    bundleVersion: String(info.CFBundleVersion),
  };
}

/** The version a device management inventory compares: dot-separated integers, as in CFBundleShortVersionString of Apple's own apps */
function isDotSeparatedIntegers(version: string): boolean {
  return /^\d+(\.\d+){0,2}$/.test(version);
}

/** The receipt and the installed Info.plist agree on the bundle identifier and the version, as an inventory reads them */
async function expectReceiptMatchesBundle(
  expect: ExpectStatic,
  version: string,
): Promise<void> {
  const receipt = await readReceipt();
  expect(receipt).toEqual({
    packageId: APP_ID,
    version,
    volume: "/",
    location: "Applications",
  });
  const bundle = await readBundleInfo(APPLICATIONS_APP);
  expect(
    bundle == null
      ? null
      : { bundleId: bundle.bundleId, shortVersion: bundle.shortVersion },
  ).toEqual({ bundleId: receipt?.packageId, shortVersion: receipt?.version });
}

/** Every bundle of the product directly in /Applications: an upgrade must not leave "EB Pkg E2E 2.app" or the like */
async function productBundlesInApplications(): Promise<Array<string>> {
  return (await readdir("/Applications"))
    .filter((name) => name.startsWith(PRODUCT_NAME))
    .sort();
}

interface Signature {
  /** `pkgutil --check-signature`: signed by a Developer ID Installer certificate that chains to Apple */
  readonly pkgSignedByDeveloperId: boolean;
  readonly pkgTrustedTimestamp: boolean;
  /** `stapler validate`: a notarization ticket is stapled to the pkg */
  readonly pkgStapled: boolean;
}

async function checkPkgSignature(pkg: string): Promise<Signature> {
  const signature = await run("pkgutil", ["--check-signature", pkg]);
  const stapler = await run("xcrun", ["stapler", "validate", pkg]);
  return {
    pkgSignedByDeveloperId:
      signature.code === 0 &&
      /Status: signed by a developer certificate issued by Apple/.test(
        signature.stdout,
      ),
    pkgTrustedTimestamp:
      signature.code === 0 &&
      /Signed with a trusted timestamp/.test(signature.stdout),
    pkgStapled: stapler.code === 0,
  };
}

interface AppSignature {
  readonly valid: boolean;
  readonly developerId: boolean;
  /** a secure timestamp from Apple's timestamp server (`Timestamp=`), not just the signing time of the machine (`Signed Time=`) */
  readonly secureTimestamp: boolean;
}

async function checkAppSignature(appPath: string): Promise<AppSignature> {
  const verify = await run("codesign", [
    "--verify",
    "--deep",
    "--strict",
    appPath,
  ]);
  // codesign -d writes the details to stderr
  const details = await run("codesign", ["-dvv", appPath]);
  return {
    valid: verify.code === 0,
    developerId: /^Authority=Developer ID Application: /m.test(details.stderr),
    secureTimestamp: /^Timestamp=/m.test(details.stderr),
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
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
`;
}

// The known-bad case of the "no user HOME" check: a script that writes per-user state into the HOME of the person it expects to
// have double-clicked the pkg. In a device management install there is no such HOME, and the script fails the install.
const NEEDS_USER_HOME_POSTINSTALL = `#!/bin/sh
case "$HOME" in
  /Users/*) mkdir -p "$HOME/Library/Application Support/${PRODUCT_NAME}" ;;
  *) echo "postinstall: no user HOME (HOME=\${HOME-<unset>})" >&2; exit 1 ;;
esac
`;

function parseRecord(text: string): Record<string, string> {
  const record: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) {
      record[line.substring(0, index)] = line.substring(index + 1);
    }
  }
  return record;
}

interface BuildOptions {
  readonly version: string;
  readonly pkg?: PkgOptions;
  readonly postinstall?: string;
}

interface BuiltPkg {
  readonly file: string;
  /** sha512 of app.asar in the app the pkg was made from: it differs between versions */
  readonly asarHash: string;
}

/** Builds the pkg of the product at `version` and keeps it in the temp dir of the test (the project dir is removed after the build) */
async function buildPkg(
  expect: ExpectStatic,
  tmpDir: TmpDir,
  build: BuildOptions,
): Promise<BuiltPkg> {
  let built: BuiltPkg | null = null;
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
      projectDirCreated: async (projectDir) => {
        if (build.postinstall != null) {
          const scriptsDir = path.join(projectDir, "build", "pkg-scripts");
          await mkdir(scriptsDir, { recursive: true });
          const script = path.join(scriptsDir, "postinstall");
          await writeFile(script, build.postinstall);
          await chmod(script, 0o755);
        }
      },
      packed: async (context) => {
        const pkgName = (await readdir(context.outDir)).find((it) =>
          it.endsWith(".pkg"),
        );
        if (pkgName == null) {
          throw new Error(`no .pkg in ${context.outDir}`);
        }
        const file = path.join(
          await tmpDir.getTempDir({ prefix: `pkg-${build.version}` }),
          pkgName,
        );
        // ditto keeps what a pkg may carry in extended attributes, like a stapled ticket
        await expectSuccess(expect, "ditto", [
          path.join(context.outDir, pkgName),
          file,
        ]);
        built = {
          file,
          asarHash: await hashFile(
            path.join(
              context.getResources(Platform.MAC, Arch.arm64),
              "app.asar",
            ),
          ),
        };
      },
    },
  );
  if (built == null) {
    throw new Error(
      `the build of ${PRODUCT_NAME} ${build.version} made no pkg`,
    );
  }
  return built;
}

/** Builds the app alone (dir target) and copies it to `destination` */
async function buildAppCopy(
  expect: ExpectStatic,
  version: string,
  destination: string,
): Promise<void> {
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
      packed: async (context) => {
        await expectSuccess(expect, "ditto", [
          path.dirname(context.getContent(Platform.MAC, Arch.arm64)),
          destination,
        ]);
      },
    },
  );
}

async function expectSuccess(
  expect: ExpectStatic,
  file: string,
  args: ReadonlyArray<string>,
): Promise<CommandResult> {
  const result = await run(file, args);
  expect(result.code, describeResult(`${file} ${args.join(" ")}`, result)).toBe(
    0,
  );
  return result;
}

/** Starts the installed app as the user running the test and waits until Electron is ready. The fixture app opens no window then. */
async function launchApp(
  appPath: string,
): Promise<{
  readonly pid: number;
  readonly isRunning: () => boolean;
  readonly stop: () => void;
}> {
  const executable = path.join(appPath, "Contents", "MacOS", PRODUCT_NAME);
  const child = spawn(executable, [], {
    env: { ...process.env, SNAP_LAUNCH_TEST: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let exited = false;
  child.on("exit", () => (exited = true));
  await new Promise<void>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(
      () =>
        reject(
          new Error(`${executable} was not ready within 60 s:\n${output}`),
        ),
      60_000,
    );
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes("ELECTRON_READY:")) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(
        new Error(
          `${executable} exited with ${code} before it was ready:\n${output}`,
        ),
      );
    });
  });
  const pid = child.pid;
  if (pid == null) {
    throw new Error(`${executable} has no pid`);
  }
  return { pid, isRunning: () => !exited, stop: () => child.kill("SIGKILL") };
}

/** Where the product is on the disk now, by version (null: not there) */
async function locateVersions(): Promise<Record<string, string | null>> {
  return {
    "/Applications":
      (await readBundleInfo(APPLICATIONS_APP))?.shortVersion ?? null,
    "stray copy": (await readBundleInfo(STRAY_APP))?.shortVersion ?? null,
  };
}

async function spotlightIndexingEnabled(): Promise<boolean> {
  const status = await run("mdutil", ["-s", "/"]);
  return /Indexing enabled/.test(status.stdout);
}

/** Waits until Spotlight finds a bundle with the product's identifier at `appPath` */
async function waitForSpotlight(
  appPath: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await run("mdimport", [appPath]);
    const found = await run("mdfind", [
      `kMDItemCFBundleIdentifier == '${APP_ID}'`,
    ]);
    if (found.stdout.split("\n").includes(appPath)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return false;
}

/**
 * Removes everything the tests install: running copies, the app in /Applications, the stray copy, the receipt, and the
 * LaunchServices registrations. Never throws, so it can run in a `finally` after a failed assertion.
 */
async function removeInstalledState(): Promise<void> {
  const steps: Array<[string, ReadonlyArray<string>]> = [
    ["pkill", ["-9", "-f", `/${PRODUCT_NAME}.app/Contents/MacOS/`]],
    [LSREGISTER, ["-u", APPLICATIONS_APP]],
    [LSREGISTER, ["-u", STRAY_APP]],
    ["sudo", ["-n", "rm", "-rf", APPLICATIONS_APP, STRAY_DIR]],
    // the per-user state the known-bad postinstall writes when it runs with a user HOME
    [
      "sudo",
      [
        "-n",
        "rm",
        "-rf",
        path.join(homedir(), "Library", "Application Support", PRODUCT_NAME),
      ],
    ],
    ["sudo", ["-n", "pkgutil", "--forget", APP_ID]],
  ];
  for (const [file, args] of steps) {
    // a step that cannot start (a missing tool) must not keep the others from running
    await run(file, args).catch((e: unknown) =>
      console.warn(`cleanup: ${file} ${args.join(" ")} failed: ${String(e)}`),
    );
  }
}

/** Runs `test` with nothing of the product installed before it (an aborted earlier run can leave it) and after it, pass or fail */
async function withCleanMachine(test: () => Promise<void>): Promise<void> {
  await removeInstalledState();
  try {
    await test();
  } finally {
    await removeInstalledState();
  }
}

// These tests build pkgs without signing: the environment of a developer may have signing credentials and identities in the
// keychain, and only the gated test below is about signatures.
function stubUnsignedBuild(): void {
  for (const name of [
    ...SIGNING_ENV,
    ...NOTARIZATION_ENV,
    ...OTHER_SIGNING_ENV,
  ]) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", "false");
}

// heavy: the tests install into the same /Applications path, and only one `installer` runs on a machine at a time.
// arm64 only: the builds are arm64, to launch the app natively, and the snapshots name the arch.
describe.heavy.ifMac.ifEnv(process.arch === "arm64")(
  "pkg install as a device management tool runs it",
  () => {
    beforeEach(async (context) => {
      // installer -target / needs root. The macOS runners of GitHub Actions have passwordless sudo; a developer machine may not,
      // and there these tests are skipped instead of waiting for a password. In CI, a missing sudo is a failure.
      if (!isCI && (await sudo(["true"])).code !== 0) {
        context.skip();
      }
    });

    test(
      "installs as root without a user session: receipt, Info.plist and the postinstall environment",
      options,
      ({ expect, tmpDir }) =>
        withCleanMachine(async () => {
          stubUnsignedBuild();
          const recordFile = path.join(
            await tmpDir.getTempDir({ prefix: "postinstall-record" }),
            "record.txt",
          );
          const pkg = await buildPkg(expect, tmpDir, {
            version: "1.0.0",
            postinstall: recordingPostinstall(recordFile),
          });

          // the unsigned pkg is the known-bad case of the signature checks of the gated test below
          expect(await checkPkgSignature(pkg.file)).toEqual({
            pkgSignedByDeveloperId: false,
            pkgTrustedTimestamp: false,
            pkgStapled: false,
          });

          // installer(8) as root installs an unsigned pkg: nothing on this path checks the signature, the device management tool must
          await expectInstalled(expect, pkg.file);
          await expectReceiptMatchesBundle(expect, "1.0.0");
          expect(
            await hashFile(
              path.join(APPLICATIONS_APP, "Contents", "Resources", "app.asar"),
            ),
          ).toBe(pkg.asarHash);
          expect(await productBundlesInApplications()).toEqual([
            `${PRODUCT_NAME}.app`,
          ]);

          expect(existsSync(recordFile), "the postinstall script ran").toBe(
            true,
          );
          const record = parseRecord(await readFile(recordFile, "utf8"));
          console.log(
            `postinstall environment of an install as a device management tool runs it: ${JSON.stringify(record)}`,
          );
          expect(record.uid).toBe("0");
          // whatever installer puts there, it is not the HOME of the user who started the test, and sudo left no trace
          expect(record.home).not.toBe(homedir());
          expect(record.sudo_user).toBe("<unset>");
          expect(record.install_location).toBe("/Applications");
        }),
    );

    // The check above has teeth only if an install that needs the HOME of a signed-in user fails here. The control run with the HOME
    // and USER of the user shows that the environment, not the script, makes the difference.
    test(
      "a postinstall that needs a user HOME fails the install (known-bad)",
      options,
      ({ expect, tmpDir }) =>
        withCleanMachine(async () => {
          stubUnsignedBuild();
          const pkg = await buildPkg(expect, tmpDir, {
            version: "1.0.0",
            postinstall: NEEDS_USER_HOME_POSTINSTALL,
          });

          const asMdm = await installAsMdm(pkg.file);
          expect(
            asMdm.code,
            describeResult(
              "installer -pkg (as a device management tool)",
              asMdm,
            ),
          ).not.toBe(0);

          await removeInstalledState();
          const user = process.env.USER ?? path.basename(homedir());
          await expectInstalled(expect, pkg.file, {
            HOME: homedir(),
            USER: user,
          });
          expect(
            existsSync(
              path.join(
                homedir(),
                "Library",
                "Application Support",
                PRODUCT_NAME,
              ),
            ),
          ).toBe(true);
        }),
    );

    // The device management tool does not ask the user to quit the app (must-close works in Installer.app only), so an upgrade lands
    // on a running copy. The downgrade starts where the upgrade ends (1.0.1 installed), so one test covers both.
    test(
      "upgrade over a running copy, then a downgrade",
      options,
      ({ expect, tmpDir }) =>
        withCleanMachine(async () => {
          stubUnsignedBuild();
          const oldPkg = await buildPkg(expect, tmpDir, { version: "1.0.0" });
          const newPkg = await buildPkg(expect, tmpDir, { version: "1.0.1" });
          expect(newPkg.asarHash).not.toBe(oldPkg.asarHash);

          await expectInstalled(expect, oldPkg.file);
          await expectReceiptMatchesBundle(expect, "1.0.0");

          const running = await launchApp(APPLICATIONS_APP);
          try {
            await expectInstalled(expect, newPkg.file);
            await expectReceiptMatchesBundle(expect, "1.0.1");
            expect(
              await hashFile(
                path.join(
                  APPLICATIONS_APP,
                  "Contents",
                  "Resources",
                  "app.asar",
                ),
              ),
            ).toBe(newPkg.asarHash);
            expect(await productBundlesInApplications()).toEqual([
              `${PRODUCT_NAME}.app`,
            ]);
            console.log(
              `the 1.0.0 process ${running.pid} is ${running.isRunning() ? "still running" : "gone"} after the upgrade`,
            );
          } finally {
            running.stop();
          }

          // Recorded as it is today: what a downgrade does to the receipt and to the app.
          const downgrade = await installAsMdm(oldPkg.file);
          console.log(describeResult("installer -pkg (downgrade)", downgrade));
          expect({
            installerExitCode: downgrade.code,
            receiptVersion: (await readReceipt())?.version ?? null,
            installedVersion:
              (await readBundleInfo(APPLICATIONS_APP))?.shortVersion ?? null,
          }).toMatchSnapshot();
          expect(await productBundlesInApplications()).toEqual([
            `${PRODUCT_NAME}.app`,
          ]);
        }),
    );

    // pkgbuild makes a component relocatable unless told otherwise, and electron-builder keeps that default (pkg.isRelocatable): when
    // a bundle with the same identifier is somewhere else on the disk, installer upgrades it there instead of installing into
    // /Applications (#4753, #5135). Installer finds the copy through Spotlight, so the test makes sure Spotlight has it first.
    test(
      "relocation: a stray copy of the app is present",
      options,
      ({ expect, tmpDir }) =>
        withCleanMachine(async () => {
          stubUnsignedBuild();
          const indexingWasEnabled = await spotlightIndexingEnabled();
          try {
            if (!indexingWasEnabled) {
              // the macOS runners of GitHub Actions turn Spotlight indexing off
              await expectSuccess(expect, "sudo", [
                "-n",
                "mdutil",
                "-i",
                "on",
                "/",
              ]);
            }
            const relocatablePkg = await buildPkg(expect, tmpDir, {
              version: "1.0.1",
            });
            const fixedPkg = await buildPkg(expect, tmpDir, {
              version: "1.0.1",
              pkg: { isRelocatable: false },
            });
            // an older copy of the app outside /Applications, as a person who copied it somewhere, or a build output, leaves one
            const strayCopy = path.join(
              await tmpDir.getTempDir({ prefix: "stray-copy" }),
              `${PRODUCT_NAME}.app`,
            );
            await buildAppCopy(expect, "1.0.0", strayCopy);

            const placeStrayCopy = async () => {
              await mkdir(STRAY_DIR, { recursive: true });
              await expectSuccess(expect, "ditto", [strayCopy, STRAY_APP]);
              await run(LSREGISTER, ["-f", STRAY_APP]);
              expect(
                await waitForSpotlight(STRAY_APP, 180_000),
                `Spotlight finds ${STRAY_APP}`,
              ).toBe(true);
            };

            // the default: recorded as it is today
            await placeStrayCopy();
            await expectInstalled(expect, relocatablePkg.file);
            expect(await locateVersions()).toMatchSnapshot();

            // isRelocatable: false is the check: /Applications gets the app, the stray copy is left alone
            await removeInstalledState();
            await placeStrayCopy();
            await expectInstalled(expect, fixedPkg.file);
            expect(await locateVersions()).toEqual({
              "/Applications": "1.0.1",
              "stray copy": "1.0.0",
            });
            await expectReceiptMatchesBundle(expect, "1.0.1");
          } finally {
            if (!indexingWasEnabled) {
              await sudo(["mdutil", "-i", "off", "/"]);
            }
          }
        }),
    );

    // package.json `version` becomes CFBundleShortVersionString and the receipt version as it is. Device management inventories
    // compare dot-separated integers. Recorded as it is today.
    test(
      "a prerelease version reaches CFBundleShortVersionString",
      options,
      ({ expect, tmpDir }) =>
        withCleanMachine(async () => {
          stubUnsignedBuild();
          const pkg = await buildPkg(expect, tmpDir, {
            version: "1.2.0-beta.1",
          });
          await expectInstalled(expect, pkg.file);

          const bundle = await readBundleInfo(APPLICATIONS_APP);
          const receiptVersion = (await readReceipt())?.version ?? null;
          expect({
            CFBundleShortVersionString: bundle?.shortVersion,
            CFBundleVersion: bundle?.bundleVersion,
            receiptVersion,
            dotSeparatedIntegers:
              bundle == null
                ? null
                : isDotSeparatedIntegers(bundle.shortVersion),
          }).toMatchSnapshot();
          // the check, with its known-good case: a release version passes it
          expect(isDotSeparatedIntegers("1.2.0")).toBe(true);
        }),
    );

    // Needs a Developer ID Application certificate (CSC_LINK) and a Developer ID Installer certificate (CSC_INSTALLER_LINK); the
    // staple check also needs notarization credentials. None of these are in this repository's CI. The known-bad case, an unsigned
    // pkg, is checked in the first test.
    test.ifEnv(hasSigningEnv)(
      "signed pkg: signature, trusted timestamp and staple",
      options,
      async ({ expect, tmpDir }) =>
        withCleanMachine(async () => {
          const pkg = await buildPkg(expect, tmpDir, { version: "1.0.0" });

          const signature = await checkPkgSignature(pkg.file);
          expect(signature.pkgSignedByDeveloperId).toBe(true);
          expect(signature.pkgTrustedTimestamp).toBe(true);
          expect(signature.pkgStapled).toBe(hasNotarizationEnv);
          if (hasNotarizationEnv) {
            await expectSuccess(expect, "spctl", [
              "--assess",
              "--type",
              "install",
              "-vv",
              pkg.file,
            ]);
          }

          await expectInstalled(expect, pkg.file);
          await expectReceiptMatchesBundle(expect, "1.0.0");
          expect(await checkAppSignature(APPLICATIONS_APP)).toEqual({
            valid: true,
            developerId: true,
            secureTimestamp: true,
          });
        }),
    );
  },
);
