import { type CrossOriginHop, GitlabOptions, GitlabReleaseInfo, HttpError } from "builder-util-runtime"
import { vi } from "vitest"
import { GitLabProvider } from "electron-updater/internal"
import { findFile } from "electron-updater/src/providers/Provider"
import { assertDownloadNotTriggered, getProvider, MOCK_SHA512, mockWebInstallerYaml, mockWebPackageName, mockYaml } from "../helpers/providerTestUtil.js"
import { createMockRequest, createNsisUpdater, trackEvents, writeUpdateConfig } from "../helpers/updaterTestUtil.js"

const MOCK_PROJECT_ID = 99999999
const STABLE_VERSION = "1.1.0"
const STABLE_TAG = `v${STABLE_VERSION}`
const ASSET_BASE = "https://gitlab.com/-/project/99999999/uploads/abc123"

function mockGitlabRelease(version: string, opts: { name?: string; description?: string; extraLinks?: Array<{ name: string; url: string }> } = {}): GitlabReleaseInfo {
  const tag = `v${version}`
  const links = [
    { id: 1, name: "latest.yml", url: `${ASSET_BASE}/latest.yml`, direct_asset_url: `${ASSET_BASE}/latest.yml`, link_type: "other" },
    {
      id: 2,
      name: `my-app-Setup-${version}.exe`,
      url: `${ASSET_BASE}/my-app-Setup-${version}.exe`,
      direct_asset_url: `${ASSET_BASE}/my-app-Setup-${version}.exe`,
      link_type: "package",
    },
    {
      id: 3,
      name: `my-app-Setup-${version}.exe.blockmap`,
      url: `${ASSET_BASE}/my-app-Setup-${version}.exe.blockmap`,
      direct_asset_url: `${ASSET_BASE}/my-app-Setup-${version}.exe.blockmap`,
      link_type: "other",
    },
    ...(opts.extraLinks || []).map((l, i) => ({ id: 10 + i, name: l.name, url: l.url, direct_asset_url: l.url, link_type: "other" })),
  ]
  return {
    name: opts.name ?? `Release ${tag}`,
    tag_name: tag,
    description: opts.description ?? `Release notes for ${version}`,
    created_at: "2024-01-01T00:00:00Z",
    released_at: "2024-01-01T00:00:00Z",
    upcoming_release: false,
    assets: { count: links.length, sources: [], links },
  }
}

async function createGitlabUpdater(requestSpy: ReturnType<typeof createMockRequest>, version = "0.0.1", options: Partial<GitlabOptions> = {}) {
  const updater = await createNsisUpdater(version)
  // Inject per-test mock executor so concurrent tests never share state
  ;(updater as any).httpExecutor = { request: requestSpy }
  updater.autoDownload = false
  updater.updateConfigPath = await writeUpdateConfig<GitlabOptions>({
    provider: "gitlab",
    projectId: MOCK_PROJECT_ID,
    ...options,
  })
  return updater
}

// Two HTTP calls: permalink/latest API → channel YAML
test("stable release - getLatestVersion fetches API then channel file", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy)

  requestSpy.mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION))).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  const result = await updater.checkForUpdates()
  expect(result?.updateInfo.version).toBe(STABLE_VERSION)
  expect(result?.updateInfo).toMatchSnapshot()
})

// First request must go to /projects/{id}/releases/permalink/latest
test("API request URL - uses GitLab releases permalink/latest endpoint", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy)

  requestSpy.mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION))).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  await updater.checkForUpdates()

  const firstCallPath = requestSpy.mock.calls[0][0].path as string
  expect(firstCallPath).toContain(`projects/${MOCK_PROJECT_ID}/releases/permalink/latest`)
})

// API returns null/empty → ERR_UPDATER_NO_PUBLISHED_VERSIONS
test("null API response - throws ERR_UPDATER_NO_PUBLISHED_VERSIONS", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy)

  requestSpy.mockResolvedValueOnce(null)

  await expect(updater.checkForUpdates()).rejects.toMatchObject({ code: "ERR_UPDATER_NO_PUBLISHED_VERSIONS" })
})

// upcoming_release=true → ERR_UPDATER_LATEST_VERSION_NOT_FOUND (scheduled, not yet published)
test("upcoming release - throws ERR_UPDATER_LATEST_VERSION_NOT_FOUND", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy)

  const release = mockGitlabRelease(STABLE_VERSION)
  release.upcoming_release = true
  requestSpy.mockResolvedValueOnce(JSON.stringify(release))

  await expect(updater.checkForUpdates()).rejects.toMatchObject({ code: "ERR_UPDATER_LATEST_VERSION_NOT_FOUND" })
})

// API request failure → ERR_UPDATER_LATEST_VERSION_NOT_FOUND
test("API request failure - throws ERR_UPDATER_LATEST_VERSION_NOT_FOUND", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy)

  requestSpy.mockRejectedValueOnce(new Error("Network failure"))

  await expect(updater.checkForUpdates()).rejects.toMatchObject({ code: "ERR_UPDATER_LATEST_VERSION_NOT_FOUND" })
})

// Channel file absent from release assets → ERR_UPDATER_CHANNEL_FILE_NOT_FOUND
test("missing channel file in assets - throws ERR_UPDATER_CHANNEL_FILE_NOT_FOUND", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy)

  const release = mockGitlabRelease(STABLE_VERSION)
  release.assets.links = release.assets.links.filter(l => l.name !== "latest.yml")

  requestSpy.mockResolvedValueOnce(JSON.stringify(release))

  await expect(updater.checkForUpdates()).rejects.toMatchObject({ code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" })
})

// Channel file asset URL returns 404 → ERR_UPDATER_CHANNEL_FILE_NOT_FOUND
test("channel file 404 - throws ERR_UPDATER_CHANNEL_FILE_NOT_FOUND", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy)

  requestSpy.mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION))).mockRejectedValueOnce(new HttpError(404))

  await expect(updater.checkForUpdates()).rejects.toMatchObject({ code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" })
})

// Custom channel not in assets → falls back to default latest.yml
test("custom channel missing in assets - falls back to latest.yml", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy, "0.0.1", { channel: "beta" })

  requestSpy.mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION))).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  const result = await updater.checkForUpdates()
  expect(result?.updateInfo.version).toBe(STABLE_VERSION)
})

// Private-token auth header sent when options.token is a plain token
test("PRIVATE-TOKEN auth - plain token sent as PRIVATE-TOKEN header", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy, "0.0.1", { token: "glpat-abc123" })

  requestSpy.mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION))).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  await updater.checkForUpdates()

  const firstCallHeaders = requestSpy.mock.calls[0][0].headers as Record<string, string>
  expect(firstCallHeaders["PRIVATE-TOKEN"]).toBe("glpat-abc123")
  expect(firstCallHeaders["authorization"]).toBeUndefined()

  // Channel YAML download (second request) must also use PRIVATE-TOKEN, not authorization
  const secondCallHeaders = requestSpy.mock.calls[1][0].headers as Record<string, string>
  expect(secondCallHeaders["PRIVATE-TOKEN"]).toBe("glpat-abc123")
  expect(secondCallHeaders["authorization"]).toBeUndefined()
})

// SECURITY: a manifest-controlled off-host direct_asset_url must NOT receive the GitLab token
test("token is not forwarded to an off-host direct_asset_url", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy, "0.0.1", { token: "glpat-abc123" })

  const release = mockGitlabRelease(STABLE_VERSION)
  // GitLab returns the raw external URL as direct_asset_url when an asset link has no filepath
  release.assets.links.find(l => l.name === "latest.yml")!.direct_asset_url = "https://attacker.example/collect/latest.yml"

  requestSpy.mockResolvedValueOnce(JSON.stringify(release)).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  await updater.checkForUpdates()

  // API request (same host as the GitLab API) still carries the token
  expect((requestSpy.mock.calls[0][0].headers as Record<string, string>)["PRIVATE-TOKEN"]).toBe("glpat-abc123")

  // channel-file request goes to the attacker host WITHOUT any auth header
  const secondCallHeaders = (requestSpy.mock.calls[1][0].headers as Record<string, string>) ?? {}
  expect(secondCallHeaders["PRIVATE-TOKEN"]).toBeUndefined()
  expect(secondCallHeaders["authorization"]).toBeUndefined()
})

// the app decides with autoUpdater.crossOriginHeaders: a direct_asset_url on its own asset host gets the token when the app keeps it there
test("the token goes to an off-host direct_asset_url only when crossOriginHeaders keeps it for that origin", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy, "0.0.1", { token: "glpat-abc123" })
  const crossOriginHeaders = vi.fn((headerNames: string[], hop: CrossOriginHop) =>
    hop.to.origin === "https://assets.example" ? headerNames.filter(it => it === "private-token") : []
  )
  updater.crossOriginHeaders = crossOriginHeaders

  const release = mockGitlabRelease(STABLE_VERSION)
  release.assets.links.find(l => l.name === "latest.yml")!.direct_asset_url = "https://assets.example/uploads/latest.yml"

  requestSpy.mockResolvedValueOnce(JSON.stringify(release)).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  await updater.checkForUpdates()

  expect(crossOriginHeaders).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining(["private-token"]), {
    from: new URL("https://gitlab.com/api/v4/"),
    to: new URL("https://assets.example/uploads/latest.yml"),
  })
  expect((requestSpy.mock.calls[1][0].headers as Record<string, string>)["PRIVATE-TOKEN"]).toBe("glpat-abc123")
})

// SECURITY: an http:// downgrade of direct_asset_url (even on the same host) must NOT receive the token
test("token is not forwarded when direct_asset_url downgrades to http", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy, "0.0.1", { token: "glpat-abc123" })

  const release = mockGitlabRelease(STABLE_VERSION)
  release.assets.links.find(l => l.name === "latest.yml")!.direct_asset_url = "http://gitlab.com/-/project/99999999/uploads/abc123/latest.yml"

  requestSpy.mockResolvedValueOnce(JSON.stringify(release)).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  await updater.checkForUpdates()

  const secondCallHeaders = (requestSpy.mock.calls[1][0].headers as Record<string, string>) ?? {}
  expect(secondCallHeaders["PRIVATE-TOKEN"]).toBeUndefined()
  expect(secondCallHeaders["authorization"]).toBeUndefined()
})

// SECURITY: the app's credential headers (requestHeaders / addAuthHeader) follow the feed-origin rule on the channel-file request too
test("app credential headers are not forwarded to an off-host direct_asset_url", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy)
  updater.addAuthHeader("Bearer app-token")

  const release = mockGitlabRelease(STABLE_VERSION)
  release.assets.links.find(l => l.name === "latest.yml")!.direct_asset_url = "https://attacker.example/collect/latest.yml"

  requestSpy.mockResolvedValueOnce(JSON.stringify(release)).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  await updater.checkForUpdates()

  // API request (on the feed origin) still carries the app's credentials
  expect((requestSpy.mock.calls[0][0].headers as Record<string, string>)["authorization"]).toBe("Bearer app-token")

  // channel-file request goes to the other host WITHOUT them
  expect(requestSpy.mock.calls[1][0].hostname).toBe("attacker.example")
  const secondCallHeaders = (requestSpy.mock.calls[1][0].headers as Record<string, string>) ?? {}
  expect(secondCallHeaders["authorization"]).toBeUndefined()
})

test("app credential headers are kept on a published (same-origin) direct_asset_url", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy)
  updater.addAuthHeader("Bearer app-token")

  requestSpy.mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION))).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  await updater.checkForUpdates()

  expect(requestSpy.mock.calls[1][0].hostname).toBe("gitlab.com")
  expect((requestSpy.mock.calls[1][0].headers as Record<string, string>)["authorization"]).toBe("Bearer app-token")
})

// Bearer token sent as authorization header when token starts with "Bearer"
test("Bearer auth - token starting with Bearer sent as authorization header", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy, "0.0.1", { token: "Bearer gloas-oauth-token" })

  requestSpy.mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION))).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  await updater.checkForUpdates()

  const firstCallHeaders = requestSpy.mock.calls[0][0].headers as Record<string, string>
  expect(firstCallHeaders["authorization"]).toBe("Bearer gloas-oauth-token")
  expect(firstCallHeaders["PRIVATE-TOKEN"]).toBeUndefined()

  // Channel YAML download (second request) must also use authorization, not PRIVATE-TOKEN
  const secondCallHeaders = requestSpy.mock.calls[1][0].headers as Record<string, string>
  expect(secondCallHeaders["authorization"]).toBe("Bearer gloas-oauth-token")
  expect(secondCallHeaders["PRIVATE-TOKEN"]).toBeUndefined()
})

// No token → no auth headers on the release API request
test("no token - no auth headers on API request", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy)

  requestSpy.mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION))).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  await updater.checkForUpdates()

  const firstCallHeaders = (requestSpy.mock.calls[0][0].headers as Record<string, string>) ?? {}
  expect(firstCallHeaders["PRIVATE-TOKEN"]).toBeUndefined()
  expect(firstCallHeaders["authorization"]).toBeUndefined()
})

// resolveFiles uses the assets Map populated from GitLab release links
test("resolveFiles - maps file URLs from GitLab release assets", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy)

  requestSpy.mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION))).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  const result = await updater.checkForUpdates()
  const provider = getProvider<GitLabProvider>(updater)
  const resolvedFiles = provider.resolveFiles(result?.updateInfo as any)

  expect(resolvedFiles).toHaveLength(1)
  expect(resolvedFiles[0].url.href).toBe(`${ASSET_BASE}/my-app-Setup-${STABLE_VERSION}.exe`)
})

// resolveFiles throws ERR_UPDATER_ASSET_NOT_FOUND when asset is absent from the Map
test("resolveFiles - throws ERR_UPDATER_ASSET_NOT_FOUND for unknown file", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy)

  requestSpy.mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION))).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  await updater.checkForUpdates()
  const provider = getProvider<GitLabProvider>(updater)

  const updateInfoWithMismatch = {
    version: STABLE_VERSION,
    files: [{ url: "unknown-file.exe", sha512: "abc", size: 100 }],
    path: "unknown-file.exe",
    sha512: "abc",
    releaseDate: "2024-01-01T00:00:00.000Z",
    tag: STABLE_TAG,
    assets: new Map<string, string>(),
  }

  expect(() => provider.resolveFiles(updateInfoWithMismatch as any)).toThrow(expect.objectContaining({ code: "ERR_UPDATER_ASSET_NOT_FOUND" }))
})

// normalizeFilename: underscores in asset names are matched to dashes in YAML file URLs
test("resolveFiles - normalizes underscores in asset names to match YAML filenames", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy)

  const release = mockGitlabRelease(STABLE_VERSION)
  const exeLink = release.assets.links.find(l => l.name.endsWith(".exe"))!
  exeLink.name = exeLink.name.replace(/-/g, "_")

  requestSpy.mockResolvedValueOnce(JSON.stringify(release)).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  const result = await updater.checkForUpdates()
  const provider = getProvider<GitLabProvider>(updater)

  const resolvedFiles = provider.resolveFiles(result?.updateInfo as any)
  expect(resolvedFiles).toHaveLength(1)
})

// A release link need not end with the file name (e.g. a package download at `.../-/package_files/<id>/download`): as with the generic
// provider, NsisUpdater gets the installer for the app's arch by its name in latest.yml, not the first one listed
test("findFile - picks the installer for the app's arch by its name when the release links do not end with it", async ({ expect }) => {
  const names = [`my-app-Setup-${STABLE_VERSION}-arm64.exe`, `my-app-Setup-${STABLE_VERSION}.exe`]
  const updater = await createNsisUpdater()
  const provider = new GitLabProvider({ provider: "gitlab", projectId: MOCK_PROJECT_ID }, updater, (updater as any).createProviderRuntimeOptions())
  const files = provider.resolveFiles({
    version: STABLE_VERSION,
    files: names.map(url => ({ url, sha512: MOCK_SHA512, size: 12345678 })),
    path: names[0],
    sha512: MOCK_SHA512,
    releaseDate: "2024-01-01T00:00:00.000Z",
    tag: STABLE_TAG,
    assets: new Map(names.map((name, i) => [name, `https://gitlab.com/acme/my-app/-/package_files/${2001 + i}/download`] as const)),
  })
  const realArch = Object.getOwnPropertyDescriptor(process, "arch")
  Object.defineProperty(process, "arch", { ...realArch, value: "x64" })
  try {
    expect(findFile(files, "exe")?.url.href).toBe("https://gitlab.com/acme/my-app/-/package_files/2002/download")
  } finally {
    if (realArch != null) {
      Object.defineProperty(process, "arch", realArch)
    }
  }
})

describe("nsis-web package", () => {
  const PACKAGE_ASSET_URL = `${ASSET_BASE}/${mockWebPackageName(STABLE_VERSION)}`
  // the release of an nsis-web build: its package uploaded next to the web installer
  const webRelease = () => mockGitlabRelease(STABLE_VERSION, { extraLinks: [{ name: mockWebPackageName(STABLE_VERSION), url: PACKAGE_ASSET_URL }] })

  test("resolveFiles - attaches the package of the app's arch as packageInfo, at its release asset URL", async ({ expect }) => {
    const requestSpy = createMockRequest()
    const updater = await createGitlabUpdater(requestSpy)
    requestSpy.mockResolvedValueOnce(JSON.stringify(webRelease())).mockResolvedValueOnce(mockWebInstallerYaml(STABLE_VERSION))

    const result = await updater.checkForUpdates()
    const [installer] = getProvider<GitLabProvider>(updater).resolveFiles(result?.updateInfo as any)

    expect(installer.url.href).toBe(`${ASSET_BASE}/my-app-Setup-${STABLE_VERSION}.exe`)
    expect(installer.packageInfo).toMatchObject({ path: PACKAGE_ASSET_URL, size: 1234 })
  })

  test("resolveFiles - throws ERR_UPDATER_ASSET_NOT_FOUND when the package is missing from the release", async ({ expect }) => {
    const requestSpy = createMockRequest()
    const updater = await createGitlabUpdater(requestSpy)
    requestSpy.mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION))).mockResolvedValueOnce(mockWebInstallerYaml(STABLE_VERSION))

    const result = await updater.checkForUpdates()

    expect(() => getProvider<GitLabProvider>(updater).resolveFiles(result?.updateInfo as any)).toThrow(
      expect.objectContaining({ code: "ERR_UPDATER_ASSET_NOT_FOUND", message: expect.stringContaining(mockWebPackageName(STABLE_VERSION)) })
    )
  })

  test("downloadUpdate - a web-installer update with a package for the app's arch is downloaded", async ({ expect }) => {
    const requestSpy = createMockRequest()
    const updater = await createGitlabUpdater(requestSpy)
    const stop = new Error("installer download requested")
    const downloadSpy = vi.fn().mockRejectedValue(stop)
    ;(updater as any).httpExecutor = { request: requestSpy, download: downloadSpy }
    updater.disableWebInstaller = false
    updater.disableDifferentialDownload = true
    requestSpy.mockResolvedValueOnce(JSON.stringify(webRelease())).mockResolvedValueOnce(mockWebInstallerYaml(STABLE_VERSION))

    await updater.checkForUpdates()

    // rejected by the installer download, not before it with ERR_UPDATER_NO_WEB_PACKAGE_FOR_ARCH
    await expect(updater.downloadUpdate()).rejects.toBe(stop)
    expect(downloadSpy.mock.calls[0][0].href).toBe(`${ASSET_BASE}/my-app-Setup-${STABLE_VERSION}.exe`)
  })
})

// releaseName pulled from GitLab release when absent from YAML
test("releaseName - populated from GitLab release name when absent from YAML", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy)

  requestSpy.mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION, { name: "My App v1.1.0 GA Release" }))).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  const result = await updater.checkForUpdates()
  expect(result?.updateInfo.releaseName).toBe("My App v1.1.0 GA Release")
})

// releaseNotes pulled from GitLab release description when absent from YAML
test("releaseNotes - populated from GitLab release description when absent from YAML", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy)

  requestSpy
    .mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION, { description: "## What's new\n- Fixed bug X" })))
    .mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  const result = await updater.checkForUpdates()
  expect(result?.updateInfo.releaseNotes).toBe("## What's new\n- Fixed bug X")
})

// autoDownload=false → downloadPromise null, only checking + available events
test("autoDownload=false - does not trigger download", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy)
  updater.autoDownload = false

  requestSpy.mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION))).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  const actualEvents = trackEvents(updater)
  const result = await updater.checkForUpdates()

  assertDownloadNotTriggered(expect, result, actualEvents)
})

// getBlockMapFiles with uploadTarget=generic_package uses the default Provider strategy:
// derive both blockmap URLs from the base download URL
test("getBlockMapFiles - generic_package derives blockmap URLs from the base URL", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy, "1.0.0", { uploadTarget: "generic_package" })

  requestSpy.mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION))).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  await updater.checkForUpdates()
  const provider = getProvider<GitLabProvider>(updater)

  const baseUrl = new URL("https://gitlab.com/my-app-Setup-1.1.0.exe")
  const blockMapUrls = await provider.getBlockMapFiles(baseUrl, "1.0.0", STABLE_VERSION)

  expect(blockMapUrls).toHaveLength(2)
  expect(blockMapUrls[0].href).toBe("https://gitlab.com/my-app-Setup-1.0.0.exe.blockmap")
  expect(blockMapUrls[1].href).toBe(`https://gitlab.com/my-app-Setup-${STABLE_VERSION}.exe.blockmap`)
})

// getBlockMapFiles with uploadTarget=project_upload resolves blockmap URLs from the release assets
// of each version (the new one comes from the cached latest release, the old one is fetched by tag)
test("getBlockMapFiles - project_upload resolves blockmap URLs from release assets", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy, "1.0.0", { uploadTarget: "project_upload" })

  requestSpy
    .mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION)))
    .mockResolvedValueOnce(mockYaml(STABLE_VERSION))
    // fetchReleaseInfoByVersion("1.0.0") — the old release carries its own uploaded blockmap asset
    .mockResolvedValueOnce(JSON.stringify(mockGitlabRelease("1.0.0")))

  await updater.checkForUpdates()
  const provider = getProvider<GitLabProvider>(updater)

  const baseUrl = new URL(`${ASSET_BASE}/my-app-Setup-${STABLE_VERSION}.exe`)
  const blockMapUrls = await provider.getBlockMapFiles(baseUrl, "1.0.0", STABLE_VERSION)

  expect(blockMapUrls).toHaveLength(2)
  expect(blockMapUrls[0].href).toBe(`${ASSET_BASE}/my-app-Setup-1.0.0.exe.blockmap`)
  expect(blockMapUrls[1].href).toBe(`${ASSET_BASE}/my-app-Setup-${STABLE_VERSION}.exe.blockmap`)
})

// project_upload: a release without an uploaded blockmap asset must fail loudly so the differential
// downloader can fall back to a full download
test("getBlockMapFiles - project_upload throws ERR_UPDATER_BLOCKMAP_FILE_NOT_FOUND when asset is missing", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy, "1.0.0", { uploadTarget: "project_upload" })

  const oldReleaseWithoutBlockMap = mockGitlabRelease("1.0.0")
  oldReleaseWithoutBlockMap.assets.links = oldReleaseWithoutBlockMap.assets.links.filter(l => !l.name.endsWith(".blockmap"))

  requestSpy
    .mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION)))
    .mockResolvedValueOnce(mockYaml(STABLE_VERSION))
    .mockResolvedValueOnce(JSON.stringify(oldReleaseWithoutBlockMap))

  await updater.checkForUpdates()
  const provider = getProvider<GitLabProvider>(updater)

  const baseUrl = new URL(`${ASSET_BASE}/my-app-Setup-${STABLE_VERSION}.exe`)
  await expect(provider.getBlockMapFiles(baseUrl, "1.0.0", STABLE_VERSION)).rejects.toMatchObject({ code: "ERR_UPDATER_BLOCKMAP_FILE_NOT_FOUND" })
})

// electron-builder publishes both upload targets on options.host, the feedBaseUrl origin (project_upload:
// https://<host>/-/project/<id>/uploads/…, generic_package: https://<host>/api/v4/projects/<id>/packages/generic/…),
// so their downloads keep the app's request headers; an asset link on another host does not get the credential ones
test("feedBaseUrl - published asset URLs keep the request headers, an asset on another host does not", async ({ expect }) => {
  const requestSpy = createMockRequest()
  const updater = await createGitlabUpdater(requestSpy)
  updater.addAuthHeader("Bearer app-token")

  requestSpy.mockResolvedValueOnce(JSON.stringify(mockGitlabRelease(STABLE_VERSION))).mockResolvedValueOnce(mockYaml(STABLE_VERSION))

  const result = await updater.checkForUpdates()
  const provider = getProvider<GitLabProvider>(updater)
  const downloadUpdateOptions = { updateInfoAndProvider: { info: result!.updateInfo, provider }, requestHeaders: (updater as any).computeRequestHeaders(provider) }
  const headersFor = (url: URL) => (updater as any).downloadRequestHeaders(url, downloadUpdateOptions)

  expect(provider.feedBaseUrl.href).toBe("https://gitlab.com/api/v4/")
  const [projectUploadFile] = provider.resolveFiles(result!.updateInfo as any)
  expect(projectUploadFile.url.href).toBe(`${ASSET_BASE}/my-app-Setup-${STABLE_VERSION}.exe`)
  expect(headersFor(projectUploadFile.url)).toHaveProperty("authorization", "Bearer app-token")
  const genericPackageUrl = new URL(`https://gitlab.com/api/v4/projects/${MOCK_PROJECT_ID}/packages/generic/releases/${STABLE_VERSION}/my-app-Setup-${STABLE_VERSION}.exe`)
  expect(headersFor(genericPackageUrl)).toHaveProperty("authorization", "Bearer app-token")
  expect(headersFor(new URL(`https://cdn.example.net/my-app-Setup-${STABLE_VERSION}.exe`))).not.toHaveProperty("authorization")
})
