import { Arch, LinuxPackager, Packager, Platform, PlatformPackager, Target } from "app-builder-lib"
import { PublishManager } from "app-builder-lib/src/publish/PublishManager"
import { derivePublicKeyPem, generateUpdateSigningKeypair, InvalidConfigurationError, log, parsePrivateKey } from "builder-util"
import { CancellationToken, computeUpdateManifestKeyId } from "builder-util-runtime"
import { outputFile, outputJson, readFile } from "fs-extra"
import * as path from "path"
import { afterEach, beforeEach, vi } from "vitest"

// The update-manifest signing requirement must fail a publishing build before an artifact that produces update
// metadata is uploaded - writeUpdateInfoFiles only runs after every upload has been awaited, so failing there can
// leave installers (or a draft release) published without their manifest.

beforeEach(() => {
  // on pull_request CI runs, isPullRequest() would otherwise turn `publish: "always"` into a non-publishing build
  vi.stubEnv("PUBLISH_FOR_PULL_REQUEST", "true")
})

afterEach(() => {
  vi.unstubAllEnvs()
})

function createManager(publish: "always" | "never" = "always") {
  let onTargetsCreated: (plan: any) => Promise<void> = () => Promise.resolve()
  let onAfterPack: (event: any) => Promise<void> = () => Promise.resolve()
  const packager = {
    projectDir: __dirname,
    config: {},
    // no electron-updater: the app-update.yml hook does not scan the app for autoUpdater.crossOriginHeaders
    metadata: {},
    onTargetsCreated: (handler: (plan: any) => Promise<void>) => {
      onTargetsCreated = handler
    },
    onAfterPack: (handler: (event: any) => Promise<void>) => {
      onAfterPack = handler
    },
    onArtifactCreated: () => {
      // ignore
    },
  }
  const cancellationToken = new CancellationToken()
  const manager = new PublishManager(packager as any, { publish }, cancellationToken)
  const scheduleUpload = vi.spyOn(manager, "scheduleUpload").mockResolvedValue()
  return { manager, scheduleUpload, cancellationToken, targetsCreated: (plan: any) => onTargetsCreated(plan), afterPack: (event: any) => onAfterPack(event) }
}

function makePlatformPackager(publish: any, requireUpdateSigningKeys: (required: boolean) => Promise<Array<any>>) {
  return {
    platform: Platform.WINDOWS,
    platformOptions: {},
    config: { publish },
    appInfo: { version: "1.0.0", updaterCacheDirName: "test-app" },
    expandMacro: (value: string) => value,
    requireUpdateSigningKeys: vi.fn(requireUpdateSigningKeys),
    updateSigningKeys: { value: Promise.resolve([]) },
  }
}

function makeEvent(packager: any, targetPublish?: any) {
  return {
    packager,
    target: { name: "nsis", options: targetPublish === undefined ? null : { publish: targetPublish }, outDir: __dirname },
    file: "/nonexistent/App Setup 1.0.0.exe",
    arch: Arch.x64,
    isWriteUpdateInfo: true,
  }
}

const missingKey = (required: boolean) => (required ? Promise.reject(new InvalidConfigurationError("auto-update manifests must be signed")) : Promise.resolve([]))

function artifactCreated(manager: PublishManager, event: any): Promise<void> {
  return (manager as any).artifactCreatedWithoutExplicitPublishConfig(event)
}

test("a missing signing key fails before the manifest-producing artifact is uploaded", async ({ expect }) => {
  const { manager, scheduleUpload } = createManager()
  const packager = makePlatformPackager({ provider: "generic", url: "https://example.com/updates" }, missingKey)
  await expect(artifactCreated(manager, makeEvent(packager))).rejects.toThrow(/must be signed/)
  expect(packager.requireUpdateSigningKeys).toHaveBeenCalledWith(true)
  expect(scheduleUpload).not.toHaveBeenCalled()
})

test("a target-level publish config that emits a manifest is enforced even when the platform-level one is waived", async ({ expect }) => {
  // the per-artifact check resolves the target-level config, like the build-start preflight and onAfterPack
  const { manager, scheduleUpload } = createManager()
  const packager = makePlatformPackager({ provider: "generic", url: "https://example.com/updates", publishAutoUpdate: false }, missingKey)
  await expect(artifactCreated(manager, makeEvent(packager, { provider: "generic", url: "https://example.com/nsis" }))).rejects.toThrow(/must be signed/)
  expect(scheduleUpload).not.toHaveBeenCalled()
})

test("no preflight when no provider emits a manifest, or the artifact writes no update info", async ({ expect }) => {
  const { manager, scheduleUpload } = createManager()
  const waived = makePlatformPackager({ provider: "generic", url: "https://example.com/updates", publishAutoUpdate: false }, missingKey)
  await artifactCreated(manager, makeEvent(waived))
  expect(waived.requireUpdateSigningKeys).not.toHaveBeenCalled()
  expect(scheduleUpload).toHaveBeenCalledTimes(1)

  const portable = makePlatformPackager({ provider: "generic", url: "https://example.com/updates" }, missingKey)
  await artifactCreated(manager, { ...makeEvent(portable), isWriteUpdateInfo: false })
  expect(portable.requireUpdateSigningKeys).not.toHaveBeenCalled()
  expect(scheduleUpload).toHaveBeenCalledTimes(2)
})

function makeTarget(name: string, writesUpdateInfo: boolean, options: any = null) {
  return { name, options, writesUpdateInfo }
}

test("build-start preflight: enforced for every planned target that emits update info, before anything is packed", async ({ expect }) => {
  const { targetsCreated } = createManager()
  const updates = { provider: "generic", url: "https://example.com/updates" }

  // a portable exe, a waived platform and a target-level `publish: null` need no key
  const waived = makePlatformPackager({ ...updates, publishAutoUpdate: false }, missingKey)
  const optedOutTarget = makePlatformPackager(updates, missingKey)
  await targetsCreated([
    { packager: optedOutTarget, arch: Arch.x64, targets: [makeTarget("portable", false), makeTarget("nsis", true, { publish: null })] },
    { packager: waived, arch: Arch.x64, targets: [makeTarget("nsis", true)] },
  ])
  expect(optedOutTarget.requireUpdateSigningKeys).not.toHaveBeenCalled()
  expect(waived.requireUpdateSigningKeys).not.toHaveBeenCalled()

  // a later arch (or platform) whose installer emits a manifest fails the whole build up front
  const required = makePlatformPackager(updates, missingKey)
  await expect(
    targetsCreated([
      { packager: waived, arch: Arch.x64, targets: [makeTarget("nsis", true)] },
      { packager: required, arch: Arch.arm64, targets: [makeTarget("portable", false), makeTarget("nsis", true)] },
    ])
  ).rejects.toThrow(/must be signed/)
  expect(required.requireUpdateSigningKeys).toHaveBeenCalledWith(true)
})

// Emits one artifact per build, like a real target; `isWriteUpdateInfo` mirrors `writesUpdateInfo`.
class FakeTarget extends Target {
  readonly options = null

  constructor(
    name: string,
    readonly outDir: string,
    private readonly packager: PlatformPackager<any>,
    private readonly info: Packager,
    private readonly updateInfo: boolean
  ) {
    super(name)
  }

  get writesUpdateInfo(): boolean {
    return this.updateInfo
  }

  async build(_appOutDir: string, arch: Arch): Promise<any> {
    const file = path.join(this.outDir, `app-${this.name}-${Arch[arch]}.bin`)
    await outputFile(file, this.name)
    await this.info.emitArtifactBuildCompleted({ file, target: this, arch, packager: this.packager, isWriteUpdateInfo: this.updateInfo })
  }
}

class FakeLinuxPackager extends LinuxPackager {
  createTargets(targets: Array<string>, mapper: (name: string, factory: (outDir: string) => Target) => void): void {
    for (const name of targets) {
      mapper(name, outDir => new FakeTarget(name, outDir, this, this.info, name === "appimage"))
    }
  }
}

test("a target without update info built before the manifest-producing one is not uploaded when the signing key is missing", async ({ expect, tmpDir }) => {
  vi.stubEnv("ELECTRON_BUILDER_UPDATE_SIGN_KEY", "")
  vi.stubEnv("ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE", "")
  const projectDir = await tmpDir.getTempDir({ prefix: "project" })
  await outputJson(path.join(projectDir, "package.json"), { name: "preflight-app", version: "1.0.0", description: "test", author: "Foo Bar <foo@example.com>" })
  const prepackaged = await tmpDir.getTempDir({ prefix: "prepackaged" })
  await outputFile(path.join(prepackaged, "resources", "app.asar"), "")

  const packager = new Packager({
    projectDir,
    prepackaged,
    // the archive is listed (and, being async, built) before the AppImage, which is the only one to emit update info
    targets: Platform.LINUX.createTarget(["tar.gz", "appimage"], Arch.x64),
    config: {
      electronVersion: "38.0.0",
      publish: { provider: "generic", url: "https://example.com/updates" },
      directories: { output: path.join(projectDir, "dist") },
    },
    platformPackagerFactory: info => new FakeLinuxPackager(info),
  })
  const manager = new PublishManager(packager, { publish: "always" })
  const scheduleUpload = vi.spyOn(manager, "scheduleUpload").mockResolvedValue()

  // without the build-start preflight, packager.build() resolves, the tar.gz is scheduled for upload, and only the
  // AppImage's own artifact check (awaited in awaitTasks) fails
  await expect(packager.build().then(() => manager.awaitTasks())).rejects.toThrow(/must be signed/)
  expect(scheduleUpload).not.toHaveBeenCalled()
})

test("an ELECTRON_BUILDER_UPDATE_SIGN_KEY still holding a raw PEM fails the publishing build at start, before anything is uploaded", async ({ expect, tmpDir }) => {
  const { privateKeyPem } = generateUpdateSigningKeypair()
  vi.stubEnv("ELECTRON_BUILDER_UPDATE_SIGN_KEY", privateKeyPem)
  vi.stubEnv("ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE", "")
  const projectDir = await tmpDir.getTempDir({ prefix: "project" })
  await outputJson(path.join(projectDir, "package.json"), { name: "preflight-app", version: "1.0.0", description: "test", author: "Foo Bar <foo@example.com>" })
  const prepackaged = await tmpDir.getTempDir({ prefix: "prepackaged" })
  await outputFile(path.join(prepackaged, "resources", "app.asar"), "")

  const packager = new Packager({
    projectDir,
    prepackaged,
    targets: Platform.LINUX.createTarget(["tar.gz", "appimage"], Arch.x64),
    config: {
      electronVersion: "38.0.0",
      publish: { provider: "generic", url: "https://example.com/updates" },
      directories: { output: path.join(projectDir, "dist") },
    },
    platformPackagerFactory: info => new FakeLinuxPackager(info),
  })
  const manager = new PublishManager(packager, { publish: "always" })
  const scheduleUpload = vi.spyOn(manager, "scheduleUpload").mockResolvedValue()

  const error = await packager
    .build()
    .then(() => manager.awaitTasks())
    .then(
      () => null,
      (e: Error) => e
    )
  expect(error?.message).toMatch(/ELECTRON_BUILDER_UPDATE_SIGN_KEY holds PEM text, but it must be the PEM file base64-encoded/)
  expect(error?.message).not.toContain(privateKeyPem.split("\n")[1])
  expect(scheduleUpload).not.toHaveBeenCalled()
})

test("afterPack enforces signing only when a target of the pack emits update info (snap-only still gets app-update.yml)", async ({ expect, tmpDir }) => {
  const { afterPack } = createManager()
  const appOutDir = await tmpDir.getTempDir({ prefix: "linux-unpacked" })
  const packager = {
    ...makePlatformPackager({ provider: "generic", url: "https://example.com/updates" }, missingKey),
    platform: Platform.LINUX,
    getResourcesDir: (dir: string) => path.join(dir, "resources"),
  }
  const event = (targets: Array<any>) => ({ packager, electronPlatformName: "linux", arch: Arch.x64, appOutDir, outDir: appOutDir, targets })

  // no manifest, so neither the error nor the "publishing this configuration will fail" advisory
  await afterPack(event([makeTarget("snap", false)]))
  expect(packager.requireUpdateSigningKeys).not.toHaveBeenCalled()
  expect(await readFile(path.join(appOutDir, "resources", "app-update.yml"), "utf8")).toContain("provider: generic")

  await expect(afterPack(event([makeTarget("snap", false), makeTarget("appimage", true)]))).rejects.toThrow(/must be signed/)
  expect(packager.requireUpdateSigningKeys).toHaveBeenLastCalledWith(true)
})

function makeWinPackEvent(packager: any, appOutDir: string, nsisOptions: any) {
  return { packager, electronPlatformName: "win32", arch: Arch.x64, appOutDir, outDir: appOutDir, targets: [makeTarget("nsis", true, nsisOptions)] }
}

function makeWinPackager(publish: any) {
  return { ...makePlatformPackager(publish, missingKey), getResourcesDir: (dir: string) => path.join(dir, "resources") }
}

test("afterPack honors the installer's own publish settings: a target-level null or waiver needs no key", async ({ expect, tmpDir }) => {
  const { afterPack } = createManager()
  const updates = { provider: "generic", url: "https://example.com/updates" }
  for (const nsisOptions of [{ publish: null }, { publish: { ...updates, publishAutoUpdate: false } }]) {
    const appOutDir = await tmpDir.getTempDir({ prefix: "win-unpacked" })
    const packager = makeWinPackager(updates)
    // the build-start preflight waives these, so a publishing build must not fail here either
    await afterPack(makeWinPackEvent(packager, appOutDir, nsisOptions))
    expect(packager.requireUpdateSigningKeys).not.toHaveBeenCalled()
    expect(await readFile(path.join(appOutDir, "resources", "app-update.yml"), "utf8")).toContain("provider: generic")
  }
})

test("afterPack enforces signing for an installer whose manifest comes from a target-level publish only", async ({ expect, tmpDir }) => {
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GITLAB_TOKEN", "KEYGEN_TOKEN", "BITBUCKET_TOKEN"]) {
    vi.stubEnv(name, "")
  }
  const { afterPack } = createManager()
  const appOutDir = await tmpDir.getTempDir({ prefix: "win-unpacked" })
  const packager = makeWinPackager(undefined)
  await expect(afterPack(makeWinPackEvent(packager, appOutDir, { publish: { provider: "generic", url: "https://example.com/nsis" } }))).rejects.toThrow(/must be signed/)
  expect(packager.requireUpdateSigningKeys).toHaveBeenCalledWith(true)
})

test("afterPack of a non-publishing build warns only when a target of the pack writes a manifest", async ({ expect, tmpDir }) => {
  const { afterPack } = createManager("never")
  const updates = { provider: "generic", url: "https://example.com/updates" }

  const waived = makeWinPackager(updates)
  await afterPack(makeWinPackEvent(waived, await tmpDir.getTempDir({ prefix: "win-unpacked" }), { publish: null }))
  expect(waived.requireUpdateSigningKeys).not.toHaveBeenCalled()

  const writesManifest = makeWinPackager(updates)
  await afterPack(makeWinPackEvent(writesManifest, await tmpDir.getTempDir({ prefix: "win-unpacked" }), null))
  expect(writesManifest.requireUpdateSigningKeys).toHaveBeenCalledWith(false)
})

test("build-start preflight stops when the build is cancelled, also while it runs", async ({ expect }) => {
  const { targetsCreated, cancellationToken } = createManager()
  const updates = { provider: "generic", url: "https://example.com/updates" }
  // the first target has a key; the build is cancelled while its publish settings are resolved
  const signed = makePlatformPackager(updates, () => {
    cancellationToken.cancel()
    return Promise.resolve([{}])
  })
  const missing = makePlatformPackager(updates, missingKey)
  await targetsCreated([
    { packager: signed, arch: Arch.x64, targets: [makeTarget("nsis", true)] },
    { packager: missing, arch: Arch.arm64, targets: [makeTarget("nsis", true)] },
  ])
  expect(signed.requireUpdateSigningKeys).toHaveBeenCalledTimes(1)
  expect(missing.requireUpdateSigningKeys).not.toHaveBeenCalled()
})

test("a build cancelled while its targets are planned does not emit targetsCreated", async ({ expect, tmpDir }) => {
  const projectDir = await tmpDir.getTempDir({ prefix: "project" })
  await outputJson(path.join(projectDir, "package.json"), { name: "preflight-app", version: "1.0.0", description: "test", author: "Foo Bar <foo@example.com>" })
  const prepackaged = await tmpDir.getTempDir({ prefix: "prepackaged" })
  await outputFile(path.join(prepackaged, "resources", "app.asar"), "")

  const packager = new Packager({
    projectDir,
    prepackaged,
    targets: Platform.LINUX.createTarget(["appimage"], Arch.x64, Arch.arm64),
    config: {
      electronVersion: "38.0.0",
      directories: { output: path.join(projectDir, "dist") },
    },
    platformPackagerFactory: info => {
      info.cancellationToken.cancel()
      return new FakeLinuxPackager(info)
    },
  })
  const targetsCreated = vi.fn()
  packager.onTargetsCreated(targetsCreated)
  await packager.build().catch(() => {
    // a cancelled build may reject; what matters is that the preflight never ran
  })
  expect(targetsCreated).not.toHaveBeenCalled()
})

test("afterPack needs no key for a Linux pack whose only update-info target opts out with `publish: null`", async ({ expect, tmpDir }) => {
  // linux.publish: generic, targets [deb], deb: { publish: null }, --publish, no signing key
  const { afterPack } = createManager()
  const appOutDir = await tmpDir.getTempDir({ prefix: "linux-unpacked" })
  const packager = {
    ...makePlatformPackager(undefined, missingKey),
    platform: Platform.LINUX,
    platformOptions: { publish: { provider: "generic", url: "https://example.com/linux" } },
    getResourcesDir: (dir: string) => path.join(dir, "resources"),
  }
  await afterPack({ packager, electronPlatformName: "linux", arch: Arch.x64, appOutDir, outDir: appOutDir, targets: [makeTarget("deb", true, { publish: null })] })
  expect(packager.requireUpdateSigningKeys).not.toHaveBeenCalled()
  // app-update.yml still comes from the platform-level config
  expect(await readFile(path.join(appOutDir, "resources", "app-update.yml"), "utf8")).toContain("https://example.com/linux")
})

test("a manifest signed under a target-level publish ships with app-update.yml carrying its key, for every arch", async ({ expect, tmpDir }) => {
  // before app-update.yml followed the manifest-writing targets, this configuration wrote no app-update.yml (and
  // warned); now every pack embeds the installer's feed and the trust key that verifies its signed manifest
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GITLAB_TOKEN", "KEYGEN_TOKEN", "BITBUCKET_TOKEN"]) {
    vi.stubEnv(name, "")
  }
  const { privateKeyPem } = generateUpdateSigningKeypair()
  const keys = [parsePrivateKey(privateKeyPem)]
  const nsisOnly = { publish: { provider: "generic", url: "https://example.com/nsis" } }
  const { afterPack } = createManager()
  const packager = {
    ...makePlatformPackager(undefined, () => Promise.resolve(keys)),
    updateSigningKeys: { value: Promise.resolve(keys) },
    getResourcesDir: (dir: string) => path.join(dir, "resources"),
  }
  for (const arch of [Arch.x64, Arch.arm64]) {
    const appOutDir = await tmpDir.getTempDir({ prefix: "win-unpacked" })
    await afterPack({ ...makeWinPackEvent(packager, appOutDir, nsisOnly), arch })
    const appUpdate = await readFile(path.join(appOutDir, "resources", "app-update.yml"), "utf8")
    expect(appUpdate).toContain("https://example.com/nsis")
    expect(appUpdate).toContain(derivePublicKeyPem(keys[0]).split("\n")[1])
  }
  expect(packager.requireUpdateSigningKeys).toHaveBeenCalledWith(true)

  // nothing is signed: the feed is still embedded, without a trust list
  const unsigned = { ...makePlatformPackager(undefined, () => Promise.resolve([])), getResourcesDir: (dir: string) => path.join(dir, "resources") }
  const appOutDir = await tmpDir.getTempDir({ prefix: "win-unpacked" })
  await createManager("never").afterPack(makeWinPackEvent(unsigned, appOutDir, nsisOnly))
  const appUpdate = await readFile(path.join(appOutDir, "resources", "app-update.yml"), "utf8")
  expect(appUpdate).toContain("https://example.com/nsis")
  expect(appUpdate).not.toContain("updateManifestPublicKey")
})

// ── signing key outside an explicit updateManifest.publicKey trust list ──────────────────────────────────────

const outsideTrustListWarning = "none of the update-manifest signing keys is in updateManifest.publicKey"

function makeTrustListPackager(signingKeyPem: string, updateManifest: any) {
  const keys = [parsePrivateKey(signingKeyPem)]
  return {
    ...makePlatformPackager({ provider: "generic", url: "https://example.com/updates" }, () => Promise.resolve(keys)),
    updateManifestOptions: updateManifest,
    updateSigningKeys: { value: Promise.resolve(keys) },
    getResourcesDir: (dir: string) => path.join(dir, "resources"),
  }
}

function spyOutsideTrustListWarnings() {
  log.resetLimits("update-manifest-signing-key-outside-trust-list")
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
  // oxlint-disable-next-line typescript/no-base-to-string -- substring check over log.warn args; an object fallback stringifying to "[object Object]" simply does not match
  return { warn, count: () => warn.mock.calls.filter(c => String(c[1] ?? c[0]).includes(outsideTrustListWarning)).length }
}

test("build-start preflight: a publishing build signed by a key outside updateManifest.publicKey fails before anything is packed", async ({ expect }) => {
  const { targetsCreated, scheduleUpload } = createManager()
  const signing = generateUpdateSigningKeypair()
  const trusted = generateUpdateSigningKeypair()
  const packager = makeTrustListPackager(signing.privateKeyPem, { publicKey: trusted.publicKeyPem })

  const error = await targetsCreated([{ packager, arch: Arch.x64, targets: [makeTarget("nsis", true)] }]).then(
    () => null,
    (e: Error) => e
  )
  expect(error).toBeInstanceOf(InvalidConfigurationError)
  const message = error?.message ?? ""
  // names both sides by key id, says how to proceed, and links the migration note
  expect(message).toContain(computeUpdateManifestKeyId(signing.publicKeyPem))
  expect(message).toContain(computeUpdateManifestKeyId(trusted.publicKeyPem))
  expect(message).toContain("updateManifest.allowSigningKeyOutsideTrustList: true")
  expect(message).toContain("https://www.electron.build/docs/migration/v27-build-changes#signing-key-must-be-in-updatemanifestpublickey")
  // never key material
  expect(message).not.toContain("-----BEGIN")
  for (const pem of [signing.privateKeyPem, signing.publicKeyPem, trusted.publicKeyPem]) {
    expect(message).not.toContain(pem.split("\n")[1])
  }
  expect(scheduleUpload).not.toHaveBeenCalled()
})

test("allowSigningKeyOutsideTrustList: a deliberate cutover release publishes and warns once", async ({ expect, tmpDir }) => {
  const { warn, count } = spyOutsideTrustListWarnings()
  try {
    const { targetsCreated, afterPack } = createManager()
    const trusted = generateUpdateSigningKeypair()
    const packager = makeTrustListPackager(generateUpdateSigningKeypair().privateKeyPem, { publicKey: trusted.publicKeyPem, allowSigningKeyOutsideTrustList: true })

    await targetsCreated([{ packager, arch: Arch.x64, targets: [makeTarget("nsis", true)] }])
    const appOutDir = await tmpDir.getTempDir({ prefix: "win-unpacked" })
    await afterPack(makeWinPackEvent(packager, appOutDir, null))
    // the app embeds only the listed key
    const appUpdate = await readFile(path.join(appOutDir, "resources", "app-update.yml"), "utf8")
    expect(appUpdate).toContain(trusted.publicKeyPem.split("\n")[1])
    expect(count()).toBe(1)
  } finally {
    warn.mockRestore()
  }
})

test("a build without a publish policy only warns about a signing key outside updateManifest.publicKey", async ({ expect, tmpDir }) => {
  const { warn, count } = spyOutsideTrustListWarnings()
  try {
    const packager = makeTrustListPackager(generateUpdateSigningKeypair().privateKeyPem, { publicKey: generateUpdateSigningKeypair().publicKeyPem })
    await createManager("never").afterPack(makeWinPackEvent(packager, await tmpDir.getTempDir({ prefix: "win-unpacked" }), null))
    expect(count()).toBe(1)
  } finally {
    warn.mockRestore()
  }
})

test("a signing key in updateManifest.publicKey, or no publicKey at all, neither fails nor warns", async ({ expect, tmpDir }) => {
  const { warn, count } = spyOutsideTrustListWarnings()
  try {
    const current = generateUpdateSigningKeypair()
    const next = generateUpdateSigningKeypair()
    const listed = makeTrustListPackager(current.privateKeyPem, { publicKey: [next.publicKeyPem, current.publicKeyPem] })
    // publicKey unset: the trust list is derived from the signing key, as before
    const derived = makeTrustListPackager(current.privateKeyPem, { signingKey: current.privateKeyPem })
    const { targetsCreated, afterPack } = createManager()
    for (const packager of [listed, derived]) {
      await targetsCreated([{ packager, arch: Arch.x64, targets: [makeTarget("nsis", true)] }])
      const appOutDir = await tmpDir.getTempDir({ prefix: "win-unpacked" })
      await afterPack(makeWinPackEvent(packager, appOutDir, null))
      expect(await readFile(path.join(appOutDir, "resources", "app-update.yml"), "utf8")).toContain(current.publicKeyPem.split("\n")[1])
    }
    expect(count()).toBe(0)
  } finally {
    warn.mockRestore()
  }
})

// ── forceCodeSigning: the signing requirement also applies to builds that do not publish ────────────────────────────

// like PlatformPackager.requireUpdateSigningKeys: forceCodeSigning requires the key whether or not the build publishes
function makeForcedPlatformPackager(publish: any) {
  const packager: any = makePlatformPackager(publish, (required: boolean) =>
    required || packager.forceCodeSigning
      ? Promise.reject(new InvalidConfigurationError("auto-update manifests must be signed because forceCodeSigning is enabled"))
      : Promise.resolve([])
  )
  packager.forceCodeSigning = true
  return packager
}

test("build-start preflight: forceCodeSigning enforces the signing key in a build that does not publish", async ({ expect }) => {
  const { targetsCreated, scheduleUpload } = createManager("never")
  const updates = { provider: "generic", url: "https://example.com/updates" }
  const notForced = makePlatformPackager(updates, missingKey)
  const forced = makeForcedPlatformPackager(updates)
  await expect(
    targetsCreated([
      { packager: notForced, arch: Arch.x64, targets: [makeTarget("nsis", true)] },
      { packager: forced, arch: Arch.arm64, targets: [makeTarget("nsis", true)] },
    ])
  ).rejects.toThrow(/forceCodeSigning/)
  // a platform without forceCodeSigning keeps the advisory-only behavior of a build that does not publish
  expect(notForced.requireUpdateSigningKeys).not.toHaveBeenCalled()
  expect(forced.requireUpdateSigningKeys).toHaveBeenCalledWith(false)
  expect(scheduleUpload).not.toHaveBeenCalled()
})

test("build-start preflight: forceCodeSigning is enforced on a pull-request build too", async ({ expect }) => {
  vi.stubEnv("GITHUB_BASE_REF", "main")
  vi.stubEnv("PUBLISH_FOR_PULL_REQUEST", undefined)
  const { manager, targetsCreated } = createManager()
  // a pull-request build does not publish...
  expect(manager.isPublish).toBe(false)
  // ...but forceCodeSigning still requires signed manifests
  const forced = makeForcedPlatformPackager({ provider: "generic", url: "https://example.com/updates" })
  await expect(targetsCreated([{ packager: forced, arch: Arch.x64, targets: [makeTarget("nsis", true)] }])).rejects.toThrow(/forceCodeSigning/)
})

// a CI template that maps an unset variable into the environment exports an empty value
test.for(["", "  ", "1", "false"])("a pull-request build with PUBLISH_FOR_PULL_REQUEST=%j does not publish", (value, { expect }) => {
  vi.stubEnv("GITHUB_BASE_REF", "main")
  vi.stubEnv("PUBLISH_FOR_PULL_REQUEST", value)
  expect(createManager().manager.isPublish).toBe(false)
})

test.for(["true", " true "])("a pull-request build with PUBLISH_FOR_PULL_REQUEST=%j publishes", (value, { expect }) => {
  vi.stubEnv("GITHUB_BASE_REF", "main")
  vi.stubEnv("PUBLISH_FOR_PULL_REQUEST", value)
  expect(createManager().manager.isPublish).toBe(true)
})

test("build-start preflight: forceCodeSigning needs no key when the planned targets emit no manifest", async ({ expect }) => {
  const { targetsCreated } = createManager("never")
  const forced = makeForcedPlatformPackager({ provider: "generic", url: "https://example.com/updates" })
  await targetsCreated([{ packager: forced, arch: Arch.x64, targets: [makeTarget("portable", false), makeTarget("nsis", true, { publish: null })] }])
  expect(forced.requireUpdateSigningKeys).not.toHaveBeenCalled()
})

test("build-start preflight: forceCodeSigning fails a build that does not publish when the signing key is outside updateManifest.publicKey", async ({ expect }) => {
  const { targetsCreated } = createManager("never")
  const packager: any = makeTrustListPackager(generateUpdateSigningKeypair().privateKeyPem, { publicKey: generateUpdateSigningKeypair().publicKeyPem })
  packager.forceCodeSigning = true
  await expect(targetsCreated([{ packager, arch: Arch.x64, targets: [makeTarget("nsis", true)] }])).rejects.toThrow(
    /none of the update-manifest signing keys \(key id\(s\) .*\) is in updateManifest\.publicKey/
  )
})
