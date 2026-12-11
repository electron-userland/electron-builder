import { UninstallerReader, verifyNsisIntegrity } from "app-builder-lib/src/targets/win/nsis/nsisUtil"
import { getMakeNsisPath } from "app-builder-lib/src/toolsets/nsis"
import { exec, exists, spawnAndWriteWithOutput } from "builder-util"
import * as fs from "fs/promises"
import * as path from "path"
import type { TmpDir } from "temp-file"
import type { ToolsetConfig } from "app-builder-lib"

type NsisBundle = { readonly nsis: Exclude<ToolsetConfig["nsis"], object | undefined>; readonly debugLogging?: boolean }

// UninstallerReader extracts the uninstaller from an installer built with `WriteUninstaller`, without running it.
// It must produce the same bytes as NSIS itself, including the uninstaller icon patch, or the uninstaller fails
// its own CRC check ("Installer integrity check has failed") on the end user's machine.

// `uninstallerIcon: null` configures no icon at all, so makensis uses its own default install and uninstall icons, which differ
// (electron-builder does the same when no icon is configured: `MUI_ICON`/`MUI_UNICON` are not defined)
async function buildInstaller(tmpDir: TmpDir, uninstallerIcon: string | null, compress = true, bundle: NsisBundle = { nsis: "latest" }) {
  const dir = await tmpDir.getTempDir({ prefix: "nsis-uninstaller-reader" })
  await fs.mkdir(dir, { recursive: true })
  const makensis = await getMakeNsisPath(bundle.nsis, dir, { debugLogging: bundle.debugLogging })
  const installer = path.join(dir, "installer.exe")
  const script = [
    "Unicode true",
    compress ? "SetCompressor zlib" : "SetCompress off",
    `OutFile "${installer}"`,
    ...(uninstallerIcon == null ? [] : ['Icon "${NSISDIR}/Contrib/Graphics/Icons/modern-install.ico"', `UninstallIcon "\${NSISDIR}/Contrib/Graphics/Icons/${uninstallerIcon}"`]),
    "RequestExecutionLevel user",
    "SilentInstall silent",
    'Section "install"',
    '  WriteUninstaller "$EXEDIR\\uninstaller.exe"',
    "SectionEnd",
    'Section "Uninstall"',
    '  DetailPrint "uninstall"',
    "SectionEnd",
  ].join("\n")
  await spawnAndWriteWithOutput(makensis.path, ["-WX", "-V2", "-"], script, { env: { ...process.env, ...makensis.env } })
  // NSISDIR is explicit when makensis is launched directly; otherwise the bundle entrypoint sets it to its "windows" directory
  const nsisDir = makensis.env?.NSISDIR ?? path.join(path.dirname(makensis.path), "windows")
  const iconsDir = path.join(nsisDir, "Contrib", "Graphics", "Icons")
  return { dir, installer, uninstaller: path.join(dir, "uninstaller.exe"), iconsDir }
}

async function readIconImages(file: string): Promise<Array<Buffer>> {
  const data = await fs.readFile(file)
  const images: Array<Buffer> = []
  // ICONDIR (6 bytes) followed by 16-byte ICONDIRENTRY records with the image size and offset at +8 and +12
  for (let i = 0; i < data.readUInt16LE(4); i++) {
    const entry = 6 + i * 16
    const offset = data.readUInt32LE(entry + 12)
    images.push(data.subarray(offset, offset + data.readUInt32LE(entry + 8)))
  }
  return images
}

function findNsisFirstHeader(data: Buffer): number {
  // the firstheader (flags, then 0xDEADBEEF "NullsoftInst") is at a 512-byte boundary right after the exehead
  const signature = Buffer.from("NullsoftInst", "latin1")
  for (let offset = 512; offset + 20 <= data.length; offset += 512) {
    if (data.readUInt32LE(offset + 4) === 0xdeadbeef && data.subarray(offset + 8, offset + 20).equals(signature)) {
      return offset
    }
  }
  return -1
}

// the exehead stubs differ in layout per bundle: MSVC-built (nsis@1.2.1, sections .text/.rdata/.data/.rsrc) and MinGW-built
// (nsis@2.0.4, the default, which also has raw data in .idata and .ndata; its log-enabled stubs, used for installerDebugLogging, are larger)
const bundles: ReadonlyArray<NsisBundle> = [{ nsis: "1.2.1" }, { nsis: "2.0.4" }, { nsis: "2.0.4", debugLogging: true }]
for (const [bundle, compress] of bundles.flatMap(bundle => [true, false].map(compress => [bundle, compress] as const))) {
  describe(`UninstallerReader (nsis ${bundle.nsis}${bundle.debugLogging ? " log-enabled" : ""}, ${compress ? "zlib" : "no compression"})`, () => {
    test("uninstaller icon differs from installer icon", async ({ expect, tmpDir }) => {
      const { installer, uninstaller, iconsDir } = await buildInstaller(tmpDir, "modern-uninstall.ico", compress, bundle)
      await UninstallerReader.exec(installer, uninstaller)

      const data = await fs.readFile(uninstaller)
      expect(() => verifyNsisIntegrity(data)).not.toThrow()
      // the uninstaller icon images are patched into the exehead copied from the installer
      for (const image of await readIconImages(path.join(iconsDir, "modern-uninstall.ico"))) {
        expect(data.includes(image)).toBe(true)
      }
    })

    test("uninstaller icon is the installer icon", async ({ expect, tmpDir }) => {
      const { installer, uninstaller } = await buildInstaller(tmpDir, "modern-install.ico", compress, bundle)
      await UninstallerReader.exec(installer, uninstaller)
      const data = await fs.readFile(uninstaller)
      expect(() => verifyNsisIntegrity(data)).not.toThrow()
    })

    // https://github.com/electron-userland/electron-builder/issues/10258#issuecomment-5896037582
    test("no icon configured (makensis default icons)", async ({ expect, tmpDir }) => {
      const { installer, uninstaller } = await buildInstaller(tmpDir, null, compress, bundle)
      await UninstallerReader.exec(installer, uninstaller)
      const data = await fs.readFile(uninstaller)
      expect(() => verifyNsisIntegrity(data)).not.toThrow()
      // the default uninstall icon differs from the default install icon, so the exehead copied from the installer is patched
      const exeheadSize = findNsisFirstHeader(data)
      expect(exeheadSize).toBeGreaterThan(0)
      expect(data.subarray(0, exeheadSize).equals((await fs.readFile(installer)).subarray(0, exeheadSize))).toBe(false)
    })
  })
}

test("fails instead of writing an uninstaller that does not pass the NSIS integrity check", async ({ expect, tmpDir }) => {
  const { dir, installer, uninstaller } = await buildInstaller(tmpDir, "modern-uninstall.ico")
  // simulate drift between the installer's exehead and the one makensis computed the uninstaller CRC for
  const data = await fs.readFile(installer)
  data[2048] ^= 0xff
  const corrupted = path.join(dir, "corrupted.exe")
  await fs.writeFile(corrupted, data)

  await expect(UninstallerReader.exec(corrupted, uninstaller)).rejects.toThrow(/NSIS integrity check failed: CRC32/)
  expect(await exists(uninstaller)).toBe(false)
})

describe("verifyNsisIntegrity", () => {
  test("rejects data without an NSIS header", ({ expect }) => {
    expect(() => verifyNsisIntegrity(Buffer.alloc(4096))).toThrow(/NSIS header not found/)
  })

  test("checks the installer itself", async ({ expect, tmpDir }) => {
    const { installer } = await buildInstaller(tmpDir, "modern-uninstall.ico")
    const data = await fs.readFile(installer)
    expect(() => verifyNsisIntegrity(data)).not.toThrow()
    // data appended after the CRC (e.g. an Authenticode signature) is not covered
    expect(() => verifyNsisIntegrity(Buffer.concat([data, Buffer.alloc(100)]))).not.toThrow()
    expect(() => verifyNsisIntegrity(data.subarray(0, data.length - 1))).toThrow(/data length mismatch/)
    const corrupted = Buffer.from(data)
    corrupted[corrupted.length - 10] ^= 0xff
    expect(() => verifyNsisIntegrity(corrupted)).toThrow(/CRC32/)
  })
})

for (const uninstallerIcon of ["modern-uninstall.ico", null]) {
  test.ifWindows(`extracted uninstaller runs (${uninstallerIcon ?? "no icon configured"})`, async ({ expect, tmpDir }) => {
    const { dir, installer, uninstaller } = await buildInstaller(tmpDir, uninstallerIcon)
    await UninstallerReader.exec(installer, uninstaller)
    // exits with code 2 if the integrity check fails; `_?=` runs it in place instead of from a temp copy
    await expect(exec(uninstaller, ["/S", `_?=${dir}`])).resolves.toBeDefined()
  })
}
