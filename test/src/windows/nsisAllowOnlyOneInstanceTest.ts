import type { ToolsetConfig } from "app-builder-lib/internal"
import { getMakeNsisPath, getNsisPluginsPath } from "app-builder-lib/src/toolsets/nsis"
import { spawnAndWriteWithOutput } from "builder-util"
import { findExecutable } from "builder-util/src/executables"
import { windowsPowerShellPath } from "builder-util-runtime"
import { spawn, spawnSync } from "child_process"
import { existsSync } from "fs"
import * as fs from "fs/promises"
import * as path from "path"
import { beforeAll, expect } from "vitest"

const templatePath = path.join(__dirname, "../../../packages/app-builder-lib/templates/nsis/include/allowOnlyOneInstallerInstance.nsh")
const uninstallerPath = path.join(__dirname, "../../../packages/app-builder-lib/templates/nsis/uninstaller.nsh")

// the environment variables the running-app check hands the directories to PowerShell in
const INSTDIR_ENV = "ELECTRON_BUILDER_PROCESS_PATH_FILTER_INSTDIR"
const INSTALL_LOCATION_ENV = "ELECTRON_BUILDER_PROCESS_PATH_FILTER_${_ROOT_KEY}"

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

// CHECK_APP_RUNNING with the template's own process check, CHECK_APP_RUNNING_AGAIN in the installer, then CLEAR_PROCESS_PATH_FILTER, as
// the installer or the uninstaller inserts them, per user or per machine. Compiled only, never run.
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
      ...["appRunning", "appClosing", "appCannotBeClosed"].map(it => `LangString ${it} 1033 "${it}"`),
      `OutFile "${path.join(dir, `${name}.exe`)}"`,
      ...(isUninstaller
        ? [
            // as uninstaller.nsh inserts it
            "Function .onInit",
            `  WriteUninstaller "${path.join(dir, `${name}-uninstaller.exe`)}"`,
            "FunctionEnd",
            "Function un.checkAppRunning",
            "  !insertmacro CHECK_APP_RUNNING",
            "  !insertmacro CLEAR_PROCESS_PATH_FILTER",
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
          ["Section", "  !insertmacro CHECK_APP_RUNNING", "  !insertmacro CHECK_APP_RUNNING_AGAIN", "  !insertmacro CLEAR_PROCESS_PATH_FILTER", "SectionEnd"]),
    ],
    nsis
  )
}

// exit codes of the FIND_PROCESS probe
const RUNNING = 0
const NOT_RUNNING = 1
const POWERSHELL_NOT_AVAILABLE = 99
const VARIABLES_SET_AFTER_CHECK = 20
const FOUND_AFTER_CHECK = 21

// Runs the installer's CHECK_APP_RUNNING with $INSTDIR and the InstallLocation in HKCU read from the environment (PROBE_INSTDIR and
// PROBE_INSTALL_LOCATION, so the script holds neither directory) and exits with the result of FIND_PROCESS with PowerShell: RUNNING when a
// process runs from one of the directories, NOT_RUNNING when none does, POWERSHELL_NOT_AVAILABLE when PowerShell is not available. Then it
// runs CLEAR_PROCESS_PATH_FILTER, as installSection.nsh and uninstaller.nsh insert it once the check is done, and exits with
// VARIABLES_SET_AFTER_CHECK when an environment variable of the process filter is set after it, and FOUND_AFTER_CHECK when FIND_PROCESS
// with PowerShell finds a process after it, also with the variable of $INSTDIR set again.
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
    `OutFile "${probe}"`,
    "Section",
    "  ReadEnvStr $INSTDIR PROBE_INSTDIR",
    "  ReadEnvStr $R0 PROBE_INSTALL_LOCATION",
    '  WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation $R0',
    "  !insertmacro CHECK_APP_RUNNING",
    '  DeleteRegKey HKCU "${INSTALL_REGISTRY_KEY}"',
    "  !insertmacro CLEAR_PROCESS_PATH_FILTER",
    ...["INSTDIR", "HKCU", "HKLM"].map((it, index) => `  ReadEnvStr $R${index + 2} ELECTRON_BUILDER_PROCESS_PATH_FILTER_${it}`),
    '  ${if} "$R2$R3$R4" != ""',
    `    StrCpy $R1 ${VARIABLES_SET_AFTER_CHECK}`,
    "  ${elseIf} $IsPowerShellAvailable == 0",
    // once the check is done the filter names no variable: FIND_PROCESS finds no process that runs from $INSTDIR, also with the variable of
    // $INSTDIR set again
    "    StrCpy $R2 $INSTDIR",
    `    System::Call 'kernel32::SetEnvironmentVariable(t "${INSTDIR_ENV}", t R2)'`,
    '    !insertmacro FIND_PROCESS "unused.exe" $R2',
    "    ${if} $R2 == 0",
    `      StrCpy $R1 ${FOUND_AFTER_CHECK}`,
    "    ${endIf}",
    "  ${endIf}",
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

// Runs FIND_PROCESS and KILL_PROCESS of the installer per user or per machine without PowerShell, for the image name in PROBE_IMAGE_NAME
// (read at run time, so the script holds no character of it), and exits with FALLBACK_NOT_RUNNING when no process of that name runs,
// FALLBACK_ENDED when one runs and KILL_PROCESS ends it, FALLBACK_NOT_ENDED when FIND_PROCESS finds it after KILL_PROCESS,
// FALLBACK_REGISTERS_CHANGED when FIND_PROCESS or KILL_PROCESS changes a register other than the one FIND_PROCESS returns in, and
// FALLBACK_STACK_CHANGED when one of them leaves the stack other than it found it. Each parameter is passed in a register the macro writes:
// the image name in $2 to FIND_PROCESS, and to KILL_PROCESS the image name in $0 and the force flag in $1. So the probe also exits with
// FALLBACK_NOT_RUNNING while the process runs when FIND_PROCESS writes $2 before it reads the image name (the escape loop, which empties $2
// first, passes tasklist an empty image name, and the row scan, which counts its offset in $2, compares the rows with a number), and with
// FALLBACK_NOT_ENDED when KILL_PROCESS writes $1 before it reads the force flag (taskkill runs without /F, which only asks the windows of a
// process to close and does not end the sleeper) or $0 before it reads the image name (taskkill runs for the image name "1").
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
    "!macroend",
    "!include allowOnlyOneInstallerInstance.nsh",
    // declared by IS_POWERSHELL_AVAILABLE and by the template without a customCheckAppRunning
    "Var IsPowerShellAvailable",
    "Var pid",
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

    test("treats every other probe result, including 0, as unavailable", () => {
      expect(availabilityMacro).toMatch(/\$\{if\} \$0 == 37[\s\S]*?\$\{else\}\s+StrCpy \$0 1\s+\$\{endIf\}/)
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

  describe("FIND_PROCESS macro — fallback path (PowerShell unavailable)", () => {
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

    // $2 holds the image name with each single quote escaped for WQL
    test("lists the processes of the file as CSV rows without a header, in both install modes", () => {
      expect(findProcessMacro.match(/\/FI "IMAGENAME eq \$2" \/FO CSV \/NH`/g)).toHaveLength(2)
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
      // FIND_PROCESS and KILL_PROCESS per user
      expect(templateContent.match(/USERNAME eq [^"]*"/g)).toEqual(['USERNAME eq $processUserName"', 'USERNAME eq $processUserName"'])
      expect(templateContent).not.toContain("ReadEnvStr")
    })

    test("path filter matches $INSTDIR with a trailing backslash (no sibling-directory false positives)", () => {
      const checkMacro = templateContent.match(/!macro CHECK_APP_RUNNING[\s\S]*?!macroend/)
      expect(checkMacro).not.toBeNull()
      expect(checkMacro![0]).toContain(`$$_.Path.StartsWith($$env:${INSTDIR_ENV} + '\\', 'CurrentCultureIgnoreCase')`)
    })

    test("sets the environment variable of $INSTDIR from the register that holds it, before the filter names the variable", () => {
      const checkMacro = templateContent.match(/!macro CHECK_APP_RUNNING[\s\S]*?!macroend/)
      expect(checkMacro).not.toBeNull()
      const body = checkMacro![0]
      // a register as the source: System::Call reads the value itself, so no character of it is parsed as part of the call
      const setIndex = body.indexOf(`System::Call 'kernel32::SetEnvironmentVariable(t "${INSTDIR_ENV}", t R8)'`)
      const filterIndex = body.indexOf(`StrCpy $processPathFilter "$$_.Path.StartsWith($$env:${INSTDIR_ENV} + '\\', 'CurrentCultureIgnoreCase')"`)
      expect(setIndex).toBeGreaterThan(body.indexOf("!insertmacro TRIM_TRAILING_BACKSLASHES $R8 $R9"))
      expect(filterIndex).toBeGreaterThan(setIndex)
    })

    test("strips trailing backslashes from $INSTDIR before appending the separator (e.g. /D=C:\\path\\)", () => {
      const checkMacro = templateContent.match(/!macro CHECK_APP_RUNNING[\s\S]*?!macroend/)
      expect(checkMacro).not.toBeNull()
      const body = checkMacro![0]
      const copyIndex = body.indexOf("StrCpy $R8 $INSTDIR")
      const trimIndex = body.indexOf("!insertmacro TRIM_TRAILING_BACKSLASHES $R8 $R9")
      const buildIndex = body.indexOf(`SetEnvironmentVariable(t "${INSTDIR_ENV}", t R8)`)
      expect(copyIndex).toBeGreaterThan(-1)
      expect(trimIndex).toBeGreaterThan(copyIndex)
      expect(buildIndex).toBeGreaterThan(trimIndex)
    })

    test("$INSTDIR normalization and its environment variable apply to the uninstaller too (outside the BUILD_UNINSTALLER guard)", () => {
      const checkMacro = templateContent.match(/!macro CHECK_APP_RUNNING[\s\S]*?!macroend/)
      expect(checkMacro).not.toBeNull()
      const body = checkMacro![0]
      const setIndex = body.indexOf(`SetEnvironmentVariable(t "${INSTDIR_ENV}", t R8)`)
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

    test("adds the term of an InstallLocation only together with the environment variable it names", () => {
      const ifIndex = appendMacro.indexOf('${if} $R9 != ""')
      const setIndex = appendMacro.indexOf(`System::Call 'kernel32::SetEnvironmentVariable(t "${INSTALL_LOCATION_ENV}", t R9)'`)
      const termIndex = appendMacro.indexOf(
        `StrCpy $processPathFilter "$processPathFilter -or $$_.Path.StartsWith($$env:${INSTALL_LOCATION_ENV} + '\\', 'CurrentCultureIgnoreCase')"`
      )
      expect(ifIndex).toBeGreaterThan(-1)
      expect(setIndex).toBeGreaterThan(ifIndex)
      expect(termIndex).toBeGreaterThan(setIndex)
      // both in the one block of a value that is set: the filter never names a variable this check has not set, which is unset or
      // inherited from the environment the installer was started with
      expect(appendMacro.indexOf("${endIf}")).toBeGreaterThan(termIndex)
      expect(appendMacro.match(/\$\{if\}/g)).toHaveLength(1)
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
      // $INSTDIR, then each InstallLocation, and the filter that matches no process once the check is done (CLEAR_PROCESS_PATH_FILTER)
      expect(assignments).toHaveLength(3)
      for (const line of assignments) {
        // the filter itself (appended to) and the registry root (HKCU or HKLM, a macro parameter) are its only NSIS variables
        expect(
          nsisVariables(line).filter(it => it !== "$processPathFilter" && it !== "${_ROOT_KEY}"),
          line
        ).toEqual([])
      }
      expect(assignments.filter(line => line.includes("$$env:ELECTRON_BUILDER_PROCESS_PATH_FILTER_"))).toHaveLength(2)
    })

    test("no PowerShell command line holds a directory: its NSIS variables are the program, the filter and the -Force flag", () => {
      const calls = powerShellCalls(templateContent)
      expect(calls).toHaveLength(4)
      for (const call of calls) {
        expect(
          nsisVariables(call).filter(it => it !== "$PowerShellPath" && it !== "$processPathFilter" && it !== "$0"),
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
        // PowerShell, or taskkill per machine or per user
        "nsExec::Exec",
        "nsExec::Exec",
        "nsExec::Exec",
        // the exit code
        "Pop $0",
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
      // the four PowerShell commands, tasklist and taskkill per machine and per user
      expect(calls).toHaveLength(8)
      for (const call of calls) {
        // after the instruction and its options; $PowerShellPath holds an absolute path (see CHECK_APP_RUNNING)
        expect(call).toMatch(/^\S+(?: \/\S+)* `"(?:\$SYSDIR\\[^"$]+|\$PowerShellPath)" /)
      }
    })
  })

  describe("cmd.exe", () => {
    test("no macro of the running-app check starts cmd.exe or reads $CmdPath, and no command line holds %USERNAME%", () => {
      // IS_POWERSHELL_AVAILABLE, FIND_PROCESS, KILL_PROCESS, CHECK_APP_RUNNING and _CHECK_APP_RUNNING_BODY: the one line of the template
      // that names cmd.exe or $CmdPath sets $CmdPath, for custom scripts
      const lines = withoutComments(templateContent)
        .split("\n")
        .map(line => line.trim())
        .filter(line => /cmd\.exe|\$CmdPath/i.test(line))
      expect(lines).toEqual(['StrCpy $CmdPath "$SYSDIR\\cmd.exe"'])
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
      "finds a process that runs from $INSTDIR or from the InstallLocation in HKCU, whatever characters the directory name holds, and none once the check is done",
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
        // filter does not name it, and CLEAR_PROCESS_PATH_FILTER removes it
        const findProcess = (instDir: string, installLocation = "") =>
          run(probe, { ...process.env, PROBE_INSTDIR: instDir, PROBE_INSTALL_LOCATION: installLocation, ELECTRON_BUILDER_PROCESS_PATH_FILTER_HKLM: appDir })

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

    // the first image name holds characters that cmd.exe reads as syntax and a single quote, which ends the WQL string tasklist puts the
    // name into unless it is escaped; the second é, which the OEM and the ANSI code page encode differently (tasklist output decoded with
    // /OEM)
    test.ifWindows("finds and ends a process by its image name, ignoring case, without PowerShell, per user and per machine", { timeout: 180_000 }, async ({ expect, tmpDir }) => {
      const dir = await tmpDir.getTempDir({ prefix: "nsis-process-fallback" })
      await fs.mkdir(dir, { recursive: true })
      const imageNames = ["Test & App's 50% ^x.exe", "Café.exe"]
      const sleeper = await compileSleeper(dir)
      for (const imageName of imageNames) {
        await fs.copyFile(sleeper, path.join(dir, imageName))
      }
      for (const isPerMachine of [false, true]) {
        const probe = await compileFallbackProbe(dir, isPerMachine)
        for (const imageName of imageNames) {
          const label = `${imageName}, ${isPerMachine ? "per machine" : "per user"}`
          // the name of the file with its ASCII letters in upper case: the row of tasklist holds the name as the file has it, which
          // FIND_PROCESS compares ignoring case, as Windows compares file names
          const env = { ...process.env, PROBE_IMAGE_NAME: imageName.replace(/[a-z]/g, letter => letter.toUpperCase()) }
          expect(await run(probe, env), label).toBe(FALLBACK_NOT_RUNNING)
          const app = spawn(path.join(dir, imageName), [], { stdio: "ignore" })
          const exited = new Promise(resolve => app.once("exit", resolve))
          try {
            await new Promise((resolve, reject) => {
              app.once("spawn", resolve)
              app.once("error", reject)
            })
            expect(await run(probe, env), label).toBe(FALLBACK_ENDED)
            await exited
          } finally {
            app.kill()
          }
        }
      }
    })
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

// as compileCheckAppRunning compiles it; installSection.nsh inserts CLEAR_PROCESS_PATH_FILTER before it uninstalls the installed version
// (nsisWebPackageSelectionTest)
describe("uninstaller.nsh — un.checkAppRunning", () => {
  test("removes the environment variables of the running-app check once the check is done", async () => {
    const body = /^Function un\.checkAppRunning$([\s\S]*?)^FunctionEnd$/m.exec(await fs.readFile(uninstallerPath, "utf8"))?.[1] ?? ""
    expect(
      withoutComments(body)
        .split("\n")
        .map(line => line.trim())
        .filter(line => line !== "")
    ).toEqual(["!insertmacro CHECK_APP_RUNNING", "!insertmacro CLEAR_PROCESS_PATH_FILTER"])
  })
})
