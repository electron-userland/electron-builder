import {
  checkCodeSignatureTimestamp,
  checkInstallerPackageSignature,
  checkInstallerPackageTimestamp,
  validateStapledTicket,
  verifyMacCodeSignature,
} from "app-builder-lib/src/codeSign/mac/macSignatureVerifier.js"
import { AuthenticodeSignerInfo, AuthenticodeTimestampInfo } from "app-builder-lib/src/codeSign/win/authenticodeSignature.js"
import { MsiPropertyInfo } from "app-builder-lib/src/util/mdmVerifier.js"
import { verifyUpdateManifestContent } from "app-builder-lib/src/publish/updateManifestVerifier.js"
import { verifyBuildOutput, VerificationResult } from "app-builder-lib/src/util/buildOutputVerifier.js"
import { createUpdateManifestSignatures, generateUpdateSigningKeypair, parsePrivateKey, serializeToYaml } from "builder-util"
import { hashFile } from "builder-util-runtime"
import { createPublicKey } from "crypto"
import { mkdir, readFile, symlink, writeFile } from "fs/promises"
import * as path from "path"
import { afterEach, beforeEach, vi } from "vitest"
import { deflateSync } from "zlib"
import { packageInfo, writeInfoPlist, writeProductArchive, writeXarPackage } from "./helpers/mdmFixtures"

// codesign / stapler / pkgutil run on macOS only
vi.mock("app-builder-lib/src/codeSign/mac/macSignatureVerifier.js", () => ({
  verifyMacCodeSignature: vi.fn(),
  validateStapledTicket: vi.fn(),
  checkInstallerPackageSignature: vi.fn(),
  checkCodeSignatureTimestamp: vi.fn(),
  checkInstallerPackageTimestamp: vi.fn(),
}))

const keyA = generateUpdateSigningKeypair()
const keyB = generateUpdateSigningKeypair()
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!

beforeEach(() => {
  // a signing key exported on the developer's machine must not become the fallback trust list
  vi.stubEnv("ELECTRON_BUILDER_UPDATE_SIGN_KEY", undefined)
  vi.stubEnv("ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE", undefined)
  vi.mocked(verifyMacCodeSignature).mockReset().mockResolvedValue(null)
  vi.mocked(validateStapledTicket).mockReset().mockResolvedValue(null)
  vi.mocked(checkInstallerPackageSignature).mockReset().mockResolvedValue(null)
  vi.mocked(checkCodeSignatureTimestamp).mockReset().mockResolvedValue(null)
  vi.mocked(checkInstallerPackageTimestamp).mockReset().mockResolvedValue(null)
})

afterEach(() => {
  Object.defineProperty(process, "platform", originalPlatform)
  vi.unstubAllEnvs()
})

function setPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { value: platform, configurable: true })
}

async function write(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content)
}

/** Writes an artifact and returns the `files` entry a manifest lists for it under `url`. */
async function writeArtifact(dir: string, name: string, url = name, content = `the artifact ${name}`) {
  const file = path.join(dir, name)
  await write(file, content)
  return { url, sha512: await hashFile(file), size: Buffer.byteLength(content) }
}

/** Writes a manifest the way updateInfoBuilder does, signed by `signWith` (unsigned when empty). */
async function writeManifest(file: string, files: Array<any>, signWith: Array<string> = [keyA.privateKeyPem], extra: Record<string, any> = {}): Promise<void> {
  const info: any = { version: "1.0.0", files, releaseDate: "2026-10-24T00:00:00.000Z", ...extra }
  let manifest = info
  if (signWith.length > 0) {
    const signatures = createUpdateManifestSignatures(info, signWith.map(parsePrivateKey))
    manifest = { ...info, signature: signatures[0].signature, signatures }
  }
  await write(file, serializeToYaml(manifest, false, true))
}

function appUpdateYml(options: { keys?: Array<string>; publisherName?: Array<string> }): string {
  const config: any = { provider: "generic", url: "https://example.com/updates" }
  if (options.keys != null && options.keys.length > 0) {
    config.updateManifestPublicKey = options.keys.length === 1 ? options.keys[0] : options.keys
  }
  if (options.publisherName != null) {
    config.publisherName = options.publisherName
  }
  return serializeToYaml(config)
}

const writeLinuxApp = (outDir: string, keys: Array<string>) => write(path.join(outDir, "linux-unpacked", "resources", "app-update.yml"), appUpdateYml({ keys }))

function run(outDir: string, config: any = {}, signers: Record<string, AuthenticodeSignerInfo> = {}): Promise<Array<VerificationResult>> {
  const readSigner = (file: string) => Promise.resolve(signers[path.basename(file)] ?? ({ type: "unsigned", reason: "no signature in the test fixture" } as const))
  return verifyBuildOutput({ outDir, config, readSigner })
}

const resultsOf = (results: Array<VerificationResult>, check: string, fileName?: string) =>
  results.filter(it => it.check === check && (fileName == null || path.basename(it.file) === fileName)).map(it => it.status)

// The output directory can hold downloaded artifacts, which are not trusted
describe("app-update.yml of an untrusted output", () => {
  test.skipIf(process.platform === "win32")("is not read through a symlink that leads out of the app", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    const secret = path.join(await tmpDir.createTempDir(), "id_ed25519")
    await write(secret, "-----BEGIN OPENSSH PRIVATE KEY-----\nnot: [valid\n")
    await mkdir(path.join(outDir, "linux-unpacked", "resources"), { recursive: true })
    await symlink(secret, path.join(outDir, "linux-unpacked", "resources", "app-update.yml"))
    await writeManifest(path.join(outDir, "latest-linux.yml"), [await writeArtifact(outDir, "My-1.0.0.AppImage")])
    const results = await run(outDir)
    const problem = results.find(it => it.check === "app update configuration")
    expect(problem).toMatchObject({ status: "failed", message: "app-update.yml is a symlink that leads out of the app" })
    expect(JSON.stringify(results)).not.toContain("OPENSSH")
  })

  test.skipIf(process.platform === "win32")("is read through a symlink that stays inside the app", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    await write(path.join(outDir, "linux-unpacked", "resources", "real-app-update.yml"), appUpdateYml({ keys: [keyA.publicKeyPem] }))
    await symlink("real-app-update.yml", path.join(outDir, "linux-unpacked", "resources", "app-update.yml"))
    await writeManifest(path.join(outDir, "latest-linux.yml"), [await writeArtifact(outDir, "My-1.0.0.AppImage")])
    const results = await run(outDir)
    expect(resultsOf(results, "app update configuration")).toEqual([])
    expect(resultsOf(results, "update manifest signature")).toEqual(["verified"])
  })

  test("that is not valid YAML, or not a mapping, fails without quoting its content", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    await write(path.join(outDir, "linux-unpacked", "resources", "app-update.yml"), "provider: generic\nurl: [SECRET-TOKEN-1234\n")
    await write(path.join(outDir, "linux-arm64-unpacked", "resources", "app-update.yml"), "- a list\n")
    const results = await run(outDir)
    const problems = results.filter(it => it.check === "app update configuration")
    expect(problems.map(it => it.status)).toEqual(["failed", "failed"])
    expect(problems.find(it => it.file.includes("linux-unpacked"))?.message).toMatch(/^app-update\.yml is not valid YAML \(.+\)$/)
    expect(problems.find(it => it.file.includes("linux-arm64-unpacked"))?.message).toBe("app-update.yml is not a YAML mapping")
    expect(JSON.stringify(results)).not.toContain("SECRET-TOKEN-1234")
  })
})

describe("update manifests", () => {
  test("a signed manifest verifies against the trust list of every packaged app of its platform, and its files match", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    await writeLinuxApp(outDir, [keyA.publicKeyPem])
    await write(path.join(outDir, "linux-arm64-unpacked", "resources", "app-update.yml"), appUpdateYml({ keys: [keyA.publicKeyPem] }))
    await writeManifest(path.join(outDir, "latest-linux.yml"), [await writeArtifact(outDir, "My-1.0.0.AppImage")])
    const results = await run(outDir)
    expect(resultsOf(results, "update manifest signature")).toEqual(["verified", "verified"])
    expect(resultsOf(results, "update manifest file")).toEqual(["verified"])
  })

  test("a tampered, unsigned or foreign-signed manifest fails, and so does an app that embeds no trust list", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    await writeLinuxApp(outDir, [keyA.publicKeyPem])
    const artifact = await writeArtifact(outDir, "My-1.0.0.AppImage")
    await writeManifest(path.join(outDir, "latest-linux.yml"), [artifact])
    const manifestFile = path.join(outDir, "latest-linux.yml")
    await writeFile(manifestFile, (await readFile(manifestFile, "utf8")).replace("version: 1.0.0", "version: 9.9.9"))
    await writeManifest(path.join(outDir, "beta-linux.yml"), [artifact], [])
    await writeManifest(path.join(outDir, "alpha-linux.yml"), [artifact], [keyB.privateKeyPem])
    const results = await run(outDir)
    expect(resultsOf(results, "update manifest signature", "latest-linux.yml")).toEqual(["failed"])
    expect(results.find(it => path.basename(it.file) === "beta-linux.yml" && it.check === "update manifest signature")?.message).toContain("the manifest is not signed")
    expect(resultsOf(results, "update manifest signature", "alpha-linux.yml")).toEqual(["failed"])

    const keylessDir = await tmpDir.createTempDir()
    await writeLinuxApp(keylessDir, [])
    await writeManifest(path.join(keylessDir, "latest-linux.yml"), [await writeArtifact(keylessDir, "My-1.0.0.AppImage")])
    const keyless = await run(keylessDir)
    expect(keyless.find(it => it.check === "update manifest signature")?.message).toContain(
      "embeds no updateManifestPublicKey, so installs of this build accept any update manifest"
    )
  })

  // electron-updater parses every entry of the trust list before it tries a signature, and fails the check for one that is not an Ed25519 public key
  test("a trust list with an entry that is not an Ed25519 public key fails, also next to the key that signed the manifest", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.getTempDir({ prefix: "eb-verify-trust-list" })
    const manifestFile = path.join(outDir, "latest-linux.yml")
    await writeManifest(manifestFile, [await writeArtifact(outDir, "My-1.0.0.AppImage")])
    const content = await readFile(manifestFile, "utf8")
    expect(verifyUpdateManifestContent(content, [keyA.publicKeyPem])).toMatchObject({ ok: true })
    // a KeyObject is used as it is
    expect(verifyUpdateManifestContent(content, [createPublicKey(keyA.publicKeyPem)])).toMatchObject({ ok: true })
    expect(verifyUpdateManifestContent(content, [keyA.publicKeyPem, "not a key"])).toEqual({
      ok: false,
      reason: expect.stringMatching(/^entry #2 of 2 of the trust list is not an Ed25519 public key, which electron-updater requires of every entry: /),
      invalidTrustList: true,
    })
    const privateKey = verifyUpdateManifestContent(content, [keyA.publicKeyPem, keyB.privateKeyPem])
    expect(privateKey).toEqual({ ok: false, reason: expect.stringContaining("entry #2 of 2 of the trust list is not an Ed25519 public key"), invalidTrustList: true })
    // the trust list is parsed before the signatures are looked at, as electron-updater does: also for an unsigned manifest
    const unsignedDir = await tmpDir.getTempDir({ prefix: "eb-verify-trust-list-unsigned" })
    const unsignedFile = path.join(unsignedDir, "latest-linux.yml")
    await writeManifest(unsignedFile, [await writeArtifact(unsignedDir, "My-1.0.0.AppImage")], [])
    const unsigned = await readFile(unsignedFile, "utf8")
    expect(verifyUpdateManifestContent(unsigned, [keyA.publicKeyPem, "not a key"])).toMatchObject({ ok: false, invalidTrustList: true })
    expect(verifyUpdateManifestContent(unsigned, [keyA.publicKeyPem])).toEqual({ ok: false, reason: "the manifest is not signed" })
    expect(JSON.stringify(privateKey)).not.toContain(keyB.privateKeyPem.split("\n")[1])

    // as electron-builder verify reports the trust list a packaged app embeds
    await writeLinuxApp(outDir, [keyA.publicKeyPem, "not a key"])
    expect(resultsOf(await run(outDir), "update manifest signature")).toEqual(["failed"])
  })

  // electron-updater fails every update check when the updateManifestPublicKey of app-update.yml is set (not null) but is not a string or a
  // list of strings, holds no key, or holds an entry that is not an Ed25519 public key
  const refusedKey = `${path.join("linux-unpacked", "resources", "app-update.yml")} embeds an updateManifestPublicKey that electron-updater refuses, so installs of this build fail every update check (ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY): `
  const signatureResults = (results: Array<VerificationResult>) =>
    results.filter(it => it.check === "update manifest signature").map(({ status, message }) => ({ status, message }))
  const writeLinuxAppKey = (outDir: string, updateManifestPublicKey: unknown) =>
    write(path.join(outDir, "linux-unpacked", "resources", "app-update.yml"), serializeToYaml({ provider: "generic", url: "https://example.com/updates", updateManifestPublicKey }))

  test("an embedded updateManifestPublicKey that is not a string or a list of strings fails, also next to the key that signed the manifest", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.getTempDir({ prefix: "eb-verify-key-type" })
    await writeManifest(path.join(outDir, "latest-linux.yml"), [await writeArtifact(outDir, "My-1.0.0.AppImage")])
    await writeLinuxAppKey(outDir, [keyA.publicKeyPem, 5])
    expect(signatureResults(await run(outDir))).toEqual([{ status: "failed", message: `${refusedKey}it is a list with an entry that is not a string` }])
    await writeLinuxAppKey(outDir, 5)
    expect(signatureResults(await run(outDir))).toEqual([{ status: "failed", message: `${refusedKey}it is of type number` }])
  })

  test("an embedded updateManifestPublicKey that holds no key fails, and only a missing or null one lets installs accept any update manifest", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.getTempDir({ prefix: "eb-verify-empty-key" })
    await writeManifest(path.join(outDir, "latest-linux.yml"), [await writeArtifact(outDir, "My-1.0.0.AppImage")])
    for (const empty of ["  ", [], [""]]) {
      await writeLinuxAppKey(outDir, empty)
      expect(signatureResults(await run(outDir))).toEqual([{ status: "failed", message: `${refusedKey}it is empty` }])
    }
    await writeLinuxAppKey(outDir, null)
    expect(signatureResults(await run(outDir))).toEqual([
      {
        status: "failed",
        message: `${path.join("linux-unpacked", "resources", "app-update.yml")} embeds no updateManifestPublicKey, so installs of this build accept any update manifest`,
      },
    ])
  })

  test("a cutover release fails when its embedded trust list has an entry that is not an Ed25519 public key, since no signing key makes it usable", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.getTempDir({ prefix: "eb-verify-cutover-key" })
    await writeManifest(path.join(outDir, "latest-linux.yml"), [await writeArtifact(outDir, "My-1.0.0.AppImage")])
    // the key in the configuration signed the manifest, but the trust list is the one the app embeds
    const cutover = { updateManifest: { publicKey: keyA.publicKeyPem, allowSigningKeyOutsideTrustList: true } }
    await writeLinuxApp(outDir, [keyA.publicKeyPem, "NOT-A-KEY-1234"])
    const results = await run(outDir, cutover)
    expect(signatureResults(results)).toEqual([{ status: "failed", message: expect.stringContaining(`${refusedKey}entry #2 of 2 is not an Ed25519 public key (`) }])
    expect(resultsOf(results, "app update configuration")).toEqual([])
    expect(JSON.stringify(results)).not.toContain("NOT-A-KEY-1234")

    // the first entry that is not a key, counted with blank entries skipped, is the one electron-updater names
    await writeLinuxApp(outDir, [keyA.publicKeyPem, "", "NOT-A-KEY-1234", "NOT-A-KEY-5678"])
    expect(signatureResults(await run(outDir, cutover))).toEqual([
      { status: "failed", message: expect.stringContaining(`${refusedKey}entry #2 of 3 is not an Ed25519 public key (`) },
    ])

    await writeLinuxApp(outDir, [keyA.publicKeyPem, keyB.privateKeyPem])
    const privateKey = await run(outDir, cutover)
    expect(signatureResults(privateKey)).toEqual([{ status: "failed", message: expect.stringContaining(`${refusedKey}entry #2 of 2 is not an Ed25519 public key (`) }])
    expect(JSON.stringify(privateKey)).not.toContain(keyB.privateKeyPem.split("\n")[1])
  })

  test("updateManifest: false skips the signature check", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    await writeLinuxApp(outDir, [])
    await writeManifest(path.join(outDir, "latest-linux.yml"), [await writeArtifact(outDir, "My-1.0.0.AppImage")], [])
    expect(resultsOf(await run(outDir, { linux: { updateManifest: false } }), "update manifest signature")).toEqual(["skipped"])
  })

  test("without a packaged app, updateManifest.publicKey provides the trust list, or the manifest cannot be verified", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    await writeManifest(path.join(outDir, "latest-mac.yml"), [await writeArtifact(outDir, "My-1.0.0-mac.zip")])
    expect(resultsOf(await run(outDir, { updateManifest: { publicKey: keyA.publicKeyPem } }), "update manifest signature")).toEqual(["verified"])
    expect(resultsOf(await run(outDir, { updateManifest: { publicKey: keyB.publicKeyPem } }), "update manifest signature")).toEqual(["failed"])
    const results = await run(outDir)
    expect(resultsOf(results, "update manifest signature")).toEqual(["unverifiable"])
    expect(results.find(it => it.check === "update manifest signature")?.message).toContain("updateManifest.publicKey is not set")
  })

  test("without a packaged app, an updateManifest.publicKey that electron-updater refuses fails also for a cutover release", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.getTempDir({ prefix: "eb-verify-config-key" })
    await writeManifest(path.join(outDir, "latest-mac.yml"), [await writeArtifact(outDir, "My-1.0.0-mac.zip")])
    // keyA signed the manifest; the second entry is not a public key
    for (const allowSigningKeyOutsideTrustList of [false, true]) {
      const results = await run(outDir, { updateManifest: { publicKey: [keyA.publicKeyPem, "NOT-A-KEY-1234"], allowSigningKeyOutsideTrustList } })
      expect(signatureResults(results)).toEqual([{ status: "failed", message: expect.stringMatching(/^entry #2 of 2 of the trust list is not an Ed25519 public key/) }])
      expect(JSON.stringify(results)).not.toContain("NOT-A-KEY-1234")
    }
    // a key outside the trust list is still a cutover
    expect(resultsOf(await run(outDir, { updateManifest: { publicKey: keyB.publicKeyPem, allowSigningKeyOutsideTrustList: true } }), "update manifest signature")).toEqual([
      "skipped",
    ])
  })

  // verify needs public keys only: a signing (private) key is never loaded, from the configuration or the environment
  test("a signing key is never used as the trust list: without updateManifest.publicKey the manifest is unverifiable", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    await writeManifest(path.join(outDir, "latest-mac.yml"), [await writeArtifact(outDir, "My-1.0.0-mac.zip")])
    // the key that signed the manifest, where electron-builder would find it to sign with
    vi.stubEnv("ELECTRON_BUILDER_UPDATE_SIGN_KEY", Buffer.from(keyA.privateKeyPem).toString("base64"))
    expect(resultsOf(await run(outDir), "update manifest signature")).toEqual(["unverifiable"])
    expect(resultsOf(await run(outDir, { updateManifest: { signingKey: keyA.privateKeyPem } }), "update manifest signature")).toEqual(["unverifiable"])
    // a key file that would fail the read if verify tried to load it
    vi.stubEnv("ELECTRON_BUILDER_UPDATE_SIGN_KEY", undefined)
    vi.stubEnv("ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE", path.join(outDir, "missing-key.pem"))
    expect(resultsOf(await run(outDir, { updateManifest: { signingKeyFile: path.join(outDir, "missing-key.pem") } }), "update manifest signature")).toEqual(["unverifiable"])
  })

  test("a cutover release signed outside its embedded trust list is skipped, since its signing key is not in any trust list", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    // the release is signed with the old key A but embeds only the new key B (updateManifest.allowSigningKeyOutsideTrustList)
    await writeLinuxApp(outDir, [keyB.publicKeyPem])
    await writeManifest(path.join(outDir, "latest-linux.yml"), [await writeArtifact(outDir, "My-1.0.0.AppImage")])
    const cutover = { publicKey: keyB.publicKeyPem, allowSigningKeyOutsideTrustList: true }
    expect(resultsOf(await run(outDir, { updateManifest: cutover }), "update manifest signature")).toEqual(["skipped"])
    // the signing key is not loaded to verify it with either
    expect(resultsOf(await run(outDir, { updateManifest: { ...cutover, signingKey: keyA.privateKeyPem } }), "update manifest signature")).toEqual(["skipped"])
    // without the opt-in it is a failure
    expect(resultsOf(await run(outDir, { updateManifest: { publicKey: keyB.publicKeyPem } }), "update manifest signature")).toEqual(["failed"])
  })

  test("manifests are found by their shape, also those of a second provider in a subdirectory", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    await writeLinuxApp(outDir, [keyA.publicKeyPem])
    const artifact = await writeArtifact(outDir, "My-1.0.0.AppImage")
    await writeManifest(path.join(outDir, "s3", "latest-linux.yml"), [artifact])
    await write(path.join(outDir, "builder-debug.yml"), serializeToYaml({ version: "1.0.0", files: [] }))
    await write(path.join(outDir, "notes.yml"), serializeToYaml({ title: "not a manifest" }))
    const results = await run(outDir)
    expect(results.filter(it => it.check === "update manifest signature").map(it => path.relative(outDir, it.file))).toEqual([path.join("s3", "latest-linux.yml")])
    expect(resultsOf(results, "update manifest file")).toEqual(["verified"])
  })
})

// nsis-web writes into its own folder, and the manifest of each further publish provider one level below it
describe("manifests of a target with its own folder", () => {
  async function writeNsisWebOutput(outDir: string, nestedSigner = keyA.privateKeyPem) {
    await write(path.join(outDir, "win-unpacked", "resources", "app-update.yml"), appUpdateYml({ keys: [keyA.publicKeyPem] }))
    const nsisWeb = path.join(outDir, "nsis-web")
    const installer = await writeArtifact(nsisWeb, "My Web Setup 1.0.0.exe", "My-Web-Setup-1.0.0.exe")
    await writeManifest(path.join(nsisWeb, "latest.yml"), [installer])
    await writeManifest(path.join(nsisWeb, "s3", "latest.yml"), [installer], [nestedSigner])
    return { nsisWeb, installer }
  }

  test("a further provider's manifest below the target folder is verified, and its files are found in the target folder", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    const { nsisWeb } = await writeNsisWebOutput(outDir)
    const results = await run(outDir)
    const manifestResults = (check: string) => results.filter(it => it.check === check).map(it => [path.relative(outDir, it.file), it.status])
    expect(manifestResults("update manifest signature")).toEqual([
      [path.join("nsis-web", "latest.yml"), "verified"],
      [path.join("nsis-web", "s3", "latest.yml"), "verified"],
    ])
    expect(manifestResults("update manifest file")).toEqual([
      [path.join("nsis-web", "latest.yml"), "verified"],
      [path.join("nsis-web", "s3", "latest.yml"), "verified"],
    ])
    expect(results.find(it => it.file === path.join(nsisWeb, "s3", "latest.yml") && it.check === "update manifest file")?.message).toContain(
      path.join("nsis-web", "My Web Setup 1.0.0.exe")
    )
  })

  test("a further provider's manifest with a foreign signature or a changed file fails", async ({ expect, tmpDir }) => {
    const signedElsewhere = await tmpDir.createTempDir()
    await writeNsisWebOutput(signedElsewhere, keyB.privateKeyPem)
    expect(resultsOf(await run(signedElsewhere), "update manifest signature", "latest.yml")).toEqual(["verified", "failed"])

    const changed = await tmpDir.createTempDir()
    const { nsisWeb, installer } = await writeNsisWebOutput(changed)
    await writeManifest(path.join(nsisWeb, "s3", "latest.yml"), [{ ...installer, sha512: "AAAA" }])
    const nested = (await run(changed)).filter(it => it.file === path.join(nsisWeb, "s3", "latest.yml") && it.check === "update manifest file")
    expect(nested.map(it => it.status)).toEqual(["failed"])
  })

  test("a changed file is named from the target folder, not by a file of the same name in the output folder", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    const nsisWeb = path.join(outDir, "nsis-web")
    const installer = await writeArtifact(nsisWeb, "Setup.exe")
    await writeArtifact(outDir, "Setup.exe", "Setup.exe", "another installer")
    await writeManifest(path.join(nsisWeb, "latest.yml"), [{ ...installer, sha512: "bWlzc2luZw==" }])
    const results = await run(outDir)
    expect(results.find(it => it.check === "update manifest file")?.message).toBe(
      `${path.join("nsis-web", "Setup.exe")} was changed after the manifest was written: its sha512 differs from what Setup.exe declares`
    )
  })

  test.skipIf(process.platform === "win32")("a symlink to a folder outside the output is not followed", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    const { nsisWeb } = await writeNsisWebOutput(outDir)
    const outside = await tmpDir.createTempDir()
    await writeManifest(path.join(outside, "latest.yml"), [await writeArtifact(outside, "Other Setup.exe")], [keyB.privateKeyPem])
    await symlink(outside, path.join(nsisWeb, "github"))
    await symlink(outside, path.join(outDir, "bitbucket"))
    const results = await run(outDir)
    expect(results.filter(it => !it.file.startsWith(outDir) || it.file.includes("github") || it.file.includes("bitbucket"))).toEqual([])
    expect(resultsOf(results, "update manifest signature")).toEqual(["verified", "verified"])
  })
})

describe("update manifest files", () => {
  test("are matched by sha512, also under the different name a GitHub manifest lists", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    await writeLinuxApp(outDir, [keyA.publicKeyPem])
    await writeManifest(path.join(outDir, "latest-linux.yml"), [await writeArtifact(outDir, "My App-1.0.0.AppImage", "My-App-1.0.0.AppImage")])
    const results = await run(outDir)
    expect(results.find(it => it.check === "update manifest file")).toMatchObject({ status: "verified", message: expect.stringContaining("My App-1.0.0.AppImage") })
  })

  test("fail when an artifact is missing or was changed after the manifest was written", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    await writeLinuxApp(outDir, [keyA.publicKeyPem])
    await writeManifest(path.join(outDir, "latest-linux.yml"), [await writeArtifact(outDir, "My-1.0.0.AppImage"), { url: "My-1.0.0.deb", sha512: "bWlzc2luZw==", size: 7 }])
    await writeFile(path.join(outDir, "My-1.0.0.AppImage"), "the artifact My-1.0.0.AppImagE")
    const results = await run(outDir)
    expect(results.filter(it => it.check === "update manifest file").map(it => [it.status, it.message])).toEqual([
      ["failed", "My-1.0.0.AppImage was changed after the manifest was written: its sha512 differs from what My-1.0.0.AppImage declares"],
      ["failed", "no artifact matches the sha512 and size of My-1.0.0.deb: it is missing, or it was changed after the manifest was written"],
    ])
  })

  test("a file of the same name with the declared sha512 but another size shows that the manifest's size is stale", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    await writeLinuxApp(outDir, [keyA.publicKeyPem])
    const appImage = await writeArtifact(outDir, "My-1.0.0.AppImage")
    const deb = await writeArtifact(outDir, "My-1.0.0.deb")
    await writeManifest(path.join(outDir, "latest-linux.yml"), [
      { ...appImage, size: appImage.size + 1 },
      { ...deb, size: deb.size + 1, sha512: "bWlzc2luZw==" },
    ])
    const results = await run(outDir)
    expect(results.filter(it => it.check === "update manifest file").map(it => [it.status, it.message])).toEqual([
      ["failed", expect.stringMatching(/^My-1\.0\.0\.AppImage has the sha512 My-1\.0\.0\.AppImage declares, but not its size: the manifest's size is stale/)],
      ["failed", "My-1.0.0.deb was changed after the manifest was written: its size and sha512 differ from what My-1.0.0.deb declares"],
    ])
  })

  test("include the nsis-web packages, matched by their sha512 and size", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    const nsisWeb = path.join(outDir, "nsis-web")
    const installer = await writeArtifact(nsisWeb, "My Web Setup 1.0.0.exe", "My-Web-Setup-1.0.0.exe")
    const x64 = await writeArtifact(nsisWeb, "my-1.0.0-x64.nsis.7z")
    const arm64 = await writeArtifact(nsisWeb, "my-1.0.0-arm64.nsis.7z")
    const packages = {
      x64: { path: x64.url, sha512: x64.sha512, size: x64.size },
      arm64: { path: arm64.url, sha512: arm64.sha512, size: arm64.size + 1 },
      ia32: { path: "gone.nsis.7z" },
    }
    // unsigned: a signer refuses a package without sha512, which the file checks report on their own
    await writeManifest(path.join(nsisWeb, "latest.yml"), [installer], [], { packages })
    const results = await run(outDir)
    expect(results.filter(it => it.check === "update manifest file").map(it => [it.status, it.message])).toEqual([
      ["verified", `My-Web-Setup-1.0.0.exe matches ${path.join("nsis-web", "My Web Setup 1.0.0.exe")}`],
      ["verified", `my-1.0.0-x64.nsis.7z matches ${path.join("nsis-web", "my-1.0.0-x64.nsis.7z")}`],
      ["failed", expect.stringContaining("has the sha512 my-1.0.0-arm64.nsis.7z declares, but not its size")],
      ["failed", "packages entry gone.nsis.7z has no sha512"],
    ])
  })
})

describe("update manifest YAML", () => {
  test("a manifest with YAML aliases fails, as does a .yml that is not valid YAML, without quoting its content", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    const { sha512, size } = await writeArtifact(outDir, "My-1.0.0.AppImage")
    await write(
      path.join(outDir, "latest-linux.yml"),
      `version: 1.0.0\nreleaseNotes: &notes "notes"\nreleaseName: *notes\nfiles:\n  - url: My-1.0.0.AppImage\n    sha512: ${sha512}\n    size: ${size}\n`
    )
    await write(path.join(outDir, "beta-linux.yml"), "version: 1.0.0\nfiles: [secret-content\n")
    // no aliases: an "&" or "*" inside a string is not one
    await writeManifest(path.join(outDir, "latest-mac.yml"), [{ url: "x.zip", sha512, size }], [keyA.privateKeyPem], { releaseNotes: "a & b *c*" })
    const results = (await run(outDir)).filter(it => it.check === "update manifest YAML")
    expect(results.map(it => [path.basename(it.file), it.status])).toEqual([
      ["beta-linux.yml", "failed"],
      ["latest-linux.yml", "failed"],
    ])
    expect(results[0].message).not.toContain("secret-content")
    expect(results[1].message).toContain("uses YAML aliases")
  })
})

describe("Windows artifacts", () => {
  const signed = (status: number | null, subject = "CN=My Company, O=My Company"): AuthenticodeSignerInfo => ({ type: "signed", subject, status })

  test("must carry a valid Authenticode signature, whose hash only Windows can validate", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    for (const name of ["Valid Setup.exe", "Unsigned.exe", "Modified.exe", "My.msi", "Elsewhere.exe", "notes.txt"]) {
      await write(path.join(outDir, name), name)
    }
    await write(path.join(outDir, "nsis-web", "Web Setup.exe"), "stub")
    const results = await run(
      outDir,
      {},
      {
        "Valid Setup.exe": signed(0),
        "Web Setup.exe": signed(4),
        "Modified.exe": signed(3),
        "My.msi": { type: "unreadable", reason: "not a PE file (no MZ header)" },
        "Elsewhere.exe": signed(null),
      }
    )
    const check = "Authenticode signature"
    expect(resultsOf(results, check, "Valid Setup.exe")).toEqual(["verified"])
    expect(resultsOf(results, check, "Web Setup.exe")).toEqual(["verified"])
    expect(resultsOf(results, check, "Unsigned.exe")).toEqual(["failed"])
    expect(resultsOf(results, check, "Modified.exe")).toEqual(["failed"])
    expect(resultsOf(results, check, "My.msi")).toEqual(["unverifiable"])
    expect(results.find(it => path.basename(it.file) === "Elsewhere.exe")?.message).toContain("the signature hash can only be validated on Windows")
    expect(resultsOf(results, check, "notes.txt")).toEqual([])
  })

  test("signing opt-outs are skipped, whatever the host can read", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    await write(path.join(outDir, "My Setup.exe"), "exe")
    await write(path.join(outDir, "My.msi"), "msi")
    expect(resultsOf(await run(outDir, { win: { sign: false } }), "Authenticode signature")).toEqual(["skipped", "skipped"])
    const excluded = await run(outDir, { win: { signExts: ["!.msi"] } }, { "My Setup.exe": signed(0) })
    expect(resultsOf(excluded, "Authenticode signature", "My.msi")).toEqual(["skipped"])
    expect(resultsOf(excluded, "Authenticode signature", "My Setup.exe")).toEqual(["verified"])
  })

  test("the app executable is checked, and an update installer must match the publisherName electron-updater verifies it against", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.createTempDir()
    await write(path.join(outDir, "win-unpacked", "resources", "app-update.yml"), appUpdateYml({ keys: [keyA.publicKeyPem], publisherName: ["CN=My Company, O=My Company"] }))
    await write(path.join(outDir, "win-unpacked", "My.exe"), "app")
    await writeManifest(path.join(outDir, "latest.yml"), [await writeArtifact(outDir, "My Setup 1.0.0.exe", "My-Setup-1.0.0.exe")])

    const matching = await run(outDir, {}, { "My.exe": signed(0), "My Setup 1.0.0.exe": signed(0) })
    expect(resultsOf(matching, "Authenticode signature", "My.exe")).toEqual(["verified"])
    expect(resultsOf(matching, "update publisher", "My Setup 1.0.0.exe")).toEqual(["verified"])

    const other = await run(outDir, {}, { "My.exe": signed(0), "My Setup 1.0.0.exe": signed(0, "CN=Someone Else") })
    expect(other.find(it => it.check === "update publisher")).toMatchObject({ status: "failed", message: expect.stringContaining("electron-updater would reject this update") })
  })
})

describe("macOS artifacts", () => {
  async function writeMacOutput(outDir: string): Promise<void> {
    await write(path.join(outDir, "mac-arm64", "My.app", "Contents", "Info.plist"), "<plist/>")
    await write(path.join(outDir, "mas", "My.app", "Contents", "Info.plist"), "<plist/>")
    await write(path.join(outDir, "mas", "My-1.0.0.pkg"), "mas installer")
    await write(path.join(outDir, "My-1.0.0.pkg"), "installer")
    await write(path.join(outDir, "My-1.0.0.dmg"), "dmg")
  }

  test("on macOS: app signatures, notarization tickets (not for the Mac App Store), installers and a signed DMG", async ({ expect, tmpDir }) => {
    setPlatform("darwin")
    const outDir = await tmpDir.createTempDir()
    await writeMacOutput(outDir)
    vi.mocked(validateStapledTicket).mockImplementation(file => Promise.resolve(file.endsWith(".pkg") ? "My-1.0.0.pkg does not have a ticket stapled to it." : null))
    const results = await run(outDir, { dmg: { sign: true } })

    expect(results.filter(it => it.check === "code signature").map(it => path.relative(outDir, it.file))).toEqual([
      path.join("mac-arm64", "My.app"),
      path.join("mas", "My.app"),
      "My-1.0.0.dmg",
    ])
    expect(results.filter(it => it.check === "notarization ticket").map(it => [path.relative(outDir, it.file), it.status])).toEqual([
      [path.join("mac-arm64", "My.app"), "verified"],
      ["My-1.0.0.pkg", "failed"],
    ])
    expect(resultsOf(results, "installer signature")).toEqual(["verified", "verified"])
    expect(verifyMacCodeSignature).toHaveBeenCalledWith(path.join(outDir, "My-1.0.0.dmg"), { deep: false })
  })

  test("off macOS the checks cannot run, but opt-outs are still skipped", async ({ expect, tmpDir }) => {
    setPlatform("linux")
    const outDir = await tmpDir.createTempDir()
    await writeMacOutput(outDir)
    const results = await run(outDir, { mac: { notarize: false } })
    expect(resultsOf(results, "code signature")).toEqual(["unverifiable", "unverifiable"])
    expect(resultsOf(results, "notarization ticket")).toEqual(["skipped", "skipped"])
    expect(verifyMacCodeSignature).not.toHaveBeenCalled()

    // mac.sign: null opts out of the app signature and notarization checks
    expect(resultsOf(await run(outDir, { mac: { sign: null } }), "code signature")).toEqual(["skipped", "skipped"])
  })

  test("a MAS app follows its mas (and masDev) sign configuration, which cascades over mac", async ({ expect, tmpDir }) => {
    setPlatform("darwin")
    const outDir = await tmpDir.createTempDir()
    await write(path.join(outDir, "mac", "My.app", "Contents", "Info.plist"), "<plist/>")
    await write(path.join(outDir, "mas-arm64", "My.app", "Contents", "Info.plist"), "<plist/>")
    await write(path.join(outDir, "mas-dev", "My.app", "Contents", "Info.plist"), "<plist/>")
    const statusOf = (results: Array<VerificationResult>) =>
      Object.fromEntries(results.filter(it => it.check === "code signature").map(it => [path.basename(path.dirname(it.file)), it.status]))

    // mas.sign: null opts the MAS apps out, not the mac app
    const masOff = await run(outDir, { mas: { sign: null } })
    expect(statusOf(masOff)).toEqual({ mac: "verified", "mas-arm64": "skipped", "mas-dev": "skipped" })
    expect(masOff.find(it => it.file.includes("mas-arm64"))?.message).toBe("mas.sign (or its identity) is null in the configuration")
    // masDev only affects mas-dev; an identity of null in a sign object opts out too
    expect(statusOf(await run(outDir, { masDev: { sign: { identity: null } } }))).toEqual({ mac: "verified", "mas-arm64": "verified", "mas-dev": "skipped" })
    // mac.sign: null cascades to the MAS apps, unless mas signs them again
    expect(statusOf(await run(outDir, { mac: { sign: null }, mas: { sign: { identity: "3rd Party Mac Developer Application: Foo" } } }))).toEqual({
      mac: "skipped",
      "mas-arm64": "verified",
      "mas-dev": "verified",
    })
    // strictVerify merges over mac's sign object
    vi.mocked(verifyMacCodeSignature).mockClear()
    await run(outDir, { mac: { sign: { strictVerify: false } }, mas: { sign: { type: "distribution" } } })
    expect(vi.mocked(verifyMacCodeSignature).mock.calls.map(call => call[1].strict)).toEqual([false, false, false])
  })

  test("only the app output directories of the mac targets are read as macOS apps", async ({ expect, tmpDir }) => {
    setPlatform("darwin")
    const outDir = await tmpDir.createTempDir()
    for (const dir of ["mac", "mac-universal", "mas-x64", "mas-dev-arm64", "machine-learning", "mascot", "mac-arm64-extra", "mac-universal-x64-temp"]) {
      await write(path.join(outDir, dir, "My.app", "Contents", "Info.plist"), "<plist/>")
    }
    for (const dir of ["linux-unpacked", "win-ia32-unpacked", "linux-tools-unpacked"]) {
      await write(path.join(outDir, dir, "resources", "app-update.yml"), "- not a mapping\n")
    }
    const results = await run(outDir)
    expect(
      results
        .filter(it => it.check === "code signature")
        .map(it => path.relative(outDir, path.dirname(it.file)))
        .sort()
    ).toEqual(["mac", "mac-universal", "mas-dev-arm64", "mas-x64"])
    expect(
      results
        .filter(it => it.check === "app update configuration")
        .map(it => path.relative(outDir, it.file).split(path.sep)[0])
        .sort()
    ).toEqual(["linux-unpacked", "win-ia32-unpacked"])
  })

  test("hands the tools absolute paths only, so a file name such as -v.pkg is never read as an option", async ({ expect, tmpDir }) => {
    setPlatform("darwin")
    const outDir = await tmpDir.createTempDir()
    await write(path.join(outDir, "-v.pkg"), "installer")
    await write(path.join(outDir, "mac", "-v.app", "Contents", "Info.plist"), "<plist/>")
    await run(path.relative(process.cwd(), outDir))
    const files = [...vi.mocked(checkInstallerPackageSignature).mock.calls.map(call => call[0]), ...vi.mocked(verifyMacCodeSignature).mock.calls.map(call => call[0])]
    expect(files).toEqual([path.join(outDir, "-v.pkg"), path.join(outDir, "mac", "-v.app")])
    expect(files.every(it => path.isAbsolute(it))).toBe(true)
  })

  test("honors mac.sign.strictVerify", async ({ expect, tmpDir }) => {
    setPlatform("darwin")
    const outDir = await tmpDir.createTempDir()
    await write(path.join(outDir, "mac", "My.app", "Contents", "Info.plist"), "<plist/>")
    await run(outDir, { mac: { sign: { strictVerify: false } } })
    expect(verifyMacCodeSignature).toHaveBeenCalledWith(path.join(outDir, "mac", "My.app"), { deep: true, strict: false })
  })
})

// ─── electron-builder verify --mdm ────────────────────────────────────────────

describe("MDM checks", () => {
  const MDM = {
    timestamp: "MDM signature timestamp",
    notarization: "MDM notarization",
    infoPlist: "MDM Info.plist",
    installScope: "MDM install scope",
    upgradeCode: "MDM upgrade code",
  }
  const GOOD_PLIST = { CFBundleIdentifier: "com.example.app", CFBundleShortVersionString: "1.2.0", CFBundleVersion: "1.2.0" }
  const UPGRADE_CODE = "{5D3B3E4A-9F61-4C3B-8C1E-2B9A7E0D6F11}"

  function runMdm(
    outDir: string,
    config: any = {},
    readers: { timestamps?: Record<string, AuthenticodeTimestampInfo>; msiProperties?: Record<string, MsiPropertyInfo> } = {}
  ): Promise<Array<VerificationResult>> {
    const readTimestamp =
      readers.timestamps == null
        ? undefined
        : (file: string) => Promise.resolve(readers.timestamps![path.basename(file)] ?? ({ type: "invalid", reason: "unsigned fixture" } as const))
    const readMsiProperties =
      readers.msiProperties == null
        ? undefined
        : (file: string) => Promise.resolve(readers.msiProperties![path.basename(file)] ?? ({ type: "read", properties: {}, wrapsInstaller: false } as const))
    return verifyBuildOutput({
      outDir,
      config,
      mdm: true,
      readSigner: () => Promise.resolve({ type: "unsigned", reason: "no signature in the test fixture" }),
      readTimestamp,
      readMsiProperties,
    })
  }

  /** A mac output an MDM admin would trip over: a relocatable pkg and an app with a prerelease version. */
  async function writeMdmTrapOutput(outDir: string): Promise<void> {
    await writeInfoPlist(path.join(outDir, "mac", "My.app"), { ...GOOD_PLIST, CFBundleShortVersionString: "1.2.0-beta.1", CFBundleVersion: "1.2.0-beta.1" })
    await writeProductArchive(path.join(outDir, "My-1.2.0-beta.1.pkg"), packageInfo({ relocatable: ["com.example.app"] }))
  }

  test("without mdm, no MDM check runs: the behavior of verify is unchanged", async ({ expect, tmpDir }) => {
    setPlatform("darwin")
    const outDir = await tmpDir.createTempDir()
    await writeMdmTrapOutput(outDir)
    await write(path.join(outDir, "My.msi"), "msi")
    const results = await run(outDir)
    expect(results.filter(it => it.check.startsWith("MDM"))).toEqual([])
    expect(checkCodeSignatureTimestamp).not.toHaveBeenCalled()
    expect(checkInstallerPackageTimestamp).not.toHaveBeenCalled()
    // the checks verify makes without --mdm are the same with it
    const withMdm = await runMdm(outDir)
    expect(withMdm.filter(it => !it.check.startsWith("MDM"))).toEqual(results)
  })

  describe("Info.plist contract", () => {
    beforeEach(() => setPlatform("linux"))

    test("a bundle ID and dot-separated integer versions pass, on any host", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      await writeInfoPlist(path.join(outDir, "mac", "My.app"), GOOD_PLIST)
      await writeInfoPlist(path.join(outDir, "mac-arm64", "My.app"), { ...GOOD_PLIST, CFBundleShortVersionString: "2", CFBundleVersion: "2.0.17" })
      const results = (await runMdm(outDir)).filter(it => it.check === MDM.infoPlist)
      expect(results.map(it => [path.relative(outDir, it.file), it.status])).toEqual([
        [path.join("mac", "My.app", "Contents", "Info.plist"), "verified"],
        [path.join("mac-arm64", "My.app", "Contents", "Info.plist"), "verified"],
      ])
      expect(results[0].message).toBe("bundle ID com.example.app, version 1.2.0 (build 1.2.0)")
    })

    test("a prerelease version, as electron-builder copies it from package.json, fails", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      await writeMdmTrapOutput(outDir)
      const result = (await runMdm(outDir)).find(it => it.check === MDM.infoPlist)
      expect(result?.status).toBe("failed")
      expect(result?.message).toContain('CFBundleShortVersionString ("1.2.0-beta.1") is not one to three dot-separated integers')
      expect(result?.message).toContain('CFBundleVersion ("1.2.0-beta.1") is not one to three dot-separated integers')
    })

    test("a missing or invalid bundle ID or version fails, each named", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      await writeInfoPlist(path.join(outDir, "mac", "My.app"), { CFBundleIdentifier: "com.example..app", CFBundleShortVersionString: "1.2.3.4" })
      const message = (await runMdm(outDir)).find(it => it.check === MDM.infoPlist)?.message ?? ""
      expect(message.split("; ").map(it => it.split(" is ")[0])).toEqual([
        'CFBundleIdentifier ("com.example..app")',
        'CFBundleShortVersionString ("1.2.3.4")',
        "CFBundleVersion (missing)",
      ])

      // a version that is not a <string> fails too
      await write(
        path.join(outDir, "mac", "My.app", "Contents", "Info.plist"),
        "<plist><dict><key>CFBundleIdentifier</key><string>com.example.app</string><key>CFBundleShortVersionString</key><string>1.0</string><key>CFBundleVersion</key><integer>3</integer></dict></plist>"
      )
      expect((await runMdm(outDir)).find(it => it.check === MDM.infoPlist)).toMatchObject({
        status: "failed",
        message: "CFBundleVersion (a <integer>, not a <string>) is not one to three dot-separated integers. Set mac.bundleVersion or buildVersion",
      })
    })

    test("an app without Info.plist, an Info.plist that is not a property list and a binary one are reported without quoting the content", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      await mkdir(path.join(outDir, "mac", "Missing.app", "Contents"), { recursive: true })
      await write(path.join(outDir, "mac", "Broken.app", "Contents", "Info.plist"), "<plist><dict><key>SECRET-TOKEN-1234</key>")
      await write(path.join(outDir, "mac", "Binary.app", "Contents", "Info.plist"), "bplist00 binary")
      await write(path.join(outDir, "mac", "Array.app", "Contents", "Info.plist"), "<plist><array><string>SECRET-TOKEN-1234</string></array></plist>")
      // a dictionary that is not inside <plist>
      await write(
        path.join(outDir, "mac", "NotPlist.app", "Contents", "Info.plist"),
        "<nonplist><dict><key>CFBundleIdentifier</key><string>com.example.app</string><key>CFBundleShortVersionString</key><string>1.0</string><key>CFBundleVersion</key><string>1</string></dict></nonplist>"
      )
      const results = (await runMdm(outDir)).filter(it => it.check === MDM.infoPlist)
      const byApp = Object.fromEntries(results.map(it => [path.basename(path.dirname(path.dirname(it.file))), [it.status, it.message]]))
      expect(byApp).toEqual({
        "Missing.app": ["failed", "the app has no Contents/Info.plist"],
        "Broken.app": ["failed", "Info.plist is not an XML property list with a dictionary"],
        "Array.app": ["failed", "Info.plist is not an XML property list with a dictionary"],
        "NotPlist.app": ["failed", "Info.plist is not an XML property list with a dictionary"],
        "Binary.app": ["unverifiable", expect.stringContaining("binary property list")],
      })
      expect(JSON.stringify(results)).not.toContain("SECRET-TOKEN-1234")
    })

    test("an Info.plist that is not a file, is too large, or whose dictionary is not key and value pairs fails", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      await mkdir(path.join(outDir, "mac", "Folder.app", "Contents", "Info.plist"), { recursive: true })
      await write(path.join(outDir, "mac", "Large.app", "Contents", "Info.plist"), " ".repeat(1024 * 1024 + 1))
      await write(path.join(outDir, "mac", "NoKey.app", "Contents", "Info.plist"), "<plist><dict><string>a</string><string>b</string></dict></plist>")
      await write(path.join(outDir, "mac", "Odd.app", "Contents", "Info.plist"), "<plist><dict><key>CFBundleIdentifier</key></dict></plist>")
      const byApp = Object.fromEntries(
        (await runMdm(outDir)).filter(it => it.check === MDM.infoPlist).map(it => [path.basename(path.dirname(path.dirname(it.file))), [it.status, it.message]])
      )
      expect(byApp).toEqual({
        "Folder.app": ["failed", "Info.plist is not a file"],
        "Large.app": ["failed", "Info.plist is larger than 1048576 bytes"],
        "NoKey.app": ["failed", "Info.plist is not an XML property list with a dictionary"],
        "Odd.app": ["failed", "Info.plist is not an XML property list with a dictionary"],
      })
    })

    test("a long value is shortened in the message", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      await writeInfoPlist(path.join(outDir, "mac", "My.app"), { ...GOOD_PLIST, CFBundleShortVersionString: `1.${"0".repeat(100)}-beta` })
      const message = (await runMdm(outDir)).find(it => it.check === MDM.infoPlist)?.message ?? ""
      expect(message).toContain(`CFBundleShortVersionString ("1.${"0".repeat(62)}...")`)
    })

    test.skipIf(process.platform === "win32")("an Info.plist that is a symlink out of the app is not read", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      const outside = path.join(await tmpDir.createTempDir(), "Info.plist")
      await writeInfoPlist(path.dirname(path.dirname(outside)), GOOD_PLIST)
      await mkdir(path.join(outDir, "mac", "My.app", "Contents"), { recursive: true })
      await symlink(path.join(path.dirname(path.dirname(outside)), "Contents", "Info.plist"), path.join(outDir, "mac", "My.app", "Contents", "Info.plist"))
      expect((await runMdm(outDir)).find(it => it.check === MDM.infoPlist)).toMatchObject({ status: "failed", message: "Info.plist is a symlink that leads out of the app" })
    })

    test("Mac App Store apps are not checked: an MDM deploys them through the App Store", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      await writeInfoPlist(path.join(outDir, "mas", "My.app"), { CFBundleIdentifier: "com.example.app" })
      expect((await runMdm(outDir)).filter(it => it.check.startsWith("MDM"))).toEqual([])
    })
  })

  describe("pkg install scope, read from its PackageInfo on any host", () => {
    beforeEach(() => setPlatform("linux"))

    test("a relocatable pkg, pkgbuild's default, fails; one with pkg.isRelocatable: false passes", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      await writeProductArchive(path.join(outDir, "Relocatable.pkg"), packageInfo({ relocatable: ["com.example.app"] }))
      await writeProductArchive(path.join(outDir, "Fixed.pkg"), packageInfo())
      const results = await runMdm(outDir)
      expect(results.find(it => it.check === MDM.installScope && path.basename(it.file) === "Relocatable.pkg")).toMatchObject({
        status: "failed",
        message: expect.stringMatching(/^relocatable \("com\.example\.app"\): .* instead of installing to "\/Applications"\. Set pkg\.isRelocatable to false$/),
      })
      expect(results.find(it => it.check === MDM.installScope && path.basename(it.file) === "Fixed.pkg")).toMatchObject({
        status: "verified",
        message: 'not relocatable: installs to "/Applications"',
      })
    })

    test("a component package (PackageInfo at the root) and an uncompressed PackageInfo are read too", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      await writeXarPackage(path.join(outDir, "Component.pkg"), [{ name: "PackageInfo", content: packageInfo({ relocatable: ["com.example.app"] }) }])
      await writeXarPackage(path.join(outDir, "Stored.pkg"), [
        { name: "com.example.app.pkg/PackageInfo", content: packageInfo({ installLocation: "/Applications/Utilities" }), encoding: "application/octet-stream" },
      ])
      // an entry without an <encoding> is stored as it is
      const info = packageInfo()
      await writeXarPackage(path.join(outDir, "NoEncoding.pkg"), [{ name: "PackageInfo", content: info, encoding: "application/octet-stream" }], {
        toc: `<xar><toc><file id="1"><name>PackageInfo</name><type>file</type><data><offset>0</offset><length>${Buffer.byteLength(info)}</length></data></file></toc></xar>`,
      })
      const statuses = Object.fromEntries((await runMdm(outDir)).filter(it => it.check === MDM.installScope).map(it => [path.basename(it.file), it.status]))
      expect(statuses).toEqual({ "Component.pkg": "failed", "Stored.pkg": "verified", "NoEncoding.pkg": "verified" })
    })

    test("a file that is not a flat package, a package without PackageInfo and an unsupported encoding are reported", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      await write(path.join(outDir, "NotXar.pkg"), "not a xar archive, just text")
      await writeXarPackage(path.join(outDir, "Empty.pkg"), [{ name: "Distribution", content: "<installer-gui-script/>" }])
      await writeXarPackage(path.join(outDir, "Bzip2.pkg"), [{ name: "com.example.app.pkg/PackageInfo", content: "BZh", encoding: "application/x-bzip2" }])
      const truncated = path.join(outDir, "Truncated.pkg")
      await writeProductArchive(truncated, packageInfo())
      const content = await readFile(truncated)
      await writeFile(truncated, content.subarray(0, content.length - 20))
      const byPkg = Object.fromEntries((await runMdm(outDir)).filter(it => it.check === MDM.installScope).map(it => [path.basename(it.file), [it.status, it.message]]))
      expect(byPkg).toEqual({
        "NotXar.pkg": ["failed", "not a flat installer package: no xar header"],
        "Empty.pkg": ["failed", "the package holds no component package (no PackageInfo)"],
        "Bzip2.pkg": ["unverifiable", expect.stringContaining('"application/x-bzip2" encoding')],
        "Truncated.pkg": ["failed", expect.stringMatching(/^not a flat installer package: /)],
      })
    })

    test("a malformed archive or PackageInfo fails without quoting its content", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      const entry = (data: string) => `<?xml version="1.0"?><xar><toc><file id="1"><name>PackageInfo</name><type>file</type>${data}</file></toc></xar>`
      const empty = Buffer.alloc(28)
      empty.write("xar!", 0, "latin1")
      empty.writeUInt16BE(28, 4)
      await writeFile(path.join(outDir, "NoToc.pkg"), empty)
      await writeXarPackage(path.join(outDir, "BadToc.pkg"), [], { compressedToc: Buffer.from("not zlib data") })
      await writeXarPackage(path.join(outDir, "BadLocation.pkg"), [], {
        toc: entry('<data><offset>0</offset><length>many</length><encoding style="application/octet-stream"/></data>'),
      })
      await writeXarPackage(path.join(outDir, "NoData.pkg"), [], { toc: entry("") })
      await writeXarPackage(path.join(outDir, "BadGzip.pkg"), [{ name: "PackageInfo", content: "SECRET-TOKEN-1234, not zlib data", raw: true }])
      await writeXarPackage(path.join(outDir, "BadXml.pkg"), [{ name: "PackageInfo", content: "<pkg-info SECRET-TOKEN-1234" }])
      const byPkg = Object.fromEntries((await runMdm(outDir)).filter(it => it.check === MDM.installScope).map(it => [path.basename(it.file), [it.status, it.message]]))
      expect(byPkg).toEqual({
        "NoToc.pkg": ["failed", "not a flat installer package: a xar header with a table of contents of 0 bytes"],
        "BadToc.pkg": ["failed", "not a flat installer package: the xar table of contents cannot be read"],
        "BadLocation.pkg": ["failed", "not a flat installer package: a PackageInfo entry without a valid location"],
        "NoData.pkg": ["failed", "not a flat installer package: a PackageInfo entry without a valid location"],
        "BadGzip.pkg": ["failed", "not a flat installer package: a PackageInfo entry cannot be decompressed"],
        "BadXml.pkg": ["failed", "a PackageInfo of the package is not valid XML"],
      })
      expect(JSON.stringify(byPkg)).not.toContain("SECRET-TOKEN-1234")
    })

    test("every size the archive declares is bounded, and a malformed location is not read as 0", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      const entry = (data: string) => `<?xml version="1.0"?><xar><toc><file id="1"><name>PackageInfo</name><type>file</type>${data}</file></toc></xar>`
      const location = (offset: string, length: string) => entry(`<data><offset>${offset}</offset><length>${length}</length><encoding style="application/octet-stream"/></data>`)
      const info = packageInfo()
      await writeXarPackage(path.join(outDir, "ShortHeader.pkg"), [{ name: "PackageInfo", content: info }], { headerSize: 27 })
      await writeXarPackage(path.join(outDir, "HugeToc.pkg"), [{ name: "PackageInfo", content: info }], { tocSize: BigInt(16 * 1024 * 1024 + 1) })
      // valid XML that inflates past the 16 MiB cap of the table of contents
      await writeXarPackage(path.join(outDir, "TocBomb.pkg"), [], {
        toc: `<?xml version="1.0"?><xar><toc>${" ".repeat(16 * 1024 * 1024 + 1)}</toc></xar>`,
      })
      await writeXarPackage(path.join(outDir, "HugePackageInfo.pkg"), [], { toc: location("0", String(4 * 1024 * 1024 + 1)) })
      // a valid PackageInfo that inflates past the 4 MiB cap
      await writeXarPackage(path.join(outDir, "PackageInfoBomb.pkg"), [{ name: "PackageInfo", content: info.replace("<payload", `${" ".repeat(4 * 1024 * 1024 + 1)}<payload`) }])
      await writeXarPackage(path.join(outDir, "NegativeOffset.pkg"), [], { toc: location("-1", "1") })
      await writeXarPackage(path.join(outDir, "EmptyLocation.pkg"), [], { toc: location("", "") })
      await writeXarPackage(path.join(outDir, "NoLength.pkg"), [], { toc: entry('<data><offset>0</offset><encoding style="application/octet-stream"/></data>') })
      // a valid location past the end of the file, stored and compressed
      await writeXarPackage(path.join(outDir, "PastEnd.pkg"), [{ name: "PackageInfo", content: info, encoding: "application/octet-stream" }], {
        toc: location("1", String(Buffer.byteLength(info))),
      })
      await writeXarPackage(path.join(outDir, "CompressedPastEnd.pkg"), [{ name: "PackageInfo", content: info }], {
        toc: entry(`<data><offset>${1024 * 1024}</offset><length>16</length><encoding style="application/x-gzip"/></data>`),
      })
      const byPkg = Object.fromEntries((await runMdm(outDir)).filter(it => it.check === MDM.installScope).map(it => [path.basename(it.file), [it.status, it.message]]))
      const badLocation = ["failed", "not a flat installer package: a PackageInfo entry without a valid location"]
      expect(byPkg).toEqual({
        "ShortHeader.pkg": ["failed", "not a flat installer package: a xar header of 27 bytes"],
        "HugeToc.pkg": ["failed", `not a flat installer package: a xar header with a table of contents of ${16 * 1024 * 1024 + 1} bytes`],
        "TocBomb.pkg": ["failed", "not a flat installer package: the xar table of contents cannot be read"],
        "HugePackageInfo.pkg": badLocation,
        "PackageInfoBomb.pkg": ["failed", "not a flat installer package: a PackageInfo entry cannot be decompressed"],
        "NegativeOffset.pkg": badLocation,
        "EmptyLocation.pkg": badLocation,
        "NoLength.pkg": badLocation,
        "PastEnd.pkg": ["failed", "not a flat installer package: a PackageInfo entry points past the end of the file"],
        "CompressedPastEnd.pkg": ["failed", "not a flat installer package: a PackageInfo entry points past the end of the file"],
      })
    })

    test("a relocated bundle without an id and a PackageInfo without an install location are still named", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      await writeXarPackage(path.join(outDir, "My.pkg"), [{ name: "PackageInfo", content: '<pkg-info identifier="com.example.app"><relocate><bundle/></relocate></pkg-info>' }])
      expect((await runMdm(outDir)).find(it => it.check === MDM.installScope)?.message).toMatch(/^relocatable \(\(no id\)\): .* instead of installing to "\/"\. /)
    })

    test("an install location and bundle IDs from the package are escaped, shortened and counted in the message", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      const escapes = "\x1b]0;title\x07\x1b[2K\x1b[1A"
      const relocatable = [`com.example${escapes}`, `com.example.${"a".repeat(100)}`, "b1", "b2", "b3", "b4", "b5"]
      await writeXarPackage(path.join(outDir, "My.pkg"), [{ name: "PackageInfo", content: packageInfo({ installLocation: `/Applications${escapes}`, relocatable }) }])
      const message = (await runMdm(outDir)).find(it => it.check === MDM.installScope)?.message ?? ""
      expect([...message].filter(it => it.charCodeAt(0) < 0x20)).toEqual([])
      expect(message).toMatch(
        new RegExp(
          `^relocatable \\("com\\.example\\\\u001b\\]0;title\\\\u0007\\\\u001b\\[2K\\\\u001b\\[1A", "com\\.example\\.a{52}\\.\\.\\.", "b1", "b2", "b3" and 2 more\\): .* instead of installing to "/Applications\\\\u001b\\]0;title\\\\u0007\\\\u001b\\[2K\\\\u001b\\[1A"\\. `
        )
      )
    })

    test("the number of PackageInfo entries and the bytes they inflate to are bounded, so entries sharing one compressed block cannot exhaust memory", async ({
      expect,
      tmpDir,
    }) => {
      const outDir = await tmpDir.createTempDir()
      const components = (count: number) => Array.from({ length: count }, (_, i) => ({ name: `c${i}.pkg/PackageInfo`, content: packageInfo() }))
      await writeXarPackage(path.join(outDir, "Max.pkg"), components(64))
      await writeXarPackage(path.join(outDir, "TooMany.pkg"), components(65))
      // five entries pointing at one block that inflates to just under 4 MiB: each is within its own cap, together they are over 16 MiB
      const large = packageInfo().replace("<payload", `${" ".repeat(4 * 1024 * 1024 - 1024 - Buffer.byteLength(packageInfo()))}<payload`)
      const stored = deflateSync(large).length
      const shared = (i: number) =>
        `<file id="d${i}"><name>c${i}.pkg</name><type>directory</type><file id="f${i}"><name>PackageInfo</name><type>file</type><data><offset>0</offset><length>${stored}</length><encoding style="application/x-gzip"/></data></file></file>`
      await writeXarPackage(path.join(outDir, "Shared.pkg"), [{ name: "PackageInfo", content: large }], {
        toc: `<?xml version="1.0"?><xar><toc>${[0, 1, 2, 3, 4].map(shared).join("")}</toc></xar>`,
      })
      const byPkg = Object.fromEntries((await runMdm(outDir)).filter(it => it.check === MDM.installScope).map(it => [path.basename(it.file), [it.status, it.message]]))
      expect(byPkg).toEqual({
        "Max.pkg": ["verified", 'not relocatable: installs to "/Applications"'],
        "TooMany.pkg": ["unverifiable", "the package has 65 PackageInfo entries, more than the 64 verify reads"],
        "Shared.pkg": ["unverifiable", "the PackageInfo entries of the package hold more than the 16777216 bytes verify reads"],
      })
    })

    test("installers with an upper-case extension are checked too", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      await writeProductArchive(path.join(outDir, "My.PKG"), packageInfo({ relocatable: ["com.example.app"] }))
      await write(path.join(outDir, "My.MSI"), "msi")
      const results = await runMdm(
        outDir,
        {},
        { timestamps: {}, msiProperties: { "My.MSI": { type: "read", properties: { ALLUSERS: "1", UpgradeCode: UPGRADE_CODE }, wrapsInstaller: false } } }
      )
      expect(results.filter(it => it.check.startsWith("MDM")).map(it => [it.check, path.basename(it.file), it.status])).toEqual([
        [MDM.timestamp, "My.PKG", "skipped"],
        [MDM.notarization, "My.PKG", "skipped"],
        [MDM.installScope, "My.PKG", "failed"],
        [MDM.timestamp, "My.MSI", "failed"],
        [MDM.installScope, "My.MSI", "verified"],
        [MDM.upgradeCode, "My.MSI", "verified"],
      ])
    })

    test("only the installers in the output folder are checked, not the Mac App Store pkg next to its app", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      await writeProductArchive(path.join(outDir, "mas", "My.pkg"), packageInfo({ relocatable: ["com.example.app"] }))
      await writeProductArchive(path.join(outDir, "nested", "My.pkg"), packageInfo({ relocatable: ["com.example.app"] }))
      expect((await runMdm(outDir)).filter(it => it.check.startsWith("MDM"))).toEqual([])
    })
  })

  describe("macOS signature timestamp and notarization", () => {
    test("on macOS: apps and pkgs are checked for a trusted timestamp and a stapled ticket, whatever mac.notarize says", async ({ expect, tmpDir }) => {
      setPlatform("darwin")
      const outDir = await tmpDir.createTempDir()
      await writeMdmTrapOutput(outDir)
      vi.mocked(checkCodeSignatureTimestamp).mockResolvedValue("ad-hoc signed: no Developer ID signature and no trusted timestamp")
      vi.mocked(validateStapledTicket).mockImplementation(file => Promise.resolve(file.endsWith(".pkg") ? "does not have a ticket stapled to it" : null))
      const results = await runMdm(outDir, { mac: { notarize: false } })
      const of = (check: string) => results.filter(it => it.check === check).map(it => [path.extname(it.file), it.status, it.message])
      expect(of(MDM.timestamp)).toEqual([
        [".app", "failed", "ad-hoc signed: no Developer ID signature and no trusted timestamp"],
        [".pkg", "verified", "signed with a trusted timestamp"],
      ])
      expect(of(MDM.notarization)).toEqual([
        [".app", "verified", "a notarization ticket is stapled"],
        [".pkg", "failed", "does not have a ticket stapled to it (mac.notarize is false in the configuration)"],
      ])
      expect(checkCodeSignatureTimestamp).toHaveBeenCalledWith(path.join(outDir, "mac", "My.app"))
      expect(checkInstallerPackageTimestamp).toHaveBeenCalledWith(path.join(outDir, "My-1.2.0-beta.1.pkg"))
    })

    test("off macOS the tool checks are skipped, and the static ones still run", async ({ expect, tmpDir }) => {
      setPlatform("linux")
      const outDir = await tmpDir.createTempDir()
      await writeMdmTrapOutput(outDir)
      const results = await runMdm(outDir)
      expect(resultsOf(results, MDM.timestamp)).toEqual(["skipped", "skipped"])
      expect(resultsOf(results, MDM.notarization)).toEqual(["skipped", "skipped"])
      expect(results.find(it => it.check === MDM.timestamp)?.message).toBe("needs the macOS tools (codesign, stapler, pkgutil), which run on macOS only (this host is linux)")
      expect(resultsOf(results, MDM.infoPlist)).toEqual(["failed"])
      expect(resultsOf(results, MDM.installScope)).toEqual(["failed"])
      expect(checkCodeSignatureTimestamp).not.toHaveBeenCalled()
      expect(validateStapledTicket).not.toHaveBeenCalled()
    })

    test("the timestamp is read from what codesign and pkgutil print", async ({ expect }) => {
      const actual = await vi.importActual<typeof import("app-builder-lib/src/codeSign/mac/macSignatureVerifier.js")>("app-builder-lib/src/codeSign/mac/macSignatureVerifier.js")
      const codesign = (lines: Array<string>) => actual.codesignTimestampProblem(["Executable=/tmp/My.app/Contents/MacOS/My", "Identifier=com.example.app", ...lines].join("\n"))
      expect(codesign(["Authority=Developer ID Application: Example (TEAMID)", "Timestamp=17 Dec 2026 at 10:00:00", "TeamIdentifier=TEAMID"])).toBeNull()
      expect(codesign(["Authority=Developer ID Application: Example (TEAMID)", "Signed Time=17 Dec 2026 at 10:00:00"])).toContain("signed without a trusted timestamp")
      expect(codesign(["Signature=adhoc", "TeamIdentifier=not set"])).toContain("ad-hoc signed")
      expect(actual.codesignTimestampProblem("/tmp/My.app: code object is not signed at all")).toBe("not signed")

      const pkgutil = (lines: Array<string>) => actual.pkgutilTimestampProblem(['Package "My.pkg":', ...lines].join("\n"))
      const trusted = "   Status: signed by a certificate trusted by macOS"
      expect(pkgutil([trusted, "   Signed with a trusted timestamp on: 2026-12-17 10:00:00 +0000"])).toBeNull()
      expect(pkgutil([trusted, "   Signed with untrusted timestamp on: 2026-12-17 10:00:00 +0000"])).toBe("signed with an untrusted timestamp")
      expect(pkgutil([trusted, "   Certificate Chain:"])).toBe("signed without a trusted timestamp")
      expect(pkgutil(["   Status: no signature"])).toBe("pkgutil --check-signature: no signature")
    })
  })

  describe("Windows installers", () => {
    test("each .msi and .exe installer in the output folder must be signed with a timestamp", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      for (const name of ["Timestamped.msi", "NotTimestamped Setup.exe", "Unsigned.exe", "Unreadable.msi"]) {
        await write(path.join(outDir, name), name)
      }
      await write(path.join(outDir, "nsis-web", "Web Setup.exe"), "stub")
      await write(path.join(outDir, "win-unpacked", "My.exe"), "app")
      const results = await runMdm(
        outDir,
        { win: { sign: false } },
        {
          timestamps: {
            "Timestamped.msi": { type: "timestamped", timestamper: "CN=Example Timestamp Responder" },
            "NotTimestamped Setup.exe": { type: "not timestamped" },
            "Unsigned.exe": { type: "invalid", reason: "carries no Authenticode signature (status: NotSigned)" },
            "Unreadable.msi": { type: "unreadable", reason: "Get-AuthenticodeSignature failed: exited with code 1" },
          },
          msiProperties: {},
        }
      )
      const byFile = Object.fromEntries(results.filter(it => it.check === MDM.timestamp).map(it => [path.basename(it.file), [it.status, it.message]]))
      expect(byFile).toEqual({
        "Timestamped.msi": ["verified", "signed with a timestamp by CN=Example Timestamp Responder"],
        "NotTimestamped Setup.exe": ["failed", expect.stringContaining("signed without a timestamp, so the signature stops being valid when the signing certificate expires")],
        "Unsigned.exe": ["failed", "carries no Authenticode signature (status: NotSigned) (win.sign is false in the configuration)"],
        "Unreadable.msi": ["unverifiable", "Get-AuthenticodeSignature failed: exited with code 1"],
      })
    })

    test("win.sign: null is named as an opt-out like win.sign: false, and a signed configuration gets no hint", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      await write(path.join(outDir, "Unsigned.exe"), "stub")
      const messageWith = async (config: any) =>
        (
          await runMdm(outDir, config, { timestamps: { "Unsigned.exe": { type: "invalid", reason: "carries no Authenticode signature (status: NotSigned)" } }, msiProperties: {} })
        ).find(it => it.check === MDM.timestamp)?.message
      expect(await messageWith({ win: { sign: null } })).toBe("carries no Authenticode signature (status: NotSigned) (win.sign is false in the configuration)")
      expect(await messageWith({})).toBe("carries no Authenticode signature (status: NotSigned)")
    })

    test("an MSI must install per machine, or per machine when run as SYSTEM, and carry an UpgradeCode", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      const msis: Record<string, MsiPropertyInfo> = {
        "PerMachine.msi": { type: "read", properties: { ALLUSERS: "1", MSIINSTALLPERUSER: "1", UpgradeCode: UPGRADE_CODE }, wrapsInstaller: false },
        "Default.msi": { type: "read", properties: { ALLUSERS: "2", MSIINSTALLPERUSER: "1", UpgradeCode: UPGRADE_CODE }, wrapsInstaller: false },
        "DualPurpose.msi": { type: "read", properties: { ALLUSERS: "2", UpgradeCode: UPGRADE_CODE.toLowerCase() }, wrapsInstaller: false },
        "PerUser.msi": { type: "read", properties: {}, wrapsInstaller: false },
        "EmptyAllUsers.msi": { type: "read", properties: { ALLUSERS: "", UpgradeCode: "" }, wrapsInstaller: false },
        "Odd.msi": { type: "read", properties: { ALLUSERS: "3", UpgradeCode: "not-a-guid" }, wrapsInstaller: false },
        "Unreadable.msi": { type: "unreadable", reason: "reading the Property table failed: exited with code 1" },
      }
      for (const name of Object.keys(msis)) {
        await write(path.join(outDir, name), name)
      }
      const results = await runMdm(outDir, {}, { timestamps: {}, msiProperties: msis })
      const of = (check: string) => Object.fromEntries(results.filter(it => it.check === check).map(it => [path.basename(it.file), it.status]))
      expect(of(MDM.installScope)).toEqual({
        "PerMachine.msi": "verified",
        "Default.msi": "failed",
        "DualPurpose.msi": "verified",
        "PerUser.msi": "failed",
        "EmptyAllUsers.msi": "failed",
        "Odd.msi": "failed",
        "Unreadable.msi": "unverifiable",
      })
      expect(of(MDM.upgradeCode)).toEqual({
        "PerMachine.msi": "verified",
        "Default.msi": "verified",
        "DualPurpose.msi": "verified",
        "PerUser.msi": "failed",
        "EmptyAllUsers.msi": "failed",
        "Odd.msi": "failed",
        "Unreadable.msi": "unverifiable",
      })
      const message = (check: string, file: string) => results.find(it => it.check === check && path.basename(it.file) === file)?.message
      expect(message(MDM.installScope, "Default.msi")).toContain("installs into the profile of SYSTEM, where no user sees it. Set msi.perMachine to true")
      const perUser =
        "per-user (no ALLUSERS): run as SYSTEM, as an MDM runs a device-context install, it installs into the profile of SYSTEM, where no user sees it. Set msi.perMachine to true, or deploy it in user context"
      expect(message(MDM.installScope, "PerUser.msi")).toBe(perUser)
      expect(message(MDM.installScope, "EmptyAllUsers.msi")).toBe(perUser)
      expect(message(MDM.installScope, "Odd.msi")).toBe('ALLUSERS is "3", which is not 1 or 2, so the install scope is not defined')
      expect(message(MDM.upgradeCode, "PerUser.msi")).toContain("no UpgradeCode")
      expect(message(MDM.upgradeCode, "Odd.msi")).toBe('the UpgradeCode "not-a-guid" is not a GUID ({XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX})')
    })

    test("the install scope of an msiWrapped installer is skipped: the NSIS installer it runs decides it, not its Property table", async ({ expect, tmpDir }) => {
      const outDir = await tmpDir.createTempDir()
      await write(path.join(outDir, "My 1.0.0.msi"), "msi")
      // what the msiWrapped template writes: MSIINSTALLPERUSER=1 and no ALLUSERS, which a plain MSI fails with
      const wrapped = { MSIINSTALLPERUSER: "1", UpgradeCode: UPGRADE_CODE }
      const results = await runMdm(outDir, {}, { timestamps: {}, msiProperties: { "My 1.0.0.msi": { type: "read", properties: wrapped, wrapsInstaller: true } } })
      expect(results.filter(it => it.check === MDM.installScope || it.check === MDM.upgradeCode).map(it => [it.check, it.status, it.message])).toEqual([
        [
          MDM.installScope,
          "skipped",
          "an msiWrapped installer: the NSIS installer it runs decides the install scope, not its Property table, so msi.perMachine does not apply. Set nsis.perMachine to true for a device-context install",
        ],
        [MDM.upgradeCode, "verified", `UpgradeCode ${UPGRADE_CODE}`],
      ])
    })

    test("off Windows the Windows checks are skipped", async ({ expect, tmpDir }) => {
      setPlatform("linux")
      const outDir = await tmpDir.createTempDir()
      await write(path.join(outDir, "My.msi"), "msi")
      await write(path.join(outDir, "My Setup.exe"), "exe")
      const results = await runMdm(outDir)
      expect(results.filter(it => it.check.startsWith("MDM")).map(it => [it.check, path.basename(it.file), it.status])).toEqual([
        [MDM.timestamp, "My.msi", "skipped"],
        [MDM.timestamp, "My Setup.exe", "skipped"],
        [MDM.installScope, "My.msi", "skipped"],
        [MDM.upgradeCode, "My.msi", "skipped"],
      ])
      expect(results.find(it => it.check === MDM.installScope)?.message).toBe("needs Windows Installer, which runs on Windows only (this host is linux)")
    })
  })
})
