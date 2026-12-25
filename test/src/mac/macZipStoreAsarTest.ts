import { Platform } from "app-builder-lib/src/core"
import { ArchiveTarget, MAC_STORED_ASAR_PATH } from "app-builder-lib/src/targets/ArchiveTarget"
import { asarContentBoundaries, STORED_MEMBER_CHUNKER, STORED_MEMBER_CHUNKER_V3 } from "app-builder-lib/src/targets/differentialUpdateInfoBuilder"
import { dynamicImport } from "app-builder-lib/src/util/dynamicImport"
import { Arch, ExternalLinkPolicy } from "builder-util"
import { decodeBlockMapV3, toBlockMap } from "builder-util-runtime/internal"
import { computeOperations, OperationKind } from "electron-updater/src/differentialDownloader/downloadPlanBuilder"
import * as fs from "fs/promises"
import * as path from "path"
import { gunzipSync } from "zlib"
import { TmpDir } from "temp-file"
import { readZipEntries, ZipEntry } from "../helpers/archiveHelper"

const KiB = 1024
const APP = "Test App.app"
// what 7-Zip writes for an entry without a time: time 0 and the first DOS date, 1980-01-01
const NO_ZIP_DATE = 0x21

function pseudoRandom(size: number, seed: number): Buffer {
  const buf = Buffer.allocUnsafe(size)
  let x = seed >>> 0
  for (let i = 0; i < size; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    buf[i] = x >>> 24
  }
  return buf
}

/** Source lines that deflate to about a third: an asar of them is large both stored and deflated. */
function sourceText(lines: number, seed: number): string {
  const random = pseudoRandom(lines * 12, seed)
  return Array.from({ length: lines }, (_, i) => `export const v${i} = "${random.toString("base64", i * 12, i * 12 + 12)}" // line ${i}`).join("\n")
}

type MacOptions = { differentialPackage?: string; electronUpdaterCompatibility?: string }

// build() only needs these packager fields and archives with the 7za toolset, so no Electron download is involved.
function createTarget(outDir: string, mac: MacOptions, artifacts: Array<string> = []) {
  const packager: any = {
    platform: Platform.MAC,
    platformOptions: mac,
    config: { mac },
    compression: "normal",
    pendingPackWork: new Map(),
    expandArtifactNamePattern: () => "app-mac.zip",
    computeSafeArtifactName: () => null,
    createGetFileMatchersOptions: () => ({ defaultSrc: outDir, globalOutDir: outDir, customBuildOptions: mac, macroExpander: (it: string) => it }),
    getExternalLinkPolicy: () => Promise.resolve(ExternalLinkPolicy.NONE),
    emitArtifactBuildStarted: () => Promise.resolve(),
    emitArtifactBuildCompleted: (event: { file: string }) => {
      artifacts.push(path.basename(event.file))
      return Promise.resolve()
    },
  }
  return new ArchiveTarget("zip", outDir, packager, true)
}

/**
 * An app bundle with a framework binary (does not deflate), an `Info.plist` and, unless `appSource` is null, an `app.asar` of
 * 150 source files and `main.js` holding `appSource`.
 */
async function createApp(root: string, appSource: string | null): Promise<string> {
  const appPath = path.join(root, APP)
  await fs.mkdir(path.join(appPath, "Contents", "Frameworks"), { recursive: true })
  await fs.mkdir(path.join(appPath, "Contents", "Resources"), { recursive: true })
  await fs.writeFile(path.join(appPath, "Contents", "Frameworks", "Framework"), pseudoRandom(600 * KiB, 1))
  await fs.writeFile(path.join(appPath, "Contents", "Info.plist"), "<plist/>".repeat(100))
  await fs.writeFile(path.join(appPath, "Contents", "Resources", "icon.icns"), pseudoRandom(20 * KiB, 2))
  if (appSource != null) {
    const src = path.join(root, "src")
    await fs.mkdir(path.join(src, "lib"), { recursive: true })
    for (let i = 0; i < 150; i++) {
      await fs.writeFile(path.join(src, "lib", `module${i}.js`), sourceText(120, 100 + i))
    }
    await fs.writeFile(path.join(src, "main.js"), appSource)
    const { createPackageWithOptions } = await dynamicImport<any>("@electron/asar")
    await createPackageWithOptions(src, path.join(appPath, MAC_STORED_ASAR_PATH), {})
  }
  return appPath
}

interface BuiltZip {
  file: string
  data: Buffer
  entries: Map<string, ZipEntry>
}

async function buildZip(tmpDir: TmpDir, prefix: string, mac: MacOptions, appSource: string | null, appCreated?: (appPath: string) => Promise<void>): Promise<BuiltZip> {
  const root = await tmpDir.getTempDir({ prefix })
  const outDir = path.join(root, "dist")
  await fs.mkdir(outDir, { recursive: true })
  const appPath = await createApp(root, appSource)
  await appCreated?.(appPath)
  const artifacts: Array<string> = []
  const target = createTarget(outDir, mac, artifacts)
  await target.build(appPath, Arch.arm64)
  await target.finishBuild()
  if (!artifacts.includes("app-mac.zip") || !artifacts.includes("app-mac.zip.blockmap")) {
    throw new Error(`expected the zip and its block map, got ${artifacts.join(", ")}`)
  }
  const file = path.join(outDir, "app-mac.zip")
  return { file, data: await fs.readFile(file), entries: new Map((await readZipEntries(file)).map(it => [it.name, it])) }
}

const appDir = (zip: BuiltZip) => path.join(path.dirname(path.dirname(zip.file)), APP)

/** The bytes electron-updater downloads to make `next` out of `previous`, from the block maps of the two zips. */
async function differentialDownloadSize(previous: BuiltZip, next: BuiltZip): Promise<number> {
  const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined }
  const [oldMap, newMap] = await Promise.all([previous, next].map(async it => toBlockMap(decodeBlockMapV3(await fs.readFile(`${it.file}.blockmap`)))))
  return computeOperations(oldMap, newMap, quiet)
    .filter(it => it.kind === OperationKind.DOWNLOAD)
    .reduce((sum, it) => sum + it.end - it.start, 0)
}

const STORE_ASAR: MacOptions = { differentialPackage: "store-asar" }
const mainSource = (line: string) => `${sourceText(60, 7)}\n${line}\n${sourceText(60, 8)}`

describe("mac.differentialPackage store-asar", { concurrent: false }, () => {
  test("app.asar is stored and no entry but the bundle carries a time", async ({ expect, tmpDir }) => {
    const zip = await buildZip(tmpDir, "mac-store-asar", STORE_ASAR, mainSource("console.log(1)"))
    const asar = zip.entries.get(`${APP}/${MAC_STORED_ASAR_PATH}`)
    expect(asar?.method).toBe(0)
    expect(zip.data.subarray(asar?.dataOffset, (asar?.dataOffset ?? 0) + (asar?.compressedSize ?? 0)).equals(await fs.readFile(path.join(appDir(zip), MAC_STORED_ASAR_PATH)))).toBe(
      true
    )
    expect(zip.entries.get(`${APP}/Contents/Info.plist`)?.method).toBe(8)

    // the bundle directory is dated like the bundle (DOS times: local time, 2 s steps), in its record and its local header
    const bundle = zip.entries.get(`${APP}/`)
    const mtime = (await fs.stat(appDir(zip))).mtime
    const dosDate = ((mtime.getFullYear() - 1980) << 9) | ((mtime.getMonth() + 1) << 5) | mtime.getDate()
    const dosTime = (mtime.getHours() << 11) | (mtime.getMinutes() << 5) | (mtime.getSeconds() >> 1)
    expect(bundle?.times).toEqual([dosTime, dosDate, dosTime, dosDate])
    const dated = [...zip.entries.values()].filter(it => it.times[0] !== 0 || it.times[1] !== NO_ZIP_DATE || it.times[2] !== 0 || it.times[3] !== NO_ZIP_DATE)
    expect(dated.map(it => it.name)).toEqual([`${APP}/`])

    // the block map cuts the stored asar's bytes, and only those, into the fine blocks of a stored member
    const { header, records } = decodeBlockMapV3(await fs.readFile(`${zip.file}.blockmap`))
    expect(header.regions).toEqual([{ offset: asar?.dataOffset, size: asar?.compressedSize, ...STORED_MEMBER_CHUNKER_V3 }])

    // and starts a block at every packed file of the asar, so an edit in one file leaves the blocks of its neighbours alone
    const region = { offset: asar?.dataOffset ?? 0, size: asar?.compressedSize ?? 0, chunker: STORED_MEMBER_CHUNKER }
    const fileStarts = await asarContentBoundaries([{ file: path.join(appDir(zip), MAC_STORED_ASAR_PATH), region }])
    // the 150 modules and main.js, less the first file, which starts where the content does
    expect(fileStarts.length).toBeGreaterThanOrEqual(150)
    const blockStarts = new Set<number>()
    let offset = 0
    for (const record of records) {
      blockStarts.add(offset)
      offset += record.size
    }
    expect(fileStarts.filter(it => !blockStarts.has(it))).toEqual([])
  })

  test("a universal app with an asar per arch: both, and the app.asar that picks one, are stored", async ({ expect, tmpDir }) => {
    const resources = path.dirname(MAC_STORED_ASAR_PATH)
    // what @electron/universal leaves with mergeASARs: false and slices whose asars differ
    const zip = await buildZip(tmpDir, "mac-store-asar-universal", STORE_ASAR, mainSource("console.log('x64')"), async appPath => {
      const root = path.dirname(appPath)
      const { createPackageWithOptions } = await dynamicImport<any>("@electron/asar")
      await fs.rename(path.join(appPath, MAC_STORED_ASAR_PATH), path.join(appPath, resources, "app-x64.asar"))
      await fs.writeFile(path.join(root, "src", "main.js"), mainSource("console.log('arm64')"))
      await createPackageWithOptions(path.join(root, "src"), path.join(appPath, resources, "app-arm64.asar"), {})
      await fs.mkdir(path.join(root, "shim"))
      await fs.writeFile(path.join(root, "shim", "index.js"), "require(`../app-${process.arch}.asar`)")
      await createPackageWithOptions(path.join(root, "shim"), path.join(appPath, MAC_STORED_ASAR_PATH), {})
    })

    const names = ["app.asar", "app-x64.asar", "app-arm64.asar"].map(it => `${APP}/${resources}/${it}`)
    const stored = names.map(it => zip.entries.get(it))
    expect(stored.map(it => it?.method)).toEqual([0, 0, 0])
    for (const [index, name] of names.entries()) {
      const entry = stored[index]
      const file = await fs.readFile(path.join(appDir(zip), name.slice(APP.length + 1)))
      expect(zip.data.subarray(entry?.dataOffset, (entry?.dataOffset ?? 0) + (entry?.compressedSize ?? 0)).equals(file)).toBe(true)
    }
    expect(zip.entries.get(`${APP}/Contents/Info.plist`)?.method).toBe(8)
    const regions = stored.map(it => ({ offset: it?.dataOffset, size: it?.compressedSize, ...STORED_MEMBER_CHUNKER_V3 })).sort((a, b) => (a.offset ?? 0) - (b.offset ?? 0))
    expect(decodeBlockMapV3(await fs.readFile(`${zip.file}.blockmap`)).header.regions).toEqual(regions)
  })

  test("with a range that includes electron-updater 6 the JSON map cuts the stored asar finer too", async ({ expect, tmpDir }) => {
    const zip = await buildZip(tmpDir, "mac-store-asar-v2", { ...STORE_ASAR, electronUpdaterCompatibility: ">=6.3.0" }, mainSource("console.log(1)"))
    const asar = zip.entries.get(`${APP}/${MAC_STORED_ASAR_PATH}`)
    expect(asar?.method).toBe(0)
    const blockMap = JSON.parse(gunzipSync(await fs.readFile(`${zip.file}.blockmap`)).toString())
    expect(blockMap.version).toBe("2")

    const asarStart = asar?.dataOffset ?? 0
    const asarEnd = asarStart + (asar?.compressedSize ?? 0)
    const sizes: Array<number> = blockMap.files[0].sizes
    const inAsar: Array<number> = []
    const outside: Array<number> = []
    let offset = 0
    for (const size of sizes) {
      ;(offset >= asarStart && offset + size <= asarEnd ? inAsar : outside).push(size)
      offset += size
    }
    expect(offset).toBe(zip.data.length)
    // the stored asar starts and ends a block, and its blocks are those of a stored member, half the default size
    expect(inAsar.reduce((sum, it) => sum + it, 0)).toBe(asarEnd - asarStart)
    expect(Math.max(...inAsar)).toBeLessThanOrEqual(STORED_MEMBER_CHUNKER.max)
    expect(Math.max(...outside)).toBeGreaterThan(STORED_MEMBER_CHUNKER.max)
  })

  test("a one-line change downloads a fraction of what the default layout downloads", async ({ expect, tmpDir }) => {
    // a longer line: a same-length edit can leave the deflated bytes after it as they were, when the changed deflate block happens to
    // end on the same bit
    const before = mainSource("console.log('one')")
    const after = mainSource("console.log('three')")
    const stored = [await buildZip(tmpDir, "mac-store-asar-v1", STORE_ASAR, before), await buildZip(tmpDir, "mac-store-asar-v2", STORE_ASAR, after)]
    const deflated = [await buildZip(tmpDir, "mac-deflated-v1", {}, before), await buildZip(tmpDir, "mac-deflated-v2", {}, after)]

    const storedDownload = await differentialDownloadSize(stored[0], stored[1])
    const deflatedDownload = await differentialDownloadSize(deflated[0], deflated[1])
    // the default layout: the deflated asar changes from its header (the integrity of the edited file) to its end
    const deflatedAsar = deflated[1].entries.get(`${APP}/${MAC_STORED_ASAR_PATH}`)
    expect(deflatedAsar?.method).toBe(8)
    expect(deflatedDownload).toBeGreaterThan((deflatedAsar?.compressedSize ?? 0) * 0.9)
    // stored: the changed blocks of the asar, plus the default-sized (up to 32 KiB) blocks that hold the bundle's date and the central directory
    expect(storedDownload).toBeLessThan(96 * KiB)
    expect(storedDownload).toBeLessThan(deflatedDownload / 3)

    // everything in front of the asar's entry is byte-identical in the two releases but for the bundle's date (4 bytes at offset 10)
    const asarName = `${APP}/${MAC_STORED_ASAR_PATH}`
    const asarEntryStart = (stored[1].entries.get(asarName)?.dataOffset ?? 0) - 30 - Buffer.byteLength(asarName)
    expect(asarEntryStart).toBeGreaterThan(600 * KiB)
    expect(stored[0].data.subarray(14, asarEntryStart).equals(stored[1].data.subarray(14, asarEntryStart))).toBe(true)
  })

  test("without an app.asar the zip only gets fixed entry times", async ({ expect, tmpDir }) => {
    const zip = await buildZip(tmpDir, "mac-store-asar-none", STORE_ASAR, null)
    expect(zip.entries.has(`${APP}/${MAC_STORED_ASAR_PATH}`)).toBe(false)
    expect(zip.entries.get(`${APP}/Contents/Info.plist`)?.times).toEqual([0, NO_ZIP_DATE, 0, NO_ZIP_DATE])
    expect(decodeBlockMapV3(await fs.readFile(`${zip.file}.blockmap`)).header.regions).toEqual([])
  })

  test("the default layout is unchanged: a deflated app.asar, dated entries, no block map region", async ({ expect, tmpDir }) => {
    const zip = await buildZip(tmpDir, "mac-zip-default", { differentialPackage: "compressed" }, mainSource("console.log(1)"))
    expect(zip.entries.get(`${APP}/${MAC_STORED_ASAR_PATH}`)?.method).toBe(8)
    expect([...zip.entries.values()].filter(it => it.times[1] === NO_ZIP_DATE)).toEqual([])
    expect(decodeBlockMapV3(await fs.readFile(`${zip.file}.blockmap`)).header.regions).toEqual([])
  })

  test("needs an electronUpdaterCompatibility without the updaters that download the zip in full", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.getTempDir({ prefix: "mac-store-asar-gate" })
    expect(() => createTarget(outDir, { ...STORE_ASAR, electronUpdaterCompatibility: ">=6" })).toThrow(
      /needs electron-updater 6\.3\.0 or later.*">=6" includes earlier versions.*https:\/\/www\.electron\.build\/docs\/features\/auto-update#differential-updates-blockmap/
    )
    expect(() => createTarget(outDir, { ...STORE_ASAR, electronUpdaterCompatibility: ">=6.3.0" })).not.toThrow()
    // the default range is ">=7"
    expect(() => createTarget(outDir, STORE_ASAR)).not.toThrow()
    // the layout is not asked for: nothing to check
    expect(() => createTarget(outDir, { electronUpdaterCompatibility: ">=6" })).not.toThrow()
  })
})
