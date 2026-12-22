import { Arch, PortableOptions, WinPackager } from "app-builder-lib"
import type { Defines } from "app-builder-lib/src/targets/win/nsis/Defines"
import { NsisTarget } from "app-builder-lib/src/targets/win/nsis/NsisTarget"
import * as fs from "fs/promises"
import * as path from "path"
import { TmpDir } from "temp-file"
import { vi } from "vitest"

const portableScript = path.resolve(__dirname, "../../../packages/app-builder-lib/templates/nsis/portable.nsi")

// The portable launcher extracts the app into $INSTDIR and starts it with ExecWait, which hands the string to CreateProcess.
// An unquoted path with spaces lets CreateProcess try shorter prefixes of it first (e.g. "C:\Users\John" for "C:\Users\John Doe\..."),
// so the executable path must be wrapped in literal double quotes, with the forwarded arguments outside them.
test("portable.nsi quotes the app executable path passed to ExecWait", async ({ expect }) => {
  const script = await fs.readFile(portableScript, "utf8")
  const launches = script
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.startsWith("ExecWait "))

  expect(launches).toEqual(['ExecWait "$\\"$INSTDIR\\${APP_EXECUTABLE_FILENAME}$\\" $R0" $0'])
})

// The defines a real NsisTarget computes for the portable target, over a minimal fake Packager (as in nsisPerMachineFolderTest.ts).
// `effectiveOptionComputed` returning true stops the build before makensis.
async function computePortableDefines(tmpDir: TmpDir, portable: PortableOptions): Promise<Defines> {
  const projectDir = await tmpDir.getTempDir({ prefix: "nsis-portable-launch" })
  let result: Defines | null = null
  const packager = new WinPackager({
    config: { appId: "org.electron-builder.testApp", portable },
    metadata: { name: "TestApp", productName: "Test App", version: "1.1.0", description: "Test Application", author: { name: "Foo Bar" } },
    devMetadata: null,
    options: {
      effectiveOptionComputed: ([defines]: [Defines]) => {
        result = defines
        return Promise.resolve(true)
      },
    },
    projectDir,
    buildResourcesDir: path.join(projectDir, "build"),
    relativeBuildResourcesDirname: "build",
    repositoryInfo: Promise.resolve(null),
    tempDirManager: tmpDir,
    framework: { name: "electron", defaultAppIdPrefix: "com.electron." },
  } as any)
  vi.spyOn(packager, "emitArtifactBuildStarted").mockResolvedValue()
  vi.spyOn(packager, "getIconPath").mockResolvedValue(null)
  const packageHelper: any = {
    refCount: 0,
    packArch: () => Promise.resolve({ fileInfo: { path: path.join(projectDir, "app-x64.nsis.7z"), sha512: "" }, unpackedSize: 0, storedMemberFiles: [] }),
  }
  await (new NsisTarget(packager, projectDir, "portable", packageHelper) as any).buildInstaller(new Map([[Arch.x64, path.join(projectDir, "win-unpacked")]]))
  if (result == null) {
    throw new Error("expected the portable defines to be computed")
  }
  return result
}

// portable.nsi unpacks into $TEMP\${UNPACK_DIR_NAME}, which every launch shares, or without the define into $PLUGINSDIR, unique to each launch.
test("portable unpackDirName: false unpacks into a directory unique to each launch", async ({ expect, tmpDir }) => {
  expect(await computePortableDefines(tmpDir, { unpackDirName: false })).not.toHaveProperty("UNPACK_DIR_NAME")
})

test("portable unpackDirName: true is unique to each launch, a name or the default id of the build is shared", async ({ expect, tmpDir }) => {
  const ksuid = expect.stringMatching(/^[0-9A-Za-z]{27}$/)
  expect(await computePortableDefines(tmpDir, { unpackDirName: true })).not.toHaveProperty("UNPACK_DIR_NAME")
  expect(await computePortableDefines(tmpDir, { unpackDirName: "my-app" })).toHaveProperty("UNPACK_DIR_NAME", "my-app")
  expect(await computePortableDefines(tmpDir, {})).toHaveProperty("UNPACK_DIR_NAME", ksuid)
  expect(await computePortableDefines(tmpDir, { unpackDirName: "" })).toHaveProperty("UNPACK_DIR_NAME", ksuid)
})
