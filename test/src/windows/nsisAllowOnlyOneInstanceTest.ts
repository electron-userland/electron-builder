import type { ToolsetConfig } from "app-builder-lib/internal"
import { getMakeNsisPath, getNsisPluginsPath } from "app-builder-lib/src/toolsets/nsis"
import { spawnAndWriteWithOutput } from "builder-util"
import { findExecutable } from "builder-util/src/executables"
import { windowsPowerShellPath } from "builder-util-runtime"
import { spawn, spawnSync } from "child_process"
import { existsSync } from "fs"
import * as fs from "fs/promises"
import * as path from "path"
import { setTimeout as delay } from "timers/promises"
import { beforeAll, expect } from "vitest"

const templatePath = path.join(__dirname, "../../../packages/app-builder-lib/templates/nsis/include/allowOnlyOneInstallerInstance.nsh")
const uninstallerPath = path.join(__dirname, "../../../packages/app-builder-lib/templates/nsis/uninstaller.nsh")
const installUtilPath = path.join(__dirname, "../../../packages/app-builder-lib/templates/nsis/include/installUtil.nsh")

// the environment variables the running-app check hands the directories to PowerShell in
const INSTDIR_ENV = "ELECTRON_BUILDER_PROCESS_PATH_FILTER_INSTDIR"
const INSTALL_LOCATION_ENV = "ELECTRON_BUILDER_PROCESS_PATH_FILTER_${_ROOT_KEY}"
// the environment variable that holds the process ID of the installer or uninstaller, which the PowerShell commands skip
const PID_ENV = "ELECTRON_BUILDER_PROCESS_PATH_FILTER_PID"
// the environment variable that holds the process ID of the installer that runs the uninstaller of the installed version, which the
// PowerShell commands skip as well
const INSTALLER_PID_ENV = "ELECTRON_BUILDER_PROCESS_PATH_FILTER_INSTALLER_PID"
// the environment variables FIND_PROCESS hands the image name and the user name to cmd.exe in, for tasklist
const IMAGE_NAME_ENV = "ELECTRON_BUILDER_TASKLIST_FILTER_IMAGENAME"
const USER_NAME_ENV = "ELECTRON_BUILDER_TASKLIST_FILTER_USERNAME"

// the statement every PowerShell command of the template starts with, NSIS-escaped
const FIXED_MODULE_PATH = "$$env:PSModulePath = $$PSHOME + '\\Modules'; "

const powerShellCalls = (text: string) => text.split("\n").filter(line => line.includes("nsExec::Exec") && line.includes('"$PowerShellPath"'))

// the NSIS variables, registers and defines a line refers to; $$ is a literal $ (for PowerShell), not a variable
const nsisVariables = (line: string) => line.replaceAll("$$", "").match(/\$(\{[^}]*\}|\w+)/g) ?? []

// The PowerShell to run the commands in: the in-box Windows PowerShell on Windows (where the installer runs them), elsewhere
// PowerShell 7 when it is installed at its default location
function processCheckPowerShell(): string | null {
  try {
    return process.platform === "win32" ? windowsPowerShellPath() : findExecutable("pwsh", null)
  } catch {
    return null
  }
}
const PROCESS_CHECK_POWERSHELL = processCheckPowerShell()

async function makensis(dir: string, script: Array<string>, nsis?: ToolsetConfig["nsis"]): Promise<void> {
  const tool = await getMakeNsisPath(nsis, dir)
  await spawnAndWriteWithOutput(tool.path, ["-WX", "-V2", "-"], script.join("\n"), { env: { ...process.env, ...tool.env } })
}

// CHECK_APP_RUNNING with the template's own process check, and CHECK_APP_RUNNING_AGAIN in the installer, as the installer or the
// uninstaller inserts them, per user or per machine. Compiled only, never run.
async function compileCheckAppRunning(dir: string, name: string, isUninstaller: boolean, isPerMachine: boolean, nsis?: ToolsetConfig["nsis"]): Promise<void> {
  const plugins = await getNsisPluginsPath(nsis, dir)
  await makensis(
    dir,
    [
      "Unicode true",
      "RequestExecutionLevel user",
      "SilentInstall silent",
      `!addincludedir "${path.dirname(templatePath)}"`,
      `!addplugindir /x86-unicode "${path.join(plugins, "x86-unicode")}"`,
      "!include LogicLib.nsh",
      ...(isUninstaller ? ["!define BUILD_UNINSTALLER"] : []),
      ...(isPerMachine ? ["!define INSTALL_MODE_PER_ALL_USERS"] : []),
      '!define APP_GUID "nsis-process-check-test"',
      '!define INSTALL_REGISTRY_KEY "Software\\${APP_GUID}"',
      '!define APP_EXECUTABLE_FILENAME "Test App.exe"',
      '!define PRODUCT_NAME "Test App"',
      // the generated command-line flag, not run here
      "!define isUpdated '$R9 == 1'",
      "!include allowOnlyOneInstallerInstance.nsh",
      ...["appProcessCheckFailed", "appRunning", "appClosing", "appCannotBeClosed"].map(it => `LangString ${it} 1033 "${it}"`),
      `OutFile "${path.join(dir, `${name}.exe`)}"`,
      ...(isUninstaller
        ? [
            // as uninstaller.nsh inserts it
            "Function .onInit",
            `  WriteUninstaller "${path.join(dir, `${name}-uninstaller.exe`)}"`,
            "FunctionEnd",
            "Function un.checkAppRunning",
            "  !insertmacro CHECK_APP_RUNNING",
            "FunctionEnd",
            "Function un.onInit",
            "  Call un.checkAppRunning",
            "FunctionEnd",
            "Section",
            "SectionEnd",
            "Section Uninstall",
            "SectionEnd",
          ]
        : // as installSection.nsh inserts them
          ["Section", "  !insertmacro CHECK_APP_RUNNING", "  !insertmacro CHECK_APP_RUNNING_AGAIN", "SectionEnd"]),
    ],
    nsis
  )
}

// exit codes of the FIND_PROCESS probe
const RUNNING = 0
const NOT_RUNNING = 1
const POWERSHELL_NOT_AVAILABLE = 99
const VARIABLES_SET_AFTER_CHECK = 20
const FOUND_OTHER_AFTER_CHECK = 21

// the environment variables of the process filter, which FIND_PROCESS and KILL_PROCESS set only while their PowerShell command runs
const FILTER_VARIABLES = ["INSTDIR", "HKCU", "HKLM", "PID", "INSTALLER_PID"].map(it => `ELECTRON_BUILDER_PROCESS_PATH_FILTER_${it}`)

// NSIS lines that append the values of the environment variables of the process filter to $R8 ($R9 is scratch)
const appendFilterVariables = () => FILTER_VARIABLES.flatMap(it => [`  ReadEnvStr $R9 ${it}`, '  StrCpy $R8 "$R8$R9"'])

// Runs the installer's CHECK_APP_RUNNING with $INSTDIR and the InstallLocation in HKCU read from the environment (PROBE_INSTDIR and
// PROBE_INSTALL_LOCATION, so the script holds neither directory) and exits with the result of FIND_PROCESS with PowerShell: RUNNING when a
// process runs from one of the directories, NOT_RUNNING when none does, POWERSHELL_NOT_AVAILABLE when PowerShell is not available. Once the
// check is done it runs FIND_PROCESS again, as a custom script (customInstall) can, after the InstallLocation is removed from the registry,
// and exits with FOUND_OTHER_AFTER_CHECK when that finds other than the check found, and with VARIABLES_SET_AFTER_CHECK when an environment
// variable of the process filter is set before or after it.
async function compileFindProcessProbe(dir: string): Promise<string> {
  const probe = path.join(dir, "find-process.exe")
  const plugins = await getNsisPluginsPath(undefined, dir)
  await makensis(dir, [
    "Unicode true",
    "RequestExecutionLevel user",
    "SilentInstall silent",
    `!addincludedir "${path.dirname(templatePath)}"`,
    `!addplugindir /x86-unicode "${path.join(plugins, "x86-unicode")}"`,
    "!include LogicLib.nsh",
    '!define APP_GUID "nsis-process-check-test"',
    '!define INSTALL_REGISTRY_KEY "Software\\${APP_GUID}"',
    // inserted by CHECK_APP_RUNNING once the filter is built
    "!macro customCheckAppRunning",
    "  !insertmacro IS_POWERSHELL_AVAILABLE",
    `  StrCpy $R1 ${POWERSHELL_NOT_AVAILABLE}`,
    "  ${if} $IsPowerShellAvailable == 0",
    '    !insertmacro FIND_PROCESS "unused.exe" $R1',
    "  ${endIf}",
    "!macroend",
    "!include allowOnlyOneInstallerInstance.nsh",
    // the message of ABORT_PROCESS_CHECK, which IS_POWERSHELL_AVAILABLE and FIND_PROCESS insert
    'LangString appProcessCheckFailed 1033 "appProcessCheckFailed"',
    `OutFile "${probe}"`,
    "Section",
    "  ReadEnvStr $INSTDIR PROBE_INSTDIR",
    "  ReadEnvStr $R0 PROBE_INSTALL_LOCATION",
    '  WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation $R0',
    "  !insertmacro CHECK_APP_RUNNING",
    '  DeleteRegKey HKCU "${INSTALL_REGISTRY_KEY}"',
    '  StrCpy $R8 ""',
    ...appendFilterVariables(),
    "  ${if} $IsPowerShellAvailable == 0",
    '    !insertmacro FIND_PROCESS "unused.exe" $R2',
    "    ${if} $R2 != $R1",
    `      StrCpy $R1 ${FOUND_OTHER_AFTER_CHECK}`,
    "    ${endIf}",
    "  ${endIf}",
    ...appendFilterVariables(),
    '  ${if} $R8 != ""',
    `    StrCpy $R1 ${VARIABLES_SET_AFTER_CHECK}`,
    "  ${endIf}",
    "  SetErrorLevel $R1",
    "SectionEnd",
  ])
  return probe
}

// Runs the installer's CHECK_APP_RUNNING with $INSTDIR read from PROBE_INSTDIR, then KILL_PROCESS with PowerShell, forced, and exits with
// the result of FIND_PROCESS after it: NOT_RUNNING when no process runs from $INSTDIR, RUNNING when one does, POWERSHELL_NOT_AVAILABLE when
// PowerShell is not available. A probe that KILL_PROCESS ends exits with the exit code that Stop-Process gives it.
async function compileKillProcessProbe(dir: string): Promise<string> {
  const probe = path.join(dir, "kill-process.exe")
  const plugins = await getNsisPluginsPath(undefined, dir)
  await makensis(dir, [
    "Unicode true",
    "RequestExecutionLevel user",
    "SilentInstall silent",
    `!addincludedir "${path.dirname(templatePath)}"`,
    `!addplugindir /x86-unicode "${path.join(plugins, "x86-unicode")}"`,
    "!include LogicLib.nsh",
    '!define APP_GUID "nsis-process-check-test"',
    '!define INSTALL_REGISTRY_KEY "Software\\${APP_GUID}"',
    // inserted by CHECK_APP_RUNNING once the filter is built
    "!macro customCheckAppRunning",
    "  !insertmacro IS_POWERSHELL_AVAILABLE",
    `  StrCpy $R1 ${POWERSHELL_NOT_AVAILABLE}`,
    "  ${if} $IsPowerShellAvailable == 0",
    '    !insertmacro KILL_PROCESS "unused.exe" 1',
    "    Sleep 1000",
    '    !insertmacro FIND_PROCESS "unused.exe" $R1',
    "  ${endIf}",
    "!macroend",
    "!include allowOnlyOneInstallerInstance.nsh",
    // declared by the template without a customCheckAppRunning
    "Var pid",
    // the message of ABORT_PROCESS_CHECK, which IS_POWERSHELL_AVAILABLE and FIND_PROCESS insert
    'LangString appProcessCheckFailed 1033 "appProcessCheckFailed"',
    `OutFile "${probe}"`,
    "Section",
    // the PID that the taskkill command line of KILL_PROCESS spares, as GetProcessInfo sets it in the installer
    "  System::Call 'kernel32::GetCurrentProcessId() i .s'",
    "  Pop $pid",
    "  ReadEnvStr $INSTDIR PROBE_INSTDIR",
    "  !insertmacro CHECK_APP_RUNNING",
    "  SetErrorLevel $R1",
    "SectionEnd",
  ])
  return probe
}

// the exit code of the launcher once the program it runs has exited: LAUNCHER_DONE + the exit code of that program
const LAUNCHER_DONE = 30

// Stands in for an installer that runs the uninstaller of the installed version: the uninstallOldVersion macro of installUtil.nsh, which
// sets the environment variable of the installer's process ID around the call of the uninstallOldVersion function, with a function in
// place of that one that runs the program in PROBE_PROGRAM. The launcher exits with LAUNCHER_DONE + the exit code of the program, and with
// the exit code that Stop-Process gives it when KILL_PROCESS ends it.
async function compileLauncher(dir: string): Promise<string> {
  const launcher = path.join(dir, "launcher.exe")
  const macro = /^!macro uninstallOldVersion ROOT_KEY$[\s\S]*?^!macroend$/m.exec(await fs.readFile(installUtilPath, "utf8"))
  if (macro == null) {
    throw new Error("the uninstallOldVersion macro not found in installUtil.nsh")
  }
  await makensis(dir, [
    "Unicode true",
    "RequestExecutionLevel user",
    "SilentInstall silent",
    `OutFile "${launcher}"`,
    // the root key, which the macro pushes, then the program in place of the uninstaller
    "Function uninstallOldVersion",
    "  Pop $R0",
    "  ReadEnvStr $R1 PROBE_PROGRAM",
    "  ExecWait '\"$R1\"' $R0",
    "FunctionEnd",
    macro[0],
    "Section",
    "  !insertmacro uninstallOldVersion SHELL_CONTEXT",
    `  IntOp $R0 $R0 + ${LAUNCHER_DONE}`,
    "  SetErrorLevel $R0",
    "SectionEnd",
  ])
  return launcher
}

// the exit code of the custom-script probe once its KILL_PROCESS has run
const CUSTOM_KILL_DONE = 0

// Stands in for an uninstaller whose customUnInstall ends the processes of the app once the running-app check is done: it inserts the body
// of un.checkAppRunning from uninstaller.nsh, with a customCheckAppRunning that only selects PowerShell and $INSTDIR read from PROBE_INSTDIR,
// then runs KILL_PROCESS with PowerShell, forced, as a custom script can. It exits with CUSTOM_KILL_DONE, or with POWERSHELL_NOT_AVAILABLE
// when PowerShell is not available.
async function compileCustomKillProbe(dir: string): Promise<string> {
  const probe = path.join(dir, "custom-kill.exe")
  const plugins = await getNsisPluginsPath(undefined, dir)
  const checkAppRunning = /^Function un\.checkAppRunning$([\s\S]*?)^FunctionEnd$/m.exec(await fs.readFile(uninstallerPath, "utf8"))
  if (checkAppRunning == null) {
    throw new Error("un.checkAppRunning not found in uninstaller.nsh")
  }
  await makensis(dir, [
    "Unicode true",
    "RequestExecutionLevel user",
    "SilentInstall silent",
    `!addincludedir "${path.dirname(templatePath)}"`,
    `!addplugindir /x86-unicode "${path.join(plugins, "x86-unicode")}"`,
    "!include LogicLib.nsh",
    "!define BUILD_UNINSTALLER",
    '!define APP_GUID "nsis-process-check-test"',
    '!define INSTALL_REGISTRY_KEY "Software\\${APP_GUID}"',
    // inserted by CHECK_APP_RUNNING once the filter is built
    "!macro customCheckAppRunning",
    "  !insertmacro IS_POWERSHELL_AVAILABLE",
    "!macroend",
    "!include allowOnlyOneInstallerInstance.nsh",
    // declared by the template without a customCheckAppRunning
    "Var pid",
    // the message of ABORT_PROCESS_CHECK, which IS_POWERSHELL_AVAILABLE inserts
    'LangString appProcessCheckFailed 1033 "appProcessCheckFailed"',
    `OutFile "${probe}"`,
    "Section",
    // the PID that the taskkill command line of KILL_PROCESS spares, as GetProcessInfo sets it in the uninstaller
    "  System::Call 'kernel32::GetCurrentProcessId() i .s'",
    "  Pop $pid",
    "  ReadEnvStr $INSTDIR PROBE_INSTDIR",
    checkAppRunning[1],
    `  StrCpy $R1 ${POWERSHELL_NOT_AVAILABLE}`,
    "  ${if} $IsPowerShellAvailable == 0",
    '    !insertmacro KILL_PROCESS "Test App.exe" 1',
    `    StrCpy $R1 ${CUSTOM_KILL_DONE}`,
    "  ${endIf}",
    "  SetErrorLevel $R1",
    "SectionEnd",
  ])
  return probe
}

// exit codes of the error-flag probe
const ERRORS_SET = 50
const ERRORS_CLEAR = 51

// Runs CHECK_APP_RUNNING of the installer or the uninstaller with the error flag set before it, as an earlier instruction can leave it,
// and exits with the state of the flag where a customCheckAppRunning starts: ERRORS_SET or ERRORS_CLEAR. $INSTDIR is read from
// PROBE_INSTDIR. The installer finds no InstallLocation in the registry, and the uninstaller no process ID of an installer in its
// environment, which ReadRegStr and ReadEnvStr report with the error flag.
async function compileErrorFlagProbe(dir: string, isUninstaller: boolean): Promise<string> {
  const probe = path.join(dir, `error-flag-${isUninstaller ? "uninstaller" : "installer"}.exe`)
  const plugins = await getNsisPluginsPath(undefined, dir)
  await makensis(dir, [
    "Unicode true",
    "RequestExecutionLevel user",
    "SilentInstall silent",
    `!addincludedir "${path.dirname(templatePath)}"`,
    `!addplugindir /x86-unicode "${path.join(plugins, "x86-unicode")}"`,
    "!include LogicLib.nsh",
    ...(isUninstaller ? ["!define BUILD_UNINSTALLER"] : []),
    '!define APP_GUID "nsis-process-check-test"',
    '!define INSTALL_REGISTRY_KEY "Software\\${APP_GUID}"',
    // inserted by CHECK_APP_RUNNING once the filter is built
    "!macro customCheckAppRunning",
    `  StrCpy $R1 ${ERRORS_CLEAR}`,
    "  ${if} ${Errors}",
    `    StrCpy $R1 ${ERRORS_SET}`,
    "  ${endIf}",
    "!macroend",
    "!include allowOnlyOneInstallerInstance.nsh",
    `OutFile "${probe}"`,
    "Section",
    "  ReadEnvStr $INSTDIR PROBE_INSTDIR",
    "  SetErrors",
    "  !insertmacro CHECK_APP_RUNNING",
    "  SetErrorLevel $R1",
    "SectionEnd",
  ])
  return probe
}

// exit codes of the fallback probe (FALLBACK_NOT_RUNNING is the result of FIND_PROCESS)
const FALLBACK_NOT_RUNNING = 1
const FALLBACK_ENDED = 10
const FALLBACK_NOT_ENDED = 11
const FALLBACK_REGISTERS_CHANGED = 12
const FALLBACK_STACK_CHANGED = 13
const FALLBACK_VARIABLES_SET = 14

// Runs FIND_PROCESS and KILL_PROCESS of the installer per user or per machine without PowerShell, for the image name in PROBE_IMAGE_NAME
// (read at run time, so the script holds no character of it), and exits with FALLBACK_NOT_RUNNING when no process of that name runs,
// FALLBACK_ENDED when one runs and KILL_PROCESS ends it, FALLBACK_NOT_ENDED when FIND_PROCESS finds it after KILL_PROCESS,
// FALLBACK_REGISTERS_CHANGED when FIND_PROCESS or KILL_PROCESS changes a register other than the one FIND_PROCESS returns in,
// FALLBACK_STACK_CHANGED when one of them leaves the stack other than it found it, and FALLBACK_VARIABLES_SET when an environment variable
// that FIND_PROCESS hands cmd.exe a name in is set after it. Each parameter is passed in a register the macro writes:
// the image name in $2 to FIND_PROCESS, and to KILL_PROCESS the image name in $0 and the force flag in $1. So the probe also exits with
// FALLBACK_NOT_RUNNING while the process runs when FIND_PROCESS writes $2 before it reads the image name (the escape loop, which empties $2
// first, passes tasklist an empty image name, which matches no process), and with FALLBACK_NOT_ENDED when KILL_PROCESS writes $1 before it
// reads the force flag (taskkill runs without /F, which only asks the windows of a process to close and does not end the sleeper) or $0
// before it reads the image name (taskkill runs for the image name "1").
async function compileFallbackProbe(dir: string, isPerMachine: boolean): Promise<string> {
  const probe = path.join(dir, `fallback-${isPerMachine ? "per-machine" : "per-user"}.exe`)
  const plugins = await getNsisPluginsPath(undefined, dir)
  // the macro between a marker pushed before it and a Pop after it, which gets the marker back when the macro leaves the stack as it found
  // it ($R3 is emptied first, as a Pop from an empty stack keeps the variable); $R4 counts the macros that do not
  const keepsStack = (macro: string) => [
    '  Push "stack marker"',
    `  ${macro}`,
    '  StrCpy $R3 ""',
    "  Pop $R3",
    '  ${if} $R3 != "stack marker"',
    "    IntOp $R4 $R4 + 1",
    "  ${endIf}",
  ]
  await makensis(dir, [
    "Unicode true",
    "RequestExecutionLevel user",
    "SilentInstall silent",
    `!addincludedir "${path.dirname(templatePath)}"`,
    `!addplugindir /x86-unicode "${path.join(plugins, "x86-unicode")}"`,
    "!include LogicLib.nsh",
    ...(isPerMachine ? ["!define INSTALL_MODE_PER_ALL_USERS"] : []),
    '!define APP_GUID "nsis-process-check-test"',
    '!define INSTALL_REGISTRY_KEY "Software\\${APP_GUID}"',
    // inserted by CHECK_APP_RUNNING once its variables are set
    "!macro customCheckAppRunning",
    // as when PowerShell is not available
    "  StrCpy $IsPowerShellAvailable 1",
    "  ReadEnvStr $R5 PROBE_IMAGE_NAME",
    ...["r0", "r1", "$R5", "r3"].map((it, index) => `  StrCpy $${index} "${it}"`),
    "  StrCpy $R4 0",
    "  StrCpy $R6 0",
    ...keepsStack('!insertmacro FIND_PROCESS "$2" $R1'),
    '  ${if} "$0 $1 $2 $3" != "r0 r1 $R5 r3"',
    `    StrCpy $R1 ${FALLBACK_REGISTERS_CHANGED}`,
    "  ${elseIf} $R1 == 0",
    "    StrCpy $0 $2",
    "    StrCpy $1 1",
    ...keepsStack('!insertmacro KILL_PROCESS "$0" $1'),
    // a changed register sets $R6, as $R1 is set below from the result of FIND_PROCESS
    '    ${if} "$0 $1 $2 $3" != "$R5 1 $R5 r3"',
    "      StrCpy $R6 1",
    "    ${endIf}",
    '    StrCpy $0 "r0"',
    '    StrCpy $1 "r1"',
    "    Sleep 1000",
    ...keepsStack('!insertmacro FIND_PROCESS "$2" $R2'),
    `    StrCpy $R1 ${FALLBACK_NOT_ENDED}`,
    "    ${if} $R2 != 0",
    `      StrCpy $R1 ${FALLBACK_ENDED}`,
    "    ${endIf}",
    '    ${if} "$0 $1 $2 $3" != "r0 r1 $R5 r3"',
    `      StrCpy $R1 ${FALLBACK_REGISTERS_CHANGED}`,
    "    ${endIf}",
    "  ${endIf}",
    "  ${if} $R6 != 0",
    `    StrCpy $R1 ${FALLBACK_REGISTERS_CHANGED}`,
    "  ${endIf}",
    "  ${if} $R4 != 0",
    `    StrCpy $R1 ${FALLBACK_STACK_CHANGED}`,
    "  ${endIf}",
    `  ReadEnvStr $R7 ${IMAGE_NAME_ENV}`,
    `  ReadEnvStr $R8 ${USER_NAME_ENV}`,
    '  ${if} "$R7$R8" != ""',
    `    StrCpy $R1 ${FALLBACK_VARIABLES_SET}`,
    "  ${endIf}",
    "!macroend",
    "!include allowOnlyOneInstallerInstance.nsh",
    // declared by IS_POWERSHELL_AVAILABLE and by the template without a customCheckAppRunning
    "Var IsPowerShellAvailable",
    "Var pid",
    // the message of ABORT_PROCESS_CHECK, which FIND_PROCESS inserts
    'LangString appProcessCheckFailed 1033 "appProcessCheckFailed"',
    `OutFile "${probe}"`,
    "Section",
    // the PID that KILL_PROCESS spares, as GetProcessInfo sets it in the installer
    "  System::Call 'kernel32::GetCurrentProcessId() i .s'",
    "  Pop $pid",
    "  !insertmacro CHECK_APP_RUNNING",
    "  SetErrorLevel $R1",
    "SectionEnd",
  ])
  return probe
}

// a program that only waits
async function compileSleeper(dir: string): Promise<string> {
  const file = path.join(dir, "sleeper.exe")
  await makensis(dir, ["Unicode true", "RequestExecutionLevel user", "SilentInstall silent", `OutFile "${file}"`, "Section", "  Sleep 120000", "SectionEnd"])
  return file
}

function run(file: string, env: NodeJS.ProcessEnv): Promise<number | null> {
  return new Promise((resolve, reject) => {
    // a probe that waits on something is stopped after a minute and fails with exit code null
    const child = spawn(file, [], { stdio: "ignore", timeout: 60_000, env })
    child.on("error", reject)
    child.on("exit", code => resolve(code))
  })
}

let templateContent: string

// for a script that inserts FIND_PROCESS or KILL_PROCESS without CHECK_APP_RUNNING: the macros they insert around their PowerShell
// command, and the variables of CHECK_APP_RUNNING these read, set in .onInit as CHECK_APP_RUNNING sets them (makensis reports a variable
// that no instruction sets, warning 6001, which -WX makes an error)
const filterVariableMacros = () => {
  const names = ["INSTDIR", "HKCU", "HKLM", "INSTALLER_PID"]
  return [
    ...names.map(it => `Var processPathFilter${it}`),
    "Function .onInit",
    ...names.map(it => `  StrCpy $processPathFilter${it} ""`),
    "FunctionEnd",
    templateContent.match(/!macro SET_PROCESS_PATH_FILTER_VARIABLES[\s\S]*?!macroend/)![0],
    templateContent.match(/!macro REMOVE_PROCESS_PATH_FILTER_VARIABLES[\s\S]*?!macroend/)![0],
  ]
}

const withoutComments = (text: string) =>
  text
    .split("\n")
    .filter(line => !line.trim().startsWith("#"))
    .join("\n")
let findProcessMacro: string

describe("allowOnlyOneInstallerInstance.nsh", { concurrent: false }, () => {
  beforeAll(async () => {
    templateContent = await fs.readFile(templatePath, "utf8")

    // Extract just the FIND_PROCESS macro body for targeted assertions
    const match = templateContent.match(/!macro FIND_PROCESS[\s\S]*?!macroend/)
    findProcessMacro = match ? match[0] : ""
  })

  describe("IS_POWERSHELL_AVAILABLE macro", () => {
    let availabilityMacro: string

    beforeAll(() => {
      const match = templateContent.match(/!macro IS_POWERSHELL_AVAILABLE[\s\S]*?!macroend/)
      expect(match).not.toBeNull()
      availabilityMacro = withoutComments(match![0])
    })

    // Wine's powershell.exe runs nothing and exits with 0, which FIND_PROCESS reads as "the app is running"
    // (runtime behavior: nsisPowerShellAvailabilityTest)
    test("requires the sentinel exit code 37, which only a PowerShell that ran the probe returns", () => {
      expect(availabilityMacro).toMatch(/Get-Command Get-CimInstance -ErrorAction SilentlyContinue\) \{ exit 37 \} else \{ exit 1 \}/)
      expect(availabilityMacro).toMatch(/\$\{if\} \$0 == 37\s+nsExec::Exec [^\n]*Get-ExecutionPolicy -Scope Process/)
    })

    // Maintainer decision (#10410): only a probe timeout aborts; any other non-sentinel result keeps the tasklist fallback (#10442)
    test("treats every non-sentinel first result except a timeout as unavailable", () => {
      expect(availabilityMacro).toMatch(/\$\{if\} \$0 == 37[\s\S]*?\$\{elseIf\} \$0 != "timeout"\s+StrCpy \$0 1\s+\$\{endIf\}/)
    })

    test("aborts only on a timeout", () => {
      expect(instructions(availabilityMacro)).toContain('${if} $0 == "timeout" !insertmacro ABORT_PROCESS_CHECK ${endIf}')
      expect(availabilityMacro.match(/!insertmacro ABORT_PROCESS_CHECK/g)).toHaveLength(1)
      // neither a crash exit code (e.g. 0xC0000142), nsExec "error" nor exit 0/1 may reach the abort
      expect(availabilityMacro).not.toMatch(/\$\{andIf\} \$0 != "error"/)
      expect(availabilityMacro).not.toMatch(/\$0 != 1\b/)
    })
  })

  describe("FIND_PROCESS macro — PowerShell path", () => {
    test("uses path-based matching (not name-based)", () => {
      expect(findProcessMacro).toContain("$$_.Path -and ($processPathFilter)")
    })

    test("exits with 0 when matching processes found, 1 when not", () => {
      expect(findProcessMacro).toContain("exit 0")
      expect(findProcessMacro).toContain("exit 1")
    })
  })

  describe("FIND_PROCESS macro — tasklist path (PowerShell unavailable, or its query exits with 3)", () => {
    test("does NOT use find.exe (substring match) for process detection", () => {
      // find.exe does an unanchored substring search and causes false positives
      // when another running process name *contains* the app name
      expect(findProcessMacro).not.toContain('"$FindPath"')
      expect(findProcessMacro).not.toContain("find.exe")
    })

    test("does NOT use nsProcess::FindProcess (partial name match) in fallback", () => {
      // nsProcess::FindProcess matches by process name substring, not full path,
      // causing false positives when e.g. "FooHelper.exe" is running and app is "Foo.exe"
      expect(findProcessMacro).not.toContain("nsProcess::FindProcess")
    })

    test("lists the processes of the file as CSV rows without a header, in both install modes", () => {
      expect(findProcessMacro.split(`/FI "IMAGENAME eq %${IMAGE_NAME_ENV}%" /FO CSV /NH"\``)).toHaveLength(3)
    })

    test("hands cmd.exe the image name and the user name in environment variables, set from registers right before it starts and removed right after", () => {
      const lines = withoutComments(findProcessMacro)
        .split("\n")
        .map(line => line.trim())
      const start = lines.indexOf(`System::Call 'kernel32::SetEnvironmentVariable(t "${IMAGE_NAME_ENV}", t r2)'`)
      expect(start).toBeGreaterThan(-1)
      // $2 holds the image name with each single quote escaped for WQL, $3 a copy of the user name: System::Call reads the value from the
      // register itself, so no character of it is parsed as part of the call
      expect(lines.slice(start, start + 11).map(line => line.replace(/ `.*$/, ""))).toEqual([
        `System::Call 'kernel32::SetEnvironmentVariable(t "${IMAGE_NAME_ENV}", t r2)'`,
        "!ifdef INSTALL_MODE_PER_ALL_USERS",
        "nsExec::ExecToStack /OEM",
        "!else",
        "StrCpy $3 $processUserName",
        `System::Call 'kernel32::SetEnvironmentVariable(t "${USER_NAME_ENV}", t r3)'`,
        "nsExec::ExecToStack /OEM",
        `System::Call 'kernel32::SetEnvironmentVariable(t "${USER_NAME_ENV}", p 0)'`,
        "!endif",
        `System::Call 'kernel32::SetEnvironmentVariable(t "${IMAGE_NAME_ENV}", p 0)'`,
        // the exit code of the command, then its output
        "Pop $0",
      ])
    })
  })

  describe("FIND_PROCESS macro — registers", () => {
    // FIND_PROCESS runs in _CHECK_APP_RUNNING_BODY and in customCheckAppRunning macros, which can pass one of $0-$3 and the same register as
    // both parameters
    test("keeps the registers it uses: it reads the image name before it writes a register, and pops each result before they are restored", () => {
      expect(instructions(findProcessMacro)).toMatch(/^!macro FIND_PROCESS _FILE _RETURN Push \$0 Push \$1 Push \$2 Push \$3 StrCpy \$1 "\$\{_FILE\}" /)
      const stack = withoutComments(findProcessMacro)
        .split("\n")
        .map(line => line.trim())
        .filter(line => /^(Push|Pop|Exch|nsExec::)/.test(line))
        .map(line => line.replace(/ `.*$/, ""))
      expect(stack).toEqual([
        "Push $0",
        "Push $1",
        "Push $2",
        "Push $3",
        // the query and its result: the exit code, "timeout" or "error"
        "nsExec::Exec /TIMEOUT=${APP_PROCESS_QUERY_TIMEOUT}",
        "Pop $0",
        // or tasklist per machine or per user, its exit code and its output
        "nsExec::ExecToStack /OEM",
        "nsExec::ExecToStack /OEM",
        "Pop $0",
        "Pop $0",
        // the registers, then the result
        "Pop $3",
        "Pop $2",
        "Pop $1",
        "Exch $0",
        "Pop ${_RETURN}",
      ])
    })
  })

  describe("CHECK_APP_RUNNING macro", () => {
    test("customCheckAppRunning escape hatch is preserved", () => {
      expect(templateContent).toContain("!ifmacrodef customCheckAppRunning")
      expect(templateContent).toContain("!insertmacro customCheckAppRunning")
    })

    test("FindPath variable is removed (no longer used after fix)", () => {
      expect(templateContent).not.toContain("FindPath")
    })

    // custom scripts (customCheckAppRunning, customInstall, customUnInstall) can start cmd.exe by $CmdPath
    test("CmdPath and PowerShellPath hold the absolute paths of cmd.exe and Windows PowerShell", () => {
      const checkMacro = templateContent.match(/!macro CHECK_APP_RUNNING[\s\S]*?!macroend/)
      expect(checkMacro).not.toBeNull()
      expect(checkMacro![0]).toContain("Var /GLOBAL CmdPath")
      expect(checkMacro![0]).toContain('StrCpy $CmdPath "$SYSDIR\\cmd.exe"')
      // set before customCheckAppRunning is inserted
      expect(checkMacro![0].indexOf('StrCpy $CmdPath "$SYSDIR\\cmd.exe"')).toBeLessThan(checkMacro![0].indexOf("!insertmacro customCheckAppRunning"))
      expect(checkMacro![0]).toContain("Var /GLOBAL PowerShellPath")
      expect(checkMacro![0]).toContain('StrCpy $PowerShellPath "$SYSDIR\\WindowsPowerShell\\v1.0\\powershell.exe"')
      expect(templateContent.match(/StrCpy \$PowerShellPath /g)).toHaveLength(1)
    })

    test("the user filter of tasklist and taskkill names the user of the process token, from GetUserNameW", () => {
      const checkMacro = templateContent.match(/!macro CHECK_APP_RUNNING[\s\S]*?!macroend/)
      expect(checkMacro).not.toBeNull()
      // per user only: the variable is set where FIND_PROCESS and KILL_PROCESS read it
      expect(withoutComments(checkMacro![0])).toMatch(
        /!ifndef INSTALL_MODE_PER_ALL_USERS\s+Var \/GLOBAL processUserName\s+System::Call 'advapi32::GetUserNameW\(w \.s, \*i \$\{NSIS_MAX_STRLEN\}\)'\s+Pop \$processUserName\s+!endif/
      )
      // set once, by the Pop above
      expect(withoutComments(templateContent).match(/\$processUserName/g)).toHaveLength(3)
      // FIND_PROCESS (by its environment variable) and KILL_PROCESS per user
      expect(templateContent.match(/USERNAME eq [^"]*"/g)).toEqual([`USERNAME eq %${USER_NAME_ENV}%"`, 'USERNAME eq $processUserName"'])
      // no name is read from the environment: the only variable read is the process ID that uninstallOldVersion hands the uninstaller
      expect(withoutComments(templateContent).match(/ReadEnvStr .*/g)).toEqual([`ReadEnvStr $processPathFilterINSTALLER_PID ${INSTALLER_PID_ENV}`])
    })

    test("path filter matches $INSTDIR with a trailing backslash (no sibling-directory false positives)", () => {
      const checkMacro = templateContent.match(/!macro CHECK_APP_RUNNING[\s\S]*?!macroend/)
      expect(checkMacro).not.toBeNull()
      expect(checkMacro![0]).toContain(`$$_.Path.StartsWith($$env:${INSTDIR_ENV} + '\\', 'CurrentCultureIgnoreCase')`)
    })

    test("keeps $INSTDIR in a variable of its own, copied from the register that holds it, and builds the filter from the name of its environment variable", () => {
      const checkMacro = templateContent.match(/!macro CHECK_APP_RUNNING[\s\S]*?!macroend/)
      expect(checkMacro).not.toBeNull()
      const body = checkMacro![0]
      const keepIndex = body.indexOf("StrCpy $processPathFilterINSTDIR $R8")
      const filterIndex = body.indexOf(`StrCpy $processPathFilter "($$env:${INSTDIR_ENV} -and $$_.Path.StartsWith($$env:${INSTDIR_ENV} + '\\', 'CurrentCultureIgnoreCase'))"`)
      expect(keepIndex).toBeGreaterThan(body.indexOf("!insertmacro TRIM_TRAILING_BACKSLASHES $R8 $R9"))
      expect(filterIndex).toBeGreaterThan(keepIndex)
    })

    // the installer sets the variable only around the uninstaller of the installed version it runs (uninstallOldVersion), which inherits it
    test("reads the process ID the installer hands the uninstaller once, then removes the variables of the filter, before a custom check runs", () => {
      const checkMacro = templateContent.match(/!macro CHECK_APP_RUNNING[\s\S]*?!macroend/)
      expect(checkMacro).not.toBeNull()
      const body = withoutComments(checkMacro![0])
      const readIndex = body.indexOf(`ReadEnvStr $processPathFilterINSTALLER_PID ${INSTALLER_PID_ENV}`)
      const removeIndex = body.indexOf("!insertmacro REMOVE_PROCESS_PATH_FILTER_VARIABLES")
      // in the installer and the uninstaller, after the BUILD_UNINSTALLER guard
      expect(readIndex).toBeGreaterThan(body.indexOf("!endif", body.indexOf("!ifndef BUILD_UNINSTALLER")))
      expect(removeIndex).toBeGreaterThan(readIndex)
      expect(removeIndex).toBeLessThan(body.indexOf("!insertmacro customCheckAppRunning"))
      // the variables of the filter are set nowhere else in the check
      expect(body).not.toContain("SetEnvironmentVariable")
    })

    // ReadRegStr (APPEND_INSTALL_LOCATION_TO_PROCESS_PATH_FILTER) and ReadEnvStr set the error flag for a value that does not exist
    test("clears the error flag right before the check runs (the template's own or a customCheckAppRunning)", () => {
      const checkMacro = templateContent.match(/!macro CHECK_APP_RUNNING[\s\S]*?!macroend/)
      expect(checkMacro).not.toBeNull()
      expect(instructions(withoutComments(checkMacro![0]))).toContain("Pop $R9 Pop $R8 ClearErrors !ifmacrodef customCheckAppRunning")
    })

    test("strips trailing backslashes from $INSTDIR before appending the separator (e.g. /D=C:\\path\\)", () => {
      const checkMacro = templateContent.match(/!macro CHECK_APP_RUNNING[\s\S]*?!macroend/)
      expect(checkMacro).not.toBeNull()
      const body = checkMacro![0]
      const copyIndex = body.indexOf("StrCpy $R8 $INSTDIR")
      const trimIndex = body.indexOf("!insertmacro TRIM_TRAILING_BACKSLASHES $R8 $R9")
      const buildIndex = body.indexOf("StrCpy $processPathFilterINSTDIR $R8")
      expect(copyIndex).toBeGreaterThan(-1)
      expect(trimIndex).toBeGreaterThan(copyIndex)
      expect(buildIndex).toBeGreaterThan(trimIndex)
    })

    test("$INSTDIR normalization and its variable apply to the uninstaller too (outside the BUILD_UNINSTALLER guard)", () => {
      const checkMacro = templateContent.match(/!macro CHECK_APP_RUNNING[\s\S]*?!macroend/)
      expect(checkMacro).not.toBeNull()
      const body = checkMacro![0]
      const setIndex = body.indexOf("StrCpy $processPathFilterINSTDIR $R8")
      const guardIndex = body.indexOf("!ifndef BUILD_UNINSTALLER")
      expect(setIndex).toBeGreaterThan(-1)
      expect(guardIndex).toBeGreaterThan(-1)
      expect(setIndex).toBeLessThan(guardIndex)
      // the scratch register is saved/restored outside the guard as well
      expect(body.indexOf("Push $R8")).toBeLessThan(guardIndex)
      expect(body.indexOf("Pop $R8")).toBeGreaterThan(body.indexOf("!endif"))
    })

    test("path filter also covers previous per-user and per-machine install locations, installer only (#10022)", () => {
      const checkMacro = templateContent.match(/!macro CHECK_APP_RUNNING[\s\S]*?!macroend/)
      expect(checkMacro).not.toBeNull()
      expect(checkMacro![0]).toContain("!insertmacro APPEND_INSTALL_LOCATION_TO_PROCESS_PATH_FILTER HKCU")
      expect(checkMacro![0]).toContain("!insertmacro APPEND_INSTALL_LOCATION_TO_PROCESS_PATH_FILTER HKLM")
      // the uninstaller must keep matching only its own $INSTDIR
      expect(checkMacro![0]).toContain("!ifndef BUILD_UNINSTALLER")
    })
  })

  describe("APPEND_INSTALL_LOCATION_TO_PROCESS_PATH_FILTER macro", () => {
    let appendMacro: string

    beforeAll(() => {
      const match = templateContent.match(/!macro APPEND_INSTALL_LOCATION_TO_PROCESS_PATH_FILTER[\s\S]*?!macroend/)
      appendMacro = match ? match[0] : ""
    })

    test("skips empty InstallLocation so an empty prefix can never match every process", () => {
      expect(appendMacro).toContain('$R9 != ""')
    })

    test("skips InstallLocation equal to the $INSTDIR prefix already in the filter (deduped after normalization)", () => {
      expect(appendMacro).toContain("${andIf} $R9 != $R8")
    })

    test("adds the term of an InstallLocation only together with the variable that keeps it", () => {
      const ifIndex = appendMacro.indexOf('${if} $R9 != ""')
      const keepIndex = appendMacro.indexOf("StrCpy $processPathFilter${_ROOT_KEY} $R9")
      const termIndex = appendMacro.indexOf(
        `StrCpy $processPathFilter "$processPathFilter -or ($$env:${INSTALL_LOCATION_ENV} -and $$_.Path.StartsWith($$env:${INSTALL_LOCATION_ENV} + '\\', 'CurrentCultureIgnoreCase'))"`
      )
      expect(appendMacro).toContain("Var /GLOBAL processPathFilter${_ROOT_KEY}")
      expect(ifIndex).toBeGreaterThan(-1)
      expect(keepIndex).toBeGreaterThan(ifIndex)
      expect(termIndex).toBeGreaterThan(keepIndex)
      // both in the one block of a value that is set: SET_PROCESS_PATH_FILTER_VARIABLES sets the variable the term names from it
      expect(appendMacro.indexOf("${endIf}")).toBeGreaterThan(termIndex)
      expect(appendMacro.match(/\$\{if\}/g)).toHaveLength(1)
      expect(appendMacro).not.toContain("SetEnvironmentVariable")
    })

    test("strips trailing backslashes from InstallLocation before appending the separator", () => {
      const readIndex = appendMacro.indexOf("ReadRegStr $R9")
      const trimIndex = appendMacro.indexOf("!insertmacro TRIM_TRAILING_BACKSLASHES $R9 $R7")
      const emptyCheckIndex = appendMacro.indexOf('$R9 != ""')
      expect(readIndex).toBeGreaterThan(-1)
      // trimming happens right after the registry read, so an all-backslash value is also
      // caught by the empty-value guard
      expect(trimIndex).toBeGreaterThan(readIndex)
      expect(emptyCheckIndex).toBeGreaterThan(trimIndex)
    })
  })

  describe("process filter", () => {
    test("is built from text without a variable: its terms name the environment variables that hold the directories", () => {
      const assignments = templateContent.split("\n").filter(line => line.trim().startsWith("StrCpy $processPathFilter "))
      // $INSTDIR, then each InstallLocation
      expect(assignments).toHaveLength(2)
      for (const line of assignments) {
        // the filter itself (appended to) and the registry root (HKCU or HKLM, a macro parameter) are its only NSIS variables
        expect(
          nsisVariables(line).filter(it => it !== "$processPathFilter" && it !== "${_ROOT_KEY}"),
          line
        ).toEqual([])
      }
      expect(assignments.filter(line => line.includes("$$env:ELECTRON_BUILDER_PROCESS_PATH_FILTER_"))).toHaveLength(2)
    })

    // the variables are set only while a PowerShell command of FIND_PROCESS or KILL_PROCESS runs: a filter in another PowerShell command
    // (such as one of a custom script) would otherwise compare each path against "\" alone, which every UNC path starts with
    test("each term matches no process while the environment variable it names is not set", () => {
      const code = withoutComments(templateContent)
      const terms = [...code.matchAll(/\(\$\$env:([\w${}]+) -and \$\$_\.Path\.StartsWith\(\$\$env:([\w${}]+) \+ '\\', 'CurrentCultureIgnoreCase'\)\)/g)]
      // each InstallLocation (APPEND_INSTALL_LOCATION_TO_PROCESS_PATH_FILTER), and $INSTDIR
      expect(terms.map(([, name]) => name)).toEqual([INSTALL_LOCATION_ENV, INSTDIR_ENV])
      for (const [, name, prefixName] of terms) {
        expect(prefixName).toBe(name)
      }
      // no other term
      expect(code.match(/StartsWith\(/g)).toHaveLength(2)
    })

    test("FIND_PROCESS and KILL_PROCESS set the variables right before their PowerShell command and remove them right after", () => {
      for (const name of ["FIND_PROCESS", "KILL_PROCESS"]) {
        const lines = withoutComments(templateContent.match(new RegExp(`!macro ${name}\\b[\\s\\S]*?!macroend`))![0])
          .split("\n")
          .map(line => line.trim())
        const command = lines.findIndex(line => line.startsWith("nsExec::Exec") && line.includes('"$PowerShellPath"'))
        expect(
          lines.slice(command - 1, command + 2).map(line => line.replace(/ `.*$/, "")),
          name
        ).toEqual(["!insertmacro SET_PROCESS_PATH_FILTER_VARIABLES", "nsExec::Exec /TIMEOUT=${APP_PROCESS_QUERY_TIMEOUT}", "!insertmacro REMOVE_PROCESS_PATH_FILTER_VARIABLES"])
      }
      // nowhere else, apart from CHECK_APP_RUNNING, which removes the variables before the check
      expect(withoutComments(templateContent).match(/!insertmacro SET_PROCESS_PATH_FILTER_VARIABLES/g)).toHaveLength(2)
      expect(withoutComments(templateContent).match(/!insertmacro REMOVE_PROCESS_PATH_FILTER_VARIABLES/g)).toHaveLength(3)
    })

    test("SET_PROCESS_PATH_FILTER_VARIABLES sets each variable the commands name from the stack, and REMOVE_PROCESS_PATH_FILTER_VARIABLES removes each", () => {
      const set = withoutComments(templateContent.match(/!macro SET_PROCESS_PATH_FILTER_VARIABLES[\s\S]*?!macroend/)![0])
        .split("\n")
        .map(line => line.trim())
      const setVariable = (name: string) => `System::Call 'kernel32::SetEnvironmentVariable(t "${name}", t s)'`
      // System::Call pops each value itself, so no character of it is parsed as part of the call; HKCU and HKLM are installer only
      expect(set).toEqual([
        "!macro SET_PROCESS_PATH_FILTER_VARIABLES",
        "Push $processPathFilterINSTDIR",
        setVariable(INSTDIR_ENV),
        "!ifndef BUILD_UNINSTALLER",
        "Push $processPathFilterHKCU",
        setVariable("ELECTRON_BUILDER_PROCESS_PATH_FILTER_HKCU"),
        "Push $processPathFilterHKLM",
        setVariable("ELECTRON_BUILDER_PROCESS_PATH_FILTER_HKLM"),
        "!endif",
        "System::Call 'kernel32::GetCurrentProcessId() i .s'",
        setVariable(PID_ENV),
        "Push $processPathFilterINSTALLER_PID",
        setVariable(INSTALLER_PID_ENV),
        "!macroend",
      ])
      const remove = withoutComments(templateContent.match(/!macro REMOVE_PROCESS_PATH_FILTER_VARIABLES[\s\S]*?!macroend/)![0])
        .split("\n")
        .map(line => line.trim())
      expect(remove).toEqual([
        "!macro REMOVE_PROCESS_PATH_FILTER_VARIABLES",
        ...FILTER_VARIABLES.map(it => `System::Call 'kernel32::SetEnvironmentVariable(t "${it}", p 0)'`),
        "!macroend",
      ])
      // every variable a command or the filter names
      const named = new Set(
        withoutComments(templateContent)
          .match(/\$\$env:ELECTRON_BUILDER_PROCESS_PATH_FILTER_[\w${}]+/g)!
          .map(it => it.slice("$$env:".length))
      )
      expect([...named].sort()).toEqual([INSTALL_LOCATION_ENV, INSTALLER_PID_ENV, INSTDIR_ENV, PID_ENV].sort())
    })

    test("both PowerShell commands that list processes skip the process whose ID the check sets, the installer's or uninstaller's own, and the installer that runs the uninstaller", () => {
      const queries = powerShellCalls(templateContent).filter(call => call.includes("Win32_Process"))
      // FIND_PROCESS and KILL_PROCESS
      expect(queries).toHaveLength(2)
      for (const query of queries) {
        expect(query).toContain(`? {$$_.ProcessId -ne $$env:${PID_ENV} -and $$_.ProcessId -ne $$env:${INSTALLER_PID_ENV} -and $$_.Path -and ($processPathFilter)}`)
      }
    })

    test("no PowerShell command line holds a directory: its NSIS variables are the timeout, the program, the filter and the -Force flag", () => {
      const calls = powerShellCalls(templateContent)
      expect(calls).toHaveLength(4)
      for (const call of calls) {
        expect(
          nsisVariables(call).filter(it => it !== "${APP_PROCESS_QUERY_TIMEOUT}" && it !== "$PowerShellPath" && it !== "$processPathFilter" && it !== "$0"),
          call
        ).toEqual([])
      }
    })
  })

  describe("TRIM_TRAILING_BACKSLASHES macro", () => {
    test("inspects the last character and drops it while it is a backslash (also terminates on empty value)", () => {
      const match = templateContent.match(/!macro TRIM_TRAILING_BACKSLASHES[\s\S]*?!macroend/)
      expect(match).not.toBeNull()
      const body = match![0]
      // StrCpy <temp> <var> 1 -1 reads the last character (empty string yields "", which breaks the loop)
      expect(body).toContain("StrCpy ${_TEMP} ${_VAR} 1 -1")
      expect(body).toContain('${_TEMP} != "\\"')
      // StrCpy <var> <var> -1 drops the last character
      expect(body).toContain("StrCpy ${_VAR} ${_VAR} -1")
    })
  })

  describe("KILL_PROCESS macro", () => {
    test("PowerShell path uses the same path-based filter as FIND_PROCESS", () => {
      const killMacro = templateContent.match(/!macro KILL_PROCESS[\s\S]*?!macroend/)
      expect(killMacro).not.toBeNull()
      expect(killMacro![0]).toContain("$$_.Path -and ($processPathFilter)")
    })

    test("starts taskkill by absolute path, with the force flag, in both install modes", () => {
      const killMacro = templateContent.match(/!macro KILL_PROCESS[\s\S]*?!macroend/)
      expect(killMacro).not.toBeNull()
      const body = killMacro![0]
      // a bare name is looked up in the installer's directory and the current directory first; $1 holds the image name
      expect(withoutComments(body)).not.toMatch(/[`\s]taskkill[\s`]/)
      expect(body).toContain('nsExec::Exec `"$SYSDIR\\taskkill.exe" $0 /IM "$1" /FI "PID ne $pid"`')
      expect(body).toContain('nsExec::Exec `"$SYSDIR\\taskkill.exe" $0 /IM "$1" /FI "PID ne $pid" /FI "USERNAME eq $processUserName"`')
    })

    // KILL_PROCESS runs in the retry loop of _CHECK_APP_RUNNING_BODY and in customCheckAppRunning macros
    test("keeps the registers it uses: the exit code of the command is popped before they are restored", () => {
      const killMacro = templateContent.match(/!macro KILL_PROCESS[\s\S]*?!macroend/)
      expect(killMacro).not.toBeNull()
      const stack = withoutComments(killMacro![0])
        .split("\n")
        .map(line => line.trim())
        .filter(line => /^(Push|Pop|Exch|nsExec::)/.test(line))
        .map(line => line.replace(/ `.*$/, ""))
      expect(stack).toEqual([
        "Push $0",
        "Push $1",
        'Push "${_FORCE}"',
        "Pop $0",
        // PowerShell and its result: the exit code, "timeout" or "error"
        "nsExec::Exec /TIMEOUT=${APP_PROCESS_QUERY_TIMEOUT}",
        "Pop $1",
        // or taskkill per machine or per user, and its exit code
        "nsExec::Exec",
        "nsExec::Exec",
        "Pop $1",
        // the registers
        "Pop $1",
        "Pop $0",
      ])
    })
  })

  describe("programs", () => {
    test("every program the template starts is named by a quoted absolute path", () => {
      const calls = withoutComments(templateContent)
        .split("\n")
        .map(line => line.trim())
        .filter(line => /^(nsExec::\w+|Exec|ExecWait|ExecShell|ExecShellWait)\s/.test(line))
      // the four PowerShell commands, cmd.exe (for tasklist) and taskkill per machine and per user
      expect(calls).toHaveLength(8)
      for (const call of calls) {
        // after the instruction and its options; $PowerShellPath holds an absolute path (see CHECK_APP_RUNNING)
        expect(call).toMatch(/^\S+(?: \/\S+)* `"(?:\$SYSDIR\\[^"$]+|\$PowerShellPath)" /)
      }
    })
  })

  describe("cmd.exe", () => {
    // tasklist that cmd.exe starts writes its rows to the pipe of nsExec (see FIND_PROCESS)
    test("only FIND_PROCESS starts cmd.exe, to start tasklist, and each name reaches it in an environment variable, inside the double quotes of a filter", () => {
      const lines = withoutComments(templateContent)
        .split("\n")
        .map(line => line.trim())
        .filter(line => /cmd\.exe|\$CmdPath/i.test(line))
      // /D: no AutoRun command, /V:OFF: no delayed expansion, /S: cmd.exe removes only the outer quotes; $SYSDIR is the only NSIS variable
      const tasklist = (filters: string) => `nsExec::ExecToStack /OEM \`"$SYSDIR\\cmd.exe" /D /V:OFF /S /C ""$SYSDIR\\tasklist.exe" ${filters} /FO CSV /NH"\``
      expect(lines).toEqual([
        // for custom scripts
        'StrCpy $CmdPath "$SYSDIR\\cmd.exe"',
        // per machine and per user
        tasklist(`/FI "IMAGENAME eq %${IMAGE_NAME_ENV}%"`),
        tasklist(`/FI "USERNAME eq %${USER_NAME_ENV}%" /FI "IMAGENAME eq %${IMAGE_NAME_ENV}%"`),
      ])
      expect(templateContent).not.toContain("%USERNAME%")
    })
  })

  describe("PowerShell module path", () => {
    test("every PowerShell command first sets PSModulePath to $PSHOME\\Modules", () => {
      const calls = powerShellCalls(templateContent)
      // availability probe, execution policy probe, FIND_PROCESS, KILL_PROCESS
      expect(calls).toHaveLength(4)
      for (const call of calls) {
        expect(call).toContain(` -C "${FIXED_MODULE_PATH}`)
      }
    })

    // the commands as PowerShell receives them, matching no process, run with an inherited PSModulePath that holds a module exporting the
    // cmdlets they use
    test.runIf(PROCESS_CHECK_POWERSHELL != null)("the PowerShell commands import no module from the inherited PSModulePath", { timeout: 120_000 }, async ({ tmpDir }) => {
      const powerShell = PROCESS_CHECK_POWERSHELL ?? ""
      const dir = await tmpDir.getTempDir({ prefix: "nsis-psmodulepath" })
      const marker = path.join(dir, "inherited-module-loaded")
      const moduleDir = path.join(dir, "modules", "CimCmdlets")
      await fs.mkdir(moduleDir, { recursive: true })
      const cmdlets = ["Get-CimInstance", "Get-ExecutionPolicy", "Stop-Process"]
      await fs.writeFile(
        path.join(moduleDir, "CimCmdlets.psm1"),
        `[IO.File]::WriteAllText('${marker.replace(/'/g, "''")}', 'loaded')\n${cmdlets.map(name => `function ${name} { 'Unrestricted' }`).join("\n")}\n`
      )
      await fs.writeFile(
        path.join(moduleDir, "CimCmdlets.psd1"),
        `@{ RootModule = 'CimCmdlets.psm1'; ModuleVersion = '9.9.9'; FunctionsToExport = @(${cmdlets.map(name => `'${name}'`).join(", ")}) }\n`
      )
      const env: NodeJS.ProcessEnv = {}
      // Windows environment variable names are case-insensitive, the keys of process.env copied here are not
      for (const [key, value] of Object.entries(process.env)) {
        if (key.toLowerCase() !== "psmodulepath") {
          env[key] = value
        }
      }
      env.PSModulePath = path.join(dir, "modules")
      // Bypass: under the default Restricted policy of a Windows client, the control run could not load the script module
      const run = (command: string) => {
        spawnSync(powerShell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command], { env, stdio: "ignore", timeout: 60_000 })
        return existsSync(marker)
      }

      const commands = powerShellCalls(templateContent).map(call => {
        const command = call.match(/ -C "(.*)"`$/)?.[1]
        expect(command, call).toBeDefined()
        // NSIS variables: a filter matching no process and no -Force; then NSIS's $$ escape
        return (command ?? "")
          .replaceAll("$processPathFilter", () => "$false")
          .replaceAll(" $0 ", () => " ")
          .replaceAll("$$", () => "$")
      })
      for (const command of commands) {
        expect(run(command), command).toBe(false)
      }
      // control run: without the fixed module path, the module is loaded
      const findProcess = commands[2]
      expect(findProcess).toContain("Get-CimInstance")
      expect(
        run(
          findProcess.replace(
            FIXED_MODULE_PATH.replaceAll("$$", () => "$"),
            ""
          )
        )
      ).toBe(true)
    })
  })

  describe("compiled", () => {
    test("compiles warning-free in the installer and the uninstaller, per user and per machine, with the current and the legacy NSIS toolset", async ({ tmpDir }) => {
      const dir = await tmpDir.getTempDir({ prefix: "nsis-process-check" })
      await fs.mkdir(dir, { recursive: true })
      for (const nsis of [undefined, "0.0.0"] as const) {
        for (const isUninstaller of [false, true]) {
          for (const isPerMachine of [false, true]) {
            await compileCheckAppRunning(
              dir,
              `check-${isUninstaller ? "uninstaller" : "installer"}-${isPerMachine ? "per-machine" : "per-user"}-${nsis ?? "current"}`,
              isUninstaller,
              isPerMachine,
              nsis
            )
          }
        }
      }
    })

    // the directory name holds characters that PowerShell, cmd.exe or NSIS read as syntax
    test.ifWindows(
      "finds a process that runs from $INSTDIR or from the InstallLocation in HKCU, whatever characters the directory name holds, the same once the check is done, and leaves no variable of the filter set",
      { timeout: 180_000 },
      async ({ expect, tmpDir }) => {
        const tempDir = await tmpDir.getTempDir({ prefix: "nsis-process-check" })
        await fs.mkdir(tempDir, { recursive: true })
        // the long path: Win32_Process reports the long path of a running program, and the temp directory can be an 8.3 short name
        const dir = await fs.realpath(tempDir)
        const appDir = path.join(dir, "Test App 'a’b‘c‚d‛e' $(f) ${g} `h; i & 50% ^j")
        const otherDir = path.join(dir, "other")
        await fs.mkdir(appDir)
        await fs.mkdir(otherDir)
        const appExe = path.join(appDir, "Test App.exe")
        await fs.copyFile(await compileSleeper(dir), appExe)
        const probe = await compileFindProcessProbe(dir)
        // the variable of an InstallLocation in HKLM, which the probe does not write, set in the environment the probe starts with: the
        // filter does not name it, and CHECK_APP_RUNNING removes it. So does it remove the process ID of an installer, which the
        // uninstaller of the installed version inherits (here the ID of this process, which runs from no directory the probe checks).
        const findProcess = (instDir: string, installLocation = "") =>
          run(probe, {
            ...process.env,
            PROBE_INSTDIR: instDir,
            PROBE_INSTALL_LOCATION: installLocation,
            ELECTRON_BUILDER_PROCESS_PATH_FILTER_HKLM: appDir,
            [INSTALLER_PID_ENV]: String(process.pid),
          })

        expect(await findProcess(appDir)).toBe(NOT_RUNNING)
        const app = spawn(appExe, [], { stdio: "ignore" })
        try {
          await new Promise((resolve, reject) => {
            app.once("spawn", resolve)
            app.once("error", reject)
          })
          expect(await findProcess(appDir)).toBe(RUNNING)
          expect(await findProcess(otherDir, appDir)).toBe(RUNNING)
          expect(await findProcess(otherDir)).toBe(NOT_RUNNING)
        } finally {
          app.kill()
        }
      }
    )

    // as an uninstaller run in place (_?=) or an installer started from the installation directory: the probes run from the directory
    // they check
    test.ifWindows(
      "does not count its own process: from the directory it checks, it finds the app only while the app runs, and KILL_PROCESS ends the app and not itself",
      { timeout: 180_000 },
      async ({ expect, tmpDir }) => {
        const tempDir = await tmpDir.getTempDir({ prefix: "nsis-process-check" })
        await fs.mkdir(tempDir, { recursive: true })
        // the long path, as Win32_Process reports it
        const dir = await fs.realpath(tempDir)
        const appDir = path.join(dir, "Test App")
        await fs.mkdir(appDir)
        const appExe = path.join(appDir, "Test App.exe")
        await fs.copyFile(await compileSleeper(dir), appExe)
        const findProcess = path.join(appDir, "find-process.exe")
        await fs.copyFile(await compileFindProcessProbe(dir), findProcess)
        const killProcess = path.join(appDir, "kill-process.exe")
        await fs.copyFile(await compileKillProcessProbe(dir), killProcess)
        const env = { ...process.env, PROBE_INSTDIR: appDir, PROBE_INSTALL_LOCATION: "" }

        expect(await run(findProcess, env)).toBe(NOT_RUNNING)
        const app = spawn(appExe, [], { stdio: "ignore" })
        try {
          await new Promise((resolve, reject) => {
            app.once("spawn", resolve)
            app.once("error", reject)
          })
          expect(await run(findProcess, env)).toBe(RUNNING)
          // FIND_PROCESS finds no process once KILL_PROCESS has ended the app
          expect(await run(killProcess, env)).toBe(NOT_RUNNING)
        } finally {
          app.kill()
        }
      }
    )

    // as the uninstaller of the installed version, run by an installer started from the installation directory: the kill-process probe
    // stands in for the uninstaller, outside the directory (as the copy uninstallOldVersion runs), and the launcher in the directory for the
    // installer
    test.ifWindows(
      "does not count the installer that runs it, which hands it its process ID: KILL_PROCESS ends the app and not the installer, which runs from the directory it checks",
      { timeout: 180_000 },
      async ({ expect, tmpDir }) => {
        const tempDir = await tmpDir.getTempDir({ prefix: "nsis-process-check" })
        await fs.mkdir(tempDir, { recursive: true })
        // the long path, as Win32_Process reports it
        const dir = await fs.realpath(tempDir)
        const appDir = path.join(dir, "Test App")
        await fs.mkdir(appDir)
        const appExe = path.join(appDir, "Test App.exe")
        await fs.copyFile(await compileSleeper(dir), appExe)
        const launcher = path.join(appDir, "launcher.exe")
        await fs.copyFile(await compileLauncher(dir), launcher)
        const env = { ...process.env, PROBE_INSTDIR: appDir, PROBE_INSTALL_LOCATION: "", PROBE_PROGRAM: await compileKillProcessProbe(dir) }

        // the probe finds no process: the launcher is no running app
        expect(await run(launcher, env)).toBe(LAUNCHER_DONE + NOT_RUNNING)
        const app = spawn(appExe, [], { stdio: "ignore" })
        try {
          await new Promise((resolve, reject) => {
            app.once("spawn", resolve)
            app.once("error", reject)
          })
          // the probe finds no process once KILL_PROCESS has ended the app, and the launcher reaches its end
          expect(await run(launcher, env)).toBe(LAUNCHER_DONE + NOT_RUNNING)
        } finally {
          app.kill()
        }
      }
    )

    // as an uninstaller whose customUnInstall ends the processes of the app (such as a helper or a tray process) before its files are
    // removed: once the check is done, KILL_PROCESS ends the processes that run from $INSTDIR through PowerShell, as the check does
    test.ifWindows(
      "a KILL_PROCESS of a custom script ends the app that runs from $INSTDIR once the uninstaller's check is done",
      { timeout: 180_000 },
      async ({ expect, tmpDir }) => {
        const tempDir = await tmpDir.getTempDir({ prefix: "nsis-process-check" })
        await fs.mkdir(tempDir, { recursive: true })
        // the long path, as Win32_Process reports it
        const dir = await fs.realpath(tempDir)
        const appDir = path.join(dir, "Test App")
        await fs.mkdir(appDir)
        const appExe = path.join(appDir, "Test App.exe")
        await fs.copyFile(await compileSleeper(dir), appExe)
        const probe = await compileCustomKillProbe(dir)

        const app = spawn(appExe, [], { stdio: "ignore" })
        const exited = new Promise<boolean>(resolve => app.once("exit", () => resolve(true)))
        try {
          await new Promise((resolve, reject) => {
            app.once("spawn", resolve)
            app.once("error", reject)
          })
          expect(await run(probe, { ...process.env, PROBE_INSTDIR: appDir })).toBe(CUSTOM_KILL_DONE)
          // the sleeper waits two minutes unless a process ends it
          expect(await Promise.race([exited, delay(10_000, false)])).toBe(true)
        } finally {
          app.kill()
        }
      }
    )

    test.ifWindows("a customCheckAppRunning starts with the error flag clear, in the installer and the uninstaller", { timeout: 180_000 }, async ({ expect, tmpDir }) => {
      const dir = await tmpDir.getTempDir({ prefix: "nsis-process-check" })
      await fs.mkdir(dir, { recursive: true })
      const env = { ...process.env, PROBE_INSTDIR: dir }
      expect([await run(await compileErrorFlagProbe(dir, false), env), await run(await compileErrorFlagProbe(dir, true), env)]).toEqual([ERRORS_CLEAR, ERRORS_CLEAR])
    })

    // the first image name holds characters that cmd.exe reads as syntax and a single quote, which ends the WQL string tasklist puts the
    // name into unless it is escaped; the second é, which the OEM and the ANSI code page encode differently; the third characters that
    // tasklist writes in its rows as ?, as the OEM code pages 437 and 850 (of a Windows in English or a Western European language) cannot
    // hold them. node starts the probes, as electron-updater starts the installer of an update.
    test.ifWindows("finds and ends a process by its image name, ignoring case, without PowerShell, per user and per machine", { timeout: 180_000 }, async ({ expect, tmpDir }) => {
      const dir = await tmpDir.getTempDir({ prefix: "nsis-process-fallback" })
      await fs.mkdir(dir, { recursive: true })
      const imageNames = ["Test & App's 50% ^x.exe", "Café.exe", "应用.exe"]
      const sleeper = await compileSleeper(dir)
      for (const imageName of imageNames) {
        await fs.copyFile(sleeper, path.join(dir, imageName))
      }
      // per combination, the result before the process starts and the result while it runs, asserted once: a run shows every outcome
      const results: Record<string, Array<number | null>> = {}
      const expected: Record<string, Array<number>> = {}
      for (const isPerMachine of [false, true]) {
        const probe = await compileFallbackProbe(dir, isPerMachine)
        for (const imageName of imageNames) {
          const label = `${imageName}, ${isPerMachine ? "per machine" : "per user"}`
          expected[label] = [FALLBACK_NOT_RUNNING, FALLBACK_ENDED]
          // the name of the file with its ASCII letters in upper case: the filters of tasklist and taskkill match the name ignoring case, as
          // Windows compares file names
          const env = { ...process.env, PROBE_IMAGE_NAME: imageName.replace(/[a-z]/g, letter => letter.toUpperCase()) }
          const before = await run(probe, env)
          const app = spawn(path.join(dir, imageName), [], { stdio: "ignore" })
          // also after a failed spawn, which emits no exit event
          const closed = new Promise(resolve => app.once("close", resolve))
          try {
            await new Promise((resolve, reject) => {
              app.once("spawn", resolve)
              app.once("error", reject)
            })
            results[label] = [before, await run(probe, env)]
          } finally {
            // a process the probe did not end ends here, before the next combination looks for its name
            app.kill()
            await closed
          }
        }
      }
      expect(results).toEqual(expected)
    })
  })

  test("bounds every PowerShell invocation with an inactivity timeout", () => {
    const calls = templateContent.split("\n").filter(line => line.includes("nsExec::Exec") && line.includes('"$PowerShellPath"'))
    expect(calls).toHaveLength(4)
    for (const call of calls) {
      expect(call).toContain("/TIMEOUT=${APP_PROCESS_QUERY_TIMEOUT}")
    }
    expect(templateContent).toContain("!define /ifndef APP_PROCESS_QUERY_TIMEOUT 120000")
  })

  // Check ordered branches, not just the presence of an abort somewhere in the file.
  const instructions = (body: string) => body.replace(/#.*$/gm, "").replace(/\s+/g, " ").trim()

  // 0 and 1 are the answer of the query, 3 (its catch) is a query whose Get-CimInstance call failed: the rows of tasklist decide for that
  // call, as without PowerShell. A timeout, a launch error ("error") and any other exit code end the check. Only
  // IS_POWERSHELL_AVAILABLE sets $IsPowerShellAvailable, which alone selects taskkill in KILL_PROCESS, so a failed query never reaches taskkill.
  test("FIND aborts on every result but 0, 1 and 3, leaves 3 to the rows of tasklist, and never reaches taskkill", () => {
    expect(instructions(findProcessMacro)).toContain(
      'Pop $0 ${if} $0 != 0 ${andIf} $0 != 1 ${andIf} $0 != 3 !insertmacro ABORT_PROCESS_CHECK ${endIf} ${endIf} ${if} $IsPowerShellAvailable != 0 ${orIf} $0 == 3 StrCpy $2 ""'
    )
    expect(findProcessMacro.match(/!insertmacro ABORT_PROCESS_CHECK/g)).toHaveLength(1)
    expect(withoutComments(findProcessMacro)).not.toMatch(/taskkill/i)
    expect(withoutComments(templateContent).match(/StrCpy \$IsPowerShellAvailable /g)).toHaveLength(1)
    const killMacro = templateContent.match(/!macro KILL_PROCESS[\s\S]*?!macroend/)![0]
    expect(instructions(killMacro)).toContain('${if} $IsPowerShellAvailable != 0 !ifdef INSTALL_MODE_PER_ALL_USERS nsExec::Exec `"$SYSDIR\\taskkill.exe"')
  })

  // FIND_PROCESS, which follows each KILL_PROCESS in the check, decides whether the app runs
  test("KILL leaves every result of PowerShell to the recheck, a timeout and a launch error included, and restores the registers", () => {
    const killMacro = templateContent.match(/!macro KILL_PROCESS[\s\S]*?!macroend/)![0]
    expect(instructions(killMacro)).toContain("!macro KILL_PROCESS _FILE _FORCE Push $0 Push $1")
    expect(instructions(killMacro)).toMatch(
      / nsExec::Exec \/TIMEOUT=\$\{APP_PROCESS_QUERY_TIMEOUT\} `[^`]+` !insertmacro REMOVE_PROCESS_PATH_FILTER_VARIABLES Pop \$1 \$\{endIf\} \$\{if\} \$IsPowerShellAvailable != 0 /
    )
    expect(killMacro).not.toContain("ABORT_PROCESS_CHECK")
    expect(instructions(killMacro)).toMatch(/Pop \$1 \$\{endIf\} Pop \$1 Pop \$0 !macroend$/)
    expect(killMacro).not.toMatch(/StrCpy\s+\$IsPowerShellAvailable/)
    expect(killMacro).toContain('StrCpy $0 "/F"')
    expect(killMacro).toContain('/FI "USERNAME eq $processUserName"')
  })

  test("either availability probe timeout aborts before the normalizing fallback, nothing else does", () => {
    const availability = instructions(templateContent.match(/!macro IS_POWERSHELL_AVAILABLE[\s\S]*?!macroend/)![0])
    expect(availability).toMatch(/Pop \$0 \$\{if\} \$0 == 37 nsExec::Exec/)
    expect(availability).toContain(
      'Pop $0 ${elseIf} $0 != "timeout" StrCpy $0 1 ${endIf} ${if} $0 == "timeout" !insertmacro ABORT_PROCESS_CHECK ${endIf} ${if} $0 != 0 StrCpy $0 1 ${endIf} StrCpy $IsPowerShellAvailable $0'
    )
  })

  test("failure shows a localized check-failed message and quits even in silent mode", async () => {
    const abort = instructions(templateContent.match(/!macro ABORT_PROCESS_CHECK[\s\S]*?!macroend/)![0])
    expect(abort).toBe('!macro ABORT_PROCESS_CHECK MessageBox MB_OK|MB_ICONEXCLAMATION "$(appProcessCheckFailed)" /SD IDOK SetErrorLevel 2 Quit !macroend')
    const messages = await fs.readFile(path.join(path.dirname(templatePath), "../messages.yml"), "utf8")
    const message = messages.match(/^appProcessCheckFailed:\n(?:[ \t]+.*\n)+/m)?.[0]
    expect(message).toContain("Could not check whether ${PRODUCT_NAME} is running.")
    expect(message).toContain("Setup will now exit.")
    expect(message).not.toMatch(/Retry/i)
  })

  test("FIND distinguishes CIM query failures from an absent process", () => {
    expect(findProcessMacro).toContain(` -C "${FIXED_MODULE_PATH}try {`)
    expect(findProcessMacro).toContain("Get-CimInstance -ClassName Win32_Process -ErrorAction Stop")
    expect(findProcessMacro).toContain("{ exit 0 } else { exit 1 } } catch { exit 3 }")
  })

  // FIND_PROCESS with a result of its query pushed in place of the PowerShell command, and the real tasklist command, per user. The probe
  // passes the image name of the app in the register FIND_PROCESS returns in: $R0, or $0, which FIND_PROCESS pops the result of the query
  // into. It exits with the result, with 2 when the check ends (ABORT_PROCESS_CHECK), or with FIND_REGISTERS_CHANGED when FIND_PROCESS
  // leaves one of $0-$3 or the stack other than it found it. The app is a sleeper under an image name of its own; node starts the probes,
  // as electron-updater starts the installer of an update.
  const CHECK_ABORTED = 2
  const FIND_REGISTERS_CHANGED = 20
  test.runIf(process.platform === "win32")(
    "native FIND results: 0 and 1 are the answer, the rows of tasklist decide after a failed query (3), and every other result ends the check",
    { timeout: 180_000 },
    async ({ expect, tmpDir }) => {
      const dir = await tmpDir.getTempDir({ prefix: "nsis-find-result" })
      await fs.mkdir(dir, { recursive: true })
      const imageName = `find-result-app-${process.pid}.exe`
      const appExe = path.join(dir, imageName)
      await fs.copyFile(await compileSleeper(dir), appExe)
      // the PowerShell command, not the tasklist command (nsExec::ExecToStack)
      const query = /^[ \t]*nsExec::Exec .*"\$PowerShellPath".*$/m
      expect(findProcessMacro).toMatch(query)
      // [the result of the query, the register of the image name and the result, the exit code while the app does not run, while it runs]
      const cases = [
        ["3", "$R0", NOT_RUNNING, RUNNING],
        ["3", "$0", NOT_RUNNING, RUNNING],
        ["0", "$R0", RUNNING, RUNNING],
        ["1", "$R0", NOT_RUNNING, NOT_RUNNING],
        ["7", "$R0", CHECK_ABORTED, CHECK_ABORTED],
        ["timeout", "$R0", CHECK_ABORTED, CHECK_ABORTED],
        ["error", "$R0", CHECK_ABORTED, CHECK_ABORTED],
      ] as const
      const label = (result: string, register: string) => `${result}, image name and result in ${register}`
      const probes: Array<string> = []
      for (const [result, register] of cases) {
        const probe = path.join(dir, `find-${result}-${register.slice(1)}.exe`)
        // $0-$3 as the probe sets them before FIND_PROCESS
        const registers = ["r0", "r1", "r2", "r3"].map((value, index) => (register === `$${index}` ? imageName : value))
        await makensis(dir, [
          "Unicode true",
          "RequestExecutionLevel user",
          "SilentInstall silent",
          "!include LogicLib.nsh",
          // declared by IS_POWERSHELL_AVAILABLE and CHECK_APP_RUNNING
          "Var IsPowerShellAvailable",
          "Var processUserName",
          'LangString appProcessCheckFailed 1033 "appProcessCheckFailed"',
          templateContent.match(/!macro ABORT_PROCESS_CHECK[\s\S]*?!macroend/)![0],
          ...filterVariableMacros(),
          findProcessMacro.replace(query, `    Push "${result}"`),
          `OutFile "${probe}"`,
          "Section",
          "  StrCpy $IsPowerShellAvailable 0",
          // as CHECK_APP_RUNNING sets it, for the user filter of tasklist
          "  System::Call 'advapi32::GetUserNameW(w .s, *i ${NSIS_MAX_STRLEN})'",
          "  Pop $processUserName",
          ...registers.map((value, index) => `  StrCpy $${index} "${value}"`),
          `  StrCpy ${register} "${imageName}"`,
          '  Push "stack marker"',
          `  !insertmacro FIND_PROCESS "${register}" ${register}`,
          // the result, then the register as the probe set it
          `  StrCpy $R1 ${register}`,
          `  StrCpy ${register} "${imageName}"`,
          // a Pop from an empty stack keeps the variable
          '  StrCpy $R2 ""',
          "  Pop $R2",
          `  \${if} "$0 $1 $2 $3" != "${registers.join(" ")}"`,
          '  ${orIf} $R2 != "stack marker"',
          `    StrCpy $R1 ${FIND_REGISTERS_CHANGED}`,
          "  ${endIf}",
          "  SetErrorLevel $R1",
          "SectionEnd",
        ])
        probes.push(probe)
      }
      // per case, the result before the app starts and the result while it runs, asserted once: a run shows every outcome
      const env = { ...process.env, TEMP: dir, TMP: dir }
      const results: Record<string, Array<number | null>> = {}
      const expected: Record<string, Array<number>> = {}
      for (const [index, [result, register, notRunning, running]] of cases.entries()) {
        results[label(result, register)] = [await run(probes[index], env)]
        expected[label(result, register)] = [notRunning, running]
      }
      const app = spawn(appExe, [], { stdio: "ignore" })
      // also after a failed spawn, which emits no exit event
      const closed = new Promise(resolve => app.once("close", resolve))
      try {
        await new Promise((resolve, reject) => {
          app.once("spawn", resolve)
          app.once("error", reject)
        })
        for (const [index, [result, register]] of cases.entries()) {
          results[label(result, register)].push(await run(probes[index], env))
        }
      } finally {
        app.kill()
        await closed
      }
      expect(results).toEqual(expected)
    }
  )

  // FIND_PROCESS per user after a failed query (3), with an output of tasklist read from PROBE_TASKLIST_OUTPUT in place of the tasklist
  // command; the probe exits with the result. cmd.exe started in a UNC current directory writes that directory and three lines before the
  // output of tasklist, the directory in double quotes in German Windows (the lines below). A real run shows none of them here: Windows in
  // English writes the directory in single quotes, and the cmd.exe of a probe that node starts writes its own lines to the handles node
  // hands the probe, not to the pipe nsExec reads.
  test.runIf(process.platform === "win32")(
    "native tasklist output: a line that starts with a double quote is a row, the UNC directory cmd.exe writes before the output is none",
    { timeout: 180_000 },
    async ({ expect, tmpDir }) => {
      const dir = await tmpDir.getTempDir({ prefix: "nsis-tasklist-output" })
      await fs.mkdir(dir, { recursive: true })
      const probe = path.join(dir, "tasklist-output.exe")
      const query = /^[ \t]*nsExec::Exec .*"\$PowerShellPath".*$/m
      // the tasklist command, per user and per machine
      const tasklist = /^[ \t]*nsExec::ExecToStack \/OEM .*$/gm
      expect(findProcessMacro.match(tasklist)).toHaveLength(2)
      await makensis(dir, [
        "Unicode true",
        "RequestExecutionLevel user",
        "SilentInstall silent",
        "!include LogicLib.nsh",
        // declared by IS_POWERSHELL_AVAILABLE and CHECK_APP_RUNNING
        "Var IsPowerShellAvailable",
        "Var processUserName",
        'LangString appProcessCheckFailed 1033 "appProcessCheckFailed"',
        templateContent.match(/!macro ABORT_PROCESS_CHECK[\s\S]*?!macroend/)![0],
        ...filterVariableMacros(),
        // the output, then the exit code, as nsExec::ExecToStack pushes them
        findProcessMacro.replace(query, () => '    Push "3"').replace(tasklist, () => "    ReadEnvStr $0 PROBE_TASKLIST_OUTPUT\n    Push $0\n    Push 0"),
        `OutFile "${probe}"`,
        "Section",
        "  StrCpy $IsPowerShellAvailable 0",
        '  StrCpy $processUserName "user"',
        '  !insertmacro FIND_PROCESS "Test App.exe" $R1',
        "  SetErrorLevel $R1",
        "SectionEnd",
      ])
      const uncDirectory = [
        '"\\\\server\\share\\setup"',
        "CMD.EXE wurde mit dem oben angegebenen Pfad als aktuellem Verzeichnis gestartet.",
        "UNC-Pfade werden nicht unterstützt.",
        "Stattdessen wird das Windows-Verzeichnis als aktuelles Verzeichnis gesetzt.",
      ]
      const outputs = {
        "UNC directory, then a row": [...uncDirectory, '"Test App.exe","4242","Console","1","10.000 K"'],
        "UNC directory, then the INFO line": [...uncDirectory, "INFORMATION: Es werden keine Aufgaben mit den angegebenen Kriterien ausgeführt."],
      }
      const results: Record<string, number | null> = {}
      for (const [label, lines] of Object.entries(outputs)) {
        results[label] = await run(probe, { ...process.env, PROBE_TASKLIST_OUTPUT: lines.map(it => `${it}\r\n`).join("") })
      }
      expect(results).toEqual({ "UNC directory, then a row": RUNNING, "UNC directory, then the INFO line": NOT_RUNNING })
    }
  )

  // [first probe, policy probe, exit code of the compiled installer: 10 + $IsPowerShellAvailable, or 2 when it aborts].
  // Only a timeout aborts; crash codes such as 0xC0000142 (-1073741502) and every other non-sentinel result use the tasklist fallback.
  for (const [probe, policy, expected] of [
    ["37", "0", 10],
    ["37", "1", 11],
    ["0", "0", 11],
    ["1", "0", 11],
    ["error", "0", 11],
    ["7", "0", 11],
    ["-1073741502", "0", 11],
    ["3221225794", "0", 11],
    ["timeout", "0", 2],
    ["37", "timeout", 2],
    ["37", "error", 11],
    ["37", "7", 11],
    ["37", "-1073741502", 11],
    ["37", "3221225794", 11],
  ] as const) {
    test.runIf(process.platform === "win32")(`native availability results ${probe}/${policy}`, async ({ tmpDir }) => {
      const dir = await tmpDir.createTempDir()
      const makensis = await getMakeNsisPath("0.0.0", dir)
      const exe = path.join(dir, "availability.exe")
      const results = [probe, policy]
      const availability = templateContent.match(/!macro IS_POWERSHELL_AVAILABLE[\s\S]*?!macroend/)![0].replace(/^\s*nsExec::Exec.*$/gm, () => `\n    Push "${results.shift()}"`)
      const script = [
        "Unicode true",
        "RequestExecutionLevel user",
        "SilentInstall silent",
        `OutFile "${exe}"`,
        '!include "LogicLib.nsh"',
        'LangString appProcessCheckFailed 1033 "Process check failed."',
        templateContent.match(/!macro ABORT_PROCESS_CHECK[\s\S]*?!macroend/)![0],
        availability,
        "Section",
        "!insertmacro IS_POWERSHELL_AVAILABLE",
        "IntOp $0 $IsPowerShellAvailable + 10",
        "SetErrorLevel $0",
        "SectionEnd",
      ].join("\n")
      const env = { SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir, ...makensis.env }
      const compiled = spawnSync(makensis.path, ["/WX", "/V2", "-"], { input: script, encoding: "utf8", env, timeout: 20000 })
      expect(compiled.stdout + compiled.stderr).not.toMatch(/warning|error/i)
      expect(compiled.status).toBe(0)
      expect(spawnSync(exe, [], { env, timeout: 10000 }).status).toBe(expected)
    })
  }

  // Execute the actual NSIS branch/stack handling with a deterministic nsExec result: every result, a timeout and a launch error included,
  // restores the registers and the stack, and the installer goes on (exit code 0).
  // Real timeout and process-lifetime behavior needs a separate native fixture.
  for (const result of ["0", "1", "7", "timeout", "error"]) {
    test.runIf(process.platform === "win32")(`native KILL result ${result}`, async ({ tmpDir }) => {
      const dir = await tmpDir.createTempDir()
      const makensis = await getMakeNsisPath("0.0.0", dir)
      const exe = path.join(dir, "kill-result.exe")
      const kill = templateContent.match(/!macro KILL_PROCESS[\s\S]*?!macroend/)![0].replace(/^\s*nsExec::Exec.*$/gm, `    Push "${result}"`)
      const script = [
        "Unicode true",
        "RequestExecutionLevel user",
        "SilentInstall silent",
        `OutFile "${exe}"`,
        '!include "LogicLib.nsh"',
        "Var IsPowerShellAvailable",
        ...filterVariableMacros(),
        kill,
        "Section",
        "StrCpy $IsPowerShellAvailable 0",
        'StrCpy $0 "saved0"',
        'StrCpy $1 "saved1"',
        'Push "canary"',
        '!insertmacro KILL_PROCESS "unused.exe" 1',
        "Pop $R2",
        '${if} $0 != "saved0"',
        '${orIf} $1 != "saved1"',
        '${orIf} $R2 != "canary"',
        "SetErrorLevel 20",
        "Quit",
        "${endIf}",
        "SetErrorLevel 0",
        "SectionEnd",
      ].join("\n")
      const env = { SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir, ...makensis.env }
      const compiled = spawnSync(makensis.path, ["/WX", "/V2", "-"], { input: script, encoding: "utf8", env, timeout: 20000 })
      expect(compiled.stdout + compiled.stderr).not.toMatch(/warning|error/i)
      expect(compiled.status).toBe(0)
      const run = spawnSync(exe, [], { env, timeout: 10000 })
      expect(run.status).toBe(0)
    })
  }

  // [name, the result of each KILL_PROCESS, how many FIND_PROCESS calls find the app, exit code, the sum of the force flags of KILL_PROCESS]
  for (const [name, result, presentChecks, expected, forced] of [
    ["already exited", 1, 1, 0, 0],
    ["force succeeds", 1, 2, 0, 1],
    ["keeps running", 1, 99, 2, 2],
    // after a KILL_PROCESS that timed out or could not start PowerShell, FIND_PROCESS decides, as after any other result
    ["timeout, app exited", "timeout", 1, 0, 0],
    ["timeout, app keeps running", "timeout", 99, 2, 2],
    ["launch error, app exited", "error", 1, 0, 0],
    ["launch error, app keeps running", "error", 99, 2, 2],
  ] as const) {
    test.runIf(process.platform === "win32")(`native process recheck loop: ${name}`, async ({ tmpDir }) => {
      const dir = await tmpDir.createTempDir()
      const makensis = await getMakeNsisPath("0.0.0", dir)
      const exe = path.join(dir, "process-loop.exe")
      const report = path.join(dir, "forced.txt")
      const kill = templateContent
        .match(/!macro KILL_PROCESS[\s\S]*?!macroend/)![0]
        .replace(/^\s*nsExec::Exec.*$/gm, `\n    IntOp $R4 $R4 + \${_FORCE}\n    FileOpen $R6 "${report}" w\n    FileWrite $R6 $R4\n    FileClose $R6\n    Push "${result}"`)
      const body = templateContent
        .match(/!macro _CHECK_APP_RUNNING_BODY[\s\S]*?!macroend/)![0]
        .replace(/\$\{GetProcessInfo\}[^\n]+/, 'StrCpy $3 "launcher.exe"')
        .replace(/\$\{isUpdated\}/g, "1 == 1")
        .replace(/^\s*Sleep \d+/gm, "")
      const script = [
        "Unicode true",
        "RequestExecutionLevel user",
        "SilentInstall silent",
        `OutFile "${exe}"`,
        '!include "LogicLib.nsh"',
        '!define APP_EXECUTABLE_FILENAME "unused.exe"',
        '!define PRODUCT_NAME "Fixture"',
        "Var IsPowerShellAvailable",
        ...["appRunning", "appClosing", "appCannotBeClosed"].map(name => `LangString ${name} 1033 "${name}"`),
        ...filterVariableMacros(),
        kill,
        "!macro FIND_PROCESS _FILE _RETURN",
        "IntOp $R5 $R5 + 1",
        `\${if} $R5 <= ${presentChecks}`,
        "StrCpy ${_RETURN} 0",
        "${else}",
        "StrCpy ${_RETURN} 1",
        "${endIf}",
        "!macroend",
        body,
        "Section",
        "StrCpy $IsPowerShellAvailable 0",
        "StrCpy $R4 0",
        "StrCpy $R5 0",
        '!insertmacro _CHECK_APP_RUNNING_BODY ""',
        "SetErrorLevel 0",
        "SectionEnd",
      ].join("\n")
      const env = { SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir, ...makensis.env }
      const compiled = spawnSync(makensis.path, ["/WX", "/V2", "-"], { input: script, encoding: "utf8", env, timeout: 20000 })
      expect(compiled.stdout + compiled.stderr).not.toMatch(/warning|error/i)
      expect(compiled.status).toBe(0)
      expect(spawnSync(exe, [], { env, timeout: 10000 }).status).toBe(expected)
      expect(await fs.readFile(report, "utf8")).toBe(String(forced))
    })
  }

  // A real CimInstance (not a hashtable): a scalar CimInstance lacks .Count in Windows PowerShell 5.1. Built with the .NET API rather
  // than New-CimInstance, and the error with $PSCmdlet.WriteError rather than Write-Error: a cmdlet outside Microsoft.PowerShell.Core
  // is auto-loaded from a module, which can take longer than the timeout below on CI runners.
  // OWN_PROCESS_ID is the process ID of the installer (in its environment variable, set below), which FIND skips, and
  // INSTALLER_PROCESS_ID the one of the installer that runs the uninstaller (in its environment variable as well), which FIND skips too.
  const OWN_PROCESS_ID = 100
  const INSTALLER_PROCESS_ID = 102
  const cimProcess = (processId: number, processPath = "fixture") =>
    `$p = [Microsoft.Management.Infrastructure.CimInstance]::new('Win32_Process'); $p.CimInstanceProperties.Add([Microsoft.Management.Infrastructure.CimProperty]::Create('Path', '${processPath}', [Microsoft.Management.Infrastructure.CimFlags]::None)); ` +
    `$p.CimInstanceProperties.Add([Microsoft.Management.Infrastructure.CimProperty]::Create('ProcessId', [uint32]${processId}, [Microsoft.Management.Infrastructure.CimFlags]::None)); $p`
  // the environment the FIND command runs in below, with the process IDs it skips
  const findEnv = (variables: Record<string, string>) => {
    const systemRoot = process.env.SystemRoot!
    return {
      SystemRoot: systemRoot,
      SystemDrive: path.parse(systemRoot).root.slice(0, -1),
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      USERPROFILE: process.env.USERPROFILE,
      [PID_ENV]: String(OWN_PROCESS_ID),
      [INSTALLER_PID_ENV]: String(INSTALLER_PROCESS_ID),
      ...variables,
    }
  }
  test.runIf(process.platform === "win32").each([
    ["absent", "", 1],
    ["one CIM process", cimProcess(OWN_PROCESS_ID + 1), 0],
    ["multiple CIM processes", `1..2 | % { ${cimProcess(OWN_PROCESS_ID + 1)} }`, 0],
    ["the installer's own process", cimProcess(OWN_PROCESS_ID), 1],
    ["the installer that runs the uninstaller", cimProcess(INSTALLER_PROCESS_ID), 1],
    ["query error", "$PSCmdlet.WriteError([Management.Automation.ErrorRecord]::new([Exception]::new('simulated CIM failure'), 'SimulatedCimFailure', 'NotSpecified', $null))", 3],
  ] as const)("PowerShell FIND contract: %s", (_name, output, expected) => {
    const command = findProcessMacro
      .match(/-C "([^\n]+)"`/)![1]
      .replaceAll("$$", "$")
      .replace("$processPathFilter", "$true")
    // A function-local CIM stub also produces a non-terminating error without changing WMI. Module auto-loading is disabled so that
    // a fixture needing a module fails fast instead of reaching the timeout.
    const stub = `$PSModuleAutoLoadingPreference = 'None'; function Get-CimInstance { [CmdletBinding()] param([string] $ClassName) ${output} }; `
    const run = spawnSync(path.join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", stub + command], {
      env: findEnv({}),
      timeout: 15000,
    })
    expect(run.status).toBe(expected)
  })

  // The filter as CHECK_APP_RUNNING builds it, with the term of the InstallLocation in HKCU, in the FIND command, for a process that runs
  // from a UNC path: a term matches only while its variable holds a directory of the path. Outside a command of FIND_PROCESS or
  // KILL_PROCESS the variables are not set, and a filter in another PowerShell command (such as one of a custom script) matches no process.
  const UNC_APP_DIR = "\\\\server\\share\\Test App"
  test.runIf(process.platform === "win32").each([
    ["the variables of the filter are not set", {}, 1],
    ["the variable of $INSTDIR holds the directory", { [INSTDIR_ENV]: UNC_APP_DIR }, 0],
    ["the variable of the InstallLocation holds the directory", { ELECTRON_BUILDER_PROCESS_PATH_FILTER_HKCU: UNC_APP_DIR }, 0],
    ["the variable of $INSTDIR holds another directory", { [INSTDIR_ENV]: "\\\\server\\share\\Other" }, 1],
  ] as const)("PowerShell FIND filter, a process that runs from a UNC path: %s", (_name, variables, expected) => {
    const filter = /^\s*StrCpy \$processPathFilter "(\([^"]+)"$/m.exec(templateContent)![1]
    const installLocation = /^\s*StrCpy \$processPathFilter "\$processPathFilter( -or [^"]+)"$/m.exec(templateContent)![1].replaceAll("${_ROOT_KEY}", () => "HKCU")
    const command = findProcessMacro
      .match(/-C "([^\n]+)"`/)![1]
      .replace("$processPathFilter", () => filter + installLocation)
      .replaceAll("$$", () => "$")
    const stub = `$PSModuleAutoLoadingPreference = 'None'; function Get-CimInstance { [CmdletBinding()] param([string] $ClassName) ${cimProcess(OWN_PROCESS_ID + 1, `${UNC_APP_DIR}\\Test App.exe`)} }; `
    const run = spawnSync(path.join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", stub + command], {
      env: findEnv(variables),
      timeout: 15000,
    })
    expect(run.status).toBe(expected)
  })

  test("snapshot of FIND_PROCESS macro", () => {
    expect(findProcessMacro).toMatchSnapshot()
  })
})

describe("uninstaller.nsh — atomicRMDir", { concurrent: false }, () => {
  let uninstallerContent: string

  beforeAll(async () => {
    uninstallerContent = await fs.readFile(uninstallerPath, "utf8")
  })

  test("un.atomicRMDir function is defined", () => {
    expect(uninstallerContent).toContain("Function un.atomicRMDir")
  })

  test("stages files to $PLUGINSDIR before deletion (atomic rename)", () => {
    expect(uninstallerContent).toContain('Rename "$INSTDIR$R0\\$R2" "$PLUGINSDIR\\old-install$R0\\$R2"')
  })

  test("un.restoreFiles function is defined for rollback", () => {
    expect(uninstallerContent).toContain("Function un.restoreFiles")
  })

  test("snapshot of atomicRMDir function", () => {
    const match = uninstallerContent.match(/Function un\.atomicRMDir[\s\S]*?FunctionEnd/)
    expect(match).not.toBeNull()
    expect(match![0]).toMatchSnapshot()
  })
})

// as compileCheckAppRunning compiles it, and compileCustomKillProbe runs it
describe("uninstaller.nsh — un.checkAppRunning", () => {
  test("runs the check only: a FIND_PROCESS or KILL_PROCESS of customUnInstall matches the processes the check matches", async () => {
    const body = /^Function un\.checkAppRunning$([\s\S]*?)^FunctionEnd$/m.exec(await fs.readFile(uninstallerPath, "utf8"))?.[1] ?? ""
    expect(
      withoutComments(body)
        .split("\n")
        .map(line => line.trim())
        .filter(line => line !== "")
    ).toEqual(["!insertmacro CHECK_APP_RUNNING"])
  })
})

// the launcher of the Windows test above runs this macro, with a stand-in for the function it calls
describe("installUtil.nsh — uninstallOldVersion", () => {
  test("hands the uninstaller of the installed version the process ID of the installer, set right before the call and removed right after", async () => {
    const body = /^!macro uninstallOldVersion ROOT_KEY$([\s\S]*?)^!macroend$/m.exec(await fs.readFile(installUtilPath, "utf8"))?.[1] ?? ""
    expect(
      withoutComments(body)
        .split("\n")
        .map(line => line.trim())
        .filter(line => line !== "")
    ).toEqual([
      // the process ID through the stack, which System::Call pops itself
      "System::Call 'kernel32::GetCurrentProcessId() i .s'",
      `System::Call 'kernel32::SetEnvironmentVariable(t "${INSTALLER_PID_ENV}", t s)'`,
      'Push "${ROOT_KEY}"',
      "Call uninstallOldVersion",
      `System::Call 'kernel32::SetEnvironmentVariable(t "${INSTALLER_PID_ENV}", p 0)'`,
    ])
  })
})
