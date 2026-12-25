import { readAuthenticodeTimestampWithPowerShell } from "app-builder-lib/src/codeSign/win/authenticodeSignature"
import { verifyBuildOutput, VerificationResult } from "app-builder-lib/src/util/buildOutputVerifier"
import { readMsiPropertiesWithWindowsInstaller } from "app-builder-lib/src/util/mdmVerifier"
import { Arch, Configuration, Platform } from "electron-builder"
import { writeFile } from "fs/promises"
import * as path from "path"
import { afterAll, ExpectStatic } from "vitest"
import { app } from "../helpers/packTester"
import { cleanupWindowsSignedFixture, createSignedExecutable, getWindowsSignedFixture } from "../helpers/windowsSignedFixture"

// `electron-builder verify --mdm` on real Windows artifacts: the Property table of an MSI built by electron-builder, read with Windows
// Installer, and the timestamp of a real Authenticode signature, read with Get-AuthenticodeSignature. The MSIs are unsigned (no signing
// certificate in this repository's CI), so their timestamp check fails as it must for an unsigned installer.

async function mdmResultsOfMsi(expect: ExpectStatic, perMachine: boolean): Promise<Array<VerificationResult>> {
  return mdmResultsOf(expect, ["msi"], { msi: { perMachine } })
}

async function mdmResultsOf(expect: ExpectStatic, targets: Array<string>, config: Configuration): Promise<Array<VerificationResult>> {
  let results: Array<VerificationResult> | null = null
  await app(
    expect,
    { targets: Platform.WINDOWS.createTarget(targets, Arch.x64), config },
    {
      packed: async context => {
        results = (await verifyBuildOutput({ outDir: context.outDir, config: {}, mdm: true })).filter(it => it.check.startsWith("MDM"))
      },
    }
  )
  if (results == null) {
    throw new Error("the build did not run the packed hook")
  }
  return results
}

describe.ifWindows("verify --mdm on Windows", () => {
  afterAll(() => cleanupWindowsSignedFixture())

  // the default that website/docs/msi.md warns about: ALLUSERS=2 with MSIINSTALLPERUSER=1, which installs per user also as SYSTEM
  test("the default MSI installs per user, which fails; its UpgradeCode passes", async ({ expect }) => {
    const results = await mdmResultsOfMsi(expect, false)
    expect(results.map(it => [it.check, path.extname(it.file), it.status])).toEqual([
      ["MDM signature timestamp", ".msi", "failed"],
      ["MDM install scope", ".msi", "failed"],
      ["MDM upgrade code", ".msi", "verified"],
    ])
    expect(results[0].message).toContain("carries no Authenticode signature")
    expect(results[1].message).toContain("ALLUSERS=2 with MSIINSTALLPERUSER=1")
    expect(results[2].message).toMatch(/^UpgradeCode \{[0-9A-F-]{36}\}$/i)
  })

  test("an MSI with msi.perMachine installs per machine", async ({ expect }) => {
    const results = await mdmResultsOfMsi(expect, true)
    expect(results.find(it => it.check === "MDM install scope")).toMatchObject({ status: "verified", message: "per-machine (ALLUSERS=1)" })
  })

  // the wrapper MSI has MSIINSTALLPERUSER=1 and no ALLUSERS, but only runs the NSIS installer, which decides the install scope
  test("the install scope of an msiWrapped MSI is skipped, and the MSI is recognized as a wrapper", async ({ expect }) => {
    const results = await mdmResultsOf(expect, ["nsis", "msiWrapped"], { win: { target: ["nsis", "msiWrapped"] } })
    const msi = results.find(it => it.check === "MDM install scope")
    expect(msi).toMatchObject({ status: "skipped", message: expect.stringContaining("an msiWrapped installer") })
    expect(path.extname(msi?.file ?? "")).toBe(".msi")
    expect(results.find(it => it.check === "MDM upgrade code")).toMatchObject({ status: "verified" })
  })

  test("a file that is not an MSI cannot be read", async ({ expect, tmpDir }) => {
    const file = path.join(await tmpDir.createTempDir({ prefix: "not-msi" }), "Not an installer.msi")
    await writeFile(file, "not an MSI database")
    await expect(readMsiPropertiesWithWindowsInstaller(file)).resolves.toMatchObject({ type: "unreadable", reason: expect.stringContaining("reading the Property table failed") })
  })

  test("a signature made without a timestamp server is not timestamped", { timeout: 120_000 }, async context => {
    const fixture = await getWindowsSignedFixture()
    if (fixture == null) {
      context.skip()
      return
    }
    const exe = await createSignedExecutable(fixture, await context.tmpDir.createTempDir({ prefix: "signed" }))
    context.expect(await readAuthenticodeTimestampWithPowerShell(exe)).toEqual({ type: "not timestamped" })
    const unsigned = path.join(await context.tmpDir.createTempDir({ prefix: "unsigned" }), "unsigned.exe")
    await writeFile(unsigned, "not signed")
    context.expect(await readAuthenticodeTimestampWithPowerShell(unsigned)).toMatchObject({ type: "invalid" })
  })
})
