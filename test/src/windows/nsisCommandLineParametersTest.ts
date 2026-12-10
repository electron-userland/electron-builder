import { Arch, Configuration, WinPackager } from "app-builder-lib"
import { NsisScriptGenerator, type ToolsetConfig } from "app-builder-lib/internal"
import type { Commands } from "app-builder-lib/src/targets/win/nsis/Commands"
import type { Defines } from "app-builder-lib/src/targets/win/nsis/Defines"
import { NsisTarget } from "app-builder-lib/src/targets/win/nsis/NsisTarget"
import { nsisEscapeString } from "app-builder-lib/src/targets/win/nsis/nsisScriptGenerator"
import { nsisTemplatesDir, UninstallerReader } from "app-builder-lib/src/targets/win/nsis/nsisUtil"
import { getMakeNsisPath, getNsisPluginsPath } from "app-builder-lib/src/toolsets/nsis"
import { spawnAndWriteWithOutput } from "builder-util"
import { CancellationToken } from "builder-util-runtime"
import { spawn } from "child_process"
import * as fs from "fs/promises"
import * as path from "path"
import { TmpDir } from "temp-file"
import { afterEach, MockInstance, vi } from "vitest"

// commandLineParameters.nsh: ${StdUtils.GetParameter}, ${StdUtils.TestParameter} and the generated flags (${isUpdated} and the others)
// without the argument parser of the StdUtils plugin. That parser frees the argument list of the C runtime when NSIS unloads the plugin
// on exit, which ends the installer or uninstaller with 0xC0000374 where Windows terminates a process on heap corruption (#10721).

afterEach(() => {
  vi.restoreAllMocks()
})

const includeDir = path.join(nsisTemplatesDir, "include")

// each command-line switch and the flag nsisScriptGenerator.ts generates for it
const FLAGS: Array<[name: string, flag: string]> = [
  ["updated", "isUpdated"],
  ["force-run", "isForceRun"],
  ["keep-shortcuts", "isKeepShortcuts"],
  ["no-desktop-shortcut", "isNoDesktopShortcut"],
  ["delete-app-data", "isDeleteAppData"],
  ["allusers", "isForAllUsers"],
  ["currentuser", "isForCurrentUser"],
]

async function makensis(dir: string, script: string[], nsis?: ToolsetConfig["nsis"]): Promise<void> {
  const tool = await getMakeNsisPath(nsis, dir)
  await spawnAndWriteWithOutput(tool.path, ["-INPUTCHARSET", "UTF8", "-WX", "-V2", "-"], script.join("\n"), { env: { ...process.env, ...tool.env } })
}

// ---- the scripts NsisTarget generates ----

interface Script {
  defines: Defines
  script: string
}

const STOP = "stop after the installer script"

// build/installer.nsh of the app: both macros, in installer and in uninstaller code
const CUSTOM_SCRIPT = [
  "!macro customInit",
  '  ${StdUtils.TestParameter} $R0 "custom-flag"',
  '  ${StdUtils.GetParameter} $R1 "custom-value" "fallback"',
  "!macroend",
  "!macro customUnInit",
  '  ${StdUtils.TestParameter} $R0 "custom-un-flag"',
  "!macroend",
].join("\n")

// The scripts NsisTarget passes to makensis for the uninstaller and then the installer, captured instead of compiled: a real NsisTarget
// over a minimal fake Packager, as in nsisUnelevatedPerMachineUpdateTest.ts.
async function captureScripts(tmpDir: TmpDir, nsis: Configuration["nsis"]): Promise<{ uninstaller: Script; installer: Script }> {
  const projectDir = await tmpDir.getTempDir({ prefix: "nsis-command-line-parameters" })
  await fs.mkdir(path.join(projectDir, "win-unpacked", "resources"), { recursive: true })
  await fs.mkdir(path.join(projectDir, "build"))
  await fs.writeFile(path.join(projectDir, "build", "installer.nsh"), CUSTOM_SCRIPT)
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

  const scripts: Array<Script> = []
  const executeMakensis = vi.spyOn(target as any, "executeMakensis") as MockInstance<(defines: Defines, commands: Commands, script: string) => Promise<void>>
  executeMakensis.mockImplementation(async (defines, _commands, script) => {
    scripts.push({ defines: { ...defines }, script })
    if (scripts.length === 2) {
      throw new Error(STOP)
    }
  })
  vi.spyOn(UninstallerReader, "exec").mockResolvedValue()
  await (target as any).buildInstaller(new Map([[Arch.x64, path.join(projectDir, "win-unpacked")]]))
  const error = await target.buildQueueManager.awaitTasks().then(
    () => null,
    (e: Error) => e
  )
  if (error?.message !== STOP) {
    throw error ?? new Error("expected the build to stop at the installer script")
  }
  return { uninstaller: scripts[0], installer: scripts[1] }
}

async function preprocess(dir: string, { defines, script }: Script, extraDefines: Partial<Defines> = {}): Promise<Array<string>> {
  const makensis = await getMakeNsisPath(undefined, dir)
  const args = ["-INPUTCHARSET", "UTF8", "-PPO"]
  for (const [name, value] of Object.entries({ ...defines, ...extraDefines }) as Array<[string, string | number | null | undefined]>) {
    args.push(value == null ? `-D${name}` : `-D${name}=${nsisEscapeString(String(value))}`)
  }
  const { stdout } = await spawnAndWriteWithOutput(makensis.path, [...args, "-"], script, { cwd: nsisTemplatesDir, env: { ...process.env, ...makensis.env } })
  return stdout
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== "" && !line.startsWith("!verbose"))
}

const PARSER_CALL = /^StdUtils::(GetParameter|TestParameter|ParameterStr|ParameterCnt)\b/
// -PPO does not compile the functions, so it prints the installer's label in uninstaller code too
const LOOKUP = "Call :._FindCommandLineParameter_inst"

for (const [name, nsis] of [
  ["one-click", {}],
  ["assisted", { oneClick: false }],
] as Array<[string, Configuration["nsis"]]>) {
  test(`the generated scripts read command-line parameters without the parser of the StdUtils plugin: ${name}`, async ({ expect, tmpDir }) => {
    const scripts = await captureScripts(tmpDir, nsis)
    const dir = await tmpDir.getTempDir({ prefix: "nsis-ppo" })
    const installer = await preprocess(dir, scripts.installer)
    const uninstaller = await preprocess(dir, scripts.uninstaller)
    // nsis-web: only APP_PACKAGE_URL compiles the --package-file lookup of installer.nsh
    const webInstaller = await preprocess(dir, scripts.installer, { APP_PACKAGE_URL: "http://127.0.0.1/app.7z" })
    for (const lines of [installer, uninstaller, webInstaller]) {
      expect(lines.filter(line => PARSER_CALL.test(line))).toEqual([])
      expect(lines).toContain(LOOKUP)
      // the other functions of the plugin stay in use, and its calls do show in this output
      expect(lines).toContain("StdUtils::GetAllParameters /NOUNLOAD")
    }

    // a custom script that uses the two macros gets the replacement as well
    const lookupOf = (lines: Array<string>, name: string) => lines.slice(lines.indexOf(`Push \`${name}\``), lines.indexOf(`Push \`${name}\``) + 4)
    expect(lookupOf(installer, "custom-flag")).toEqual(["Push `custom-flag`", 'Push ""', LOOKUP, "Pop $R0"])
    expect(lookupOf(installer, "custom-value")).toEqual(["Push `custom-value`", "Push `fallback`", LOOKUP, "Pop $R1"])
    expect(lookupOf(uninstaller, "custom-un-flag")).toEqual(["Push `custom-un-flag`", 'Push ""', LOOKUP, "Pop $R0"])
    expect(lookupOf(webInstaller, "package-file")).toEqual(["Push `package-file`", "Push ``", LOOKUP, "Pop $packageFile"])
  })
}

// ---- a probe that reads its own command line ----

interface ProbeOptions {
  unicode: boolean
  nsis?: ToolsetConfig["nsis"]
  // the control: without commandLineParameters.nsh, the flags and lookups go to the parser of the StdUtils plugin
  pluginParser?: boolean
}

// An installer that writes what the flags and the lookups return for its command line to result.txt next to it, and an uninstaller
// (uninstaller.exe, written by the installer) that does the same to uninstaller-result.txt. Both turn on terminate-on-corruption for
// their own process first, which is what the "Validate heap integrity" policy does: from then on Windows ends the process with
// 0xC0000374 when a heap function is given memory it does not own.
async function compileProbe(dir: string, { unicode, nsis, pluginParser = false }: ProbeOptions): Promise<string> {
  const probe = path.join(dir, "probe.exe")
  const plugins = await getNsisPluginsPath(nsis, dir)
  const pluginArch = unicode ? "x86-unicode" : "x86-ansi"
  const flags = new NsisScriptGenerator()
  flags.flags(FLAGS.map(([name]) => name))
  await makensis(
    dir,
    [
      `Unicode ${unicode}`,
      "RequestExecutionLevel user",
      "SilentInstall silent",
      "SilentUnInstall silent",
      `!addincludedir "${includeDir}"`,
      `!addplugindir /${pluginArch} "${path.join(plugins, pluginArch)}"`,
      "!include LogicLib.nsh",
      "!include StdUtils.nsh",
      ...(pluginParser ? [] : ["!include commandLineParameters.nsh"]),
      flags.build(),
      `OutFile "${probe}"`,
      "!ifdef NSIS_UNICODE",
      "  !define WriteResult FileWriteUTF16LE",
      "!else",
      "  !define WriteResult FileWrite",
      "!endif",

      "!macro terminateOnHeapCorruption",
      // no error dialog for a process that dies: SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX
      "  System::Call 'kernel32::SetErrorMode(i 0x8003)'",
      // HeapSetInformation(NULL, HeapEnableTerminationOnCorruption, NULL, 0)
      "  System::Call 'kernel32::HeapSetInformation(p 0, i 1, p 0, p 0) i .r0'",
      "  ${if} $0 == 0",
      "    SetErrorLevel 3",
      "    Quit",
      "  ${endif}",
      "!macroend",

      "!macro writeResult FILE",
      // the registers a lookup uses: it has to keep them
      ...[0, 1, 2, 3, 4, 5, 6].map(it => `  StrCpy $${it} "r${it}"`),
      '  StrCpy $R1 ""',
      ...FLAGS.flatMap(([name, flag]) => [`  \${if} \${${flag}}`, `    StrCpy $R1 "$R1 ${name}"`, "  ${endif}"]),
      '  ${StdUtils.GetParameter} $R2 "package-file" ""',
      '  ${StdUtils.GetParameter} $R3 "with-default" "fallback"',
      '  ${StdUtils.GetParameter} $R6 "" "no-name"',
      // as in every generated script, the plugin stays in use for everything else: it is loaded here and unloaded on exit
      "  ${StdUtils.GetAllParameters} $R4 0",
      '  FileOpen $R5 "${FILE}" w',
      '  ${WriteResult} $R5 "$R1$\\n$R2$\\n$R3$\\n$R6$\\n$0$1$2$3$4$5$6$\\n"',
      "  FileClose $R5",
      "!macroend",

      "Function .onInit",
      "  !insertmacro terminateOnHeapCorruption",
      "FunctionEnd",
      "Section",
      '  !insertmacro writeResult "$EXEDIR\\result.txt"',
      '  IfFileExists "$EXEDIR\\uninstaller.exe" +2',
      '  WriteUninstaller "$EXEDIR\\uninstaller.exe"',
      "SectionEnd",
      "Function un.onInit",
      "  !insertmacro terminateOnHeapCorruption",
      "FunctionEnd",
      "Section Uninstall",
      '  !insertmacro writeResult "$EXEDIR\\uninstaller-result.txt"',
      "SectionEnd",
    ],
    nsis
  )
  return probe
}

// args as an array: quoted by child_process.spawn, as electron-updater starts the installer. As a string: the command line as is, the
// way uninstallOldVersion, the uninstall registry entry and a user write it.
function run(file: string, args: Array<string> | string, temp: string): Promise<number | null> {
  const verbatim = typeof args === "string"
  return new Promise((resolve, reject) => {
    const child = spawn(file, verbatim ? [args] : args, {
      stdio: "ignore",
      timeout: 60_000,
      windowsVerbatimArguments: verbatim,
      // a command line that is passed as is starts with the quoted program
      ...(verbatim ? { argv0: `"${file}"` } : {}),
      // $PLUGINSDIR, also the one a dying probe leaves behind, stays in the temp directory of the test
      env: { ...process.env, TEMP: temp, TMP: temp },
    })
    child.on("error", reject)
    child.on("exit", code => resolve(code))
  })
}

async function readResult(file: string, unicode: boolean) {
  const [flags, packageFile, withDefault, noName, registers] = (await fs.readFile(file, unicode ? "utf16le" : "latin1")).split("\n")
  return { flags: flags.trim(), packageFile, withDefault, noName, registers }
}

const UNCHANGED = { noName: "no-name", registers: "r0r1r2r3r4r5r6" }

test("the probe compiles warning-free, Unicode and ANSI, with the current and the legacy NSIS toolset", async ({ tmpDir }) => {
  for (const unicode of [true, false]) {
    for (const nsis of [undefined, "0.0.0"] as const) {
      await compileProbe(await tmpDir.createTempDir({ prefix: "nsis-command-line-probe" }), { unicode, nsis })
    }
  }
})

test("commandLineParameters.nsh asks for StdUtils.nsh first, and a script can include it again", async ({ expect, tmpDir }) => {
  const dir = await tmpDir.createTempDir({ prefix: "nsis-command-line-include" })
  const plugins = await getNsisPluginsPath(undefined, dir)
  const script = (includes: Array<string>) => [
    "Unicode true",
    "RequestExecutionLevel user",
    "SilentInstall silent",
    `!addincludedir "${includeDir}"`,
    `!addplugindir /x86-unicode "${path.join(plugins, "x86-unicode")}"`,
    ...includes,
    `OutFile "${path.join(dir, "probe.exe")}"`,
    "Section",
    '  ${StdUtils.TestParameter} $0 "updated"',
    "SectionEnd",
  ]
  // the macros it replaces come from StdUtils.nsh
  await expect(makensis(dir, script(["!include commandLineParameters.nsh"]))).rejects.toThrow("include StdUtils.nsh first")
  await makensis(dir, script(["!include StdUtils.nsh", "!include commandLineParameters.nsh", "!include commandLineParameters.nsh"]))
})

interface Row {
  args: Array<string> | string
  flags?: string
  packageFile?: string
  withDefault?: string
  // also run with the legacy toolset and as an ANSI installer
  everyBuild?: boolean
  // characters outside the ANSI code page
  unicodeOnly?: boolean
}

const updaterPackage = "C:\\Users\\Test User\\AppData\\Local\\test-app-updater\\pending\\package.7z"
const ROWS: Array<Row> = [
  { args: [], everyBuild: true },
  // electron-updater
  { args: ["--updated", "/S", "--force-run"], flags: "updated force-run" },
  { args: ["--updated", "/S", `--package-file=${updaterPackage}`], flags: "updated", packageFile: updaterPackage, everyBuild: true },
  {
    args: ["--updated", "/S", "--package-file=C:\\Users\\J\u00f6rg \u5c71\u7530\\AppData\\Local\\test-app-updater\\pending\\package.7z"],
    flags: "updated",
    packageFile: "C:\\Users\\J\u00f6rg \u5c71\u7530\\AppData\\Local\\test-app-updater\\pending\\package.7z",
    unicodeOnly: true,
  },
  { args: ["--updated", "/S", "--force-run", "/D=D:\\My Apps\\Test App\\"], flags: "updated force-run" },
  // uninstallOldVersion, with the unquoted directory that ends the command line
  {
    args: "/S /KEEP_APP_DATA /currentuser --keep-shortcuts --updated _?=C:\\Users\\Test User\\AppData\\Local\\Programs\\Test App",
    flags: "updated keep-shortcuts currentuser",
    everyBuild: true,
  },
  { args: "/S /KEEP_APP_DATA /allusers --delete-app-data _?=C:\\Program Files\\Test App", flags: "delete-app-data allusers" },
  // typed by hand
  { args: "/S /allusers --no-desktop-shortcut /D=C:\\Program Files\\Test App", flags: "no-desktop-shortcut allusers" },
  { args: '/S --package-file="C:\\Users\\Test User\\Downloads\\package.7z"', packageFile: "C:\\Users\\Test User\\Downloads\\package.7z" },
  // any case, / or --
  { args: ["--UPDATED", "/AllUsers", "--Package-File=C:\\a.7z"], flags: "updated allusers", packageFile: "C:\\a.7z" },
  { args: ["/updated", "--allusers", "/package-file=C:\\a.7z"], flags: "updated allusers", packageFile: "C:\\a.7z" },
  // the whole name, not its start, not a longer one
  { args: ["--updated-now", "--updatedx", "/allusers2", "--package-file-x=C:\\a.7z", "--force-run-later"], everyBuild: true },
  { args: ["--update", "--force", "/alluser", "--package=C:\\a.7z"] },
  // only after / or --, and only at the start of an argument
  { args: ["-updated", "updated", "---updated", "package-file=C:\\a.7z"] },
  { args: ["--other=--updated", "--log=C:\\updated\\allusers"] },
  // a flag with a value is set; a lookup without a value is empty, not the default
  { args: ["--updated=1", "--force-run="], flags: "updated force-run" },
  { args: ["--package-file", "--with-default"], withDefault: "", everyBuild: true },
  { args: ["--package-file=", "--with-default="], withDefault: "" },
  // the value is everything after the first =
  { args: ["--package-file=C:\\a=b.7z", "--with-default=x=y"], packageFile: "C:\\a=b.7z", withDefault: "x=y" },
  // the first argument with the name
  { args: ["--package-file=C:\\first.7z", "--package-file=C:\\second.7z", "--with-default", "--with-default=late"], packageFile: "C:\\first.7z", withDefault: "" },
  // an argument that almost matches or is empty does not end the search
  { args: ["--package-file-x=C:\\x.7z", "--package-file=C:\\a.7z", "--updated-now", "--updated"], flags: "updated", packageFile: "C:\\a.7z", everyBuild: true },
  { args: ["", "--updated"], flags: "updated" },
  // quotes inside an argument
  { args: ['--package-file=C:\\dir\\a "b" c.7z'], packageFile: 'C:\\dir\\a "b" c.7z' },
  // no name: nothing is found for an empty name, which every row checks with the "no-name" lookup
  { args: ["--=x", "/", "--", "/=y"] },
  // an argument longer than an NSIS string is cut to NSIS_MAX_STRLEN - 1 characters, which is the size of the buffer it is copied to,
  // and the search goes on: without the bound the copy runs past that buffer, and the probe ends on the heap corruption
  { args: [`--ignored=${"x".repeat(9000)}`, "--updated"], flags: "updated" },
]

for (const [build, options, rows] of [
  ["Unicode", { unicode: true }, ROWS],
  ["Unicode, NSIS 0.0.0", { unicode: true, nsis: "0.0.0" }, ROWS.filter(it => it.everyBuild)],
  ["ANSI", { unicode: false }, ROWS.filter(it => it.everyBuild && !it.unicodeOnly)],
  ["ANSI, NSIS 0.0.0", { unicode: false, nsis: "0.0.0" }, ROWS.filter(it => it.everyBuild && !it.unicodeOnly)],
] as Array<[string, ProbeOptions, Array<Row>]>) {
  test.ifWindows(`flags and lookups find the whole name after / or --, in any case, with or without a value: ${build}`, async ({ expect, tmpDir }) => {
    const dir = await tmpDir.createTempDir({ prefix: "nsis-command-line-probe" })
    const probe = await compileProbe(dir, options)
    const resultFile = path.join(dir, "result.txt")
    for (const { args, flags = "", packageFile = "", withDefault = "fallback" } of rows) {
      await fs.rm(resultFile, { force: true })
      const code = await run(probe, args, dir)
      expect({ code, ...(await readResult(resultFile, options.unicode)) }, JSON.stringify(args)).toEqual({ code: 0, flags, packageFile, withDefault, ...UNCHANGED })
    }
  })
}

// 0xC0000374, STATUS_HEAP_CORRUPTION
const HEAP_CORRUPTION = 3221226356

for (const nsis of [undefined, "0.0.0"] as const) {
  test.ifWindows(
    `an installer and its uninstaller exit normally where Windows terminates a process on heap corruption${nsis == null ? "" : `: NSIS ${nsis}`}`,
    async ({ expect, tmpDir }) => {
      const dir = await tmpDir.createTempDir({ prefix: "nsis-heap-termination" })
      const flags = "updated keep-shortcuts currentuser"
      // the command line uninstallOldVersion starts the installed uninstaller with; _?= runs it in place
      const uninstall = (directory: string) => `/S /KEEP_APP_DATA /currentuser --keep-shortcuts --updated _?=${directory}`

      const fixed = path.join(dir, "fixed")
      await fs.mkdir(fixed)
      const probe = await compileProbe(fixed, { unicode: true, nsis })
      expect(await run(probe, ["--updated"], dir)).toBe(0)
      expect(await readResult(path.join(fixed, "result.txt"), true)).toMatchObject({ flags: "updated" })
      expect(await run(path.join(fixed, "uninstaller.exe"), uninstall(fixed), dir)).toBe(0)
      expect(await readResult(path.join(fixed, "uninstaller-result.txt"), true)).toMatchObject({ flags })

      // The control: with the parser of the plugin, the same installer and uninstaller do their work and die on exit. Without it, the
      // exit codes above would also be 0 on a machine that does not notice the freed memory.
      const control = path.join(dir, "control")
      await fs.mkdir(control)
      const controlProbe = await compileProbe(control, { unicode: true, nsis, pluginParser: true })
      expect(await run(controlProbe, ["--updated"], dir)).toBe(HEAP_CORRUPTION)
      expect(await readResult(path.join(control, "result.txt"), true)).toMatchObject({ flags: "updated" })
      expect(await run(path.join(control, "uninstaller.exe"), uninstall(control), dir)).toBe(HEAP_CORRUPTION)
      expect(await readResult(path.join(control, "uninstaller-result.txt"), true)).toMatchObject({ flags })
    }
  )
}
