import { serializeToYaml } from "builder-util"
import { createHash } from "crypto"
import { DebUpdater } from "electron-updater"
import { readFile, writeFile } from "fs/promises"
import * as path from "path"
import { expect, test } from "vitest"
import { TestAppAdapter } from "../helpers/TestAppAdapter"
import { createLocalServer } from "../helpers/launchAppCrossPlatform"
import { gzippedBlockMapOf, httpExecutor, writeUpdateConfig } from "../helpers/updaterTestUtil"

const sha512 = (bytes: Buffer) => createHash("sha512").update(bytes).digest("base64")

test("DebUpdater seeds its cache, reuses unchanged blocks, and falls back for broken and legacy feeds", async ({ tmpDir }) => {
  const root = await tmpDir.createTempDir()
  const cache = await tmpDir.createTempDir()
  const feed = await createLocalServer(root)
  const config = await writeUpdateConfig({ provider: "generic", url: feed.url, useMultipleRangeRequest: false })
  try {
    async function update(release: number, map: "valid" | "broken" | "absent", expectedStatus: 200 | 206, disabled = false) {
      const version = `1.0.${release}`
      const data = Buffer.concat([Buffer.alloc(8192, 1), Buffer.alloc(4096, 40 + release), Buffer.alloc(4096, 2)])
      const blockMap = gzippedBlockMapOf(data, 4096)
      const name = `test-${version}.deb`
      const file = { url: name, size: data.length, sha512: sha512(data), blockMapSha512: map === "absent" ? undefined : sha512(blockMap) }
      const manifest = serializeToYaml({ version, files: [file], path: name, sha512: file.sha512, releaseDate: "2026-01-01T00:00:00Z" })
      const arch = process.env.TEST_UPDATER_ARCH || process.arch
      for (const channel of new Set(["latest", "latest-mac", arch === "x64" ? "latest-linux" : `latest-linux-${arch}`])) {
        await writeFile(path.join(root, channel + ".yml"), manifest)
      }
      await writeFile(path.join(root, name), data)
      if (map !== "absent") {
        await writeFile(path.join(root, name + ".blockmap"), map === "broken" ? Buffer.from("broken") : blockMap)
      }

      const updater = new DebUpdater(null, new TestAppAdapter(`1.0.${release - 1}`, cache))
      ;(updater as any).httpExecutor = httpExecutor
      updater.crossOriginHeaders = () => []
      updater.updateConfigPath = config
      updater.autoInstallEvent = "manual"
      updater.disableDifferentialDownload = disabled
      updater.logger = null
      feed.clearRequests()
      const check = await updater.checkForUpdates()
      const downloaded = await check!.downloadPromise!
      expect(await readFile(downloaded.updateFile)).toEqual(data)
      await feed.settled()
      const requests = feed.requests.filter(it => it.pathname === "/" + name)
      expect(requests.map(it => it.status)).toEqual([expectedStatus])
      expect(feed.requests.some(it => it.pathname.endsWith(".blockmap"))).toBe(map !== "absent" && !disabled)
    }
    await update(1, "valid", 200)
    await update(2, "valid", 206)
    await update(3, "broken", 200)
    await update(4, "absent", 200)
    await update(5, "valid", 200, true)
  } finally {
    feed.server.closeAllConnections()
    await new Promise<void>(resolve => feed.server.close(() => resolve()))
  }
})
