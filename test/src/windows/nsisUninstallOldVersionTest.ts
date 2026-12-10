import { NsisScriptGenerator, type ToolsetConfig } from "app-builder-lib/internal"
import { nsisTemplatesDir } from "app-builder-lib/src/targets/win/nsis/nsisUtil"
import { getMakeNsisPath, getNsisPluginsPath } from "app-builder-lib/src/toolsets/nsis"
import { spawnAndWriteWithOutput } from "builder-util"
import { spawn } from "child_process"
import { randomBytes } from "crypto"
import * as fs from "fs/promises"
import * as path from "path"

// uninstallOldVersion of installUtil.nsh, when the process of the installed version's uninstaller dies after the uninstaller did its
// work (#10721). Uninstallers that use the argument parser of the StdUtils plugin end like this where Windows terminates a process on
// heap corruption: the installed version and its registry entry are removed, and the exit code is 0xC0000374 (-1073740940). The probes
// run the function of the template against stand-ins for that uninstaller.

const includeDir = path.join(nsisTemplatesDir, "include")
// 0xC0000374, STATUS_HEAP_CORRUPTION, as ExecWait reads it
const DIED = -1073740940

interface ProbeOptions {
  // the exit code of the stand-in for the installed uninstaller
  exitCode: number
  // whether the stand-in removes its registry entry, which an uninstaller does once the files are removed
  unregisters: boolean
  // the installed version is registered under UNINSTALL_REGISTRY_KEY_2 only
  secondKey?: boolean
  nsis?: ToolsetConfig["nsis"]
}

async function makensis(dir: string, script: string[], nsis?: ToolsetConfig["nsis"]): Promise<void> {
  const tool = await getMakeNsisPath(nsis, dir)
  await spawnAndWriteWithOutput(tool.path, ["-INPUTCHARSET", "UTF8", "-WX", "-V2", "-"], script.join("\n"), { env: { ...process.env, ...tool.env } })
}

// Compiles the stand-in and the probe into dir. The probe registers the stand-in as the installed version's uninstaller under a
// registry key of its own, runs uninstallOldVersion and handleUninstallResult as installSection.nsh does, and removes the key again.
// runs.txt: one line per run of the stand-in, its command line. result.txt: the uninstaller's exit code and the error flag as
// uninstallOldVersion leaves them.
async function compileProbe(dir: string, { exitCode, unregisters, secondKey = false, nsis }: ProbeOptions) {
  const root = `Software\\electron-builder-test-${randomBytes(8).toString("hex")}`
  const key = `${root}\\Uninstall`
  const key2 = `${root}\\Uninstall 2`
  const registered = secondKey ? key2 : key
  const standIn = path.join(dir, "old-uninstaller-stand-in.exe")
  const runs = path.join(dir, "runs.txt")
  const result = path.join(dir, "result.txt")
  const probe = path.join(dir, "probe.exe")

  await makensis(
    dir,
    [
      "Unicode true",
      "RequestExecutionLevel user",
      "SilentInstall silent",
      "!include FileFunc.nsh",
      `OutFile "${standIn}"`,
      "Section",
      "  ${GetParameters} $1",
      `  FileOpen $0 "${runs}" a`,
      "  FileSeek $0 0 END",
      '  FileWriteUTF16LE $0 "$1$\\n"',
      "  FileClose $0",
      ...(unregisters ? [`  DeleteRegKey HKCU "${registered}"`] : []),
      `  SetErrorLevel ${exitCode}`,
      "SectionEnd",
    ],
    nsis
  )

  const plugins = await getNsisPluginsPath(nsis, dir)
  const flags = new NsisScriptGenerator()
  flags.flags(["updated", "delete-app-data"])
  await makensis(
    dir,
    [
      "Unicode true",
      "RequestExecutionLevel user",
      "SilentInstall silent",
      `!addincludedir "${includeDir}"`,
      `!addplugindir /x86-unicode "${path.join(plugins, "x86-unicode")}"`,
      "!include LogicLib.nsh",
      "!include StdUtils.nsh",
      "!include commandLineParameters.nsh",
      flags.build(),
      `!define UNINSTALL_REGISTRY_KEY "${key}"`,
      ...(secondKey ? [`!define UNINSTALL_REGISTRY_KEY_2 "${key2}"`] : []),
      `!define INSTALL_REGISTRY_KEY "${root}\\Install"`,
      'LangString uninstallFailed 1033 "uninstallFailed"',
      "Var installMode",
      "Var appExe",
      "!include installUtil.nsh",
      `OutFile "${probe}"`,
      "Section",
      "  InitPluginsDir",
      '  StrCpy $installMode "CurrentUser"',
      '  StrCpy $appExe "$EXEDIR\\app.exe"',
      `  WriteRegStr HKCU "${registered}" UninstallString \`"${standIn}" /currentuser\``,
      "  !insertmacro uninstallOldVersion SHELL_CONTEXT",
      // IfErrors clears the error flag, which handleUninstallResult reads as "the uninstaller did not start": it is set again below
      '  StrCpy $1 "0"',
      "  IfErrors 0 +2",
      '    StrCpy $1 "1"',
      `  FileOpen $0 "${result}" w`,
      '  FileWrite $0 "$R0 $1"',
      "  FileClose $0",
      `  DeleteRegKey HKCU "${root}"`,
      "  ClearErrors",
      '  StrCmp $1 "1" 0 +2',
      "    SetErrors",
      // quits with exit code 2 after a failed uninstall
      "  !insertmacro handleUninstallResult SHELL_CONTEXT",
      "SectionEnd",
    ],
    nsis
  )
  return { probe, runs, result }
}

async function runProbe(dir: string, options: ProbeOptions) {
  const { probe, runs, result } = await compileProbe(dir, options)
  const code = await new Promise<number | null>((resolve, reject) => {
    // $PLUGINSDIR stays in the temp directory of the test
    const child = spawn(probe, [], { stdio: "ignore", timeout: 120_000, env: { ...process.env, TEMP: dir, TMP: dir } })
    child.on("error", reject)
    child.on("exit", resolve)
  })
  const [uninstallerExitCode, errorFlag] = (await fs.readFile(result, "utf8")).split(" ")
  return { code, uninstallerExitCode, errorFlag, runs: (await fs.readFile(runs, "utf16le")).split("\n").filter(it => it !== "") }
}

test("the probes compile warning-free with the current and the legacy NSIS toolset, with and without the second registry key", async ({ tmpDir }) => {
  for (const nsis of [undefined, "0.0.0"] as const) {
    for (const secondKey of [false, true]) {
      await compileProbe(await tmpDir.createTempDir({ prefix: "nsis-uninstall-old-version" }), { exitCode: DIED, unregisters: !secondKey, secondKey, nsis })
    }
  }
})

test.ifWindows("the update continues when the old uninstaller removed its registry entry and its process then died", async ({ expect, tmpDir }) => {
  const dir = await tmpDir.createTempDir({ prefix: "nsis-uninstall-old-version" })
  expect(await runProbe(dir, { exitCode: DIED, unregisters: true })).toEqual({
    code: 0,
    uninstallerExitCode: "0",
    errorFlag: "0",
    // one run, with the arguments uninstallOldVersion builds across its ${isDeleteAppData} test
    runs: [`/S /KEEP_APP_DATA /currentuser --updated _?=${dir}`],
  })
})

// about 7 seconds each: uninstallOldVersion waits a second after each of its five attempts
test.ifWindows("an old uninstaller that reports a failure itself still fails the update, also with its registry entry removed", async ({ expect, tmpDir }) => {
  const { runs, ...result } = await runProbe(await tmpDir.createTempDir({ prefix: "nsis-uninstall-old-version" }), { exitCode: 2, unregisters: true })
  expect(result).toEqual({ code: 2, uninstallerExitCode: "2", errorFlag: "0" })
  expect(runs).toHaveLength(5)
})

test.ifWindows("an old uninstaller whose process died with its registry entry in place still fails the update", async ({ expect, tmpDir }) => {
  const { runs, ...result } = await runProbe(await tmpDir.createTempDir({ prefix: "nsis-uninstall-old-version" }), { exitCode: DIED, unregisters: false })
  expect(result).toEqual({ code: 2, uninstallerExitCode: String(DIED), errorFlag: "0" })
  expect(runs).toHaveLength(5)
})

test.ifWindows("the registry entry under the second uninstall key counts as in place", async ({ expect, tmpDir }) => {
  const dir = await tmpDir.createTempDir({ prefix: "nsis-uninstall-old-version" })
  const { runs, ...result } = await runProbe(dir, { exitCode: DIED, unregisters: false, secondKey: true })
  expect(result).toEqual({ code: 2, uninstallerExitCode: String(DIED), errorFlag: "0" })
  // not more: the empty first key sets the error flag on each check, which must not reach the next attempt as "could not start"
  expect(runs).toHaveLength(5)
})
