import { Arch, Configuration, WinPackager } from "app-builder-lib"
import type { Commands } from "app-builder-lib/src/targets/win/nsis/Commands"
import type { Defines } from "app-builder-lib/src/targets/win/nsis/Defines"
import { NsisTarget } from "app-builder-lib/src/targets/win/nsis/NsisTarget"
import { nsisEscapeString } from "app-builder-lib/src/targets/win/nsis/nsisScriptGenerator"
import { nsisTemplatesDir, UninstallerReader } from "app-builder-lib/src/targets/win/nsis/nsisUtil"
import { getMakeNsisPath } from "app-builder-lib/src/toolsets/nsis"
import { spawnAndWriteWithOutput } from "builder-util"
import { CancellationToken } from "builder-util-runtime"
import { mkdir, readFile } from "fs/promises"
import * as path from "path"
import { TmpDir } from "temp-file"
import { afterEach, MockInstance, vi } from "vitest"

// The default folder of a per-machine installation (setInstallModePerAllUsers of multiUser.nsh), offline: a real NsisTarget over a
// minimal fake Packager (as in nsisUnelevatedPerMachineUpdateTest.ts) for the given archs. The uninstaller and installer scripts are
// captured instead of compiled, then preprocessed by makensis (-PPO) to show the folder each one starts from.

afterEach(() => {
  vi.restoreAllMocks()
})

interface Script {
  defines: Defines
  script: string
}

const STOP = "stop after the installer script"

async function createTarget(tmpDir: TmpDir, nsis: Configuration["nsis"]) {
  const projectDir = await tmpDir.getTempDir({ prefix: "nsis-per-machine-folder" })
  const appOutDir = path.join(projectDir, "win-unpacked")
  await mkdir(path.join(appOutDir, "resources"), { recursive: true })
  const fakePackagerInfo = {
    config: { appId: "org.electron-builder.testApp", nsis },
    metadata: { name: "TestApp", productName: "Test App", version: "1.1.0", description: "Test Application", author: { name: "Foo Bar" } },
    devMetadata: null,
    options: {},
    projectDir,
    buildResourcesDir: path.join(projectDir, "build"),
    relativeBuildResourcesDirname: "build",
    repositoryInfo: Promise.resolve(null),
    tempDirManager: tmpDir,
    framework: { name: "electron", defaultAppIdPrefix: "com.electron." },
    cancellationToken: new CancellationToken(),
  }
  const packager = new WinPackager(fakePackagerInfo as any)
  vi.spyOn(packager, "emitArtifactBuildStarted").mockResolvedValue()
  vi.spyOn(packager, "emitArtifactBuildCompleted").mockResolvedValue()
  vi.spyOn(packager, "getIconPath").mockResolvedValue(null)
  vi.spyOn(packager, "signIf").mockResolvedValue("skipped:disabled")
  const packageHelper: any = {
    refCount: 0,
    packArch: (arch: Arch) => Promise.resolve({ fileInfo: { path: path.join(projectDir, `app-${Arch[arch]}.nsis.7z`), sha512: "" }, unpackedSize: 0, storedMemberFiles: [] }),
  }
  const target = new NsisTarget(packager, projectDir, "nsis", packageHelper)
  // one installer for all the archs
  const build = (archs: Array<Arch>) => (target as any).buildInstaller(new Map(archs.map(arch => [arch, appOutDir])))
  return { target, build }
}

// the scripts NsisTarget passes to makensis for the uninstaller and then the installer
async function captureScripts(tmpDir: TmpDir, nsis: Configuration["nsis"], archs: Array<Arch>): Promise<{ uninstaller: Script; installer: Script }> {
  const { target, build } = await createTarget(tmpDir, nsis)
  const scripts: Array<Script> = []
  const executeMakensis = vi.spyOn(target as any, "executeMakensis") as MockInstance<(defines: Defines, commands: Commands, script: string) => Promise<void>>
  executeMakensis.mockImplementation(async (defines, _commands, script) => {
    scripts.push({ defines: { ...defines }, script })
    if (scripts.length === 2) {
      throw new Error(STOP)
    }
  })
  vi.spyOn(UninstallerReader, "exec").mockResolvedValue()
  await build(archs)
  const error = await target.buildQueueManager.awaitTasks().then(
    () => null,
    (e: Error) => e
  )
  if (error?.message !== STOP) {
    throw error ?? new Error("expected the build to stop at the installer script")
  }
  return { uninstaller: scripts[0], installer: scripts[1] }
}

async function preprocess(dir: string, { defines, script }: Script): Promise<Array<string>> {
  const makensis = await getMakeNsisPath(undefined, dir)
  const args = ["-INPUTCHARSET", "UTF8", "-PPO"]
  for (const [name, value] of Object.entries(defines) as Array<[string, string | number | null | undefined]>) {
    args.push(value == null ? `-D${name}` : `-D${name}=${nsisEscapeString(String(value))}`)
  }
  const { stdout } = await spawnAndWriteWithOutput(makensis.path, [...args, "-"], script, { cwd: nsisTemplatesDir, env: { ...process.env, ...makensis.env } })
  return stdout
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== "" && !line.startsWith("!verbose"))
}

// The conditional jump that `${If} <test>` of x64.nsh preprocesses to in a 32-bit installer.
const X64_TESTS: Array<[RegExp, string]> = [
  // IsWow64Process2 / IsWow64Process: 64-bit Windows, x64 or ARM64
  [/^StrCmp `\$_LOGICLIB_TEMP` `0` `_LogicLib_ElseLabel_\d+` ``$/, "RunningX64"],
  // the native machine is IMAGE_FILE_MACHINE_ARM64 (Windows on ARM)
  [/^IntCmp `\$_LOGICLIB_TEMP` `43620` `` `(_LogicLib_ElseLabel_\d+)` `\1`$/, "IsNativeARM64"],
]

// The default per-machine folder each setInstallModePerAllUsers in a preprocessed script starts from (before the app folder name is
// appended): the first value of $0, then each later one with the x64.nsh test it is assigned under. Distinct values only, as every
// place that inserts the macro must agree.
function perMachineDefaultFolders(lines: Array<string>): Array<string> {
  const result = new Set<string>()
  lines.forEach((line, start) => {
    if (line !== 'StrCpy $0 "$PROGRAMFILES"') {
      return
    }
    const end = lines.findIndex((it, i) => i > start && it.startsWith('StrCpy $INSTDIR "$0\\'))
    if (end < 0) {
      throw new Error(`no StrCpy $INSTDIR after line ${start}`)
    }
    const folders = ["$PROGRAMFILES"]
    let test = "always"
    for (const it of lines.slice(start + 1, end)) {
      const assignment = /^StrCpy \$0 "(.*)"$/.exec(it)
      if (assignment != null) {
        folders.push(`${test}: ${assignment[1]}`)
      } else if (/^(StrCmp|IntCmp) /.test(it)) {
        test = X64_TESTS.find(([pattern]) => pattern.test(it))?.[1] ?? it
      }
    }
    result.add(folders.join(", "))
  })
  return [...result]
}

// The InstallLocation reads of each setInstallModePerAllUsers in a preprocessed script: the registry instructions from its first read
// of InstallLocation to the quote removal that follows, grouped by the conditions they run under ("empty" while that first read found
// nothing, and the x64.nsh tests). Distinct values only, as every place that inserts the macro must agree.
function perMachineInstallLocationReads(lines: Array<string>): Array<string> {
  const result = new Set<string>()
  lines.forEach((line, macroStart) => {
    if (line !== "StrCpy $installMode all") {
      return
    }
    const start = lines.findIndex((it, i) => i > macroStart && it.startsWith("ReadRegStr $perMachineInstallationFolder HKLM "))
    const end = lines.findIndex((it, i) => i > start && it === "Push `$perMachineInstallationFolder`")
    if (start < 0 || end < 0) {
      throw new Error(`no InstallLocation read and quote removal after line ${macroStart}`)
    }
    // each condition ends at the label its test jumps to when it does not hold
    let conditions: Array<{ name: string; label: string }> = []
    const groups: Array<{ condition: string; instructions: Array<string> }> = []
    for (const it of lines.slice(start, end)) {
      const empty = /^StrCmp `\$perMachineInstallationFolder` `` `` `(_LogicLib_ElseLabel_\d+)`$/.exec(it)
      const x64Test = X64_TESTS.find(([pattern]) => pattern.test(it))
      if (empty != null) {
        conditions.push({ name: "empty", label: empty[1] })
      } else if (x64Test != null) {
        conditions.push({ name: x64Test[1], label: /_LogicLib_ElseLabel_\d+/.exec(it)?.[0] ?? it })
      } else if (it.endsWith(":")) {
        conditions = conditions.filter(condition => `${condition.label}:` !== it)
      } else if (it.startsWith("ReadRegStr $perMachineInstallationFolder HKLM ") || it.startsWith("SetRegView ")) {
        const instruction = it.startsWith("SetRegView ") ? it : "InstallLocation"
        const condition = conditions.map(c => c.name).join(" and ")
        const last = groups[groups.length - 1]
        if (last?.condition === condition) {
          last.instructions.push(instruction)
        } else {
          groups.push({ condition, instructions: [instruction] })
        }
      }
    }
    result.add(groups.map(({ condition, instructions }) => (condition === "" ? "" : `${condition}: `) + instructions.join(", ")).join("; "))
  })
  return [...result]
}

async function summarize(tmpDir: TmpDir, nsis: Configuration["nsis"], archs: Array<Arch>, summary: (lines: Array<string>) => Array<string>) {
  const scripts = await captureScripts(tmpDir, nsis, archs)
  const dir = await tmpDir.getTempDir({ prefix: "nsis-ppo" })
  return {
    installer: summary(await preprocess(dir, scripts.installer)),
    uninstaller: summary(await preprocess(dir, scripts.uninstaller)),
  }
}

// $PROGRAMFILES is Program Files (x86) on 64-bit Windows, $PROGRAMFILES64 is Program Files
const archCases: Array<{ name: string; archs: Array<Arch>; folders: string }> = [
  { name: "ia32", archs: [Arch.ia32], folders: "$PROGRAMFILES" },
  // also on Windows on ARM, which runs the x64 app emulated
  { name: "x64", archs: [Arch.x64], folders: "$PROGRAMFILES, RunningX64: $PROGRAMFILES64" },
  { name: "arm64", archs: [Arch.arm64], folders: "$PROGRAMFILES, IsNativeARM64: $PROGRAMFILES64" },
  { name: "x64 and arm64", archs: [Arch.x64, Arch.arm64], folders: "$PROGRAMFILES, RunningX64: $PROGRAMFILES64, IsNativeARM64: $PROGRAMFILES64" },
  // the ia32 app on x64 Windows, the arm64 app on Windows on ARM
  { name: "arm64 and ia32", archs: [Arch.arm64, Arch.ia32], folders: "$PROGRAMFILES, IsNativeARM64: $PROGRAMFILES64" },
]

for (const { name, archs, folders } of archCases) {
  test(`per-machine installer for ${name}: default installation folder`, async ({ expect, tmpDir }) => {
    expect(await summarize(tmpDir, { perMachine: true }, archs, perMachineDefaultFolders)).toStrictEqual({ installer: [folders], uninstaller: [folders] })
  })
}

test("assisted installer for arm64: every per-machine installation mode starts from the same folder", async ({ expect, tmpDir }) => {
  // initMultiUser, the install mode page, the silent update of a per-machine installation and the uninstaller
  const folders = "$PROGRAMFILES, IsNativeARM64: $PROGRAMFILES64"
  expect(await summarize(tmpDir, { oneClick: false }, [Arch.arm64], perMachineDefaultFolders)).toStrictEqual({ installer: [folders], uninstaller: [folders] })
})

// An installer with only the ia32 app records a per-machine installation in the 32-bit registry view. On Windows on ARM, an installer for
// arm64 without x64 reads the 64-bit view (check64BitAndSetRegView) and defaults to Program Files, so when that view has no InstallLocation
// it reads the 32-bit one too and updates such an installation in its folder. The uninstaller removes the folder its own installation recorded.
const READ = "InstallLocation"
const READ_32_BIT_VIEW_ON_ARM64 = `${READ}; empty and IsNativeARM64: SetRegView 32, InstallLocation, SetRegView 64`

const installLocationCases: Array<{ name: string; archs: Array<Arch>; installer: string }> = [
  { name: "arm64", archs: [Arch.arm64], installer: READ_32_BIT_VIEW_ON_ARM64 },
  { name: "arm64 and ia32", archs: [Arch.arm64, Arch.ia32], installer: READ_32_BIT_VIEW_ON_ARM64 },
  // RunningX64 holds on Windows on ARM too, so an installer with the x64 app defaults to Program Files there through it
  { name: "x64 and arm64", archs: [Arch.x64, Arch.arm64], installer: READ },
  { name: "ia32", archs: [Arch.ia32], installer: READ },
]

for (const { name, archs, installer } of installLocationCases) {
  test(`per-machine installer for ${name}: folder of an existing installation`, async ({ expect, tmpDir }) => {
    expect(await summarize(tmpDir, { perMachine: true }, archs, perMachineInstallLocationReads)).toStrictEqual({ installer: [installer], uninstaller: [READ] })
  })
}

test("assisted installer for arm64: every per-machine installation mode reads the 32-bit registry view on Windows on ARM", async ({ expect, tmpDir }) => {
  expect(await summarize(tmpDir, { oneClick: false }, [Arch.arm64], perMachineInstallLocationReads)).toStrictEqual({
    installer: [READ_32_BIT_VIEW_ON_ARM64],
    uninstaller: [READ],
  })
})

// The steps of the install section (installSection.nsh) that read the installed version in the registry, in order: the shortcuts it
// recorded (setLinkVars), each uninstallation of an installed version (uninstallOldVersion with its root key) and the registry view
// changes between them, with the conditions each one runs under ("ia32-only installation" when setInstallModePerAllUsers found the
// installation in the 32-bit view, "per machine" for a per-machine installation).
function installSectionRegistrySteps(lines: Array<string>): Array<string> {
  const start = lines.findIndex(it => it.startsWith('StrCpy $appExe "$INSTDIR\\'))
  const end = lines.indexOf("SectionEnd", start)
  if (start < 0 || end < 0) {
    throw new Error("no install section")
  }
  const conditionPatterns: Array<[RegExp, string]> = [
    [/^StrCmp `\$perMachineInstallationIn32BitView` `1` `` `(_LogicLib_\w+)`$/, "ia32-only installation"],
    [/^StrCmp `\$installMode` `all` `` `(_LogicLib_\w+)`$/, "per machine"],
  ]
  // each condition ends at the label its test jumps to when it does not hold
  let conditions: Array<{ name: string; label: string }> = []
  const steps: Array<string> = []
  lines.slice(start, end).forEach((line, index, section) => {
    const condition = conditionPatterns.find(([pattern]) => pattern.test(line))
    let step: string | null = null
    if (condition != null) {
      conditions.push({ name: condition[1], label: condition[0].exec(line)?.[1] ?? line })
    } else if (line.endsWith(":")) {
      conditions = conditions.filter(it => `${it.label}:` !== line)
    } else if (line.startsWith("SetRegView ")) {
      step = line
    } else if (line.startsWith("ReadRegStr $oldShortcutName ")) {
      step = "shortcuts"
    } else if (line === "Call uninstallOldVersion") {
      step = `uninstall ${/^Push "(.*)"$/.exec(section[index - 1])?.[1] ?? section[index - 1]}`
    }
    if (step != null) {
      steps.push(conditions.length === 0 ? step : `${conditions.map(it => it.name).join(" and ")}: ${step}`)
    }
  })
  return steps
}

// A per-machine installation by an installer with only the ia32 app is updated in the 32-bit registry view, where it is recorded, as an
// ia32 installer updates it: its shortcuts, and its uninstaller runs (removing its files and its registry keys there). The new version is
// recorded in the 64-bit view.
const UPDATE = ["shortcuts", "uninstall SHELL_CONTEXT", "per machine: uninstall HKEY_CURRENT_USER"]
const UPDATE_IN_32_BIT_VIEW = [
  "ia32-only installation and per machine: SetRegView 32",
  "shortcuts",
  "uninstall SHELL_CONTEXT",
  "ia32-only installation and per machine: SetRegView 64",
  "per machine: uninstall HKEY_CURRENT_USER",
]

const updateCases: Array<{ name: string; nsis: Configuration["nsis"]; archs: Array<Arch>; steps: Array<string> }> = [
  { name: "per-machine installer for arm64", nsis: { perMachine: true }, archs: [Arch.arm64], steps: UPDATE_IN_32_BIT_VIEW },
  { name: "per-machine installer for arm64 and ia32", nsis: { perMachine: true }, archs: [Arch.arm64, Arch.ia32], steps: UPDATE_IN_32_BIT_VIEW },
  { name: "assisted installer for arm64", nsis: { oneClick: false }, archs: [Arch.arm64], steps: UPDATE_IN_32_BIT_VIEW },
  // these installers read the installation of an ia32-only installer in the view it is recorded in (see installLocationCases)
  { name: "per-machine installer for x64 and arm64", nsis: { perMachine: true }, archs: [Arch.x64, Arch.arm64], steps: UPDATE },
  { name: "per-machine installer for ia32", nsis: { perMachine: true }, archs: [Arch.ia32], steps: UPDATE },
]

for (const { name, nsis, archs, steps } of updateCases) {
  test(`${name}: registry view of the update of an existing installation`, async ({ expect, tmpDir }) => {
    const { installer } = await captureScripts(tmpDir, nsis, archs)
    const lines = await preprocess(await tmpDir.getTempDir({ prefix: "nsis-ppo" }), installer)
    expect(installSectionRegistrySteps(lines)).toStrictEqual(steps)
  })
}

// The build warning about the new folder of an arm64 app without the x64 one links this section of the build changes page.
const DOCS_ANCHOR = "nsis-arm64-per-machine-program-files"

test("the build changes page has the section that the folder warning links", async ({ expect }) => {
  const doc = await readFile(path.join(__dirname, "../../../website/docs/migration/v27-build-changes.md"), "utf8")
  expect(doc).toContain(`{#${DOCS_ANCHOR}}`)
})
