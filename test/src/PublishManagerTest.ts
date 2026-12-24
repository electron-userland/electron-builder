import { isR2FeedSupported, mayRejectR2Feed } from "app-builder-lib/src/util/electronUpdaterCompatibility"
import { getS3LikeProviderBaseUrl, R2Options } from "builder-util-runtime"
import { Arch, Platform } from "electron-builder"
import fsExtra from "fs-extra"
import { load } from "js-yaml"
import * as path from "path"
import { generateUpdateSigningKeypair } from "builder-util"
import { afterEach, vi } from "vitest"
import { app, appThrows, modifyPackageJson } from "./helpers/packTester.js"

// This test reads app-update.yml out of the assembled .app (written by afterPack), so it stops before the zip target is
// built. The tests that need the built artifacts — latest-mac.yml / latest-linux.yml per provider, publish upload
// paths, artifact names, the deb for a custom provider — and the "reported once" repo-detection tests (they prove the
// report is deduplicated across the per-target/per-arch getResolvedPublishConfig calls, so the zip target must run)
// live in PublishManager.e2e.ts.

function r2Publisher(publishAutoUpdate = true): R2Options {
  return {
    provider: "r2",
    bucket: "my-r2-bucket",
    accountId: "abcdef1234567890abcdef1234567890",
    publicUrl: "https://pub-abcdef1234567890abcdef1234567890.r2.dev",
    publishAutoUpdate,
  }
}

// app-update.yml is generated from the FIRST publisher; electron-updater reads it on end-user
// machines and derives the download URL from it, so it must carry provider: r2, the publicUrl
// and the channel exactly as configured (for a range of electron-updater 7 and later).
test.ifNotWindows("r2 as first publisher writes provider r2 to app-update.yml", ({ expect }) =>
  app(
    expect,
    {
      targets: Platform.MAC.createTarget("zip", Arch.x64),
      config: {
        mac: {
          electronUpdaterCompatibility: ">=7",
        },
        publish: [{ ...r2Publisher(), channel: "beta" }],
      },
    },
    {
      // app-update.yml is written into the .app by afterPack — the zip target only has to be configured, not built
      afterPackTestHook: async () => true,
      packed: async context => {
        const updateConfig = load(await fsExtra.readFile(path.join(context.getResources(Platform.MAC, Arch.x64), "app-update.yml"), "utf-8")) as any
        expect(updateConfig.provider).toBe("r2")
        expect(updateConfig.publicUrl).toBe("https://pub-abcdef1234567890abcdef1234567890.r2.dev")
        expect(updateConfig.channel).toBe("beta")
        // electron-updater derives the download base URL from app-update.yml via getS3LikeProviderBaseUrl
        expect(getS3LikeProviderBaseUrl(updateConfig)).toBe("https://pub-abcdef1234567890abcdef1234567890.r2.dev")
      },
    }
  )
)

// electron-updater before 7 rejects provider: r2, so for a range that includes it app-update.yml has the generic feed that
// electron-updater 7 reads provider: r2 as: the publicUrl, without multiple range requests.
test.ifNotWindows("r2 as first publisher writes a generic feed on its publicUrl to app-update.yml for electron-updater before 7", ({ expect }) =>
  app(
    expect,
    {
      targets: Platform.MAC.createTarget("zip", Arch.x64),
      config: {
        mac: {
          electronUpdaterCompatibility: ">=6",
        },
        publish: [{ ...r2Publisher(), channel: "beta" }],
      },
    },
    {
      afterPackTestHook: async () => true,
      packed: async context => {
        const updateConfig = load(await fsExtra.readFile(path.join(context.getResources(Platform.MAC, Arch.x64), "app-update.yml"), "utf-8")) as any
        expect(updateConfig.provider).toBe("generic")
        expect(updateConfig.url).toBe("https://pub-abcdef1234567890abcdef1234567890.r2.dev")
        expect(updateConfig.channel).toBe("beta")
        expect(updateConfig.useMultipleRangeRequest).toBe(false)
        expect(updateConfig.bucket).toBeUndefined()
        expect(updateConfig.accountId).toBeUndefined()
        expect(updateConfig.publicUrl).toBeUndefined()
      },
    }
  )
)

// ">=7" admits an app on electron-updater 7.0.0-alpha.0 to 7.0.0-alpha.4 (the build check coerces its version), which rejects provider: r2 too
test.ifNotWindows("r2 as first publisher writes a generic feed to app-update.yml for an app on an electron-updater 7 prerelease before r2", ({ expect }) =>
  app(
    expect,
    {
      targets: Platform.MAC.createTarget("zip", Arch.x64),
      config: {
        // electron-updater 7.0.0-alpha.4 cannot read the binary block map either
        blockmap: "v2",
        mac: {
          electronUpdaterCompatibility: ">=7",
        },
        publish: [{ ...r2Publisher(), channel: "beta" }],
      },
    },
    {
      // declared and "installed" after the fixture install, so that the package manager does not fetch it
      projectDirCreated: projectDir => () =>
        Promise.all([
          modifyPackageJson(projectDir, data => {
            data.devDependencies = { ...data.devDependencies, "electron-updater": "7.0.0-alpha.4" }
          }),
          fsExtra.outputJson(path.join(projectDir, "node_modules", "electron-updater", "package.json"), { name: "electron-updater", version: "7.0.0-alpha.4" }),
        ]),
      afterPackTestHook: async () => true,
      packed: async context => {
        const updateConfig = load(await fsExtra.readFile(path.join(context.getResources(Platform.MAC, Arch.x64), "app-update.yml"), "utf-8")) as any
        expect(updateConfig.provider).toBe("generic")
        expect(updateConfig.url).toBe("https://pub-abcdef1234567890abcdef1234567890.r2.dev")
        expect(updateConfig.channel).toBe("beta")
        expect(updateConfig.useMultipleRangeRequest).toBe(false)
      },
    }
  )
)

test("isR2FeedSupported is true only for a range of electron-updater 7 and later", ({ expect }) => {
  expect(isR2FeedSupported(">=7")).toBe(true)
  for (const range of [">=6", ">=2.16", ">=1.0.0"]) {
    expect(isR2FeedSupported(range), range).toBe(false)
  }
})

test("mayRejectR2Feed is true only for an app electron-updater that may be a release before 7.0.0-alpha.5", ({ expect }) => {
  const may = (version: string, isUnresolvable = false) => mayRejectR2Feed({ version, isUnresolvable })
  for (const version of ["6.8.3", "7.0.0-alpha.0", "7.0.0-alpha.4", "^7.0.0-alpha.0", ">=6"]) {
    expect(may(version), version).toBe(true)
  }
  for (const version of ["7.0.0-alpha.5", "^7.0.0-alpha.5", "7.0.0", "^7.0.0", "next"]) {
    expect(may(version), version).toBe(false)
  }
  expect(may("catalog:", true)).toBe(false)
})

// ── the update-manifest signing requirement, end to end ──────────────────────
// `updateManifest: null` rather than omitting the key: assertPack defaults an ABSENT updateManifest to `false`
// so the fixture suites keep asserting unsigned manifests, and `null` is explicitly not an opt-out.
// A generic provider needs no credentials, so getPublishConfigs cannot fail first and mask the real error.
const genericPublish = { provider: "generic", url: "https://example.com/updates" } as const

// `publish: "always"` alone does not make a publishing build on CI: PublishManager downgrades any build that
// isPullRequest() detects (GITHUB_BASE_REF is set on GitHub Actions pull_request runs) to non-publishing, and the
// signing requirement then only warns. The macOS shards run on the host with GITHUB_BASE_REF set; the Linux shards run
// in docker without it - so without this the build only threw on Linux. PUBLISH_FOR_PULL_REQUEST forces the
// publishing path, and clearing the signing-key env vars keeps a developer's exported key from satisfying the requirement.
function stubPublishingBuildEnv() {
  vi.stubEnv("PUBLISH_FOR_PULL_REQUEST", "true")
  vi.stubEnv("ELECTRON_BUILDER_UPDATE_SIGN_KEY", undefined)
  vi.stubEnv("ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE", undefined)
}

afterEach(() => {
  vi.unstubAllEnvs()
})

test.ifNotWindows("publishing without a signing key fails with an actionable error", ({ expect }) => {
  stubPublishingBuildEnv()
  return appThrows(
    expect,
    {
      targets: Platform.MAC.createTarget("zip", Arch.x64),
      config: { updateManifest: null, publish: [genericPublish] },
    },
    { publish: "always", afterPackTestHook: async () => true },
    error => {
      expect(error.message).toContain("auto-update manifests must be signed")
      expect(error.message).toContain("electron-builder create-update-key")
      expect(error.message).toContain("`updateManifest: false`")
    }
  )
})

test.ifNotWindows("a configured signing key embeds the derived public key into app-update.yml", ({ expect }) => {
  stubPublishingBuildEnv()
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
  return app(
    expect,
    {
      targets: Platform.MAC.createTarget("zip", Arch.x64),
      config: { updateManifest: { signingKey: privateKeyPem }, publish: [genericPublish] },
    },
    {
      publish: "always",
      afterPackTestHook: async () => true,
      packed: async context => {
        const updateConfig = load(await fsExtra.readFile(path.join(context.getResources(Platform.MAC, Arch.x64), "app-update.yml"), "utf-8")) as any
        expect(updateConfig.updateManifestPublicKey).toBe(publicKeyPem)
      },
    }
  )
})

test.ifNotWindows("a base64 ELECTRON_BUILDER_UPDATE_SIGN_KEY bundle embeds every derived public key into app-update.yml", ({ expect }) => {
  stubPublishingBuildEnv()
  const a = generateUpdateSigningKeypair()
  const b = generateUpdateSigningKeypair()
  // what `cat a.pem b.pem | base64 | tr -d '\n'` puts into the CI secret
  vi.stubEnv("ELECTRON_BUILDER_UPDATE_SIGN_KEY", Buffer.from(`${a.privateKeyPem}\n${b.privateKeyPem}\n`).toString("base64"))
  return app(
    expect,
    {
      targets: Platform.MAC.createTarget("zip", Arch.x64),
      config: { updateManifest: null, publish: [genericPublish] },
    },
    {
      publish: "always",
      afterPackTestHook: async () => true,
      packed: async context => {
        const updateConfig = load(await fsExtra.readFile(path.join(context.getResources(Platform.MAC, Arch.x64), "app-update.yml"), "utf-8")) as any
        expect(updateConfig.updateManifestPublicKey).toEqual([a.publicKeyPem, b.publicKeyPem])
      },
    }
  )
})

test.ifNotWindows("updateManifest: false publishes unsigned manifests without failing", ({ expect }) => {
  stubPublishingBuildEnv()
  return app(
    expect,
    {
      targets: Platform.MAC.createTarget("zip", Arch.x64),
      config: { updateManifest: false, publish: [genericPublish] },
    },
    {
      publish: "always",
      afterPackTestHook: async () => true,
      packed: async context => {
        const updateConfig = load(await fsExtra.readFile(path.join(context.getResources(Platform.MAC, Arch.x64), "app-update.yml"), "utf-8")) as any
        expect(updateConfig.updateManifestPublicKey).toBeUndefined()
      },
    }
  )
})
