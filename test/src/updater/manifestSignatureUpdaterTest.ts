import { describe, expect, it, vi } from "vitest"
import { createPrivateKey, sign as cryptoSign } from "crypto"
import { dump, load } from "js-yaml"
import { DebUpdater } from "electron-updater"
import type { AppAdapter } from "electron-updater/src/AppAdapter"
import type { UpdateInfo, WindowsUpdateInfo } from "builder-util-runtime"
import { parseUpdateInfo, resolveFiles } from "electron-updater/src/providers/Provider"
import { canonicalizeForSigning, computeUpdateManifestKeyId, createManifestSignatureEntry } from "builder-util-runtime"
import { createUpdateManifestSignatures, generateUpdateSigningKeypair, serializeToYaml, signUpdateManifest } from "builder-util"

const stubApp: AppAdapter = {
  name: "TestApp",
  version: "1.0.0",
  isPackaged: false,
  appUpdateConfigPath: "/tmp/does-not-exist-app-update.yml",
  userDataPath: "/tmp",
  baseCachePath: "/tmp",
  whenReady: () => Promise.resolve(),
  relaunch: () => {},
  quit: () => {},
  onQuit: () => {},
}

function makeInfo(): UpdateInfo {
  return {
    version: "2.0.0",
    files: [{ url: "App-2.0.0.exe", sha512: "hash", size: 100 }],
    path: "App-2.0.0.exe",
    sha512: "hash",
    releaseDate: "2026-01-01T00:00:00.000Z",
  }
}

/** Returns a copy of `info` carrying a valid signature for `privateKeyPem` (UpdateInfo.signature is readonly). */
function signed(info: UpdateInfo, privateKeyPem: string): UpdateInfo {
  return { ...info, signature: signUpdateManifest(info, privateKeyPem) }
}

/** Returns a copy of `info` signed by every key, the way updateInfoBuilder writes it (`signatures` + legacy `signature`). */
function multiSigned(info: UpdateInfo, privateKeyPems: Array<string>): UpdateInfo {
  const signatures = createUpdateManifestSignatures(info, privateKeyPems)
  return { ...info, signature: signatures[0].signature, signatures }
}

// verifyManifestSignature is a private method on AppUpdater; DebUpdater is a concrete subclass.
// The runtime property updateManifestPublicKey takes precedence over app-update.yml, so we set it directly.
// Each test builds its own updater instance — tests in this suite run concurrently, so a shared
// instance reassigned in beforeEach would race on the mutable `updateManifestPublicKey`.
describe("AppUpdater.verifyManifestSignature (A1)", () => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()

  const makeUpdater = (publicKey: string | Array<string> | null) => {
    const updater = new DebUpdater(null, stubApp)
    updater.updateManifestPublicKey = publicKey
    return updater
  }
  const verify = (updater: DebUpdater, info: UpdateInfo) => (updater as any).verifyManifestSignature(info)

  it("passes a correctly signed manifest", async () => {
    const updater = makeUpdater(publicKeyPem)
    const info = signed(makeInfo(), privateKeyPem)
    await expect(verify(updater, info)).resolves.toBe(true)
  })

  it("throws ERR_UPDATER_MANIFEST_SIGNATURE_INVALID when sha512 is tampered after signing", async () => {
    const updater = makeUpdater(publicKeyPem)
    const info = signed(makeInfo(), privateKeyPem)
    const tampered: UpdateInfo = { ...info, files: [{ ...info.files[0], sha512: "tampered" }] }
    await expect(verify(updater, tampered)).rejects.toMatchObject({ code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID" })
  })

  it("throws ERR_UPDATER_MANIFEST_NOT_SIGNED when a key is configured but the manifest is unsigned", async () => {
    const updater = makeUpdater(publicKeyPem)
    await expect(verify(updater, makeInfo())).rejects.toMatchObject({ code: "ERR_UPDATER_MANIFEST_NOT_SIGNED" })
  })

  it("skips verification and warns once when no key is configured", async () => {
    const updater = makeUpdater(null)
    const warnings: Array<string> = []
    updater.logger = { info() {}, warn: (m: string) => warnings.push(m), error() {}, debug() {} }
    await expect(verify(updater, makeInfo())).resolves.toBe(false)
    await expect(verify(updater, makeInfo())).resolves.toBe(false)
    expect(warnings.filter(m => m.includes("signature verification is disabled"))).toHaveLength(1)
  })

  describe("messages end with the migration-doc link", () => {
    const link = "https://www.electron.build/docs/migration/v27-build-changes#signed-update-manifests-are-required"

    it("ERR_UPDATER_MANIFEST_NOT_SIGNED", async ({ expect }) => {
      const error = await verify(makeUpdater(publicKeyPem), makeInfo()).catch((e: Error) => e)
      expect(error).toMatchObject({ code: "ERR_UPDATER_MANIFEST_NOT_SIGNED" })
      expect(error.message).toContain("Sign latest*.yml at build time with the private key that matches updateManifestPublicKey.")
      expect(error.message.endsWith(` See ${link}`)).toBe(true)
    })

    it("ERR_UPDATER_MANIFEST_SIGNATURE_INVALID, also after the blockMapUrl and stagingPercentage hints", async ({ expect }) => {
      const info = signed(makeInfo(), privateKeyPem)
      const tampered = { ...info, files: [{ ...info.files[0], sha512: "tampered" }] }
      const withHints = { ...tampered, stagingPercentage: 50, files: [{ ...tampered.files[0], blockMapUrl: "https://cdn.example.com/App-2.0.0.exe.blockmap" }] }
      for (const manifest of [tampered, withHints]) {
        const error = await verify(makeUpdater(publicKeyPem), manifest).catch((e: Error) => e)
        expect(error).toMatchObject({ code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID" })
        expect(error.message.endsWith(` See ${link}`)).toBe(true)
        // a hint that ends with its own link does not run into the migration link
        expect(error.message).not.toMatch(/https:\/\/\S+ https:\/\//)
      }
    })

    it("the warning when no key is configured", async ({ expect }) => {
      const updater = makeUpdater(null)
      const warnings: Array<string> = []
      updater.logger = { info() {}, warn: (m: string) => warnings.push(m), error() {}, debug() {} }
      await expect(verify(updater, makeInfo())).resolves.toBe(false)
      const warning = warnings.find(m => m.includes("signature verification is disabled"))
      expect(warning?.endsWith(` See ${link}`)).toBe(true)
    })
  })

  it("rejects a manifest signed by a different key", async () => {
    const updater = makeUpdater(generateUpdateSigningKeypair().publicKeyPem)
    const info = signed(makeInfo(), privateKeyPem)
    await expect(verify(updater, info)).rejects.toMatchObject({ code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID" })
  })

  // ── trust lists + multi-signature manifests (key rotation) ──

  it("accepts a dual-signed manifest when the install trusts only the OLD key", async () => {
    const newKey = generateUpdateSigningKeypair()
    const updater = makeUpdater(publicKeyPem)
    // own logger instance: the default is the global console, which must not be mutated by a concurrent test
    const debugSpy = vi.fn()
    updater.logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: debugSpy }
    const info = multiSigned(makeInfo(), [privateKeyPem, newKey.privateKeyPem])
    await expect(verify(updater, info)).resolves.toBe(true)
    expect(debugSpy.mock.calls.some(c => String(c[0]).includes(computeUpdateManifestKeyId(publicKeyPem)))).toBe(true)
  })

  it("accepts a dual-signed manifest when the install trusts only the NEW key", async () => {
    const newKey = generateUpdateSigningKeypair()
    const updater = makeUpdater(newKey.publicKeyPem)
    const info = multiSigned(makeInfo(), [privateKeyPem, newKey.privateKeyPem])
    await expect(verify(updater, info)).resolves.toBe(true)
  })

  it("accepts a legacy single-signature manifest when the install trusts a LIST containing the signer", async () => {
    const nextKey = generateUpdateSigningKeypair()
    const updater = makeUpdater([nextKey.publicKeyPem, publicKeyPem])
    const info = signed(makeInfo(), privateKeyPem)
    expect(info.signatures).toBeUndefined()
    await expect(verify(updater, info)).resolves.toBe(true)
  })

  it("accepts a manifest signed only by the NEXT key once the install trusts [current, next]", async () => {
    const nextKey = generateUpdateSigningKeypair()
    const updater = makeUpdater([publicKeyPem, nextKey.publicKeyPem])
    const info = multiSigned(makeInfo(), [nextKey.privateKeyPem])
    await expect(verify(updater, info)).resolves.toBe(true)
  })

  it("rejects a dual-signed manifest when none of the trusted keys signed it (fail-closed)", async () => {
    const updater = makeUpdater([generateUpdateSigningKeypair().publicKeyPem, generateUpdateSigningKeypair().publicKeyPem])
    const info = multiSigned(makeInfo(), [privateKeyPem, generateUpdateSigningKeypair().privateKeyPem])
    await expect(verify(updater, info)).rejects.toMatchObject({ code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID" })
  })

  it("rejects a manifest whose `signatures` entries are all tampered even when a trust list is configured", async () => {
    const newKey = generateUpdateSigningKeypair()
    const updater = makeUpdater([publicKeyPem, newKey.publicKeyPem])
    const info = multiSigned(makeInfo(), [privateKeyPem, newKey.privateKeyPem])
    const tampered: UpdateInfo = { ...info, version: "9.9.9" }
    await expect(verify(updater, tampered)).rejects.toMatchObject({ code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID" })
  })

  it("throws ERR_UPDATER_MANIFEST_NOT_SIGNED for an unsigned manifest when a trust list is configured", async () => {
    const updater = makeUpdater([publicKeyPem, generateUpdateSigningKeypair().publicKeyPem])
    await expect(verify(updater, makeInfo())).rejects.toMatchObject({ code: "ERR_UPDATER_MANIFEST_NOT_SIGNED" })
    await expect(verify(updater, { ...makeInfo(), signatures: [] })).rejects.toMatchObject({ code: "ERR_UPDATER_MANIFEST_NOT_SIGNED" })
  })

  it("treats an empty runtime trust list like no runtime override (falls back to config, here: none)", async () => {
    const updater = makeUpdater([])
    await expect(verify(updater, makeInfo())).resolves.toBe(false)
  })
})

// ── minimumSystemVersion + NSIS web-installer packages, end to end through AppUpdater ──

/** A web-installer manifest as written by updateInfoBuilder: raw basenames in `files[].url` and `packages[arch].path`. */
function makeWebInfo(): WindowsUpdateInfo {
  return {
    ...makeInfo(),
    minimumSystemVersion: "10.0.19041",
    packages: {
      x64: { path: "App-2.0.0-x64.nsis.7z", sha512: "p64", size: 5000, blockMapSize: 120, isAdminRightsRequired: true },
      ia32: { path: "App-2.0.0-ia32.nsis.7z", sha512: "p32", size: 4000 },
    },
  }
}

describe("AppUpdater.verifyManifestSignature: minimumSystemVersion and packages", () => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()

  const makeUpdater = () => {
    const updater = new DebUpdater(null, stubApp)
    updater.updateManifestPublicKey = publicKeyPem
    return updater
  }
  const verify = (updater: DebUpdater, info: UpdateInfo) => (updater as any).verifyManifestSignature(info)

  it("passes a correctly signed web-installer manifest", async () => {
    await expect(verify(makeUpdater(), signed(makeWebInfo(), privateKeyPem))).resolves.toBe(true)
  })

  it("throws ERR_UPDATER_MANIFEST_SIGNATURE_INVALID when a package's sha512 or path is tampered", async () => {
    const info = signed(makeWebInfo(), privateKeyPem) as WindowsUpdateInfo
    const shaTampered: WindowsUpdateInfo = { ...info, packages: { ...info.packages, x64: { ...info.packages!.x64, sha512: "tampered" } } }
    await expect(verify(makeUpdater(), shaTampered)).rejects.toMatchObject({ code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID" })
    const pathTampered: WindowsUpdateInfo = { ...info, packages: { ...info.packages, x64: { ...info.packages!.x64, path: "evil.nsis.7z" } } }
    await expect(verify(makeUpdater(), pathTampered)).rejects.toMatchObject({ code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID" })
  })

  it("throws ERR_UPDATER_MANIFEST_SIGNATURE_INVALID when minimumSystemVersion is changed or removed", async () => {
    const info = signed(makeWebInfo(), privateKeyPem)
    await expect(verify(makeUpdater(), { ...info, minimumSystemVersion: "6.1.7601" })).rejects.toMatchObject({ code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID" })
    const { minimumSystemVersion: _dropped, ...removed } = info
    await expect(verify(makeUpdater(), removed)).rejects.toMatchObject({ code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID" })
  })

  it("verifies against the raw manifest: Provider.resolveFiles does not mutate `files`/`packages`, so verification passes before and after it", async () => {
    const info = signed(makeWebInfo(), privateKeyPem) as WindowsUpdateInfo
    const updater = makeUpdater()
    // getUpdateInfoAndProvider verifies right after getLatestVersion(), before any provider resolves URLs
    await expect(verify(updater, info)).resolves.toBe(true)
    const resolved = resolveFiles(info, new URL("https://example.com/feed/"))
    // resolveFiles picks packages[process.arch] and falls back to ia32 (e.g. on the arm64 macOS runner)
    const expectedArch = process.arch in info.packages! ? process.arch : "ia32"
    // resolveFiles copies packageInfo into a new object with an absolute URL...
    expect((resolved[0] as any).packageInfo.path).toBe(`https://example.com/feed/App-2.0.0-${expectedArch}.nsis.7z`)
    expect(resolved[0].url.href).toBe("https://example.com/feed/App-2.0.0.exe")
    // ...and leaves the parsed manifest untouched, so the signed payload is the same on both sides
    expect(info.packages![expectedArch].path).toBe(`App-2.0.0-${expectedArch}.nsis.7z`)
    expect(info.files[0].url).toBe("App-2.0.0.exe")
    await expect(verify(updater, info)).resolves.toBe(true)
  })
})

describe("AppUpdater.verifyManifestSignature: malformed signed manifests", () => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()

  const makeUpdater = () => {
    const updater = new DebUpdater(null, stubApp)
    updater.updateManifestPublicKey = publicKeyPem
    return updater
  }
  const verify = (updater: DebUpdater, info: UpdateInfo) => (updater as any).verifyManifestSignature(info)

  it("rejects the files-into-minimumSystemVersion forgery before any download could use the legacy path", async () => {
    const original = multiSigned(makeInfo(), [privateKeyPem])
    // reuse the genuine signature; move the signed `file:` records into minimumSystemVersion, empty `files`,
    // and point the unsigned legacy `path`/`sha512` at attacker-controlled content
    const forged: UpdateInfo = {
      version: original.version,
      files: [],
      minimumSystemVersion: `\nfile:"App-2.0.0.exe"\t"hash"\t100`,
      path: "https://evil.example/evil.exe",
      sha512: "EVILHASH",
      releaseDate: original.releaseDate,
      signature: original.signature,
      signatures: original.signatures,
    }
    await expect(verify(makeUpdater(), forged)).rejects.toMatchObject({
      code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID",
      message: expect.stringContaining("the signed manifest is malformed (files must be a non-empty array)"),
    })
  })

  it("rejects a signed manifest whose fields carry control characters, naming the field", async () => {
    const info = signed(makeInfo(), privateKeyPem)
    await expect(verify(makeUpdater(), { ...info, minimumSystemVersion: "10.0\nfile:x" })).rejects.toMatchObject({
      code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID",
      message: expect.stringContaining("minimumSystemVersion contains a control character"),
    })
  })

  it("does not fall back to the legacy path/sha512 for a signed manifest without files", async () => {
    const info = signed(makeInfo(), privateKeyPem)
    await expect(verify(makeUpdater(), { ...info, files: [] })).rejects.toMatchObject({ code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID" })
    const { files: _dropped, ...withoutFiles } = info
    await expect(verify(makeUpdater(), withoutFiles as UpdateInfo)).rejects.toMatchObject({ code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID" })
  })
})

describe("AppUpdater.verifyManifestSignature: blockMapUrl", () => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
  const makeUpdater = () => {
    const updater = new DebUpdater(null, stubApp)
    updater.updateManifestPublicKey = publicKeyPem
    return updater
  }
  const verify = (updater: DebUpdater, info: UpdateInfo) => (updater as any).verifyManifestSignature(info)
  const info = signed({ ...makeInfo(), files: [{ ...makeInfo().files[0], blockMapUrl: "https://cdn.example.com/App-2.0.0.exe.blockmap?sig=1" }] }, privateKeyPem)

  it("passes a manifest signed with a blockMapUrl", async ({ expect }) => {
    await expect(verify(makeUpdater(), info)).resolves.toBe(true)
  })

  it("throws ERR_UPDATER_MANIFEST_SIGNATURE_INVALID when the blockMapUrl is changed after signing", async ({ expect }) => {
    const tampered: UpdateInfo = { ...info, files: [{ ...info.files[0], blockMapUrl: "https://cdn.example.com/App-2.0.0.exe.blockmap?sig=2" }] }
    await expect(verify(makeUpdater(), tampered)).rejects.toMatchObject({
      code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID",
      message: expect.stringContaining(
        "files[].blockMapUrl is covered by the signature, like files[].url, so it has to be in latest*.yml before the manifest is signed: https://www.electron.build/docs/features/signed-update-manifests#what-is-signed"
      ),
    })
  })

  it("names blockMapUrl only for a manifest that has one", async ({ expect }) => {
    const plain = signed(makeInfo(), privateKeyPem)
    const error = await verify(makeUpdater(), { ...plain, files: [{ ...plain.files[0], sha512: "tampered" }] }).catch((e: Error) => e)
    expect(error).toMatchObject({ code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID" })
    expect(error.message).not.toContain("blockMapUrl")
  })
})

// ── stagingPercentage: a staged rollout of a signed release (website/docs/features/auto-update.md#staged-rollouts) ──

// staging value of this user id (bytes 12..15 of the UUID / 0xffffffff) is ≈0.878: inside a 90% rollout, outside a 10% one
const STAGING_USER_ID = "12a70172-80f8-5cc4-8131-28f5e0edd2a1"

/** The script of the Staged Rollouts docs: sets stagingPercentage in latest*.yml and signs it again with the release's key(s). */
function setStagingPercentageAndSign(yml: string, stagingPercentage: number, privateKeyPems: Array<string>): string {
  const info = load(yml) as any
  info.stagingPercentage = stagingPercentage
  const payload = Buffer.from(canonicalizeForSigning(info), "utf8")
  info.signatures = privateKeyPems.map(pem => {
    const key = createPrivateKey(pem)
    return createManifestSignatureEntry(key, cryptoSign(null, payload, key).toString("base64"))
  })
  info.signature = info.signatures[0].signature
  return dump(info, { lineWidth: -1 })
}

describe("AppUpdater: stagingPercentage in a signed manifest", () => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
  // latest.yml as electron-builder writes it: signed, and without a stagingPercentage, which no build option sets
  const publishedYml = serializeToYaml(multiSigned(makeInfo(), [privateKeyPem]), false, true)
  const parse = (yml: string) => parseUpdateInfo(yml, "latest.yml", new URL("https://example.com/latest.yml"))

  function makeUpdater(info: UpdateInfo) {
    const updater = new DebUpdater(null, stubApp)
    updater.updateManifestPublicKey = publicKeyPem
    updater.logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    ;(updater as any).clientPromise = Promise.resolve({
      feedBaseUrl: new URL("https://feed.example.com/"),
      setRequestHeaders: vi.fn(),
      getLatestVersion: () => Promise.resolve(info),
    })
    ;(updater as any).stagingUserIdPromise = { value: Promise.resolve(STAGING_USER_ID) }
    return updater
  }
  // the update check up to the rollout decision: fetch and verify the manifest, then decide whether this install takes it
  async function isUpdateAvailable(info: UpdateInfo): Promise<boolean | "notInRollout"> {
    const updater = makeUpdater(info)
    const result = await (updater as any).getUpdateInfoAndProvider()
    return (updater as any).isUpdateAvailable(result.info)
  }

  it("rejects a stagingPercentage written into a signed latest.yml without signing it again, for every install, naming the cause", async ({ expect }) => {
    for (const stagingPercentage of [10, 0]) {
      const edited = parse(`${publishedYml}stagingPercentage: ${stagingPercentage}\n`)
      await expect(isUpdateAvailable(edited)).rejects.toMatchObject({
        code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID",
        message: expect.stringContaining(
          "stagingPercentage is covered by the signature. If it was set or changed after latest*.yml was signed, sign latest*.yml again: https://www.electron.build/docs/features/auto-update#staged-rollouts"
        ),
      })
    }
  })

  it("names stagingPercentage only for a manifest that has one", async ({ expect }) => {
    const tampered = parse(publishedYml.replace("sha512: hash", "sha512: tampered"))
    const error = await isUpdateAvailable(tampered).catch((e: Error) => e)
    expect(error).toMatchObject({ code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID" })
    expect((error as Error).message).not.toContain("stagingPercentage")
  })

  it("rolls the release out to the configured share of installs once latest.yml is signed again, as the docs describe", async ({ expect }) => {
    await expect(isUpdateAvailable(parse(setStagingPercentageAndSign(publishedYml, 90, [privateKeyPem])))).resolves.toBe(true)
    await expect(isUpdateAvailable(parse(setStagingPercentageAndSign(publishedYml, 10, [privateKeyPem])))).resolves.toBe("notInRollout")
    // the new entry carries the id of the key that made it, like an entry written at build time
    const signedAgain = parse(setStagingPercentageAndSign(publishedYml, 10, [privateKeyPem]))
    expect(signedAgain.signatures).toEqual([{ keyId: computeUpdateManifestKeyId(publicKeyPem), signature: signedAgain.signature }])
  })
})

// The verified state travels with the update info it was established for (UpdateInfoAndProvider.manifestSignatureVerified), so that
// settings only a signed manifest may make, such as allowCatalogSignature, can be honored for exactly that update.
describe("AppUpdater.getUpdateInfoAndProvider: manifestSignatureVerified", () => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
  const catalogInfo = (): WindowsUpdateInfo => ({ ...makeInfo(), allowCatalogSignature: true })

  function makeUpdater(publicKey: string | null, info: UpdateInfo) {
    const updater = new DebUpdater(null, stubApp)
    updater.updateManifestPublicKey = publicKey
    updater.logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    // no feed and no staging id file: the provider returns the manifest as served
    ;(updater as any).clientPromise = Promise.resolve({
      feedBaseUrl: new URL("https://feed.example.com/"),
      setRequestHeaders: vi.fn(),
      getLatestVersion: () => Promise.resolve(info),
    })
    ;(updater as any).stagingUserIdPromise = { value: Promise.resolve("staging-id") }
    return updater
  }
  const fetch = (updater: DebUpdater) => (updater as any).getUpdateInfoAndProvider()

  it("is true for a manifest a trusted key verified, and the manifest itself is not changed", async ({ expect }) => {
    const info = signed(catalogInfo(), privateKeyPem)
    const snapshot = JSON.stringify(info)
    const result = await fetch(makeUpdater(publicKeyPem, info))
    expect(result.manifestSignatureVerified).toBe(true)
    expect(result.info).toBe(info)
    expect(JSON.stringify(info)).toBe(snapshot)
    expect("manifestSignatureVerified" in info).toBe(false)
  })

  it("is false when no key is configured, even for a signed manifest", async ({ expect }) => {
    const result = await fetch(makeUpdater(null, signed(catalogInfo(), privateKeyPem)))
    expect(result.manifestSignatureVerified).toBe(false)
  })

  it("never resolves for a manifest the key does not verify: allowCatalogSignature added after signing fails the check", async ({ expect }) => {
    const signedWithout = signed(makeInfo(), privateKeyPem)
    const tampered: WindowsUpdateInfo = { ...signedWithout, allowCatalogSignature: true }
    await expect(fetch(makeUpdater(publicKeyPem, tampered))).rejects.toMatchObject({ code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID" })
    const nonBoolean = { ...signedWithout, allowCatalogSignature: "true" } as unknown as UpdateInfo
    await expect(fetch(makeUpdater(publicKeyPem, nonBoolean))).rejects.toMatchObject({
      code: "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID",
      message: expect.stringContaining("allowCatalogSignature must be a boolean"),
    })
  })
})
