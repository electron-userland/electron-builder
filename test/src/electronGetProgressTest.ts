import { downloadElectronArtifactZip } from "app-builder-lib/src/util/electronGet"
import { log } from "builder-util"
import { writeFile } from "fs/promises"
import * as path from "path"
import { type Mock, vi } from "vitest"

// @electron/get as electronGet.ts imports it (app-builder-lib's own dependency, so it is reached by path), with `downloadArtifact` a spy
const electronGet = vi.hoisted(() => ({ downloadArtifact: null as Mock | null }))
vi.mock("../../packages/app-builder-lib/node_modules/@electron/get", async importOriginal => {
  const actual: any = await importOriginal()
  const downloadArtifact = vi.fn()
  electronGet.downloadArtifact = downloadArtifact
  return { ...actual, downloadArtifact }
})

test("a download logs its progress in 25% steps when stdout is not a terminal (CI logs)", async ({ expect, tmpDir }) => {
  const dir = await tmpDir.createTempDir({ prefix: "download-progress" })
  const artifact = path.join(dir, "electron.zip")
  await writeFile(artifact, "zip")
  // what @electron/get reports while it downloads 2 MB: a progress callback for every chunk, about 1% at a time
  electronGet.downloadArtifact!.mockImplementation(async (details: any) => {
    const total = 2_000_000
    for (let transferred = 20_000; transferred <= total; transferred += 20_000) {
      await details.downloadOptions.getProgressCallback({ transferred, total, percent: transferred / total })
    }
    return artifact
  })
  const info = vi.spyOn(log, "info")
  const isTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY")
  Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true })
  try {
    const download = downloadElectronArtifactZip({
      artifactName: "electron",
      platformName: "linux",
      arch: "x64",
      version: "1.0.0-progress-test",
      cacheDir: dir,
      options: { checksums: {} },
    })
    await expect(download).resolves.toBe(artifact)
  } finally {
    if (isTTY == null) {
      delete (process.stdout as { isTTY?: boolean }).isTTY
    } else {
      Object.defineProperty(process.stdout, "isTTY", isTTY)
    }
  }

  const progress = info.mock.calls
    .filter(([fields]) => fields != null && typeof fields === "object" && "progress" in fields)
    .map(([fields, message]) => `${message} ${(fields as any).progress}`)
  expect(progress).toEqual(["downloading 25%", "downloading 50%", "downloading 75%", "downloaded 100%"])
})
