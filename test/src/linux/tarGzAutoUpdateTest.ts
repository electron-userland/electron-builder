import { vi } from "vitest"

// the pack-level publish configuration needs a real project: stand in for it (null: no `publish`)
const publishConfig = vi.hoisted(() => ({ value: { provider: "generic", url: "https://example.com/updates" } as Record<string, string> | null }))
vi.mock("app-builder-lib/src/publish/PublishManager", async importOriginal => {
  const actual = await importOriginal<typeof import("app-builder-lib/src/publish/PublishManager")>()
  return { ...actual, getPackAppUpdatePublishConfiguration: async () => publishConfig.value }
})

import { Platform } from "app-builder-lib"
import { LinuxPackager } from "app-builder-lib/src/linuxPackager"
import { ArchiveTarget } from "app-builder-lib/src/targets/ArchiveTarget"
import { isTarGzUpdaterSupported } from "app-builder-lib/src/util/electronUpdaterCompatibility"
import { Arch } from "builder-util"
import { execFileSync } from "child_process"
import { tarGzInstallContentError } from "electron-updater/src/TarGzUpdater"
import { readFileSync } from "fs"
import { mkdir, readFile, stat, symlink, writeFile } from "fs/promises"
import * as path from "path"
import type { TmpDir } from "temp-file"

interface ArchivedEntry {
  readonly path: string
  readonly content: string
}

/** The entries of a tar.gz archive in order (duplicates included), with the content of each file as extracted. */
function archivedEntries(file: string, extractDir: string): Array<ArchivedEntry> {
  const paths = execFileSync("tar", ["-tzf", file], { encoding: "utf8" })
    .split("\n")
    .filter(it => it.length !== 0)
  execFileSync("tar", ["-xzf", file, "-C", extractDir])
  return paths.map(it => ({ path: it, content: it.endsWith("/") ? "" : readFileSync(path.join(extractDir, it), "utf8") }))
}

/** Builds the tar.gz target of a stand-in Linux packager from an app dir whose resources already hold a package type of another target. */
async function buildTarGz(tmpDir: TmpDir, isWriteUpdateInfo: boolean, artifactName = "testapp-1.0.1.tar.gz") {
  const root = await tmpDir.getTempDir({ prefix: "tar-gz-target" })
  const appOutDir = path.join(root, "linux-unpacked")
  const outDir = path.join(root, "dist")
  await mkdir(path.join(appOutDir, "resources"), { recursive: true })
  await mkdir(outDir)
  await writeFile(path.join(appOutDir, "TestApp"), "app")
  await writeFile(path.join(appOutDir, "resources", "package-type"), "deb")
  await writeFile(path.join(appOutDir, "resources", "app-update.yml"), "provider: other\n")
  await writeFile(path.join(appOutDir, "resources", "package-files.json"), "stale")
  await mkdir(path.join(appOutDir, "locales"))
  await symlink("TestApp", path.join(appOutDir, "link"))

  const completed: Array<{ isWriteUpdateInfo: boolean; updateInfo: any }> = []
  const packager: any = {
    config: {},
    platform: Platform.LINUX,
    platformOptions: {},
    packagerOptions: {},
    compression: "store",
    tempDirManager: tmpDir,
    buildResourcesDir: path.join(root, "build"),
    pendingPackWork: new Map(),
    expandArtifactNamePattern: () => artifactName,
    computeSafeArtifactName: () => null,
    getResourcesDir: (dir: string) => path.join(dir, "resources"),
    getPackTargets: () => undefined,
    emitArtifactBuildStarted: async () => undefined,
    emitArtifactBuildCompleted: async (event: { isWriteUpdateInfo: boolean; updateInfo: any }) => {
      completed.push(event)
    },
  }
  const target = new ArchiveTarget("tar.gz", outDir, packager, isWriteUpdateInfo)
  await target.build(appOutDir, Arch.x64)
  await target.finishBuild()
  const extractDir = path.join(root, "extracted")
  await mkdir(extractDir)
  const file = path.join(outDir, artifactName)
  const entries = archivedEntries(file, extractDir)
  return {
    appOutDir,
    completed,
    entries,
    size: (await stat(file)).size,
    installRoot: path.join(extractDir, "testapp-1.0.1"),
    resource: (name: string) => entries.filter(it => it.path === `testapp-1.0.1/resources/${name}`),
  }
}

describe.ifLinux("tar.gz auto-update target", () => {
  test("puts its own package type and app-update.yml into the archive, once each, and leaves the shared app dir alone", async ({ tmpDir, expect }) => {
    publishConfig.value = { provider: "generic", url: "https://example.com/updates" }
    const { appOutDir, completed, entries, size, resource } = await buildTarGz(tmpDir, true)
    expect(resource("package-type")).toEqual([{ path: "testapp-1.0.1/resources/package-type", content: "tar.gz" }])
    expect(resource("app-update.yml")).toHaveLength(1)
    expect(resource("app-update.yml")[0].content).toContain("url: https://example.com/updates")
    expect(entries.map(it => it.path)).toContain("testapp-1.0.1/TestApp")
    // another target of the pack (an AppImage, a zip) must not ship this package type
    expect(await readFile(path.join(appOutDir, "resources", "package-type"), "utf8")).toBe("deb")
    // the size limits the download
    expect(completed).toEqual([expect.objectContaining({ isWriteUpdateInfo: true, updateInfo: { size, sha512: expect.any(String) } })])
  })

  test("lists everything in the archive, so that the updater takes the install for the app's own folder", async ({ tmpDir, expect }) => {
    publishConfig.value = { provider: "generic", url: "https://example.com/updates" }
    const { appOutDir, installRoot, resource } = await buildTarGz(tmpDir, true)
    expect(resource("package-files.json").map(it => JSON.parse(it.content))).toEqual([
      ["TestApp", "link", "locales", "resources", "resources/app-update.yml", "resources/package-files.json", "resources/package-type"],
    ])
    expect(await readFile(path.join(appOutDir, "resources", "package-files.json"), "utf8")).toBe("stale")
    expect(tarGzInstallContentError(installRoot)).toBeNull()
    await writeFile(path.join(installRoot, "mine"), "")
    expect(tarGzInstallContentError(installRoot)?.message).toContain("not the app's: mine")
  })

  test("adds nothing without publish", async ({ tmpDir, expect }) => {
    publishConfig.value = null
    const { resource } = await buildTarGz(tmpDir, true)
    expect(resource("package-type")).toEqual([{ path: "testapp-1.0.1/resources/package-type", content: "deb" }])
    expect(resource("app-update.yml")[0].content).toBe("provider: other\n")
    expect(resource("package-files.json")[0].content).toBe("stale")
  })

  test("rejects an artifactName the updater would not find", async ({ tmpDir, expect }) => {
    publishConfig.value = { provider: "generic", url: "https://example.com/updates" }
    await expect(buildTarGz(tmpDir, true, "testapp-1.0.1.tgz")).rejects.toThrow('has to end with ".tar.gz", but it is "testapp-1.0.1.tgz"')
  })

  test("is unchanged without linux.tarGzAutoUpdate", async ({ tmpDir, expect }) => {
    publishConfig.value = { provider: "generic", url: "https://example.com/updates" }
    const { completed, resource } = await buildTarGz(tmpDir, false)
    expect(resource("package-type")).toEqual([{ path: "testapp-1.0.1/resources/package-type", content: "deb" }])
    expect(completed.map(it => it.isWriteUpdateInfo)).toEqual([false])
  })
})

describe("linux.tarGzAutoUpdate", () => {
  test.for([
    { range: ">=7", supported: true },
    { range: "7.x", supported: true },
    { range: "^7.0.0", supported: true },
    { range: ">=7.0.0", supported: true },
    { range: ">=7.0.0-alpha.18", supported: true },
    // names a prerelease without the TarGzUpdater
    { range: ">=7.0.0-alpha.17", supported: false },
    { range: ">=6", supported: false },
    { range: ">=2.16", supported: false },
  ])("electronUpdaterCompatibility $range: TarGzUpdater supported = $supported", ({ range, supported }, { expect }) => {
    expect(isTarGzUpdaterSupported(range)).toBe(supported)
  })

  function createdTarget(platformOptions: Record<string, unknown>, config: Record<string, unknown> = {}) {
    const created: Array<any> = []
    const packager = { platformSpecificBuildOptions: platformOptions, config }
    LinuxPackager.prototype.createTargets.call(packager, ["tar.gz"], (_name: string, factory: (outDir: string) => any) => {
      created.push(factory("/out"))
    })
    return created[0]
  }

  test.for([
    { name: "opted in, the default range", platformOptions: { tarGzAutoUpdate: true }, config: {}, writesUpdateInfo: true },
    {
      name: "opted in, a range with the TarGzUpdater",
      platformOptions: { tarGzAutoUpdate: true },
      config: { electronUpdaterCompatibility: ">=7.0.0-alpha.18" },
      writesUpdateInfo: true,
    },
    { name: "opted in, a range with older updaters", platformOptions: { tarGzAutoUpdate: true }, config: { electronUpdaterCompatibility: ">=6" }, writesUpdateInfo: false },
    {
      name: "opted in, linux range overrides the root one",
      platformOptions: { tarGzAutoUpdate: true, electronUpdaterCompatibility: ">=7.0.0" },
      config: { electronUpdaterCompatibility: ">=6" },
      writesUpdateInfo: true,
    },
    { name: "not opted in", platformOptions: {}, config: {}, writesUpdateInfo: false },
  ])("tar.gz target writes update info: $name", ({ platformOptions, config, writesUpdateInfo }, { expect }) => {
    expect(createdTarget(platformOptions, config).writesUpdateInfo).toBe(writesUpdateInfo)
  })
})
