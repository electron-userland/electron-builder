import type { ToolsetConfig } from "app-builder-lib/internal"
import { getMakeNsisPath, getNsisPluginsPath } from "app-builder-lib/src/toolsets/nsis"
import { spawnAndWriteWithOutput } from "builder-util"
import { execFileSync } from "child_process"
import * as path from "path"

const nsisTemplates = path.resolve(__dirname, "../../../packages/app-builder-lib/templates/nsis")
const appExe = "C:\\Test App\\Test App.exe"

// Creates a shortcut to each target (0.lnk, 1.lnk, ...) and runs restoreShortcutTarget of installer.nsh on it.
async function compileProbe(dir: string, targets: string[], nsis?: ToolsetConfig["nsis"]): Promise<string> {
  const probe = path.join(dir, "probe.exe")
  const plugins = await getNsisPluginsPath(nsis, dir)
  const tool = await getMakeNsisPath(nsis, dir)
  const script = [
    "Unicode true",
    "RequestExecutionLevel user",
    "SilentInstall silent",
    `!addincludedir "${path.join(nsisTemplates, "include")}"`,
    `!addplugindir /x86-unicode "${path.join(plugins, "x86-unicode")}"`,
    "!include LogicLib.nsh",
    "!include installer.nsh",
    `!define APP_EXECUTABLE_FILENAME "${path.win32.basename(appExe)}"`,
    "Var appExe",
    `OutFile "${probe}"`,
    "Section",
    `  StrCpy $appExe "${appExe}"`,
    ...targets.flatMap((target, index) => {
      const link = path.join(dir, `${index}.lnk`)
      return [`  CreateShortCut "${link}" "${target}" "--flag" "${appExe}" 0`, `  WinShell::SetLnkAUMI "${link}" "com.test.app"`, `  !insertmacro restoreShortcutTarget "${link}"`]
    }),
    `  !insertmacro restoreShortcutTarget "${path.join(dir, "missing.lnk")}"`,
    "SectionEnd",
  ]
  await spawnAndWriteWithOutput(tool.path, ["-WX", "-V2", "-"], script.join("\n"), { env: { ...process.env, ...tool.env } })
  return probe
}

function readShortcuts(dir: string): unknown {
  const script = `$shell = New-Object -ComObject WScript.Shell
$folder = (New-Object -ComObject Shell.Application).Namespace($env:LINK_DIR)
ConvertTo-Json -Compress @(Get-ChildItem $env:LINK_DIR -Filter *.lnk | Sort-Object Name | ForEach-Object {
  $link = $shell.CreateShortcut($_.FullName)
  @{ target = $link.TargetPath; args = $link.Arguments; icon = $link.IconLocation; appId = $folder.ParseName($_.Name).ExtendedProperty("System.AppUserModel.ID") }
})`
  return JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", env: { ...process.env, LINK_DIR: dir } }))
}

describe("shortcuts kept during an update", () => {
  test("compiles warning-free with the current and the legacy NSIS toolset", async ({ tmpDir }) => {
    const dir = await tmpDir.createTempDir({ prefix: "nsis-shortcut-target" })
    await compileProbe(dir, [appExe])
    await compileProbe(dir, [appExe], "0.0.0")
  })

  test.ifWindows("sets a target in the old version's temporary directory back to the app and keeps any other", async ({ expect, tmpDir }) => {
    const dir = await tmpDir.createTempDir({ prefix: "nsis-shortcut-target" })
    const targets = ["C:\\Users\\test\\AppData\\Local\\Temp\\nsz5492.tmp\\old-install\\Test App.exe", appExe, "D:\\Tools\\launcher.exe", "D:\\old-install\\Other.exe"]
    execFileSync(await compileProbe(dir, targets), ["/S"])

    const rest = { args: "--flag", icon: `${appExe},0`, appId: "com.test.app" }
    expect(readShortcuts(dir)).toEqual([appExe, ...targets.slice(1)].map(target => ({ target, ...rest })))
  })
})
