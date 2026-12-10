import { afterEach, describe, vi } from "vitest"

vi.mock("builder-util", async () => ({
  ...(await vi.importActual<typeof import("builder-util")>("builder-util")),
  resolveEnvToolsetPath: vi.fn().mockResolvedValue(null),
}))
vi.mock("app-builder-lib/src/util/electronGet", async () => ({
  ...(await vi.importActual<typeof import("app-builder-lib/src/util/electronGet")>("app-builder-lib/src/util/electronGet")),
  downloadBuilderToolset: vi.fn(),
}))
vi.mock("app-builder-lib/src/binDownload", async () => ({
  ...(await vi.importActual<typeof import("app-builder-lib/src/binDownload")>("app-builder-lib/src/binDownload")),
  getBinFromCustomLoc: vi.fn(),
}))

import { getBinFromCustomLoc } from "app-builder-lib/src/binDownload"
import { getMakeNsisPath } from "app-builder-lib/src/toolsets/windows"
import { downloadBuilderToolset } from "app-builder-lib/src/util/electronGet"
import * as path from "path"

const originalPlatform = process.platform
function setPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { value: platform, configurable: true })
}

afterEach(() => {
  setPlatform(originalPlatform)
  vi.clearAllMocks()
})

describe("toolsets.nsis makensis entrypoint", { concurrent: false }, () => {
  test('on Windows, "1.2.1" launches the bundled compiler directly with NSISDIR set', async ({ expect }) => {
    vi.mocked(downloadBuilderToolset).mockResolvedValueOnce("/fake/nsis-bundle")
    setPlatform("win32")
    const makensis = await getMakeNsisPath("1.2.1")

    // the 1.x bundle keeps the official NSIS layout, where windows/makensis.exe is only a launcher stub
    const nsisDir = path.resolve("/fake/nsis-bundle", "windows")
    expect(makensis).toEqual({ path: path.join(nsisDir, "Bin", "makensis.exe"), env: { NSISDIR: nsisDir } })
    expect(vi.mocked(downloadBuilderToolset).mock.calls.at(-1)![0]).toMatchObject({ releaseName: "nsis@1.2.1", filenameWithExt: "nsis-bundle-3.12.tar.gz" })
  })

  test.for(["linux", "darwin"] as const)('on %s, "1.2.1" still uses the bundle entrypoint script', async (platform, { expect }) => {
    vi.mocked(downloadBuilderToolset).mockResolvedValueOnce("/fake/nsis-bundle")
    setPlatform(platform)
    const makensis = await getMakeNsisPath("1.2.1")

    expect(makensis).toEqual({ path: path.resolve("/fake/nsis-bundle", "makensis") })
  })

  test('on Windows, a custom binary with "1.2.1" still runs through its makensis.cmd', async ({ expect }) => {
    vi.mocked(getBinFromCustomLoc).mockResolvedValueOnce("/fake/custom-nsis")
    setPlatform("win32")
    const makensis = await getMakeNsisPath("1.2.1", { url: "https://example.com/nsis.7z", checksum: "abcdef0123456789" })

    expect(makensis).toEqual({ path: path.resolve("/fake/custom-nsis", "makensis.cmd") })
    expect(downloadBuilderToolset).not.toHaveBeenCalled()
  })

  test("on Windows, the legacy default bundle is unchanged", async ({ expect }) => {
    vi.mocked(downloadBuilderToolset).mockResolvedValueOnce("/fake/legacy-nsis")
    setPlatform("win32")
    const makensis = await getMakeNsisPath(undefined)

    expect(makensis).toEqual({ path: path.resolve("/fake/legacy-nsis", "Bin", "makensis.exe"), env: { NSISDIR: "/fake/legacy-nsis" } })
  })
})
