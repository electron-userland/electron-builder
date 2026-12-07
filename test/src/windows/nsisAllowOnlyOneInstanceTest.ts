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
            "FunctionEnd",
            "Function un.onInit",
            "  Call un.checkAppRunning",
            "FunctionEnd",
            "Section",
            "SectionEnd",
            "Section Uninstall",
            "SectionEnd",
          ]
        : ["Section", "  !insertmacro CHECK_APP_RUNNING", "  !insertmacro CHECK_APP_RUNNING_AGAIN", "SectionEnd"]),
    ],
    nsis
  )
}

// exit codes of the FIND_PROCESS probe
const RUNNING = 0
const NOT_RUNNING = 1
const POWERSHELL_NOT_AVAILABLE = 99

// Runs the installer's CHECK_APP_RUNNING with $INSTDIR and the InstallLocation in HKCU read from the environment (PROBE_INSTDIR and
// PROBE_INSTALL_LOCATION, so the script holds neither directory) and exits with the result of FIND_PROCESS with PowerShell: RUNNING when a
// process runs from one of the directories, NOT_RUNNING when none does, POWERSHELL_NOT_AVAILABLE when PowerShell is not available.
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

    test("uses findstr with /B flag for anchored CSV-column exact match", () => {
      // findstr /B anchors the search to the start of each line.
      // Combined with the quoted CSV field pattern, this matches only exact process names.
      expect(findProcessMacro).toContain("findstr.exe")
      expect(findProcessMacro).toContain("/B")
      expect(findProcessMacro).toContain("/I")
    })

    test("uses tasklist /FO CSV /NH so findstr only sees data rows", () => {
      expect(findProcessMacro).toContain("/FO CSV /NH")
    })

    test("findstr pattern is anchored with quoted field boundary", () => {
      // The pattern /C:"\"${_FILE}\"" matches lines starting with "Foo.exe"
      // (i.e. the exact CSV column format), not substrings like "FooHelper.exe"
      expect(findProcessMacro).toContain('/C:"\\\"${_FILE}\\\""') // eslint-disable-line no-useless-escape
      // cross-check: the raw file text contains backslash-quote around the filename
      expect(findProcessMacro).toMatch(/\/C:"\\".+?\\"/)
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

    test("CmdPath and PowerShellPath variables are declared", () => {
      const checkMacro = templateContent.match(/!macro CHECK_APP_RUNNING[\s\S]*?!macroend/)
      expect(checkMacro).not.toBeNull()
      expect(checkMacro![0]).toContain("Var /GLOBAL CmdPath")
      expect(checkMacro![0]).toContain("Var /GLOBAL PowerShellPath")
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
      // $INSTDIR, then each InstallLocation
      expect(assignments).toHaveLength(2)
      for (const line of assignments) {
        // the filter itself (appended to) and the registry root (HKCU or HKLM, a macro parameter) are its only NSIS variables
        expect(
          nsisVariables(line).filter(it => it !== "$processPathFilter" && it !== "${_ROOT_KEY}"),
          line
        ).toEqual([])
        expect(line).toContain("$$env:ELECTRON_BUILDER_PROCESS_PATH_FILTER_")
      }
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
      // a bare name is looked up in the installer's directory and the current directory first
      expect(withoutComments(body)).not.toMatch(/[`\s]taskkill[\s`]/)
      expect(body).toContain('nsExec::Exec `"$SYSDIR\\taskkill.exe" $0 /IM "${_FILE}" /FI "PID ne $pid"`')
      expect(body).toContain('"$CmdPath" /D /S /C ""$SYSDIR\\taskkill.exe" $0 /IM')
    })
  })

  describe("FIND_PROCESS macro — program paths", () => {
    test("starts tasklist by absolute path inside cmd.exe, which keeps the quoted paths with /S", () => {
      expect(withoutComments(findProcessMacro)).not.toMatch(/[`\s]tasklist[\s`]/)
      expect(findProcessMacro.match(/"\$CmdPath" \/D \/S \/C ""\$SYSDIR\\tasklist\.exe" /g)).toHaveLength(2)
    })
  })

  describe("cmd.exe", () => {
    test("every cmd.exe call runs with /D, which skips the AutoRun commands of the Command Processor registry key", () => {
      const calls = templateContent.split("\n").filter(line => line.includes('"$CmdPath"'))
      // FIND_PROCESS per machine and per user, KILL_PROCESS per user
      expect(calls).toHaveLength(3)
      for (const call of calls) {
        expect(call).toContain('nsExec::Exec `"$CmdPath" /D /S /C ""$SYSDIR\\')
      }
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
      "finds a process that runs from $INSTDIR or from the InstallLocation in HKCU, whatever characters the directory name holds",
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
        const findProcess = (instDir: string, installLocation = "") => run(probe, { ...process.env, PROBE_INSTDIR: instDir, PROBE_INSTALL_LOCATION: installLocation })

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
