import { verifyBuildOutput, VerificationResult } from "app-builder-lib/src/util/buildOutputVerifier"
import { readPackageInfos } from "app-builder-lib/src/util/mdmVerifier"
import { exec } from "builder-util"
import { chmod, mkdir, readFile, writeFile } from "fs/promises"
import * as path from "path"
import { writeInfoPlist } from "../helpers/mdmFixtures"

// `electron-builder verify --mdm` on real macOS artifacts, made with the macOS tools (codesign, pkgbuild, productbuild) from a tiny
// app bundle, so no Electron build is needed. This repository's CI has no signing identity and no notarization credentials: the
// signature timestamp and notarization checks run against an ad-hoc signed and an unsigned app and unsigned packages, which must fail.
// ELECTRON_BUILDER_TEST_MDM_SIGNED_OUTPUT, the output folder of a build signed with a Developer ID and notarized, runs them against
// that build too; it is never set in this repository's CI.

async function writeApp(appPath: string, version: string): Promise<void> {
  await writeInfoPlist(appPath, {
    CFBundleExecutable: "mdm",
    CFBundleIdentifier: "org.electron-builder.test.mdm",
    CFBundleName: "MDM Test",
    CFBundlePackageType: "APPL",
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
  })
  const executable = path.join(appPath, "Contents", "MacOS", "mdm")
  await mkdir(path.dirname(executable), { recursive: true })
  await writeFile(executable, "#!/bin/sh\nexit 0\n")
  await chmod(executable, 0o755)
}

/** Builds a product archive of `root` with pkgbuild and productbuild, relocatable unless `relocatable` is false (pkgbuild's default is true). */
async function buildPkg(workDir: string, root: string, file: string, relocatable: boolean): Promise<void> {
  const componentPlist = path.join(workDir, `${path.basename(file)}.plist`)
  await exec("pkgbuild", ["--analyze", "--root", root, componentPlist])
  if (!relocatable) {
    await exec("plutil", ["-replace", "0.BundleIsRelocatable", "-bool", "NO", componentPlist])
  }
  const component = path.join(workDir, `${path.basename(file)}-component.pkg`)
  await exec("pkgbuild", [
    "--root",
    root,
    "--component-plist",
    componentPlist,
    "--identifier",
    "org.electron-builder.test.mdm",
    "--version",
    "1.0.0",
    "--install-location",
    "/Applications",
    component,
  ])
  await exec("productbuild", ["--package", component, file])
}

/** The status of each result of a check, by the name of the app or pkg (an Info.plist result names the file in the app). */
const statusesOf = (results: Array<VerificationResult>, check: string) =>
  Object.fromEntries(results.filter(it => it.check === check).map(it => [path.basename(it.file.endsWith("Info.plist") ? path.dirname(path.dirname(it.file)) : it.file), it.status]))

describe.ifMac("verify --mdm on macOS", () => {
  test("unsigned and ad-hoc signed artifacts, a relocatable pkg and a prerelease version fail; what an MDM needs passes", async ({ expect, tmpDir }) => {
    const workDir = await tmpDir.createTempDir({ prefix: "mdm-work" })
    const outDir = await tmpDir.createTempDir({ prefix: "mdm-out" })
    const adHoc = path.join(outDir, "mac", "AdHoc.app")
    await writeApp(adHoc, "1.2.0")
    await exec("codesign", ["--sign", "-", "--force", adHoc])
    await writeApp(path.join(outDir, "mac-arm64", "Prerelease.app"), "1.2.0-beta.1")

    const root = path.join(workDir, "root")
    await writeApp(path.join(root, "MDM Test.app"), "1.2.0")
    await buildPkg(workDir, root, path.join(outDir, "Relocatable.pkg"), true)
    await buildPkg(workDir, root, path.join(outDir, "Fixed.pkg"), false)

    const results = await verifyBuildOutput({ outDir, config: {}, mdm: true })
    expect(statusesOf(results, "MDM signature timestamp")).toEqual({ "AdHoc.app": "failed", "Prerelease.app": "failed", "Relocatable.pkg": "failed", "Fixed.pkg": "failed" })
    const message = (check: string, name: string) => results.find(it => it.check === check && path.basename(it.file) === name)?.message
    expect(message("MDM signature timestamp", "AdHoc.app")).toContain("ad-hoc signed")
    expect(message("MDM signature timestamp", "Prerelease.app")).toBe("not signed")
    expect(message("MDM signature timestamp", "Fixed.pkg")).toBe("pkgutil --check-signature: no signature")
    expect(statusesOf(results, "MDM notarization")).toEqual({ "AdHoc.app": "failed", "Prerelease.app": "failed", "Relocatable.pkg": "failed", "Fixed.pkg": "failed" })
    expect(statusesOf(results, "MDM Info.plist")).toEqual({ "AdHoc.app": "verified", "Prerelease.app": "failed" })
    expect(statusesOf(results, "MDM install scope")).toEqual({ "Relocatable.pkg": "failed", "Fixed.pkg": "verified" })
    expect(message("MDM install scope", "Relocatable.pkg")).toContain('relocatable ("org.electron-builder.test.mdm")')
  })

  test("the PackageInfo read from the xar archive is the one pkgutil expands", async ({ expect, tmpDir }) => {
    const workDir = await tmpDir.createTempDir({ prefix: "mdm-work" })
    const root = path.join(workDir, "root")
    await writeApp(path.join(root, "MDM Test.app"), "1.2.0")
    const pkg = path.join(workDir, "Product.pkg")
    await buildPkg(workDir, root, pkg, true)
    const expanded = path.join(workDir, "expanded")
    await exec("pkgutil", ["--expand", pkg, expanded])
    const read = await readPackageInfos(pkg)
    expect(read).toEqual({ type: "read", packageInfos: [await readFile(path.join(expanded, `${path.basename(pkg)}-component.pkg`, "PackageInfo"), "utf8")] })
  })

  test.ifEnv(process.env.ELECTRON_BUILDER_TEST_MDM_SIGNED_OUTPUT)(
    "a build signed with a Developer ID and notarized passes the timestamp and notarization checks",
    async ({ expect }) => {
      const outDir = process.env.ELECTRON_BUILDER_TEST_MDM_SIGNED_OUTPUT!
      const results = await verifyBuildOutput({ outDir, config: {}, mdm: true })
      const signing = results.filter(it => it.check === "MDM signature timestamp" || it.check === "MDM notarization")
      expect(signing.length).toBeGreaterThan(0)
      expect(signing.filter(it => it.status !== "verified")).toEqual([])
    }
  )
})
