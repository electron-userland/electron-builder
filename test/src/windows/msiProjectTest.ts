import { Arch } from "builder-util"
// load the package entry first: importing MsiTarget on its own enters the platformPackager <-> index
// import cycle mid-way and LinuxPackager then extends an undefined PlatformPackager
import "app-builder-lib/src"
import type { Configuration } from "app-builder-lib"
import { WinPackager } from "app-builder-lib/src/winPackager"
import { getEffectiveOptions } from "app-builder-lib/src/options/CommonWindowsInstallerConfiguration"
import MsiTarget from "app-builder-lib/src/targets/MsiTarget"
import { mkdir, writeFile } from "fs/promises"
import * as path from "path"
import { TmpDir } from "temp-file"
import { afterAll, vi } from "vitest"

// Renders the MSI target's .wxs project (MsiTarget.writeManifest) offline and on every OS, without downloading WiX or
// running candle/light: a real WinPackager over a minimal fake Packager, with the icon stubbed. The e2e msi suite, which
// compiles the project, runs on Windows only.

// release/v26 has no per-test `tmpDir` fixture (unlike master), so one TmpDir is shared by the file and cleaned up afterwards
const tmpDir = new TmpDir("msi-project-test")
afterAll(() => tmpDir.cleanup())

const PRODUCT_NAME = "Test MSI"

async function renderProject(msi: Configuration["msi"]): Promise<string> {
  const projectDir = await tmpDir.getTempDir({ prefix: "eb-msi-project-test" })
  const buildResourcesDir = path.join(projectDir, "build")
  await mkdir(buildResourcesDir, { recursive: true })
  const appOutDir = path.join(projectDir, "dist", "win-unpacked")
  for (const file of [`${PRODUCT_NAME}.exe`, "resources/app.asar", "locales/en-US.pak"]) {
    const filePath = path.join(appOutDir, ...file.split("/"))
    await mkdir(path.dirname(filePath), { recursive: true })
    await writeFile(filePath, file)
  }

  const config: Configuration = { appId: "org.electron-builder.testMsi", productName: PRODUCT_NAME, msi }
  const fakePackagerInfo = {
    config,
    metadata: { name: "TestApp", version: "1.1.0", description: "Test Application", author: { name: "Foo Bar", email: "foo@example.com" } },
    devMetadata: null,
    options: {},
    projectDir,
    buildResourcesDir,
    relativeBuildResourcesDirname: "build",
    repositoryInfo: Promise.resolve(null),
    tempDirManager: tmpDir,
    framework: { defaultAppIdPrefix: "com.electron." },
  }
  const packager = new WinPackager(fakePackagerInfo as any)
  // the default icon would be converted with the icon tool; the .wxs only references it when there is one
  vi.spyOn(packager, "getIconPath").mockResolvedValue(null)
  const target = new MsiTarget(packager, path.join(projectDir, "dist"))
  return await (target as any).writeManifest(appOutDir, Arch.x64, getEffectiveOptions(target.options, packager))
}

function lines(project: string): Array<string> {
  return project
    .split("\n")
    .map(it => it.trim())
    .filter(it => it.length > 0)
}

describe("MSI project (.wxs)", () => {
  describe("install directory on the command line", () => {
    for (const msi of [{ oneClick: true }, { oneClick: false }, { oneClick: true, perMachine: true }, { oneClick: false, perMachine: true }]) {
      test(`INSTALLDIR sets APPLICATIONFOLDER, and both are secure (${JSON.stringify(msi)})`, async ({ expect }) => {
        const all = lines(await renderProject(msi))
        expect(all).toContain(`<Property Id="INSTALLDIR" Secure="yes"/>`)
        // without Secure, Windows Installer drops the property in the elevated part of an installation started by a non-administrator
        expect(all).toContain(`<Property Id="APPLICATIONFOLDER" Secure="yes"/>`)
        // before costing, which resolves the directory; once, so that the UI's directory dialog has the last word; not in a maintenance
        // installation, which must not move the installed product
        expect(all).toContain(`<SetProperty Id="APPLICATIONFOLDER" Value="[INSTALLDIR]" Before="CostFinalize" Sequence="first">INSTALLDIR AND NOT Installed</SetProperty>`)
        // the directory the files go to is still APPLICATIONFOLDER, so APPLICATIONFOLDER=... keeps working
        expect(all.filter(it => it.startsWith(`<Directory Id="APPLICATIONFOLDER"`))).toHaveLength(1)
        expect(all.some(it => it.startsWith(`<Directory Id="INSTALLDIR"`))).toBe(false)
      })
    }
  })
})
