import * as fsp from "fs/promises"
import * as path from "path"
import { createUpdateInfoTasks, writeUpdateInfoFiles, UpdateInfoFileTask } from "app-builder-lib/internal"
import { Platform } from "app-builder-lib"
import { Arch, TmpDir } from "builder-util"
import { load as yamlLoad } from "js-yaml"
import { afterEach, vi } from "vitest"
import { generateKeyPairSync, KeyObject } from "crypto"
import { derivePublicKeyPem, generateUpdateSigningKeypair, InvalidConfigurationError, loadUpdateSigningKeys, log, parsePrivateKey } from "builder-util"
import { computeUpdateManifestKeyId, MAX_MANIFEST_SIGNATURES, verifyManifestSignature, verifyManifestSignatures } from "builder-util-runtime"
import { getAppUpdatePublishConfiguration } from "app-builder-lib/src/publish/PublishManager"
import { PlatformPackager } from "app-builder-lib/src/platformPackager"
import { SigntoolSignManager } from "app-builder-lib/src/codeSign/win/signtoolBaseSignManager"

const basePublishConfig = { provider: "s3", bucket: "test-bucket" } as const

// writeUpdateInfoFiles only needs the key-resolution seam off the packager; resolving the keys from config/env
// and enforcing the signing requirement is PlatformPackager's job and is covered separately below.
function makeTaskPackager(...signingKeys: Array<KeyObject>): any {
  return {
    updateSigningKeys: { value: Promise.resolve(signingKeys) },
    requireUpdateSigningKeys: () => Promise.resolve(signingKeys),
  }
}

function makeTask(dir: string, url: string, sha512: string, arch: Arch | null, filename = "latest.yml"): UpdateInfoFileTask {
  return {
    file: path.join(dir, filename),
    info: {
      version: "1.0.0",
      files: [{ url, sha512 }],
      path: url,
      sha512,
    } as any,
    publishConfiguration: basePublishConfig,
    packager: makeTaskPackager(),
    arch,
  }
}

function makePackager() {
  return { emitArtifactCreated: vi.fn().mockResolvedValue(undefined) }
}

async function withTmpDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const tmpDir = new TmpDir("eb-updateinfo")
  try {
    return await fn(await tmpDir.createTempDir())
  } finally {
    await tmpDir.cleanup()
  }
}

async function readYml(filePath: string): Promise<any> {
  return yamlLoad(await fsp.readFile(filePath, "utf-8"))
}

// ── NSIS multi-arch ordering (issue #9745) ──────────────────────────────────

test("universal installer is first when tasks arrive as [arm64, x64, universal]", async ({ expect }) => {
  await withTmpDir(async dir => {
    const tasks = [
      makeTask(dir, "App-1.0.0-arm64.exe", "sha-arm64", Arch.arm64),
      makeTask(dir, "App-1.0.0-x64.exe", "sha-x64", Arch.x64),
      makeTask(dir, "App-1.0.0.exe", "sha-universal", null),
    ]
    await writeUpdateInfoFiles(tasks, makePackager() as any)
    const yml = await readYml(path.join(dir, "latest.yml"))
    expect(yml.files[0].url).toBe("App-1.0.0.exe")
    expect(yml.path).toBe("App-1.0.0.exe")
    expect(yml.sha512).toBe("sha-universal")
  })
})

test("universal installer is first when tasks arrive as [universal, x64, arm64]", async ({ expect }) => {
  await withTmpDir(async dir => {
    const tasks = [
      makeTask(dir, "App-1.0.0.exe", "sha-universal", null),
      makeTask(dir, "App-1.0.0-x64.exe", "sha-x64", Arch.x64),
      makeTask(dir, "App-1.0.0-arm64.exe", "sha-arm64", Arch.arm64),
    ]
    await writeUpdateInfoFiles(tasks, makePackager() as any)
    const yml = await readYml(path.join(dir, "latest.yml"))
    expect(yml.files[0].url).toBe("App-1.0.0.exe")
    expect(yml.path).toBe("App-1.0.0.exe")
    expect(yml.sha512).toBe("sha-universal")
  })
})

test("universal installer is first when tasks arrive as [x64, universal, arm64]", async ({ expect }) => {
  await withTmpDir(async dir => {
    const tasks = [
      makeTask(dir, "App-1.0.0-x64.exe", "sha-x64", Arch.x64),
      makeTask(dir, "App-1.0.0.exe", "sha-universal", null),
      makeTask(dir, "App-1.0.0-arm64.exe", "sha-arm64", Arch.arm64),
    ]
    await writeUpdateInfoFiles(tasks, makePackager() as any)
    const yml = await readYml(path.join(dir, "latest.yml"))
    expect(yml.files[0].url).toBe("App-1.0.0.exe")
    expect(yml.path).toBe("App-1.0.0.exe")
    expect(yml.sha512).toBe("sha-universal")
  })
})

test.for([
  ["App-1.0.0.tar.gz", "App-1.0.0.AppImage"],
  ["App-1.0.0.AppImage", "App-1.0.0.tar.gz"],
])("tar.gz is last, whichever artifact is built first (%s, %s)", async (urls, { expect }) => {
  await withTmpDir(async dir => {
    // electron-updater 6.6.2 and older installs the first file that is not a deb, rpm or pacman package over the user's AppImage
    await writeUpdateInfoFiles(
      urls.map(url => makeTask(dir, url, "sha", url.endsWith(".tar.gz") ? null : Arch.x64)),
      makePackager() as any
    )
    expect((await readYml(path.join(dir, "latest.yml"))).files.map((it: any) => it.url)).toEqual(["App-1.0.0.AppImage", "App-1.0.0.tar.gz"])
  })
})

test("all three NSIS multi-arch installer urls are present in files array", async ({ expect }) => {
  await withTmpDir(async dir => {
    const tasks = [
      makeTask(dir, "App-1.0.0-arm64.exe", "sha-arm64", Arch.arm64),
      makeTask(dir, "App-1.0.0-x64.exe", "sha-x64", Arch.x64),
      makeTask(dir, "App-1.0.0.exe", "sha-universal", null),
    ]
    await writeUpdateInfoFiles(tasks, makePackager() as any)
    const yml = await readYml(path.join(dir, "latest.yml"))
    // universal first, then by Arch enum value: x64 (1) before arm64 (3)
    expect(yml.files.map((f: any) => f.url)).toEqual(["App-1.0.0.exe", "App-1.0.0-x64.exe", "App-1.0.0-arm64.exe"])
  })
})

// ── macOS zip-first behavior (backward compat) ──────────────────────────────

test("zip file appears before non-zip when zip arrives after exe", async ({ expect }) => {
  await withTmpDir(async dir => {
    const tasks = [makeTask(dir, "App-1.0.0.dmg", "sha-dmg", Arch.x64), makeTask(dir, "App-1.0.0-mac.zip", "sha-zip", null)]
    await writeUpdateInfoFiles(tasks, makePackager() as any)
    const yml = await readYml(path.join(dir, "latest.yml"))
    expect(yml.files[0].url).toBe("App-1.0.0-mac.zip")
    expect(yml.path).toBe("App-1.0.0-mac.zip")
    expect(yml.sha512).toBe("sha-zip")
  })
})

test("each channel file lists every artifact once when the tasks of an artifact share its update info", async ({ expect, tmpDir }) => {
  const dir = await tmpDir.getTempDir({ prefix: "eb-updateinfo" })
  // createUpdateInfoTasks gives the tasks of every channel of an artifact the same info object
  const zip = makeTask(dir, "App-1.0.0-mac.zip", "sha-zip", null)
  const dmg = makeTask(dir, "App-1.0.0.dmg", "sha-dmg", null)
  const channels = ["latest-mac.yml", "beta-mac.yml", "alpha-mac.yml"]
  const tasks = [zip, dmg].flatMap(artifact => channels.map(file => ({ ...artifact, file: path.join(dir, file) })))
  await writeUpdateInfoFiles(tasks, makePackager() as any)
  for (const file of channels) {
    expect({ file, urls: (await readYml(path.join(dir, file))).files.map((it: any) => it.url) }).toEqual({ file, urls: ["App-1.0.0-mac.zip", "App-1.0.0.dmg"] })
  }
  expect(zip.info.files.map(it => it.url)).toEqual(["App-1.0.0-mac.zip"])
})

test("zip file remains first when it already arrives before non-zip", async ({ expect }) => {
  await withTmpDir(async dir => {
    const tasks = [makeTask(dir, "App-1.0.0-mac.zip", "sha-zip", null), makeTask(dir, "App-1.0.0.dmg", "sha-dmg", Arch.x64)]
    await writeUpdateInfoFiles(tasks, makePackager() as any)
    const yml = await readYml(path.join(dir, "latest.yml"))
    expect(yml.files[0].url).toBe("App-1.0.0-mac.zip")
  })
})

// ── Edge cases ───────────────────────────────────────────────────────────────

test("single installer produces one-entry files array", async ({ expect }) => {
  await withTmpDir(async dir => {
    const tasks = [makeTask(dir, "App-1.0.0-x64.exe", "sha-x64", Arch.x64)]
    await writeUpdateInfoFiles(tasks, makePackager() as any)
    const yml = await readYml(path.join(dir, "latest.yml"))
    expect(yml.files).toHaveLength(1)
    expect(yml.files[0].url).toBe("App-1.0.0-x64.exe")
    expect(yml.path).toBe("App-1.0.0-x64.exe")
  })
})

test("arch-specific only (no universal) – all entries present", async ({ expect }) => {
  await withTmpDir(async dir => {
    const tasks = [makeTask(dir, "App-1.0.0-arm64.exe", "sha-arm64", Arch.arm64), makeTask(dir, "App-1.0.0-x64.exe", "sha-x64", Arch.x64)]
    await writeUpdateInfoFiles(tasks, makePackager() as any)
    const yml = await readYml(path.join(dir, "latest.yml"))
    expect(yml.files).toHaveLength(2)
    const urls: string[] = yml.files.map((f: any) => f.url)
    expect(urls).toContain("App-1.0.0-arm64.exe")
    expect(urls).toContain("App-1.0.0-x64.exe")
  })
})

test("publishAutoUpdate: false skips writing the yml and waives the signing requirement", async ({ expect }) => {
  const requireUpdateSigningKeys = vi.fn().mockRejectedValue(new Error("signing requirement must not be enforced when no manifest is emitted"))
  await withTmpDir(async dir => {
    const tasks: UpdateInfoFileTask[] = [
      {
        file: path.join(dir, "latest.yml"),
        info: { version: "1.0.0", files: [{ url: "App.exe", sha512: "sha" }], path: "App.exe", sha512: "sha" } as any,
        publishConfiguration: { provider: "s3", bucket: "test", publishAutoUpdate: false } as any,
        // rejects on purpose: publishAutoUpdate: false emits no manifest, so the signing requirement must be
        // waived before the keys are ever resolved - this pins that gate ordering
        packager: { requireUpdateSigningKeys } as any,
        arch: null,
      },
    ]
    await writeUpdateInfoFiles(tasks, makePackager() as any, true)
    expect(requireUpdateSigningKeys).not.toHaveBeenCalled()
    const exists = await fsp
      .access(path.join(dir, "latest.yml"))
      .then(() => true)
      .catch(() => false)
    expect(exists).toBe(false)
  })
})

test("releaseDate is populated when not provided", async ({ expect }) => {
  await withTmpDir(async dir => {
    const before = new Date()
    await writeUpdateInfoFiles([makeTask(dir, "App.exe", "sha", null)], makePackager() as any)
    const after = new Date()
    const yml = await readYml(path.join(dir, "latest.yml"))
    expect(yml.releaseDate).toBeDefined()
    const written = new Date(yml.releaseDate)
    expect(written.getTime()).toBeGreaterThanOrEqual(before.getTime())
    expect(written.getTime()).toBeLessThanOrEqual(after.getTime())
  })
})

test("existing releaseDate is not overwritten", async ({ expect }) => {
  await withTmpDir(async dir => {
    const task = makeTask(dir, "App.exe", "sha", null)
    const existingDate = "2024-01-15T10:00:00.000Z"
    ;(task.info as any).releaseDate = existingDate
    await writeUpdateInfoFiles([task], makePackager() as any)
    const yml = await readYml(path.join(dir, "latest.yml"))
    expect(yml.releaseDate).toBe(existingDate)
  })
})

test("tasks for different yml files are written independently", async ({ expect }) => {
  await withTmpDir(async dir => {
    const latestTask = makeTask(dir, "App-1.0.0.exe", "sha-latest", null, "latest.yml")
    const betaTask = {
      ...makeTask(dir, "App-1.0.0-beta.exe", "sha-beta", null, "beta.yml"),
      publishConfiguration: { provider: "s3", bucket: "other-bucket" } as any,
    }
    await writeUpdateInfoFiles([latestTask, betaTask], makePackager() as any)
    const latest = await readYml(path.join(dir, "latest.yml"))
    const beta = await readYml(path.join(dir, "beta.yml"))
    expect(latest.files[0].url).toBe("App-1.0.0.exe")
    expect(beta.files[0].url).toBe("App-1.0.0-beta.exe")
  })
})

test("emitArtifactCreated is called once per unique yml file", async ({ expect }) => {
  await withTmpDir(async dir => {
    const mockPackager = makePackager()
    const tasks = [
      makeTask(dir, "App-1.0.0.exe", "sha-universal", null, "latest.yml"),
      makeTask(dir, "App-1.0.0-x64.exe", "sha-x64", Arch.x64, "latest.yml"),
      makeTask(dir, "App-1.0.0-beta.exe", "sha-beta", null, "beta.yml"),
    ]
    // Override beta to use a different publish config so it gets a separate key
    ;(tasks[2] as any).publishConfiguration = { provider: "s3", bucket: "beta-bucket" }
    await writeUpdateInfoFiles(tasks, mockPackager as any)
    // latest.yml (universal + x64 merged) + beta.yml = 2 writes
    expect(mockPackager.emitArtifactCreated).toHaveBeenCalledTimes(2)
  })
})

test("tasks whose publish configs differ only in a sensitive value after many others are not merged", async ({ expect, tmpDir }) => {
  const dir = await tmpDir.getTempDir({ prefix: "updateinfo-cache-key" })
  const config = (last: string) => ({ ...basePublishConfig, ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`token${i}`, "same"])), lastSecret: last })
  const mockPackager = makePackager()
  const tasks = [
    { ...makeTask(dir, "App-1.0.0.exe", "sha-a", null), publishConfiguration: config("a") as any },
    { ...makeTask(dir, "App-1.0.0.exe", "sha-b", null), publishConfiguration: config("b") as any },
  ]
  await writeUpdateInfoFiles(tasks, mockPackager as any)
  expect(mockPackager.emitArtifactCreated).toHaveBeenCalledTimes(2)
  expect(tasks.map(it => it.info.files.length)).toEqual([1, 1])
})

// ── A1: update manifest signing ──────────────────────────────────────────────

test("manifest is signed when the packager yields a signing key, and the signature verifies", async ({ expect }) => {
  await withTmpDir(async dir => {
    const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
    const task = { ...makeTask(dir, "App-1.0.0.exe", "sha-universal", null), packager: makeTaskPackager(parsePrivateKey(privateKeyPem)) }
    await writeUpdateInfoFiles([task], makePackager() as any)
    const yml = await readYml(path.join(dir, "latest.yml"))
    expect(yml.signature).toBeDefined()
    expect(verifyManifestSignature(yml, publicKeyPem)).toBe(true)
  })
})

test("per-task signing: only the task whose packager yields a key is signed", async ({ expect }) => {
  await withTmpDir(async dir => {
    const { privateKeyPem } = generateUpdateSigningKeypair()
    // two distinct yml files: linux configures signing, mac does not
    const linuxTask = {
      ...makeTask(dir, "App-1.0.0.AppImage", "sha-linux", null),
      file: path.join(dir, "latest-linux.yml"),
      packager: makeTaskPackager(parsePrivateKey(privateKeyPem)),
    }
    const macTask = { ...makeTask(dir, "App-1.0.0.zip", "sha-mac", null), file: path.join(dir, "latest-mac.yml") }
    await writeUpdateInfoFiles([linuxTask, macTask], makePackager() as any)
    expect((await readYml(path.join(dir, "latest-linux.yml"))).signature).toBeDefined()
    expect((await readYml(path.join(dir, "latest-mac.yml"))).signature).toBeUndefined()
  })
})

test("single key: `signatures` carries one entry tagged with the key id and `signature` repeats it", async ({ expect }) => {
  await withTmpDir(async dir => {
    const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
    const task = { ...makeTask(dir, "App-1.0.0.exe", "sha", null), packager: makeTaskPackager(parsePrivateKey(privateKeyPem)) }
    await writeUpdateInfoFiles([task], makePackager() as any)
    const yml = await readYml(path.join(dir, "latest.yml"))
    expect(yml.signatures).toEqual([{ keyId: computeUpdateManifestKeyId(publicKeyPem), signature: yml.signature }])
  })
})

test("dual-signing: every configured key signs, `signature` is the first key's, and each keyId matches its key", async ({ expect }) => {
  await withTmpDir(async dir => {
    const oldKey = generateUpdateSigningKeypair()
    const newKey = generateUpdateSigningKeypair()
    const task = { ...makeTask(dir, "App-1.0.0.exe", "sha", null), packager: makeTaskPackager(parsePrivateKey(oldKey.privateKeyPem), parsePrivateKey(newKey.privateKeyPem)) }
    await writeUpdateInfoFiles([task], makePackager() as any)
    const yml = await readYml(path.join(dir, "latest.yml"))
    expect(yml.signatures.map((it: any) => it.keyId)).toEqual([computeUpdateManifestKeyId(oldKey.publicKeyPem), computeUpdateManifestKeyId(newKey.publicKeyPem)])
    expect(yml.signature).toBe(yml.signatures[0].signature)
    // an install trusting only the old key and one trusting only the new key both verify this manifest
    expect(verifyManifestSignatures(yml, [oldKey.publicKeyPem]).ok).toBe(true)
    expect(verifyManifestSignatures(yml, [newKey.publicKeyPem]).ok).toBe(true)
    // and the legacy single-key verifier (pre-trust-list updaters) still accepts it with the first key
    expect(verifyManifestSignature(yml, oldKey.publicKeyPem)).toBe(true)
  })
})

// ── A1: PlatformPackager.updateSigningKeys resolution ─────────────────────────

// Point the two signing env vars at exactly the values under test and unset the rest. vi.stubEnv records
// the original values so the afterEach(vi.unstubAllEnvs) below restores the real environment after each test.
function stubSigningEnv(env: { ELECTRON_BUILDER_UPDATE_SIGN_KEY?: string; ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE?: string }) {
  vi.stubEnv("ELECTRON_BUILDER_UPDATE_SIGN_KEY", env.ELECTRON_BUILDER_UPDATE_SIGN_KEY)
  vi.stubEnv("ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE", env.ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE)
}

// the ELECTRON_BUILDER_UPDATE_SIGN_KEY value `cat a.pem b.pem | base64 | tr -d '\n'` gives for key files written by create-update-key
function encodeSigningKeys(...privateKeyPems: Array<string>): string {
  return Buffer.from(privateKeyPems.map(pem => `${pem}\n`).join("")).toString("base64")
}

afterEach(() => {
  vi.unstubAllEnvs()
})

// PlatformPackager is abstract with only two abstract members, so the real class (and therefore the
// real `updateSigningKeys` MemoLazy) can be exercised without standing up a full Packager.
class TestPackager extends PlatformPackager<any> {
  constructor(config: any, projectDir?: string) {
    super({ config, projectDir } as any, Platform.LINUX)
  }

  protected override prepareAppInfo(): any {
    return null
  }

  get defaultTarget(): Array<string> {
    return []
  }

  createTargets(): void {
    // not used
  }
}

const publicKeysOf = (keys: Array<KeyObject>) => keys.map(derivePublicKeyPem)

test("updateSigningKeys resolves the key from the root config", async ({ expect }) => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
  const keys = await new TestPackager({ updateManifest: { signingKey: privateKeyPem } }).updateSigningKeys.value
  expect(publicKeysOf(keys)).toEqual([publicKeyPem])
})

test("updateSigningKeys prefers platform-specific updateManifest over the root config", async ({ expect }) => {
  const root = generateUpdateSigningKeypair()
  const platform = generateUpdateSigningKeypair()
  const packager = new TestPackager({
    updateManifest: { signingKey: root.privateKeyPem },
    linux: { updateManifest: { signingKey: platform.privateKeyPem } },
  })
  expect(publicKeysOf(await packager.updateSigningKeys.value)).toEqual([platform.publicKeyPem])
})

test("updateSigningKeys falls back to ELECTRON_BUILDER_UPDATE_SIGN_KEY when no updateManifest config block exists", async ({ expect }) => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
  stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY: encodeSigningKeys(privateKeyPem) })
  expect(publicKeysOf(await new TestPackager({}).updateSigningKeys.value)).toEqual([publicKeyPem])
})

test("updateSigningKeys reads a PEM file from signingKeyFile and from ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE", async ({ expect }) => {
  await withTmpDir(async dir => {
    const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
    const keyFile = path.join(dir, "update-key.pem")
    await fsp.writeFile(keyFile, privateKeyPem)

    expect(publicKeysOf(await new TestPackager({ updateManifest: { signingKeyFile: keyFile } }).updateSigningKeys.value)).toEqual([publicKeyPem])

    stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE: keyFile })
    expect(publicKeysOf(await new TestPackager({}).updateSigningKeys.value)).toEqual([publicKeyPem])
  })
})

test("a relative signingKeyFile resolves against the project directory, a relative ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE against cwd", async ({ expect }) => {
  await withTmpDir(async dir => {
    const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
    const relativeKeyFile = path.join("build", "update-key.pem")
    await fsp.mkdir(path.join(dir, "build"))
    await fsp.writeFile(path.join(dir, relativeKeyFile), privateKeyPem)

    stubSigningEnv({})
    // the config path is project-relative like every other path in the build configuration...
    expect(loadUpdateSigningKeys({ signingKeyFile: relativeKeyFile }, dir).map(derivePublicKeyPem)).toEqual([publicKeyPem])
    expect(publicKeysOf(await new TestPackager({ updateManifest: { signingKeyFile: relativeKeyFile } }, dir).updateSigningKeys.value)).toEqual([publicKeyPem])
    // ...so it is NOT looked up relative to the current working directory (where it does not exist)
    expect(() => loadUpdateSigningKeys({ signingKeyFile: relativeKeyFile })).toThrow(/ENOENT/)
    // the env var keeps ordinary environment-variable semantics: baseDir does not apply to it
    stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE: relativeKeyFile })
    expect(() => loadUpdateSigningKeys(null, dir)).toThrow(/ENOENT/)
  })
})

test("updateSigningKeys stays empty and does not throw when nothing is configured - enforcement lives in requireUpdateSigningKeys", async ({ expect }) => {
  stubSigningEnv({})
  expect(await new TestPackager({}).updateSigningKeys.value).toEqual([])
})

// ── the signing requirement (updateManifest is required unless explicitly set to false) ──────────────

test("updateManifest: false short-circuits the env-var ladder", async ({ expect }) => {
  // security-critical: a leftover CI secret must not re-enable signing (and re-embed a public key)
  // behind the back of an explicit opt-out - and as the value is never read, a stale one in the
  // pre-base64 format (a raw PEM) does not fail the build either
  const { privateKeyPem } = generateUpdateSigningKeypair()
  for (const leftover of [encodeSigningKeys(privateKeyPem), privateKeyPem]) {
    stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY: leftover })
    const packager = new TestPackager({ updateManifest: false })
    expect(packager.updateManifestOptions).toBe(false)
    expect(await packager.updateSigningKeys.value).toEqual([])
    expect(await packager.requireUpdateSigningKeys(true)).toEqual([])
  }
})

test("requireUpdateSigningKeys throws when publishing and no key resolves", async ({ expect }) => {
  stubSigningEnv({})
  const error = await new TestPackager({}).requireUpdateSigningKeys(true).then(
    () => null,
    (e: Error) => e
  )
  expect(error).toBeInstanceOf(InvalidConfigurationError)
  // the message has to name both the fix and the opt-out, or the user has nowhere to go
  expect(error!.message).toContain("electron-builder create-update-key")
  expect(error!.message).toContain("ELECTRON_BUILDER_UPDATE_SIGN_KEY (base64-encoded PEM file)")
  expect(error!.message).toContain("`updateManifest: false`")
  // the error states the requirement and links its migration section
  expect(error!.message).toMatch(/^auto-update manifests must be signed when publishing, /)
  expect(error!.message).toContain("`updateManifest: false`. See https://www.electron.build/docs/migration/v27-build-changes#signed-update-manifests-are-required")
})

test("requireUpdateSigningKeys only warns when the build is not publishing", async ({ expect }) => {
  stubSigningEnv({})
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
  try {
    expect(await new TestPackager({}).requireUpdateSigningKeys(false)).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
    // the advisory must say that publishing WILL fail, so it works as a fail-fast preview
    expect(warn.mock.calls[0][1]).toContain("Publishing this configuration will fail")
    // it names the opt-out and links the migration section, not the features page the opted-out warning links
    expect(warn.mock.calls[0][1]).toContain("opt out explicitly with `updateManifest: false`.")
    expect(warn.mock.calls[0][1]).toContain("See https://www.electron.build/docs/migration/v27-build-changes#signed-update-manifests-are-required")
    expect(warn.mock.calls[0][1]).not.toContain("https://www.electron.build/docs/features/signed-update-manifests")
  } finally {
    warn.mockRestore()
  }
})

test("requireUpdateSigningKeys warns once per packager for updateManifest: false", async ({ expect }) => {
  stubSigningEnv({})
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
  try {
    const packager = new TestPackager({ updateManifest: false })
    for (let i = 0; i < 3; i++) {
      expect(await packager.requireUpdateSigningKeys(true)).toEqual([])
    }
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][1]).toContain("auto-update manifests will be unsigned")
    // an explicit opt-out is not a migration step: it links the features page, not the migration section
    expect(warn.mock.calls[0][1]).toContain("Remove `updateManifest: false`")
    expect(warn.mock.calls[0][1]).toContain("See https://www.electron.build/docs/features/signed-update-manifests")
    expect(warn.mock.calls[0][1]).not.toContain("v27-build-changes")
    // one-shot is per packager, not per process: a second platform warns on its own line
    expect(await new TestPackager({ updateManifest: false }).requireUpdateSigningKeys(true)).toEqual([])
    expect(warn).toHaveBeenCalledTimes(2)
  } finally {
    warn.mockRestore()
  }
})

test("an environment-variable key satisfies the requirement with no updateManifest config block", async ({ expect }) => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
  stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY: encodeSigningKeys(privateKeyPem) })
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
  try {
    expect(publicKeysOf(await new TestPackager({}).requireUpdateSigningKeys(true))).toEqual([publicKeyPem])
    expect(warn).not.toHaveBeenCalled()
  } finally {
    warn.mockRestore()
  }
})

test("a platform-level updateManifest: false shadows a root signing key, and a platform-level key block shadows a root false", async ({ expect }) => {
  stubSigningEnv({})
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()

  const optedOut = new TestPackager({ updateManifest: { signingKey: privateKeyPem }, linux: { updateManifest: false } })
  expect(optedOut.updateManifestOptions).toBe(false)
  expect(await optedOut.requireUpdateSigningKeys(true)).toEqual([])

  // the converse, which the packTester harness default relies on: a root `false` does not disable a platform key
  const signed = new TestPackager({ updateManifest: false, linux: { updateManifest: { signingKey: privateKeyPem } } })
  expect(publicKeysOf(await signed.requireUpdateSigningKeys(true))).toEqual([publicKeyPem])
})

test("a platform-level updateManifest: null is not an opt-out - it falls back to the root", async ({ expect }) => {
  stubSigningEnv({})
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
  const packager = new TestPackager({ updateManifest: { signingKey: privateKeyPem }, linux: { updateManifest: null } })
  expect(publicKeysOf(await packager.requireUpdateSigningKeys(true))).toEqual([publicKeyPem])
})

test("requireUpdateSigningKeys enforces the key under forceCodeSigning even when the build is not publishing", async ({ expect }) => {
  stubSigningEnv({})
  const error = await new TestPackager({ forceCodeSigning: true }).requireUpdateSigningKeys(false).then(
    () => null,
    (e: Error) => e
  )
  expect(error).toBeInstanceOf(InvalidConfigurationError)
  // says why a build that does not publish fails, how to fix it, and how to turn forceCodeSigning off
  expect(error!.message).toContain("because forceCodeSigning is enabled")
  expect(error!.message).toContain("electron-builder create-update-key")
  expect(error!.message).toContain("`updateManifest: false`")
  expect(error!.message).toContain("-c.forceCodeSigning=false")
  expect(error!.message).toContain("https://www.electron.build/docs/migration/v27-build-changes#forcecodesigning-covers-notarization-and-update-manifests")
})

test("a platform-level forceCodeSigning enforces the key for that platform only, and names the platform override", async ({ expect }) => {
  stubSigningEnv({})
  await expect(new TestPackager({ linux: { forceCodeSigning: true } }).requireUpdateSigningKeys(false)).rejects.toThrow("-c.linux.forceCodeSigning=false")
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
  try {
    // a platform-level false wins over a root true
    expect(await new TestPackager({ forceCodeSigning: true, linux: { forceCodeSigning: false } }).requireUpdateSigningKeys(false)).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
  } finally {
    warn.mockRestore()
  }
})

test("updateManifest: false stays an honored opt-out under forceCodeSigning, with a warning", async ({ expect }) => {
  stubSigningEnv({})
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
  try {
    expect(await new TestPackager({ forceCodeSigning: true, updateManifest: false }).requireUpdateSigningKeys(false)).toEqual([])
    expect(await new TestPackager({ forceCodeSigning: true, updateManifest: false }).requireUpdateSigningKeys(true)).toEqual([])
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls[0][0]).toMatchObject({ reason: expect.stringContaining("forceCodeSigning does not cover update manifests while updateManifest is false") })
  } finally {
    warn.mockRestore()
  }
})

test("a publicKey-only block does not satisfy the requirement", async ({ expect }) => {
  stubSigningEnv({})
  const { publicKeyPem } = generateUpdateSigningKeypair()
  await expect(new TestPackager({ updateManifest: { publicKey: publicKeyPem } }).requireUpdateSigningKeys(true)).rejects.toThrow(InvalidConfigurationError)
  // ...but the external-signer workflow stays viable on a build without a publish policy
  expect(await new TestPackager({ updateManifest: { publicKey: publicKeyPem } }).requireUpdateSigningKeys(false)).toEqual([])
})

test("updateSigningKeys parses the PEMs once and memoizes the result", async ({ expect }) => {
  const { privateKeyPem } = generateUpdateSigningKeypair()
  const packager = new TestPackager({ updateManifest: { signingKey: privateKeyPem } })
  // same array identity across reads => the creator ran only once
  expect(await packager.updateSigningKeys.value).toBe(await packager.updateSigningKeys.value)
})

// ── multi-key resolution (key rotation) ──────────────────────────────────────

test("loadUpdateSigningKeys: array config yields every key in order", async ({ expect }) => {
  const a = generateUpdateSigningKeypair()
  const b = generateUpdateSigningKeypair()
  stubSigningEnv({})
  expect(loadUpdateSigningKeys({ signingKey: [a.privateKeyPem, b.privateKeyPem] }).map(derivePublicKeyPem)).toEqual([a.publicKeyPem, b.publicKeyPem])
  const keys = await new TestPackager({ updateManifest: { signingKey: [a.privateKeyPem, b.privateKeyPem] } }).updateSigningKeys.value
  expect(publicKeysOf(keys)).toEqual([a.publicKeyPem, b.publicKeyPem])
})

test("loadUpdateSigningKeys: ELECTRON_BUILDER_UPDATE_SIGN_KEY holds the base64 of several concatenated PEM blocks, in order, wrapped or not", async ({ expect }) => {
  const a = generateUpdateSigningKeypair()
  const b = generateUpdateSigningKeypair()
  const c = generateUpdateSigningKeypair()
  // three keys encode with no `=` padding, the bundle decodeCscLinkBase64's heuristic would mistake for a path
  const encoded = encodeSigningKeys(a.privateKeyPem, b.privateKeyPem, c.privateKeyPem)
  expect(encoded.endsWith("=")).toBe(false)
  // one line, or wrapped at 76 columns (GNU base64 without -w0) with CRLF line breaks and a trailing newline
  for (const value of [encoded, `${encoded.match(/.{1,76}/g)!.join("\r\n")}\n`]) {
    stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY: value })
    expect(loadUpdateSigningKeys().map(derivePublicKeyPem)).toEqual([a.publicKeyPem, b.publicKeyPem, c.publicKeyPem])
  }
})

test("loadUpdateSigningKeys: ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE may hold several paths joined with path.delimiter", async ({ expect }) => {
  await withTmpDir(async dir => {
    const a = generateUpdateSigningKeypair()
    const b = generateUpdateSigningKeypair()
    const fileA = path.join(dir, "a.pem")
    const fileB = path.join(dir, "b.pem")
    await fsp.writeFile(fileA, a.privateKeyPem)
    await fsp.writeFile(fileB, b.privateKeyPem)
    stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE: [fileA, fileB].join(path.delimiter) })
    expect(loadUpdateSigningKeys().map(derivePublicKeyPem)).toEqual([a.publicKeyPem, b.publicKeyPem])
    // and signingKeyFile accepts an array of paths
    stubSigningEnv({})
    expect(loadUpdateSigningKeys({ signingKeyFile: [fileB, fileA] }).map(derivePublicKeyPem)).toEqual([b.publicKeyPem, a.publicKeyPem])
  })
})

test("loadUpdateSigningKeys: the first configured SOURCE wins even when a later source has more keys", async ({ expect }) => {
  const a = generateUpdateSigningKeypair()
  const b = generateUpdateSigningKeypair()
  const c = generateUpdateSigningKeypair()
  stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY: encodeSigningKeys(b.privateKeyPem, c.privateKeyPem) })
  expect(loadUpdateSigningKeys({ signingKey: a.privateKeyPem }).map(derivePublicKeyPem)).toEqual([a.publicKeyPem])
})

test("loadUpdateSigningKeys rejects duplicate keys and non-Ed25519 keys with a clear error", async ({ expect }) => {
  const a = generateUpdateSigningKeypair()
  stubSigningEnv({})
  expect(() => loadUpdateSigningKeys({ signingKey: [a.privateKeyPem, a.privateKeyPem] })).toThrow(/duplicates key #1/)
  expect(() => loadUpdateSigningKeys({ signingKey: [a.privateKeyPem, a.privateKeyPem] })).toThrow(InvalidConfigurationError)
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString()
  expect(() => loadUpdateSigningKeys({ signingKey: [a.privateKeyPem, rsa] })).toThrow(/key #2 from updateManifest\.signingKey is not a valid Ed25519/)
  expect(() => loadUpdateSigningKeys({ signingKey: [a.privateKeyPem, rsa] })).toThrow(InvalidConfigurationError)
  expect(() => loadUpdateSigningKeys({ signingKey: "garbage" })).toThrow(/not a valid Ed25519/)
  // the same checks run on the decoded environment variable
  stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY: encodeSigningKeys(a.privateKeyPem, a.privateKeyPem) })
  expect(() => loadUpdateSigningKeys()).toThrow(/key #2 from ELECTRON_BUILDER_UPDATE_SIGN_KEY duplicates key #1/)
  stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY: encodeSigningKeys(rsa.trim()) })
  expect(() => loadUpdateSigningKeys()).toThrow(/key #1 from ELECTRON_BUILDER_UPDATE_SIGN_KEY is not a valid Ed25519/)
})

test(`loadUpdateSigningKeys takes at most ${MAX_MANIFEST_SIGNATURES} keys, the signatures a manifest may carry`, async ({ expect }) => {
  stubSigningEnv({})
  const keys = Array.from({ length: MAX_MANIFEST_SIGNATURES + 1 }, () => generateUpdateSigningKeypair().privateKeyPem)
  expect(loadUpdateSigningKeys({ signingKey: keys.slice(1) })).toHaveLength(MAX_MANIFEST_SIGNATURES)
  expect(() => loadUpdateSigningKeys({ signingKey: keys })).toThrow(
    new InvalidConfigurationError(
      "17 update manifest signing keys from updateManifest.signingKey: a manifest carries at most 16 signatures, and electron-updater rejects one with more. Sign with at most 16 keys. See https://www.electron.build/docs/migration/v27-build-changes#signed-update-manifests-are-required"
    )
  )
  // the same limit for the keys of one PEM value or of the environment variable
  expect(() => loadUpdateSigningKeys({ signingKey: keys.join("\n") })).toThrow(InvalidConfigurationError)
  stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY: encodeSigningKeys(...keys) })
  expect(() => loadUpdateSigningKeys()).toThrow(/^17 update manifest signing keys from ELECTRON_BUILDER_UPDATE_SIGN_KEY:/)
})

// ── ELECTRON_BUILDER_UPDATE_SIGN_KEY format: the PEM file base64-encoded, so CI systems can mask it ──────────

function loadSigningKeysError(): Error | null {
  try {
    loadUpdateSigningKeys()
    return null
  } catch (e: any) {
    return e
  }
}

test("ELECTRON_BUILDER_UPDATE_SIGN_KEY holding a raw PEM fails with an InvalidConfigurationError that does not show the key, also without a publish policy", async ({ expect }) => {
  const { privateKeyPem } = generateUpdateSigningKeypair()
  stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY: privateKeyPem })
  const error = loadSigningKeysError()
  expect(error).toBeInstanceOf(InvalidConfigurationError)
  expect(error!.message).toContain("holds PEM text, but it must be the PEM file base64-encoded")
  expect(error!.message).toContain("base64 < update-private-key.pem | tr -d '\\n'")
  expect(error!.message).toContain("ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE")
  expect(error!.message).not.toContain(privateKeyPem.split("\n")[1])
  // a key that is set but broken is a configuration error whether or not the build publishes
  await expect(new TestPackager({}).requireUpdateSigningKeys(false)).rejects.toBeInstanceOf(InvalidConfigurationError)
})

test("ELECTRON_BUILDER_UPDATE_SIGN_KEY rejects any value that is not the base64 of complete PEM private keys, without showing it", async ({ expect }) => {
  const a = generateUpdateSigningKeypair()
  const b = generateUpdateSigningKeypair()
  const encoded = encodeSigningKeys(a.privateKeyPem)
  const pemBody = a.privateKeyPem.split("\n")[1]
  const rejected: Array<[string, string, RegExp]> = [
    ["quoted", `"${encoded}"`, /is not valid standard base64/],
    ["URL-safe, unpadded", Buffer.from(`${a.privateKeyPem}\n`).toString("base64url"), /is not valid standard base64/],
    ["missing its last character", encoded.slice(0, -1), /is not valid standard base64/],
    // Buffer.from would stop at the first `=` and silently sign with the first key only
    ["separately encoded keys joined together", encoded + encodeSigningKeys(b.privateKeyPem), /is not valid standard base64/],
    ["a path", "/run/secrets/update-private-key.pem", /is not valid standard base64/],
    // canonical base64 of something else
    ["a newline, which used to disable signing", "Cg==", /does not decode to complete PEM private keys/],
    ["the base64 of a path", Buffer.from("/run/secrets/update-private-key.pem").toString("base64"), /does not decode to complete PEM private keys/],
    ["only the key body", pemBody, /does not decode to complete PEM private keys/],
    ["encoded twice", Buffer.from(encoded).toString("base64"), /does not decode to complete PEM private keys/],
    // cut on a 4-character boundary inside the last key: splitPemBlocks alone would drop that key and sign with the first one
    ["a bundle cut inside its last key", encodeSigningKeys(a.privateKeyPem, b.privateKeyPem).slice(0, 200), /does not decode to complete PEM private keys/],
    // cut inside the only key: the incomplete block reaches the key parser
    ["a key cut on a 4-character boundary", encoded.slice(0, -40), /key #1 from ELECTRON_BUILDER_UPDATE_SIGN_KEY is not a valid Ed25519 private key/],
  ]
  for (const [name, value, message] of rejected) {
    stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY: value })
    const error = loadSigningKeysError()
    expect(error, name).toBeInstanceOf(InvalidConfigurationError)
    expect(error!.message, name).toMatch(message)
    expect(error!.message, name).not.toContain(value)
    expect(error!.message, name).not.toContain(pemBody)
  }
})

test("config signingKey and signingKeyFile win over an invalid ELECTRON_BUILDER_UPDATE_SIGN_KEY, which is never decoded", async ({ expect }) => {
  await withTmpDir(async dir => {
    const a = generateUpdateSigningKeypair()
    const keyFile = path.join(dir, "update-key.pem")
    await fsp.writeFile(keyFile, a.privateKeyPem)
    // a stale export in the pre-base64 format
    stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY: generateUpdateSigningKeypair().privateKeyPem })
    expect(loadUpdateSigningKeys({ signingKey: a.privateKeyPem }).map(derivePublicKeyPem)).toEqual([a.publicKeyPem])
    expect(loadUpdateSigningKeys({ signingKeyFile: keyFile }).map(derivePublicKeyPem)).toEqual([a.publicKeyPem])
    expect(publicKeysOf(await new TestPackager({ updateManifest: { signingKey: a.privateKeyPem } }).requireUpdateSigningKeys(true))).toEqual([a.publicKeyPem])
  })
})

test("a valid ELECTRON_BUILDER_UPDATE_SIGN_KEY wins over ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE, an invalid one fails instead of falling back, a blank one falls through", async ({
  expect,
}) => {
  await withTmpDir(async dir => {
    const a = generateUpdateSigningKeypair()
    const b = generateUpdateSigningKeypair()
    const keyFile = path.join(dir, "b.pem")
    await fsp.writeFile(keyFile, b.privateKeyPem)
    stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY: encodeSigningKeys(a.privateKeyPem), ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE: keyFile })
    expect(loadUpdateSigningKeys().map(derivePublicKeyPem)).toEqual([a.publicKeyPem])
    stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY: a.privateKeyPem, ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE: keyFile })
    expect(() => loadUpdateSigningKeys()).toThrow(InvalidConfigurationError)
    stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY: " \n\t", ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE: keyFile })
    expect(loadUpdateSigningKeys().map(derivePublicKeyPem)).toEqual([b.publicKeyPem])
  })
})

test("a platform-level updateManifest: false ignores an invalid ELECTRON_BUILDER_UPDATE_SIGN_KEY, a platform publicKey block under a root false still reads it", async ({
  expect,
}) => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
  stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY: privateKeyPem })
  expect(await new TestPackager({ updateManifest: { signingKey: privateKeyPem }, linux: { updateManifest: false } }).requireUpdateSigningKeys(true)).toEqual([])
  await expect(new TestPackager({ updateManifest: false, linux: { updateManifest: { publicKey: publicKeyPem } } }).requireUpdateSigningKeys(false)).rejects.toBeInstanceOf(
    InvalidConfigurationError
  )
})

// ── A1: app-update.yml public key embedding ──────────────────────────────────

// minimal PlatformPackager stub for getAppUpdatePublishConfiguration (generic provider avoids any network/token resolution)
function makeAppUpdateConfigPackager(signingKeys: Array<KeyObject> = [], updateManifest?: any, publishConfig?: any): any {
  return {
    platform: Platform.LINUX,
    platformOptions: updateManifest == null ? {} : { updateManifest },
    // the accessor PublishManager actually reads; `false ?? null` is `false`, so the opt-out survives
    updateManifestOptions: updateManifest ?? null,
    config: { publish: publishConfig ?? { provider: "generic", url: "https://example.com/updates" } },
    appInfo: { updaterCacheDirName: "test-app", channel: null, version: "1.0.0" },
    expandMacro: (value: string) => value,
    updateSigningKeys: { value: Promise.resolve(signingKeys) },
    requireUpdateSigningKeys: () => Promise.resolve(signingKeys),
  }
}

test("app-update.yml embeds the public key derived from the packager's signing key", async ({ expect }) => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
  // signing (updateInfoBuilder) and embedding (PublishManager) read the same packager.updateSigningKeys,
  // so they cannot disagree about whether manifests are signed
  const publishConfig = await getAppUpdatePublishConfiguration(makeAppUpdateConfigPackager([parsePrivateKey(privateKeyPem)]), null, Arch.x64, false)
  // exactly one key => plain string, byte-identical to the single-key format
  expect(publishConfig?.updateManifestPublicKey).toBe(publicKeyPem)
})

test("app-update.yml embeds a trust LIST when several signing keys are configured", async ({ expect }) => {
  const a = generateUpdateSigningKeypair()
  const b = generateUpdateSigningKeypair()
  const packager = makeAppUpdateConfigPackager([parsePrivateKey(a.privateKeyPem), parsePrivateKey(b.privateKeyPem)])
  const publishConfig = await getAppUpdatePublishConfiguration(packager, null, Arch.x64, false)
  expect(publishConfig?.updateManifestPublicKey).toEqual([a.publicKeyPem, b.publicKeyPem])
})

test("app-update.yml embeds the public keys derived from a base64 ELECTRON_BUILDER_UPDATE_SIGN_KEY bundle, in order", async ({ expect }) => {
  const a = generateUpdateSigningKeypair()
  const b = generateUpdateSigningKeypair()
  stubSigningEnv({ ELECTRON_BUILDER_UPDATE_SIGN_KEY: encodeSigningKeys(a.privateKeyPem, b.privateKeyPem) })
  const keys = await new TestPackager({}).updateSigningKeys.value
  const publishConfig = await getAppUpdatePublishConfiguration(makeAppUpdateConfigPackager(keys), null, Arch.x64, false)
  expect(publishConfig?.updateManifestPublicKey).toEqual([a.publicKeyPem, b.publicKeyPem])
})

test("app-update.yml: an explicit publicKey LIST wins as-is over derivation, and does not warn when it contains the signing key", async ({ expect }) => {
  const current = generateUpdateSigningKeypair()
  const next = generateUpdateSigningKeypair()
  const warn = vi.spyOn(log, "warn")
  try {
    const packager = makeAppUpdateConfigPackager([parsePrivateKey(current.privateKeyPem)], { publicKey: [current.publicKeyPem, next.publicKeyPem] })
    const publishConfig = await getAppUpdatePublishConfiguration(packager, null, Arch.x64, false)
    expect(publishConfig?.updateManifestPublicKey).toEqual([current.publicKeyPem, next.publicKeyPem])
    // oxlint-disable-next-line typescript/no-base-to-string -- substring check over log.warn args; an object fallback stringifying to "[object Object]" simply does not match
    expect(warn.mock.calls.some(c => String(c[1] ?? c[0]).includes("updateManifest.publicKey"))).toBe(false)
  } finally {
    warn.mockRestore()
  }
})

test("app-update.yml: a single explicit publicKey string holding two PEM blocks is embedded as a list", async ({ expect }) => {
  const a = generateUpdateSigningKeypair()
  const b = generateUpdateSigningKeypair()
  const packager = makeAppUpdateConfigPackager([], { publicKey: `${a.publicKeyPem}\n${b.publicKeyPem}` })
  const publishConfig = await getAppUpdatePublishConfiguration(packager, null, Arch.x64, false)
  expect(publishConfig?.updateManifestPublicKey).toEqual([a.publicKeyPem, b.publicKeyPem])
})

test("app-update.yml: a signing key outside the explicit trust list warns, and fails a publishing build unless allowed", async ({ expect }) => {
  const oldKey = generateUpdateSigningKeypair()
  const newKey = generateUpdateSigningKeypair()
  log.resetLimits("update-manifest-signing-key-outside-trust-list")
  const warn = vi.spyOn(log, "warn")
  try {
    const packager = makeAppUpdateConfigPackager([parsePrivateKey(oldKey.privateKeyPem)], { publicKey: newKey.publicKeyPem })
    const publishConfig = await getAppUpdatePublishConfiguration(packager, null, Arch.x64, false)
    // a warning, not an error, without a publish policy: the release is built, but cannot verify its own manifests
    expect(publishConfig?.updateManifestPublicKey).toBe(newKey.publicKeyPem)
    // oxlint-disable-next-line typescript/no-base-to-string -- substring check over log.warn args; an object fallback stringifying to "[object Object]" simply does not match
    expect(warn.mock.calls.some(c => String(c[1] ?? c[0]).includes("none of the update-manifest signing keys"))).toBe(true)

    // publishing it fails, unless the cutover is explicitly allowed
    await expect(getAppUpdatePublishConfiguration(packager, null, Arch.x64, true)).rejects.toThrow(InvalidConfigurationError)
    const allowed = makeAppUpdateConfigPackager([parsePrivateKey(oldKey.privateKeyPem)], { publicKey: newKey.publicKeyPem, allowSigningKeyOutsideTrustList: true })
    expect((await getAppUpdatePublishConfiguration(allowed, null, Arch.x64, true))?.updateManifestPublicKey).toBe(newKey.publicKeyPem)
  } finally {
    warn.mockRestore()
  }
})

test("app-update.yml rejects duplicate or non-Ed25519 entries in an explicit publicKey list", async ({ expect }) => {
  const a = generateUpdateSigningKeypair()
  await expect(getAppUpdatePublishConfiguration(makeAppUpdateConfigPackager([], { publicKey: [a.publicKeyPem, a.publicKeyPem] }), null, Arch.x64, false)).rejects.toThrow(
    /publicKey #2 duplicates entry #1/
  )
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }).toString()
  await expect(getAppUpdatePublishConfiguration(makeAppUpdateConfigPackager([], { publicKey: rsa }), null, Arch.x64, false)).rejects.toThrow(/publicKey #1 is not a valid Ed25519/)
})

test("app-update.yml refuses a private key in updateManifest.publicKey and never shows it", async ({ expect }) => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
  const body = privateKeyPem.split("\n")[1]
  // the private key of the signing key, next to its public key, as a list entry and as a second PEM block of one string
  for (const publicKey of [privateKeyPem, [publicKeyPem, privateKeyPem], `${publicKeyPem}\n${privateKeyPem}`]) {
    const packager = makeAppUpdateConfigPackager([parsePrivateKey(privateKeyPem)], { publicKey })
    const error = await getAppUpdatePublishConfiguration(packager, null, Arch.x64, false).catch((e: Error) => e)
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect((error as Error).message).toMatch(/^updateManifest\.publicKey #\d is not a valid Ed25519 public key: /)
    expect((error as Error).message).not.toContain(body)
  }
})

test("app-update.yml prefers an explicitly configured publicKey over the derived one", async ({ expect }) => {
  const { privateKeyPem } = generateUpdateSigningKeypair()
  const explicit = generateUpdateSigningKeypair().publicKeyPem
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
  try {
    const packager = makeAppUpdateConfigPackager([parsePrivateKey(privateKeyPem)], { publicKey: explicit })
    const publishConfig = await getAppUpdatePublishConfiguration(packager, null, Arch.x64, false)
    expect(publishConfig?.updateManifestPublicKey).toBe(explicit)
  } finally {
    warn.mockRestore()
  }
})

test("app-update.yml carries no public key when signing is opted out of with updateManifest: false", async ({ expect }) => {
  const publishConfig = await getAppUpdatePublishConfiguration(makeAppUpdateConfigPackager([], false), null, Arch.x64, false)
  expect(publishConfig?.updateManifestPublicKey).toBeUndefined()
})

test("app-update.yml carries no public key when no key is configured and the build is not publishing", async ({ expect }) => {
  const publishConfig = await getAppUpdatePublishConfiguration(makeAppUpdateConfigPackager(), null, Arch.x64, false)
  expect(publishConfig?.updateManifestPublicKey).toBeUndefined()
})

test("app-update.yml generation fails when publishing and the manifest cannot be signed", async ({ expect }) => {
  const packager = makeAppUpdateConfigPackager()
  packager.requireUpdateSigningKeys = (required: boolean) =>
    required ? Promise.reject(new InvalidConfigurationError("auto-update manifests must be signed")) : Promise.resolve([])
  // 4th argument is the publish gate: false only warns, true enforces
  await expect(getAppUpdatePublishConfiguration(packager, null, Arch.x64, false)).resolves.toBeTruthy()
  await expect(getAppUpdatePublishConfiguration(packager, null, Arch.x64, true)).rejects.toThrow(/must be signed/)
})

test("publishAutoUpdate: false waives the signing requirement for app-update.yml", async ({ expect }) => {
  const requireUpdateSigningKeys = vi.fn().mockRejectedValue(new Error("must not be called - no manifest is emitted"))
  const packager = makeAppUpdateConfigPackager([], undefined, { provider: "generic", url: "https://example.com/updates", publishAutoUpdate: false })
  packager.requireUpdateSigningKeys = requireUpdateSigningKeys
  const publishConfig = await getAppUpdatePublishConfiguration(packager, null, Arch.x64, true)
  expect(publishConfig?.updateManifestPublicKey).toBeUndefined()
  expect(requireUpdateSigningKeys).not.toHaveBeenCalled()
})

test("publishAutoUpdate: false still embeds the trust list when keys are configured (waived, not suppressed)", async ({ expect }) => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
  const packager = makeAppUpdateConfigPackager([parsePrivateKey(privateKeyPem)], undefined, {
    provider: "generic",
    url: "https://example.com/updates",
    publishAutoUpdate: false,
  })
  const publishConfig = await getAppUpdatePublishConfiguration(packager, null, Arch.x64, true)
  expect(publishConfig?.updateManifestPublicKey).toBe(publicKeyPem)
})

test("publishAutoUpdate: false on the first provider does not waive the requirement when a later provider emits a manifest", async ({ expect }) => {
  // createUpdateInfoTasks writes latest*.yml for every provider, so only an all-disabled list emits no manifest
  const packager = makeAppUpdateConfigPackager([], undefined, [
    { provider: "generic", url: "https://example.com/no-manifest", publishAutoUpdate: false },
    { provider: "generic", url: "https://example.com/updates" },
  ])
  packager.requireUpdateSigningKeys = (required: boolean) =>
    required ? Promise.reject(new InvalidConfigurationError("auto-update manifests must be signed")) : Promise.resolve([])
  await expect(getAppUpdatePublishConfiguration(packager, null, Arch.x64, true)).rejects.toThrow(/must be signed/)

  const requireUpdateSigningKeys = vi.fn().mockRejectedValue(new Error("must not be called - no provider emits a manifest"))
  const allDisabled = makeAppUpdateConfigPackager([], undefined, [
    { provider: "generic", url: "https://example.com/a", publishAutoUpdate: false },
    { provider: "generic", url: "https://example.com/b", publishAutoUpdate: false },
  ])
  allDisabled.requireUpdateSigningKeys = requireUpdateSigningKeys
  await expect(getAppUpdatePublishConfiguration(allDisabled, null, Arch.x64, true)).resolves.toBeTruthy()
  expect(requireUpdateSigningKeys).not.toHaveBeenCalled()
})

test("the managed publish.updateManifestPublicKey error wins over the signing requirement", async ({ expect }) => {
  // both wrong at once: the actionable message is the managed-key one, so its guard must stay first
  const { publicKeyPem } = generateUpdateSigningKeypair()
  const packager = makeAppUpdateConfigPackager()
  packager.requireUpdateSigningKeys = () => Promise.reject(new InvalidConfigurationError("auto-update manifests must be signed"))
  packager.config.publish.updateManifestPublicKey = publicKeyPem
  await expect(getAppUpdatePublishConfiguration(packager, null, Arch.x64, true)).rejects.toThrow(/is managed by electron-builder/)
})

test("writeUpdateInfoFiles writes nothing when a manifest that must be signed has no key", async ({ expect }) => {
  const { privateKeyPem } = generateUpdateSigningKeypair()
  await withTmpDir(async dir => {
    const signable = { ...makeTask(dir, "App-1.0.0.exe", "sha", null, "latest.yml"), packager: makeTaskPackager(parsePrivateKey(privateKeyPem)) }
    const unsignable = {
      ...makeTask(dir, "App-1.0.0.zip", "sha", null, "latest-mac.yml"),
      packager: { requireUpdateSigningKeys: () => Promise.reject(new InvalidConfigurationError("auto-update manifests must be signed")) } as any,
    }

    await expect(writeUpdateInfoFiles([signable, unsignable], makePackager() as any, true)).rejects.toThrow(/must be signed/)
    // the requirement is resolved for every task before the first write, so nothing is left half-published
    for (const file of ["latest.yml", "latest-mac.yml"]) {
      const exists = await fsp
        .access(path.join(dir, file))
        .then(() => true)
        .catch(() => false)
      expect(exists).toBe(false)
    }
  })
})

test("app-update.yml rejects a manually configured publish.updateManifestPublicKey", async ({ expect }) => {
  // the trust list is owned by electron-builder (derived from the signing keys or taken from
  // updateManifest.publicKey); a hand-set value would bypass validation and could silently shadow the derived one
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
  const packager = makeAppUpdateConfigPackager([parsePrivateKey(privateKeyPem)])
  packager.config.publish.updateManifestPublicKey = publicKeyPem
  const error = await getAppUpdatePublishConfiguration(packager, null, Arch.x64, false).then(
    () => null,
    (e: Error) => e
  )
  expect(error).toBeInstanceOf(InvalidConfigurationError)
  expect(error!.message).toBe("publish.updateManifestPublicKey is managed by electron-builder and must not be set; configure updateManifest.publicKey instead")
})

// ── app-update.yml: Windows publisherName ────────────────────────────────────

// Windows variant: the real SigntoolSignManager computes publisherName; getCscLink keeps a WIN_CSC_LINK / CSC_LINK
// from the test environment out of it
function makeWinAppUpdateConfigPackager(sign: any, verifyUpdateCodeSignature = true): any {
  const packager: any = {
    ...makeAppUpdateConfigPackager(),
    platform: Platform.WINDOWS,
    platformOptions: { sign },
    isForceCodeSigningVerification: verifyUpdateCodeSignature,
    getCscLink: () => null,
    getCscPassword: () => null,
  }
  packager.signingManager = { value: Promise.resolve(new SigntoolSignManager(packager)) }
  return packager
}

test("app-update.yml: a Windows build signed by a custom sign hook without publisherName fails", async ({ expect }) => {
  const packager = makeWinAppUpdateConfigPackager({ type: "signtool", sign: "./customSign.js" })
  await expect(getAppUpdatePublishConfiguration(packager, null, Arch.x64, false)).rejects.toThrow(InvalidConfigurationError)
  await expect(getAppUpdatePublishConfiguration(packager, null, Arch.x64, false)).rejects.toThrow(/win\.sign\.publisherName/)
})

test("app-update.yml: the publisherName configured for a custom sign hook is written", async ({ expect }) => {
  const packager = makeWinAppUpdateConfigPackager({ type: "signtool", sign: "./customSign.js", publisherName: "CN=My Company, O=My Company, C=US" })
  const publishConfig = await getAppUpdatePublishConfiguration(packager, null, Arch.x64, false)
  expect(publishConfig?.publisherName).toEqual(["CN=My Company, O=My Company, C=US"])
})

test("app-update.yml: verifyUpdateCodeSignature: false skips publisherName for a custom sign hook", async ({ expect }) => {
  const packager = makeWinAppUpdateConfigPackager({ type: "signtool", sign: "./customSign.js" }, false)
  const publishConfig = await getAppUpdatePublishConfiguration(packager, null, Arch.x64, false)
  expect(publishConfig).not.toBeNull()
  expect(publishConfig?.publisherName).toBeUndefined()
  // the explicit opt-out electron-updater 7 needs to install an update without publisherName
  expect(publishConfig?.verifyUpdateCodeSignature).toBe(false)
})

test("app-update.yml: an unsigned Windows build (no certificate) without publisherName fails", async ({ expect }) => {
  const packager = makeWinAppUpdateConfigPackager({ type: "signtool" })
  await expect(getAppUpdatePublishConfiguration(packager, null, Arch.x64, false)).rejects.toThrow(
    /Cannot write app-update\.yml without publisherName: no code signing certificate is configured/
  )
})

test("no signature field is written when the packager yields no signing key", async ({ expect }) => {
  await withTmpDir(async dir => {
    await writeUpdateInfoFiles([makeTask(dir, "App-1.0.0.exe", "sha", null)], makePackager() as any)
    const yml = await readYml(path.join(dir, "latest.yml"))
    expect(yml.signature).toBeUndefined()
  })
})

// ── createUpdateInfoTasks unit tests ─────────────────────────────────────────

function makePlatformPackager(electronUpdaterCompatibility = ">=2.16"): any {
  return {
    appInfo: { version: "1.0.0" },
    platform: Platform.WINDOWS,
    platformOptions: { releaseInfo: undefined, electronUpdaterCompatibility, generateUpdatesFilesForAllChannels: undefined },
    config: { releaseInfo: undefined, generateUpdatesFilesForAllChannels: undefined },
    info: {},
    getResource: () => Promise.resolve(null),
  }
}

test("createUpdateInfoTasks passes event.arch to the created task", async ({ expect }) => {
  await withTmpDir(async dir => {
    const artifactFile = path.join(dir, "App-1.0.0-arm64.exe")
    await fsp.writeFile(artifactFile, "fake")
    const event: any = { file: artifactFile, arch: Arch.arm64, packager: makePlatformPackager(), target: { outDir: dir } }
    const tasks = await createUpdateInfoTasks(event, [{ provider: "s3", bucket: "test" }] as any)
    expect(tasks).toHaveLength(1)
    expect(tasks[0].arch).toBe(Arch.arm64)
  })
})

test.for([
  ["full installer", { sha512: "c2hhNTEy", isAdminRightsRequired: true }],
  ["web installer", { packages: { x64: { path: "App-1.0.0-x64.nsis.7z", sha512: "p64", size: 5000 } }, isAdminRightsRequired: true }],
] as const)("createUpdateInfoTasks writes isAdminRightsRequired of a %s into the file entry of the installer", async ([, updateInfo], { expect }) => {
  await withTmpDir(async dir => {
    const artifactFile = path.join(dir, "App-1.0.0.exe")
    await fsp.writeFile(artifactFile, "fake")
    const event: any = { file: artifactFile, arch: null, packager: makePlatformPackager(), target: { outDir: dir }, updateInfo }
    const tasks = await createUpdateInfoTasks(event, [{ provider: "s3", bucket: "test" }] as any)
    const info: any = tasks[0].info
    expect(info.files[0].isAdminRightsRequired).toBe(true)
    expect(info.isAdminRightsRequired).toBeUndefined()
    if ("packages" in updateInfo) {
      expect(info.packages).toEqual(updateInfo.packages)
    }
  })
})

test.for([
  ["full installer", `{"sha512": "c2hhNTEy", "__proto__": {"inherited": true}}`],
  ["web installer", `{"packages": {"x64": {"path": "App-1.0.0-x64.nsis.7z", "sha512": "p64"}}, "__proto__": {"inherited": true}}`],
] as const)("createUpdateInfoTasks keeps the plain Object prototype for the update info of a %s with a __proto__ key", async ([, json], { expect }) => {
  await withTmpDir(async dir => {
    const artifactFile = path.join(dir, "App-1.0.0.exe")
    await fsp.writeFile(artifactFile, "fake")
    const updateInfo = JSON.parse(json)
    const event: any = { file: artifactFile, arch: null, packager: makePlatformPackager(), target: { outDir: dir }, updateInfo }
    const tasks = await createUpdateInfoTasks(event, [{ provider: "s3", bucket: "test" }] as any)
    const info: any = tasks[0].info
    for (const target of [info, info.files[0]]) {
      expect(Object.getPrototypeOf(target)).toBe(Object.prototype)
      expect(target.inherited).toBeUndefined()
    }
    if ("packages" in updateInfo) {
      expect(info.packages).toEqual(updateInfo.packages)
    } else {
      expect(info.files[0].sha512).toBe(updateInfo.sha512)
    }
  })
})

test("createUpdateInfoTasks sets arch null for universal installer", async ({ expect }) => {
  await withTmpDir(async dir => {
    const artifactFile = path.join(dir, "App-1.0.0.exe")
    await fsp.writeFile(artifactFile, "fake")
    const event: any = { file: artifactFile, arch: null, packager: makePlatformPackager(), target: { outDir: dir } }
    const tasks = await createUpdateInfoTasks(event, [{ provider: "s3", bucket: "test" }] as any)
    expect(tasks).toHaveLength(1)
    expect(tasks[0].arch).toBeNull()
  })
})

test("createUpdateInfoTasks GitHub provider overrides files[0].url with safeArtifactName and omits legacy path under modern compatibility", async ({ expect }) => {
  await withTmpDir(async dir => {
    const artifactFile = path.join(dir, "App-1.0.0.exe")
    await fsp.writeFile(artifactFile, "fake")
    const event: any = {
      file: artifactFile,
      arch: null,
      safeArtifactName: "app-1.0.0.exe",
      packager: makePlatformPackager(),
      target: { outDir: dir },
    }
    const tasks = await createUpdateInfoTasks(event, [{ provider: "github", repo: "owner/repo" }] as any)
    expect(tasks).toHaveLength(1)
    expect(tasks[0].info.files[0].url).toBe("app-1.0.0.exe")
    // default electronUpdaterCompatibility (>=2.16) targets modern clients, so no legacy top-level path is emitted
    expect((tasks[0].info as any).path).toBeUndefined()
  })
})

test("createUpdateInfoTasks emits legacy top-level path/sha512 when electronUpdaterCompatibility includes 1.x clients", async ({ expect }) => {
  await withTmpDir(async dir => {
    const artifactFile = path.join(dir, "App-1.0.0.exe")
    await fsp.writeFile(artifactFile, "fake")
    const event: any = {
      file: artifactFile,
      arch: null,
      safeArtifactName: "app-1.0.0.exe",
      packager: makePlatformPackager(">=1.0.0"),
      target: { outDir: dir },
    }
    const tasks = await createUpdateInfoTasks(event, [{ provider: "github", repo: "owner/repo" }] as any)
    expect(tasks).toHaveLength(1)
    expect(tasks[0].info.files[0].url).toBe("app-1.0.0.exe")
    // legacy compatibility range -> top-level path/sha512 mirror the file descriptor
    expect((tasks[0].info as any).path).toBe("app-1.0.0.exe")
    expect((tasks[0].info as any).sha512).toBeDefined()
  })
})

test("createUpdateInfoTasks emits legacy top-level path/sha512 when the compatibility range intersects pre-2.16 versions", async ({ expect }) => {
  await withTmpDir(async dir => {
    const artifactFile = path.join(dir, "App-1.0.0.exe")
    await fsp.writeFile(artifactFile, "fake")
    // ^2.0.0 intersects <2.16.0 (e.g. 2.15.0) even though it excludes 1.x
    const event: any = { file: artifactFile, arch: null, packager: makePlatformPackager("^2.0.0"), target: { outDir: dir } }
    const tasks = await createUpdateInfoTasks(event, [{ provider: "s3", bucket: "test" }] as any)
    expect(tasks).toHaveLength(1)
    expect((tasks[0].info as any).path).toBe("App-1.0.0.exe")
    expect((tasks[0].info as any).sha512).toBe(tasks[0].info.files[0].sha512)
    // Windows platform + legacy range -> deprecated sha2 checksum is also emitted
    expect((tasks[0].info as any).sha2).toBeDefined()
  })
})

function makeMacPackager(electronUpdaterCompatibility: string): any {
  return {
    appInfo: { version: "1.0.0" },
    platform: Platform.MAC,
    platformOptions: { releaseInfo: undefined, electronUpdaterCompatibility, generateUpdatesFilesForAllChannels: undefined },
    config: { releaseInfo: undefined, generateUpdatesFilesForAllChannels: undefined },
    info: {},
    getResource: () => Promise.resolve(null),
    generateName2: () => "TestApp-1.0.0-mac.zip",
    emitArtifactCreated: vi.fn().mockResolvedValue(undefined),
  }
}

test("createUpdateInfoTasks with >=2.15 emits legacy path/sha512 but no legacy latest-mac.json", async ({ expect }) => {
  await withTmpDir(async dir => {
    const artifactFile = path.join(dir, "App-1.0.0-mac.zip")
    await fsp.writeFile(artifactFile, "fake")
    const event: any = { file: artifactFile, arch: null, packager: makeMacPackager(">=2.15"), target: { outDir: dir } }
    const tasks = await createUpdateInfoTasks(event, [{ provider: "generic", url: "https://example.com/updates" }] as any)
    expect(tasks).toHaveLength(1)
    // >=2.15 intersects <2.16.0 -> legacy top-level path/sha512
    expect((tasks[0].info as any).path).toBe("App-1.0.0-mac.zip")
    expect((tasks[0].info as any).sha512).toBeDefined()
    // but it does not intersect <2.0.0 -> no legacy latest-mac.json
    const macJsonExists = await fsp
      .access(path.join(dir, "latest-mac.json"))
      .then(() => true)
      .catch(() => false)
    expect(macJsonExists).toBe(false)
  })
})

test("createUpdateInfoTasks with 1.1 emits legacy path/sha512 and legacy latest-mac.json", async ({ expect }) => {
  await withTmpDir(async dir => {
    const artifactFile = path.join(dir, "App-1.0.0-mac.zip")
    await fsp.writeFile(artifactFile, "fake")
    const event: any = { file: artifactFile, arch: null, packager: makeMacPackager("1.1"), target: { outDir: dir } }
    const tasks = await createUpdateInfoTasks(event, [{ provider: "generic", url: "https://example.com/updates" }] as any)
    expect(tasks).toHaveLength(1)
    expect((tasks[0].info as any).path).toBe("App-1.0.0-mac.zip")
    expect((tasks[0].info as any).sha512).toBeDefined()
    // 1.1 intersects <2.0.0 -> legacy latest-mac.json is written for the first channel
    const macJson = JSON.parse(await fsp.readFile(path.join(dir, "latest-mac.json"), "utf-8"))
    expect(macJson.version).toBe("1.0.0")
    expect(macJson.url).toBe("https://example.com/updates/TestApp-1.0.0-mac.zip")
  })
})

test("createUpdateInfoTasks GitHub safeArtifactName does not leak into other providers' update info", async ({ expect }) => {
  await withTmpDir(async dir => {
    const artifactFile = path.join(dir, "App 1.0.0.exe")
    await fsp.writeFile(artifactFile, "fake")
    const event: any = {
      file: artifactFile,
      arch: null,
      safeArtifactName: "App-1.0.0.exe",
      // legacy compatibility range so the top-level path is emitted too — the leak historically affected it as well
      packager: makePlatformPackager(">=1.0.0"),
      target: { outDir: dir },
    }
    const tasks = await createUpdateInfoTasks(event, [
      { provider: "github", repo: "owner/repo" },
      { provider: "s3", bucket: "test" },
    ] as any)

    const githubTask = tasks.find(task => task.publishConfiguration.provider === "github")!
    const s3Task = tasks.find(task => task.publishConfiguration.provider === "s3")!
    // GitHub gets the safe name, but the shared info used by other providers must keep the real file name
    expect(githubTask.info.files[0].url).toBe("App-1.0.0.exe")
    expect((githubTask.info as any).path).toBe("App-1.0.0.exe")
    expect(s3Task.info.files[0].url).toBe("App 1.0.0.exe")
    expect((s3Task.info as any).path).toBe("App 1.0.0.exe")
  })
})

test("empty tasks array is a no-op", async ({ expect }) => {
  const mockPackager = makePackager()
  await expect(writeUpdateInfoFiles([], mockPackager as any)).resolves.toBeUndefined()
  expect(mockPackager.emitArtifactCreated).not.toHaveBeenCalled()
})

// ─────────────────────────────────────────────────────────────────────────────

test("sha512 values are preserved correctly for each file entry", async ({ expect }) => {
  await withTmpDir(async dir => {
    const tasks = [
      makeTask(dir, "App-1.0.0-arm64.exe", "sha512-arm64-value", Arch.arm64),
      makeTask(dir, "App-1.0.0-x64.exe", "sha512-x64-value", Arch.x64),
      makeTask(dir, "App-1.0.0.exe", "sha512-universal-value", null),
    ]
    await writeUpdateInfoFiles(tasks, makePackager() as any)
    const yml = await readYml(path.join(dir, "latest.yml"))
    const byUrl = Object.fromEntries(yml.files.map((f: any) => [f.url, f.sha512]))
    expect(byUrl["App-1.0.0.exe"]).toBe("sha512-universal-value")
    expect(byUrl["App-1.0.0-x64.exe"]).toBe("sha512-x64-value")
    expect(byUrl["App-1.0.0-arm64.exe"]).toBe("sha512-arm64-value")
  })
})

function makeAllChannelsPackager(): any {
  return { ...makePlatformPackager(), config: { releaseInfo: undefined, generateUpdatesFilesForAllChannels: true } }
}

test("beta channel with arch suffix expands to alpha carrying the same suffix", async ({ expect }) => {
  await withTmpDir(async dir => {
    const artifactFile = path.join(dir, "App-1.0.0-arm64.exe")
    await fsp.writeFile(artifactFile, "fake")
    const event: any = { file: artifactFile, arch: Arch.arm64, packager: makeAllChannelsPackager(), target: { outDir: dir } }
    const tasks = await createUpdateInfoTasks(event, [{ provider: "s3", bucket: "test", channel: "beta-arm64" }] as any)
    const names = tasks.map(t => path.basename(t.file)).sort()
    expect(names).toEqual(["alpha-arm64.yml", "beta-arm64.yml"])
  })
})

test("latest channel with arch suffix expands to alpha and beta carrying the same suffix", async ({ expect }) => {
  await withTmpDir(async dir => {
    const artifactFile = path.join(dir, "App-1.0.0-arm64.exe")
    await fsp.writeFile(artifactFile, "fake")
    const event: any = { file: artifactFile, arch: Arch.arm64, packager: makeAllChannelsPackager(), target: { outDir: dir } }
    const tasks = await createUpdateInfoTasks(event, [{ provider: "s3", bucket: "test", channel: "latest-arm64" }] as any)
    const names = tasks.map(t => path.basename(t.file)).sort()
    expect(names).toEqual(["alpha-arm64.yml", "beta-arm64.yml", "latest-arm64.yml"])
  })
})

test("alpha channel with arch suffix does not expand", async ({ expect }) => {
  await withTmpDir(async dir => {
    const artifactFile = path.join(dir, "App-1.0.0-arm64.exe")
    await fsp.writeFile(artifactFile, "fake")
    const event: any = { file: artifactFile, arch: Arch.arm64, packager: makeAllChannelsPackager(), target: { outDir: dir } }
    const tasks = await createUpdateInfoTasks(event, [{ provider: "s3", bucket: "test", channel: "alpha-arm64" }] as any)
    expect(tasks.map(t => path.basename(t.file))).toEqual(["alpha-arm64.yml"])
  })
})

test("web installer: `packages` and `minimumSystemVersion` are signed as written to YAML and tampering them fails verification", async ({ expect }) => {
  await withTmpDir(async dir => {
    const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
    const base = makeTask(dir, "App-1.0.0.exe", "sha-web", null)
    const task: UpdateInfoFileTask = {
      ...base,
      packager: makeTaskPackager(parsePrivateKey(privateKeyPem)),
      info: {
        ...base.info,
        minimumSystemVersion: "10.0.19041",
        // as produced by createNsisWebDifferentialUpdateInfo: basename path plus the untyped `file` mirror
        packages: {
          x64: { path: "App-1.0.0-x64.nsis.7z", file: "App-1.0.0-x64.nsis.7z", sha512: "p64", size: 5000, blockMapSize: 120 },
          ia32: { path: "App-1.0.0-ia32.nsis.7z", file: "App-1.0.0-ia32.nsis.7z", sha512: "p32", size: 4000, blockMapSize: 100 },
        },
      } as any,
    }
    await writeUpdateInfoFiles([task], makePackager() as any)
    const yml = await readYml(path.join(dir, "latest.yml"))
    expect(yml.minimumSystemVersion).toBe("10.0.19041")
    expect(yml.packages.x64).toMatchObject({ path: "App-1.0.0-x64.nsis.7z", sha512: "p64", size: 5000, blockMapSize: 120 })
    // the parsed YAML (what the updater sees) verifies against the signature computed before serialization
    expect(verifyManifestSignature(yml, publicKeyPem)).toBe(true)
    expect(verifyManifestSignature({ ...yml, packages: { ...yml.packages, x64: { ...yml.packages.x64, sha512: "evil" } } }, publicKeyPem)).toBe(false)
    expect(verifyManifestSignature({ ...yml, packages: { x64: yml.packages.x64 } }, publicKeyPem)).toBe(false)
    expect(verifyManifestSignature({ ...yml, minimumSystemVersion: "6.1.7601" }, publicKeyPem)).toBe(false)
    const { minimumSystemVersion: _dropped, ...withoutMin } = yml
    expect(verifyManifestSignature(withoutMin, publicKeyPem)).toBe(false)
    // cosmetic fields stay editable after signing
    expect(verifyManifestSignature({ ...yml, releaseNotes: "edited later", releaseName: "Renamed", releaseDate: "2099-01-01T00:00:00.000Z" }, publicKeyPem)).toBe(true)
  })
})

// ── win.allowCatalogSignature ────────────────────────────────────────────────

describe("win.allowCatalogSignature", () => {
  function makeWinPackager(allowCatalogSignature: unknown, platform = Platform.WINDOWS): any {
    const packager = makePlatformPackager()
    return { ...packager, platform, platformOptions: { ...packager.platformOptions, allowCatalogSignature } }
  }

  async function createInfos(tmpDir: TmpDir, packager: any, targetName: string, updateInfo?: any): Promise<Array<any>> {
    const dir = await tmpDir.createTempDir()
    const artifactFile = path.join(dir, "App-1.0.0.exe")
    await fsp.writeFile(artifactFile, "fake")
    const event: any = { file: artifactFile, arch: null, packager, target: { name: targetName, outDir: dir }, updateInfo }
    const tasks = await createUpdateInfoTasks(event, [{ provider: "s3", bucket: "test" }] as any)
    return tasks.map(it => it.info)
  }

  const WEB_UPDATE_INFO = { packages: { x64: { path: "App-1.0.0-x64.nsis.7z", sha512: "p64", size: 5000 } } }

  test.for([
    ["nsis", undefined],
    ["nsis-web", WEB_UPDATE_INFO],
  ] as const)("true writes allowCatalogSignature: true into the update info of %s", async ([targetName, updateInfo], { expect, tmpDir }) => {
    const infos = await createInfos(tmpDir, makeWinPackager(true), targetName, updateInfo)
    expect(infos).toHaveLength(1)
    const info = infos[0]
    expect(info.allowCatalogSignature).toBe(true)
    expect(info.files[0].url).toBe("App-1.0.0.exe")
    if (updateInfo != null) {
      expect(info.packages).toEqual(updateInfo.packages)
    }
  })

  test.for([
    ["unset", undefined, Platform.WINDOWS, "nsis"],
    ["false", false, Platform.WINDOWS, "nsis"],
    ["a truthy value that is not true", "yes", Platform.WINDOWS, "nsis-web"],
    ["true for an electronUpdaterAware appx target", true, Platform.WINDOWS, "appx"],
    ["true on another platform", true, Platform.LINUX, "AppImage"],
  ] as const)("is not written when the option is %s", async ([, value, platform, targetName], { expect, tmpDir }) => {
    const infos = await createInfos(tmpDir, makeWinPackager(value, platform), targetName)
    expect(infos).toHaveLength(1)
    expect("allowCatalogSignature" in infos[0]).toBe(false)
  })

  test("is written to latest.yml and covered by the manifest signature", async ({ expect, tmpDir }) => {
    const dir = await tmpDir.createTempDir()
    const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
    const base = makeTask(dir, "App-1.0.0.exe", "sha-nsis", null)
    const task: UpdateInfoFileTask = { ...base, packager: makeTaskPackager(parsePrivateKey(privateKeyPem)), info: { ...base.info, allowCatalogSignature: true } as any }
    await writeUpdateInfoFiles([task], makePackager() as any)
    const yml = await readYml(path.join(dir, "latest.yml"))
    expect(yml.allowCatalogSignature).toBe(true)
    expect(verifyManifestSignature(yml, publicKeyPem)).toBe(true)
    // turning it off (or removing it) after signing invalidates the signature: the manifest has to be signed again
    expect(verifyManifestSignature({ ...yml, allowCatalogSignature: false }, publicKeyPem)).toBe(false)
    const { allowCatalogSignature: _removed, ...withoutField } = yml
    expect(verifyManifestSignature(withoutField, publicKeyPem)).toBe(false)
  })

  test("warns that it has no effect when the update manifest is not signed", async ({ expect, tmpDir }) => {
    const dir = await tmpDir.createTempDir()
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
    try {
      const base = makeTask(dir, "App-1.0.0.exe", "sha-nsis", null)
      await writeUpdateInfoFiles([{ ...base, info: { ...base.info, allowCatalogSignature: true } as any }], makePackager() as any)
      expect((await readYml(path.join(dir, "latest.yml"))).allowCatalogSignature).toBe(true)
      const messages = warn.mock.calls.map(call => String(call[1]))
      expect(messages.filter(it => it.includes("win.allowCatalogSignature has no effect"))).toHaveLength(1)

      warn.mockClear()
      await writeUpdateInfoFiles([makeTask(dir, "App-1.0.0.exe", "sha-nsis", null)], makePackager() as any)
      expect(warn.mock.calls.map(call => String(call[1])).filter(it => it.includes("win.allowCatalogSignature"))).toHaveLength(0)
    } finally {
      warn.mockRestore()
    }
  })
})
