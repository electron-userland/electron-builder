import { Arch, Configuration, WinPackager } from "app-builder-lib"
import type { Commands } from "app-builder-lib/src/targets/win/nsis/Commands"
import type { Defines } from "app-builder-lib/src/targets/win/nsis/Defines"
import { NsisTarget } from "app-builder-lib/src/targets/win/nsis/NsisTarget"
import { nsisEscapeString } from "app-builder-lib/src/targets/win/nsis/nsisScriptGenerator"
import { nsisTemplatesDir, UninstallerReader } from "app-builder-lib/src/targets/win/nsis/nsisUtil"
import { getMakeNsisPath } from "app-builder-lib/src/toolsets/nsis"
import { log, spawnAndWriteWithOutput } from "builder-util"
import { CancellationToken } from "builder-util-runtime"
import { mkdir, readFile } from "fs/promises"
import * as path from "path"
import { TmpDir } from "temp-file"
import { afterEach, MockInstance, vi } from "vitest"

// nsis.allowUnelevatedPerMachineUpdate, offline: a real NsisTarget over a minimal fake Packager (as in nsisInstallerStoreTest.ts). The
// defines are captured from `effectiveOptionComputed`; the uninstaller and installer scripts are captured instead of compiled, then
// preprocessed by makensis (-PPO) to show which code each configuration gets.

afterEach(() => {
  vi.restoreAllMocks()
})

interface Script {
  defines: Defines
  commands: Commands
  script: string
}

const STOP = "stop after the installer script"

async function createTarget(tmpDir: TmpDir, nsis: Configuration["nsis"], effectiveOptionComputed?: (options: [Defines, Commands]) => Promise<boolean>) {
  const projectDir = await tmpDir.getTempDir({ prefix: "nsis-unelevated-update" })
  await mkdir(path.join(projectDir, "win-unpacked", "resources"), { recursive: true })
  const fakePackagerInfo = {
    config: { appId: "org.electron-builder.testApp", nsis },
    metadata: { name: "TestApp", productName: "Test App", version: "1.1.0", description: "Test Application", author: { name: "Foo Bar" } },
    devMetadata: null,
    options: { effectiveOptionComputed },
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
  const build = () => (target as any).buildInstaller(new Map([[Arch.x64, path.join(projectDir, "win-unpacked")]]))
  return { target, build }
}

// whether the option reaches makensis as ALLOW_UNELEVATED_PER_MACHINE_UPDATE
async function isDefined(tmpDir: TmpDir, nsis: Configuration["nsis"]): Promise<boolean> {
  const captured: Array<Defines> = []
  const { build } = await createTarget(tmpDir, nsis, ([defines]) => {
    captured.push({ ...defines })
    // stop before makensis
    return Promise.resolve(true)
  })
  await build()
  if (captured.length !== 1) {
    throw new Error(`expected one installer, got ${captured.length}`)
  }
  return "ALLOW_UNELEVATED_PER_MACHINE_UPDATE" in captured[0]
}

// the scripts NsisTarget passes to makensis for the uninstaller and then the installer
async function captureScripts(tmpDir: TmpDir, nsis: Configuration["nsis"]): Promise<{ uninstaller: Script; installer: Script }> {
  const { target, build } = await createTarget(tmpDir, nsis)
  const scripts: Array<Script> = []
  const executeMakensis = vi.spyOn(target as any, "executeMakensis") as MockInstance<(defines: Defines, commands: Commands, script: string) => Promise<void>>
  executeMakensis.mockImplementation(async (defines, commands, script) => {
    scripts.push({ defines: { ...defines }, commands: { ...commands }, script })
    if (scripts.length === 2) {
      throw new Error(STOP)
    }
  })
  vi.spyOn(UninstallerReader, "exec").mockResolvedValue()
  await build()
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

// finds a block of statements in a row, without LogicLib's numbered labels and its comments
function blockFinder(lines: Array<string>) {
  const statements = lines.map(line => line.replace(/_LogicLib_\w+?_\d+/g, "_LogicLib_").replace(/\s+;.*$/, ""))
  return (block: Array<string | RegExp>) =>
    statements.some((_, i) => block.every((expected, j) => (typeof expected === "string" ? statements[i + j] === expected : expected.test(statements[i + j] ?? ""))))
}

// The option's code in a preprocessed script:
// - probes: the access checks (checkUnelevatedPerMachineUpdate)
// - probesPassSharingViolation: a probe that fails only with ERROR_SHARING_VIOLATION (32) doesn't clear $unelevatedAccess
// - onlyForUpdate: only a silent update (--updated) of the per-machine installation is checked
// - readsMarker: the installer skips elevation only when the installed version was built with the option
// - writesMarker: the installer records that it was
// - uninstallerElevatesFirst: setInstallModePerAllUsers elevates before it reads the installation folder, as without the option
// - uninstallerPassesExitCode: an uninstaller that elevates exits with the elevated uninstaller's exit code, which the installer waits for
function features(lines: Array<string>) {
  let uninstallerElevatesFirst = false
  lines.forEach((line, i) => {
    if (line.startsWith("ReadRegStr $perMachineInstallationFolder HKLM ")) {
      // the statements setInstallModePerAllUsers runs before it reads the folder; initMultiUser reads it too, without them
      const before = lines.slice(lines.lastIndexOf("SetShellVarContext all", i), i)
      if (!before.some(it => it.startsWith("ReadRegStr $perMachineInstallationFolder "))) {
        uninstallerElevatesFirst ||= before.includes("UAC::_ 0")
      }
    }
  })
  const hasBlock = blockFinder(lines)
  return {
    probes: lines.some(line => line.includes("kernel32::CreateFileW")),
    probesPassSharingViolation: hasBlock([
      /^System::Call 'kernel32::CreateFileW\(w ".+", i 0x[0-9a-f]+, i 7, p 0, i 3, i 0x02000000, p 0\) p\.r0 \?e'$/,
      "Pop $1",
      "IntCmp `$0` `-1` `_LogicLib_` `` ``",
      "System::Call 'kernel32::CloseHandle(p r0)'",
      "Goto _LogicLib_",
      "_LogicLib_:",
      "IntCmp `$1` `32` `_LogicLib_` `` ``",
      'StrCpy $unelevatedAccess "0"',
    ]),
    onlyForUpdate: hasBlock([
      'StrCpy $unelevatedAccess "0"',
      "IfSilent `` `_LogicLib_`",
      "push `updated`",
      "StdUtils::TestParameter /NOUNLOAD",
      "pop $R9",
      'StrCmp "$R9" "true" `` `_LogicLib_`',
      "StrCmp `$installMode` `all` `` `_LogicLib_`",
    ]),
    readsMarker: hasBlock([/^ReadRegStr \$0 HKLM ".+" UnelevatedUpdate$/, "StrCmp `$0` `true` `_LogicLib_` ``", 'StrCpy $unelevatedAccess "0"', "_LogicLib_:"]),
    writesMarker: lines.some(line => /^WriteRegStr SHELL_CONTEXT ".+" UnelevatedUpdate "true"$/.test(line)),
    uninstallerElevatesFirst,
    uninstallerPassesExitCode: hasBlock([
      "UAC::_ 0",
      "IntCmp `$0` `0` `` `_LogicLib_` `_LogicLib_`",
      "IntCmp `$1` `1` `` `_LogicLib_` `_LogicLib_`",
      "SetErrorLevel $2",
      "_LogicLib_:",
      "Quit",
    ]),
  }
}

const none = {
  probes: false,
  probesPassSharingViolation: false,
  onlyForUpdate: false,
  readsMarker: false,
  writesMarker: false,
  uninstallerElevatesFirst: false,
  uninstallerPassesExitCode: false,
}
const uninstallerWithoutOption = { ...none, uninstallerElevatesFirst: true }

test("allowUnelevatedPerMachineUpdate is off by default", async ({ expect, tmpDir }) => {
  expect(await isDefined(tmpDir, { oneClick: false })).toBe(false)
  expect(await isDefined(tmpDir, { oneClick: false, allowUnelevatedPerMachineUpdate: false })).toBe(false)
})

test("allowUnelevatedPerMachineUpdate defines ALLOW_UNELEVATED_PER_MACHINE_UPDATE for an assisted per-user installer", async ({ expect, tmpDir }) => {
  expect(await isDefined(tmpDir, { oneClick: false, allowUnelevatedPerMachineUpdate: true })).toBe(true)
})

test("allowUnelevatedPerMachineUpdate is a configuration error with oneClick or perMachine", async ({ expect, tmpDir }) => {
  const error = "allowUnelevatedPerMachineUpdate makes sense only for assisted installer without perMachine"
  await expect(isDefined(tmpDir, { allowUnelevatedPerMachineUpdate: true })).rejects.toThrow(error)
  await expect(isDefined(tmpDir, { perMachine: true, allowUnelevatedPerMachineUpdate: true })).rejects.toThrow(error)
  await expect(isDefined(tmpDir, { oneClick: false, perMachine: true, allowUnelevatedPerMachineUpdate: true })).rejects.toThrow(error)
})

// The templates gate the option on ONE_CLICK and INSTALL_MODE_PER_ALL_USERS too, for a script that defines it directly.
const cases: Array<{ name: string; nsis: Configuration["nsis"]; extraDefines?: Partial<Defines>; installer: typeof none; uninstaller: typeof none }> = [
  { name: "assisted, option off", nsis: { oneClick: false }, installer: none, uninstaller: uninstallerWithoutOption },
  {
    name: "assisted, option on",
    nsis: { oneClick: false, allowUnelevatedPerMachineUpdate: true },
    installer: { ...none, probes: true, probesPassSharingViolation: true, onlyForUpdate: true, readsMarker: true, writesMarker: true },
    uninstaller: { ...none, probes: true, probesPassSharingViolation: true, onlyForUpdate: true, uninstallerPassesExitCode: true },
  },
  {
    name: "assisted perMachine, option defined",
    nsis: { oneClick: false, perMachine: true },
    extraDefines: { ALLOW_UNELEVATED_PER_MACHINE_UPDATE: null },
    installer: none,
    uninstaller: uninstallerWithoutOption,
  },
  {
    name: "one-click, option defined",
    nsis: {},
    extraDefines: { ALLOW_UNELEVATED_PER_MACHINE_UPDATE: null },
    installer: none,
    uninstaller: none,
  },
  {
    name: "one-click perMachine, option defined",
    nsis: { perMachine: true },
    extraDefines: { ALLOW_UNELEVATED_PER_MACHINE_UPDATE: null },
    installer: none,
    uninstaller: uninstallerWithoutOption,
  },
]

for (const { name, nsis, extraDefines, installer, uninstaller } of cases) {
  test(`allowUnelevatedPerMachineUpdate templates: ${name}`, async ({ expect, tmpDir }) => {
    const scripts = await captureScripts(tmpDir, nsis)
    const dir = await tmpDir.getTempDir({ prefix: "nsis-ppo" })
    expect({
      installer: features(await preprocess(dir, scripts.installer, extraDefines)),
      uninstaller: features(await preprocess(dir, scripts.uninstaller, extraDefines)),
    }).toStrictEqual({ installer, uninstaller })
  })
}

// installer.nsi, the install section of an assisted installer without perMachine, for a silent run:
// - innerInstanceInstallsPerMachine: the elevated instance installs per-machine, whatever initMultiUser selected for its account. Only
//   when silent and only in the inner instance, and before the blocks that elevate.
// - withoutInstallation: what a run does that is in the per-machine mode without a per-machine installation to update
//   (nsis.selectPerMachineByDefault) and isn't admin. "elevates", as a silent update of a per-machine installation does, and then quits;
//   "exits with 740" without asking (nsis.allowElevation false). Every guard is part of the block: only without a per-machine
//   installation (that case is handled before it, with allowUnelevatedPerMachineUpdate), only in the per-machine mode, only when silent
//   and only when not admin. The block follows the one for the update, it is not part of it.
function silentPerMachineInstall(lines: Array<string>) {
  // LogicLib's numbered labels are kept: they tell where a block ends
  const section = lines.findIndex(line => line.startsWith('Section "install"'))
  const statements = (section < 0 ? [] : lines.slice(section, lines.indexOf("SectionEnd", section))).map(line => line.replace(/\s+[;#] .*$/, ""))
  const jumpIfNot = (statement: string | undefined, pattern: string) => new RegExp(`^${pattern}$`).exec(statement ?? "")?.[1]

  const innerInstance = statements.findIndex(
    (_, i) =>
      jumpIfNot(statements[i], "IfSilent `` `(_LogicLib_\\w+)`") != null &&
      statements[i + 1] === "UAC::_ 3s" &&
      statements[i + 2] === "pop $_LOGICLIB_TEMP" &&
      statements[i + 3] === `StrCmp \`$_LOGICLIB_TEMP\` \`0\` \`${jumpIfNot(statements[i], "IfSilent `` `(_LogicLib_\\w+)`")}\` \`\`` &&
      statements[i + 4] === "StrCpy $installMode all"
  )

  // ${if} $hasPerMachineInstallation == "1": ends at the label it jumps to
  const update = statements.findIndex(it => jumpIfNot(it, "StrCmp `\\$hasPerMachineInstallation` `1` `` `(_LogicLib_\\w+)`") != null)
  const updateEnd = update < 0 ? -1 : statements.indexOf(`${jumpIfNot(statements[update], "StrCmp `\\$hasPerMachineInstallation` `1` `` `(_LogicLib_\\w+)`")}:`, update)

  let withoutInstallation: "elevates" | "exits with 740" | "none" = "none"
  const start = statements.findIndex(it => jumpIfNot(it, "StrCmp `\\$hasPerMachineInstallation` `1` `(_LogicLib_\\w+)` ``") != null)
  if (start >= 0) {
    const end = jumpIfNot(statements[start], "StrCmp `\\$hasPerMachineInstallation` `1` `(_LogicLib_\\w+)` ``")
    const guards = [
      "StrCmp `$installMode` `all` `` `" + end + "`",
      "IfSilent `` `" + end + "`",
      "UAC::_ 2s",
      "pop $_LOGICLIB_TEMP",
      "StrCmp `$_LOGICLIB_TEMP` `0` `` `" + end + "`",
    ]
    const bodyStart = start + 1 + guards.length
    const body = statements.slice(bodyStart, statements.indexOf(`${end}:`, bodyStart))
    if (guards.every((guard, i) => statements[start + 1 + i] === guard) && updateEnd >= 0 && updateEnd < start && body.at(-1) === "Quit") {
      if (body[0] === "ShowWindow $HWNDPARENT 0" && body[1] === "UAC::_ 0") {
        withoutInstallation = "elevates"
      } else if (body.length === 2 && body[0] === "SetErrorLevel 740") {
        withoutInstallation = "exits with 740"
      }
    }
  }
  return { innerInstanceInstallsPerMachine: innerInstance >= 0 && innerInstance < update, withoutInstallation }
}

type SilentPerMachineInstall = ReturnType<typeof silentPerMachineInstall>
const noSilentPerMachineInstall: SilentPerMachineInstall = { innerInstanceInstallsPerMachine: false, withoutInstallation: "none" }
const silentPerMachineInstallElevates: SilentPerMachineInstall = { innerInstanceInstallsPerMachine: true, withoutInstallation: "elevates" }

const silentPerMachineInstallCases: Array<{ name: string; nsis: Configuration["nsis"]; installer: SilentPerMachineInstall }> = [
  { name: "assisted, selectPerMachineByDefault", nsis: { oneClick: false, selectPerMachineByDefault: true }, installer: silentPerMachineInstallElevates },
  // the mode is a runtime value: the check doesn't depend on the option
  { name: "assisted", nsis: { oneClick: false }, installer: silentPerMachineInstallElevates },
  {
    name: "assisted, allowUnelevatedPerMachineUpdate",
    nsis: { oneClick: false, selectPerMachineByDefault: true, allowUnelevatedPerMachineUpdate: true },
    installer: silentPerMachineInstallElevates,
  },
  // the installer doesn't ask for elevation
  {
    name: "assisted, allowElevation false",
    nsis: { oneClick: false, selectPerMachineByDefault: true, allowElevation: false },
    installer: { innerInstanceInstallsPerMachine: true, withoutInstallation: "exits with 740" },
  },
  // always elevated (RequestExecutionLevel admin)
  { name: "assisted perMachine", nsis: { oneClick: false, perMachine: true, selectPerMachineByDefault: true }, installer: noSilentPerMachineInstall },
  { name: "one-click", nsis: { selectPerMachineByDefault: true }, installer: noSilentPerMachineInstall },
  { name: "one-click perMachine", nsis: { perMachine: true }, installer: noSilentPerMachineInstall },
]

for (const { name, nsis, installer } of silentPerMachineInstallCases) {
  test(`silent install in the per-machine mode without an installation: ${name}`, async ({ expect, tmpDir }) => {
    const scripts = await captureScripts(tmpDir, nsis)
    const dir = await tmpDir.getTempDir({ prefix: "nsis-ppo" })
    expect({
      installer: silentPerMachineInstall(await preprocess(dir, scripts.installer)),
      // the uninstaller has no install section
      uninstaller: silentPerMachineInstall(await preprocess(dir, scripts.uninstaller)),
    }).toStrictEqual({ installer, uninstaller: noSilentPerMachineInstall })
  })
}

// The build warning about the elevation of a silent install links this section of the runtime changes page.
const DOCS_ANCHOR = "nsis-silent-per-machine-install-elevates"

test("the runtime changes page has the section that the silent per-machine install warning links", async ({ expect }) => {
  const doc = await readFile(path.join(__dirname, "../../../website/docs/migration/v27-runtime-changes.md"), "utf8")
  expect(doc).toContain(`{#${DOCS_ANCHOR}}`)
})

test("only an assisted installer without perMachine that selects the per-machine mode by default gets the silent install warning", async ({ expect, tmpDir }) => {
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
  const warns = async (nsis: Configuration["nsis"]) => {
    log.resetLimits("nsis-silent-per-machine-install-elevates")
    warn.mockClear()
    await isDefined(tmpDir, nsis)
    return warn.mock.calls.some(call => call.some(it => typeof it === "string" && it.includes(`/v27-runtime-changes#${DOCS_ANCHOR}`)))
  }
  expect(await warns({ oneClick: false, selectPerMachineByDefault: true })).toBe(true)
  expect(await warns({ oneClick: false })).toBe(false)
  expect(await warns({ oneClick: false, perMachine: true, selectPerMachineByDefault: true })).toBe(false)
  expect(await warns({ selectPerMachineByDefault: true })).toBe(false)
})
