import type { ToolsetConfig } from "app-builder-lib/internal"
import { getMakeNsisPath, getNsisPluginsPath } from "app-builder-lib/src/toolsets/nsis"
import { exec, spawnAndWriteWithOutput } from "builder-util"
import { createHash } from "crypto"
import * as fs from "fs/promises"
import { createServer } from "http"
import * as path from "path"

const templates = path.resolve(__dirname, "../../../packages/app-builder-lib/templates/nsis/include")
const fixture = path.resolve(__dirname, "../../fixtures/nsis-web-package-selection/installer.nsi")
const machines = ["32", "64", "ARM64"]
const cases = [
  { packages: ["ARM64"], expected: ["ARM64", "ARM64", "ARM64"] },
  { packages: ["64"], expected: ["64", "64", "64"] },
  { packages: ["32"], expected: ["32", "32", "32"] },
  { packages: ["64", "ARM64"], expected: ["64", "64", "ARM64"] },
  { packages: ["32", "ARM64"], expected: ["32", "32", "ARM64"] },
  { packages: ["32", "64"], expected: ["32", "64", "64"] },
  { packages: ["32", "64", "ARM64"], expected: ["32", "64", "ARM64"] },
]
const payload = (arch: string) => `package for ${arch}`
const hash = (arch: string) => createHash("sha512").update(payload(arch)).digest("hex").toUpperCase()

async function compile(dir: string, packages: string[], defines: string[], args = ["-WX", "-V2"], nsis?: ToolsetConfig["nsis"]): Promise<{ installer: string; stdout: string }> {
  const installer = path.join(dir, "installer.exe")
  const makensis = await getMakeNsisPath(nsis, dir)
  const plugins = await getNsisPluginsPath(nsis, dir)
  const script = [
    `!addincludedir "${templates}"`,
    `!addplugindir /x86-unicode "${path.join(plugins, "x86-unicode")}"`,
    ...defines,
    `!define UNINSTALLER_OUT_FILE "${fixture}"`,
    ...packages.flatMap(arch => [`!define APP_${arch}_NAME "app-${arch}.7z"`, `!define APP_${arch}_HASH "${hash(arch)}"`]),
    `OutFile "${installer}"`,
    await fs.readFile(fixture, "utf8"),
  ].join("\n")
  // Read the script as UTF-8 like NsisTarget does; on Windows, makensis otherwise writes -PPO output in the ANSI code page.
  const charsets = ["-INPUTCHARSET", "UTF8", ...(process.platform === "win32" ? ["-OUTPUTCHARSET", "UTF8"] : [])]
  // With -WX (the default), undefined package constants must fail compilation, even if the bad branch isn't taken.
  const { stdout } = await spawnAndWriteWithOutput(makensis.path, [...charsets, ...args, "-"], script, { env: { ...process.env, ...makensis.env } })
  return { installer, stdout }
}

// The statements of the preprocessed script, in order.
function statements(script: string): string[] {
  return script
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== "" && !line.startsWith("!verbose"))
}

// Package verification branches (explicit --package-file, versioned download) must compile warning-free in every configuration,
// and are checked on every OS in the preprocessed script: the explicit package check unless unverified packages are allowed, the
// download check only for a versioned URL. A local package (explicit or adjacent) is always copied first, and only that copy is
// hashed and extracted. All of this happens before the installed version is uninstalled.
for (const incomplete of [false, true]) {
  for (const allowUnverified of [false, true]) {
    test(`NSIS web package verification compiles: ${incomplete ? "versioned" : "complete"} URL${allowUnverified ? ", unverified allowed" : ""}`, async ({ expect, tmpDir }) => {
      const dir = await tmpDir.createTempDir()
      const packages = ["32", "64", "ARM64"]
      const defines = [
        `!define APP_PACKAGE_URL "http://127.0.0.1/app.7z"`,
        ...(incomplete ? ["!define APP_PACKAGE_URL_IS_INCOMPLETE"] : []),
        ...(allowUnverified ? ["!define ALLOW_UNVERIFIED_APP_PACKAGE"] : []),
      ]
      // INSTALL_APPLICATION_FILES_ONLY: a script that inserts only installApplicationFiles (see below) compiles warning-free as well.
      const installOnlyDefines = [...defines, "!define INSTALL_APPLICATION_FILES_ONLY"]
      for (const scriptDefines of [defines, installOnlyDefines]) {
        await compile(dir, packages, scriptDefines)
        await compile(dir, packages, scriptDefines, undefined, "0.0.0")
      }
      const { stdout } = await compile(dir, packages, defines, ["-PPO"])
      expect(stdout.includes("doesn't match any package of this installer")).toBe(!allowUnverified)
      expect(stdout.includes("doesn't match this installer")).toBe(incomplete && !allowUnverified)

      const script = statements(stdout)
      // An update (--updated) without --package-file aborts first: the package is neither looked up next to the installer nor downloaded.
      // --package-file and --updated are read by commandLineParameters.nsh, not by the StdUtils plugin (the last statement of the
      // --package-file lookup drops the found marker from its result)
      const noPackageFile = script.indexOf('StrCpy $packageFile $packageFile "" 1') + 1
      const notUpdated = /^StrCmp "\$R9" "true" `` `(\w+)`$/.exec(script[noPackageFile + 10])?.[1]
      expect(notUpdated).toBeDefined()
      expect(script.slice(noPackageFile, noPackageFile + 14)).toEqual([
        expect.stringMatching(/^StrCmp `\$packageFile` `` `` `\w+`$/),
        "Push `updated`",
        'Push ""',
        "Call :._FindCommandLineParameter_inst",
        "Pop $R9",
        "StrCpy $R9 $R9 1",
        "StrCmp $R9 1 0 +3",
        'StrCpy $R9 "true"',
        "Goto +2",
        'StrCpy $R9 "false"',
        `StrCmp "$R9" "true" \`\` \`${notUpdated}\``,
        'MessageBox MB_OK|MB_ICONSTOP "This web installer was started as an update without a package file (--package-file). Installation aborted." /SD IDOK',
        "SetErrorLevel 2",
        "Quit",
      ])
      expect(script[noPackageFile + 14]).toBe(`${notUpdated}:`)
      const lookup = script.findIndex(line => line.startsWith("IfFileExists `$packageFile` `` "))
      // An explicit --package-file goes to the copy whether it exists or not: one that does not exist fails the copy, which aborts
      // below.
      const toCopy = /^Goto (\w+)/.exec(script[lookup - 2])?.[1]
      expect(toCopy).toBeDefined()
      expect(script[lookup - 3]).toMatch(/^StrCmp `\$isPackageFileExplicitlySpecified` `true` `` `\w+`$/)
      expect(script[lookup + 1]).toBe(`${toCopy}:`)
      // Messages name the local package (adjacent, explicit), not the installer's copy of it.
      expect(script.slice(noPackageFile, lookup).filter(line => line.startsWith("StrCpy $4 "))).toEqual(['StrCpy $4 "$packageFile"', 'StrCpy $4 "$packageFile"'])

      // A local package is copied before anything else is done with it. A failed copy of an explicit --package-file aborts the
      // installation; a package found next to the installer that cannot be copied is ignored and the package is downloaded instead.
      const staged = 'StrCpy $packageFile "$PLUGINSDIR\\package-staged.7z"'
      const copied = /^IntCmp `\$0` `0` `` `(\w+)` `\1`$/.exec(script[lookup + 5])?.[1]
      const notExplicit = /^StrCmp `\$isPackageFileExplicitlySpecified` `true` `` `(\w+)`$/.exec(script[lookup + 6])?.[1]
      expect(copied).toBeDefined()
      expect(notExplicit).toBeDefined()
      expect(script.slice(lookup + 2, script.indexOf(staged) + 1)).toEqual([
        'Push "$PLUGINSDIR\\package-staged.7z"',
        'Push "$packageFile"',
        "System::Call 'kernel32::CopyFileW(w s, w s, i 1) i .r0'",
        `IntCmp \`$0\` \`0\` \`\` \`${copied}\` \`${copied}\``,
        `StrCmp \`$isPackageFileExplicitlySpecified\` \`true\` \`\` \`${notExplicit}\``,
        'MessageBox MB_OK|MB_ICONSTOP "Package file $4 does not exist or cannot be copied to $PLUGINSDIR. Installation aborted." /SD IDOK',
        "SetErrorLevel 2",
        "Quit",
        `${notExplicit}:`,
        'MessageBox MB_OK "Package file $4 found locally, but it cannot be copied to $PLUGINSDIR.',
        'Local file is ignored and package will be downloaded from Internet." /SD IDOK',
        "Goto web_package_download",
        `${copied}:`,
        staged,
      ])
      // The package checks abort the installation.
      const abort = (message: string) => {
        const index = script.indexOf(message)
        return index === -1 ? [] : script.slice(index, index + 3)
      }
      const notInPackages = 'MessageBox MB_OK|MB_ICONSTOP "Package file $4 doesn\'t match any package of this installer (checksum $3). Installation aborted." /SD IDOK'
      expect(abort(notInPackages)).toEqual(allowUnverified ? [] : [notInPackages, "SetErrorLevel 2", "Quit"])
      const downloadMismatch =
        'MessageBox MB_OK|MB_ICONSTOP "Package downloaded from $packageUrl doesn\'t match this installer — expected checksum $1, actual $3. Installation aborted." /SD IDOK'
      expect(abort(downloadMismatch)).toEqual(incomplete && !allowUnverified ? [downloadMismatch, "SetErrorLevel 2", "Quit"] : [])

      // the download that follows starts right after the label
      const downloadLabel = script.indexOf("web_package_download:")
      expect(downloadLabel).toBeGreaterThan(script.indexOf(staged))
      expect(script.slice(downloadLabel + 1).find(line => line.startsWith("inetc::get ") || line.startsWith("StrCpy $packageUrl "))).toMatch(/^StrCpy \$packageUrl /)

      // Then the package file is hashed, removed, reassigned, extracted and moved in this order, a package that matches is extracted.
      const hashPackageFile = ["push `$packageFile`", "StdUtils::HashFile /NOUNLOAD"]
      const uninstall = 'Delete "$EXEDIR\\installed.txt"'
      expect(
        script.slice(script.indexOf(staged) + 1).filter(line => /\$packageFile|package-staged\.7z|CopyFileW|StdUtils::HashFile|web_package_ready|installed\.txt/.test(line))
      ).toEqual([
        // explicit package
        ...(allowUnverified ? [] : [...hashPackageFile, ...["64", "32", "ARM64"].map(arch => `StrCmp $3 "${hash(arch)}" web_package_ready`)]),
        "Goto web_package_ready",
        // adjacent package, its copy is removed if it doesn't match
        ...hashPackageFile,
        "Goto web_package_ready",
        'Delete "$packageFile"',
        // download
        'StrCpy $packageFile "$PLUGINSDIR\\package.7z"',
        ...(incomplete && !allowUnverified ? hashPackageFile : []),
        "web_package_ready:",
        // the fixture's stand-in for uninstallOldVersion, then extractUsing7za and moveFile of the fixture
        uninstall,
        'FileWrite $R0 "$packageFile',
        'Rename "$packageFile" "$EXEDIR\\stored.7z"',
      ])

      // Every check, message, abort and download comes before the installed version is uninstalled. Only the extraction and the
      // storing of the package follow (the fixture's moveFile ends the installer).
      const uninstalled = script.indexOf(uninstall)
      const checkOrExit = /^(quit|seterrorlevel|messagebox|inetc::get|stdutils::hashfile|system::call)\b/i
      expect(script.slice(uninstalled + 1).filter(line => checkOrExit.test(line))).toEqual(["SetErrorLevel 0", "Quit"])

      // Every abort before the uninstall exits with code 2: an update without --package-file, a failed copy (also of an explicit
      // --package-file that does not exist), an explicit package that doesn't match (unless unverified packages are allowed), a download
      // cancelled with or without proxy, a failed download and a versioned download that doesn't match.
      const aborts = script.slice(0, uninstalled).flatMap((line, index) => (/^quit$/i.test(line) ? [index] : []))
      expect(aborts).toHaveLength(5 + (allowUnverified ? 0 : 1) + (incomplete && !allowUnverified ? 1 : 0))
      expect(aborts.map(index => script[index - 1])).toEqual(aborts.map(() => "SetErrorLevel 2"))

      // The package is downloaded with and without proxy. A silent run doesn't pass /RESUME: after a connection error inetc would ask
      // to reconnect, a prompt without a silent default. An interactive run keeps it.
      const downloads = script.slice(0, uninstalled).flatMap((line, index) => (line.startsWith("inetc::get ") ? [index] : []))
      expect(downloads).toHaveLength(4)
      for (const [silent, interactive] of [downloads.slice(0, 2), downloads.slice(2)]) {
        const interactiveLabel = /^IfSilent `` `(\w+)`$/.exec(script[silent - 1])?.[1]
        expect(interactiveLabel).toBeDefined()
        expect(script[silent]).not.toContain("/RESUME")
        expect(script[interactive - 1]).toBe(`${interactiveLabel}:`)
        expect(script[interactive]).toContain(' /RESUME "" ')
        expect(script[interactive].replace(' /RESUME ""', "")).toBe(script[silent])
      }

      // A script that inserts only installApplicationFiles (e.g. a custom script based on an older installSection.nsh) gets the same
      // preparation, followed directly by the extraction.
      const { stdout: installOnly } = await compile(dir, packages, installOnlyDefines, ["-PPO"])
      expect(statements(installOnly)).toEqual(script.filter(line => line !== uninstall))

      // Every message box of the web installer has a default for silent runs (/SD): an update without --package-file, a failed copy
      // (explicit and adjacent package), an explicit package that doesn't match (unless unverified packages are allowed), an adjacent
      // package that doesn't match, a failed download and a versioned download that doesn't match (unless unverified packages are allowed).
      const messageBoxOptions = [...stdout.matchAll(/^MessageBox [^"]*"[^"]*"([^\r\n]*)/gim)].map(match => match[1].trim())
      expect(messageBoxOptions).toHaveLength(5 + (allowUnverified ? 0 : 1) + (incomplete && !allowUnverified ? 1 : 0))
      expect(messageBoxOptions.filter(options => !options.startsWith("/SD "))).toEqual([])
      // A failed download can be retried interactively; a silent run cancels and exits with code 2.
      const downloadFailed = script.findIndex(line => line.startsWith("Please check your internet connection and retry."))
      expect(script.slice(downloadFailed, downloadFailed + 3)).toEqual([
        'Please check your internet connection and retry." /SD IDCANCEL IDRETRY download',
        "SetErrorLevel 2",
        "Quit",
      ])
    })
  }
}

// installSection.nsh prepares the web package before it uninstalls the installed version; installApplicationFiles only extracts it.
test("installSection.nsh prepares the web package before uninstalling the installed version", async ({ expect }) => {
  const order = [
    "!insertmacro prepareWebPackage",
    "!insertmacro uninstallOldVersion SHELL_CONTEXT",
    "!insertmacro uninstallOldVersion HKEY_CURRENT_USER",
    "!insertmacro installApplicationFiles",
  ]
  const section = statements(await fs.readFile(path.join(templates, "..", "installSection.nsh"), "utf8")).filter(line => !line.startsWith("#") && !line.startsWith(";"))
  expect(section.filter(line => order.includes(line))).toEqual(order)

  // prepareWebPackage is outside any conditional, so every installer run that uninstalls the installed version has prepared the package
  // first.
  const prepare = section.indexOf(order[0])
  const uninstall = section.indexOf(order[1])
  let depth = 0
  for (const line of section.slice(0, prepare)) {
    if (/^(!if|\$\{(if|ifnot|unless)\})/i.test(line)) {
      depth++
    } else if (/^(!endif|\$\{endif\})/i.test(line)) {
      depth--
    }
  }
  expect(depth).toBe(0)

  // Between the two, only nsis-web installers check again for the running app (the package download may have taken a while), with the
  // same condition as the first check (CHECK_APP_RUNNING), so the uninstaller doesn't close an app started again meanwhile without asking.
  expect(section.slice(prepare + 1, uninstall)).toEqual([
    "!ifdef WEB_PACKAGE_PREPARED",
    "!ifdef ONE_CLICK",
    "!insertmacro CHECK_APP_RUNNING_AGAIN",
    "!else",
    "${ifNot} ${UAC_IsInnerInstance}",
    "!insertmacro CHECK_APP_RUNNING_AGAIN",
    "${endif}",
    "!endif",
    "!endif",
  ])
  const firstCheck = section.slice(0, prepare).filter(line => /CHECK_APP_RUNNING|UAC_IsInnerInstance/.test(line))
  expect(firstCheck).toEqual(["!insertmacro CHECK_APP_RUNNING", "${ifNot} ${UAC_IsInnerInstance}", "!insertmacro CHECK_APP_RUNNING"])
})

// The second check for the running app is the first one's body with labels of its own (both are inserted in the install section), asks
// the same (Cancel aborts with exit code 2), and is skipped for an update (--updated) and for a custom customCheckAppRunning.
test("the second check for the running app has labels of its own and aborts with exit code 2", async ({ expect }) => {
  const script = await fs.readFile(path.join(templates, "allowOnlyOneInstallerInstance.nsh"), "utf8")
  const macro = (name: string) => {
    const match = new RegExp(`^!macro ${name}\\b.*$([\\s\\S]*?)^!macroend$`, "m").exec(script)
    expect(match, name).not.toBeNull()
    return statements(match![1]).filter(line => !line.startsWith("#"))
  }

  expect(macro("_CHECK_APP_RUNNING")).toEqual(['!insertmacro _CHECK_APP_RUNNING_BODY ""'])
  expect(macro("CHECK_APP_RUNNING_AGAIN")).toEqual([
    "!ifmacrondef customCheckAppRunning",
    "${ifNot} ${isUpdated}",
    '!insertmacro _CHECK_APP_RUNNING_BODY "_again"',
    "${endIf}",
    "!endif",
  ])

  const body = macro("_CHECK_APP_RUNNING_BODY")
  const labels = body.filter(line => /^\w[\w${}]*:$/.test(line))
  expect(labels).toEqual(["doStopProcess${LABEL_SUFFIX}:", "loop${LABEL_SUFFIX}:", "not_running${LABEL_SUFFIX}:"])
  const jumps = body.flatMap(line => [...line.matchAll(/(?:\bGoto|(?<!\/SD )\bIDOK|\bIDRETRY) (\S+)/g)].map(match => match[1]))
  expect(jumps.length).toBeGreaterThan(0)
  expect(jumps.filter(target => !target.endsWith("${LABEL_SUFFIX}"))).toEqual([])
  const quits = body.flatMap((line, index) => (/^quit$/i.test(line) ? [index] : []))
  expect(quits).toHaveLength(2)
  expect(quits.map(index => body[index - 1])).toEqual(["SetErrorLevel 2", "SetErrorLevel 2"])
})

// Installers with an embedded package, and with APP_BUILD_DIR, are unchanged: the web package preparation is empty for them.
test("NSIS web package preparation is empty for an embedded package and with APP_BUILD_DIR", async ({ expect, tmpDir }) => {
  const dir = await tmpDir.createTempDir()
  const makensis = await getMakeNsisPath(undefined, dir)
  for (const defines of [[], [`!define APP_BUILD_DIR "unused"`, `!define APP_PACKAGE_URL "http://127.0.0.1/app.7z"`]]) {
    const script = [
      `!addincludedir "${templates}"`,
      ...defines,
      "!include installer.nsh",
      "Section",
      'DetailPrint "before"',
      "!insertmacro prepareWebPackage",
      'DetailPrint "after"',
      "SectionEnd",
    ]
    const { stdout } = await spawnAndWriteWithOutput(makensis.path, ["-PPO", "-"], script.join("\n"), { env: { ...process.env, ...makensis.env } })
    const lines = statements(stdout)
    expect(lines.slice(lines.indexOf('DetailPrint "before"'), lines.indexOf('DetailPrint "after"') + 1)).toEqual(['DetailPrint "before"', 'DetailPrint "after"'])
  }
})

for (const { packages, expected, completeUrl, allowUnverified, nsis } of [
  ...cases.map(value => ({ ...value, completeUrl: false, allowUnverified: false, nsis: undefined })),
  { ...cases[0], completeUrl: true, allowUnverified: false, nsis: undefined },
  { ...cases[cases.length - 1], completeUrl: false, allowUnverified: true, nsis: undefined },
  // the legacy NSIS toolset (its StdUtils, inetc and System plugins) at run time
  { ...cases[1], completeUrl: false, allowUnverified: false, nsis: "0.0.0" as const },
]) {
  const suffix = `${completeUrl ? " (complete URL)" : ""}${allowUnverified ? " (unverified allowed)" : ""}${nsis == null ? "" : ` (NSIS ${nsis})`}`
  test.ifWindows(`NSIS web package selection: ${packages.join(" + ")}${suffix}`, async ({ expect, tmpDir }) => {
    const dir = await tmpDir.createTempDir()
    const requests: string[] = []
    let mismatched = false
    // the status of every response while set, e.g. 404 for a package the server doesn't have
    let failedStatus: number | undefined
    // closes the connection of every request without a response while set
    let dropConnection = false
    const server = createServer((req, res) => {
      requests.push(req.url!)
      if (dropConnection) {
        req.socket.destroy()
        return
      }
      const arch = /app-(32|64|ARM64)\.7z$/.exec(req.url!)?.[1]
      res.writeHead(failedStatus ?? (arch != null && packages.includes(arch) ? 200 : 404))
      res.end(arch == null ? "invalid package" : mismatched ? "different package" : payload(arch))
    })
    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
      const address = server.address()
      if (address == null || typeof address === "string") {
        throw new Error("Expected a TCP server address")
      }
      const url = `http://127.0.0.1:${address.port}`
      const { installer } = await compile(
        dir,
        packages,
        [
          `!define APP_PACKAGE_URL "${completeUrl ? `${url}/app-ARM64.7z` : url}"`,
          ...(completeUrl ? [] : ["!define APP_PACKAGE_URL_IS_INCOMPLETE"]),
          ...(allowUnverified ? ["!define ALLOW_UNVERIFIED_APP_PACKAGE"] : []),
        ],
        undefined,
        nsis
      )
      // The installed version, which the fixture removes where installSection.nsh uninstalls it: after the package is prepared.
      const installed = path.join(dir, "installed.txt")
      // replaced: a local package the fixture writes other content to while the installer runs; the installer keeps using its own copy.
      const run = async (arch: string, packageFile?: string, replaced?: string) => {
        requests.length = 0
        await fs.rm(path.join(dir, "result.txt"), { force: true })
        await fs.rm(path.join(dir, "stored.7z"), { force: true })
        await fs.writeFile(installed, "installed version")
        const args = [
          "/S",
          `--arch=${arch}`,
          ...(packageFile == null ? [] : [`--package-file=${packageFile}`]),
          ...(replaced == null ? [] : [`--replace-local-package=${replaced}`]),
        ]
        // an installer that waits on a message box fails (exit code null) instead of stalling the suite
        await exec(installer, args, { timeout: 60_000 })
        await expect(fs.access(installed)).rejects.toThrow()
        return (await fs.readFile(path.join(dir, "result.txt"), "utf8")).split("\n")
      }
      // A refused package aborts the installation before the installed version is uninstalled.
      const expectRefused = async (result: Promise<unknown>) => {
        await expect(result).rejects.toMatchObject({ exitCode: 2 })
        expect(await fs.readFile(installed, "utf8")).toBe("installed version")
      }
      // The package that is extracted and then stored for differential updates: a download, or the installer's copy of a local package.
      const downloadedPackage = /\\ns\w+\.tmp\\package\.7z$/
      const stagedPackage = /\\ns\w+\.tmp\\package-staged\.7z$/
      const storedPackage = () => fs.readFile(path.join(dir, "stored.7z"), "utf8")
      for (const [index, machine] of machines.entries()) {
        const arch = expected[index]
        const name = `app-${arch}.7z`
        const adjacent = path.join(dir, name)
        const downloaded = await run(machine)
        expect(requests).toEqual([`/${name}`])
        expect(downloaded[0]).toMatch(downloadedPackage)
        expect(downloaded[1]).toBe(hash(arch))
        expect(downloaded[2]).toBe(`${url}/${name}`)

        // The adjacent package is left in place, the installer uses its own copy.
        await fs.writeFile(adjacent, payload(arch))
        const local = await run(machine)
        expect(requests).toEqual([])
        expect(local[0]).toMatch(stagedPackage)
        expect(local[1]).toBe(hash(arch))
        expect(await storedPackage()).toBe(payload(arch))
        expect(await fs.readFile(adjacent, "utf8")).toBe(payload(arch))
        await run(machine, undefined, adjacent)
        expect(requests).toEqual([])
        expect(await storedPackage()).toBe(payload(arch))
        expect(await fs.readFile(adjacent, "utf8")).toBe("replaced package")

        await fs.writeFile(adjacent, "wrong checksum")
        const fallback = await run(machine)
        expect(requests).toEqual([`/${name}`])
        expect(fallback[0]).toMatch(downloadedPackage)
        expect(await storedPackage()).toBe(payload(arch))
        await fs.rm(adjacent)

        // A package next to the installer that cannot be copied (a directory) is ignored as well, and the package is downloaded.
        await fs.mkdir(adjacent)
        const uncopied = await run(machine)
        expect(requests).toEqual([`/${name}`])
        expect(uncopied[0]).toMatch(downloadedPackage)
        expect(await storedPackage()).toBe(payload(arch))
        await fs.rmdir(adjacent)
      }
      // Explicit packages skip filename selection: a package of any arch built with this installer is accepted.
      // The explicit package is left in place, the installer uses its own copy.
      const explicit = path.join(dir, "explicit.7z")
      for (const arch of packages) {
        await fs.writeFile(explicit, payload(arch))
        const local = await run("ARM64", explicit)
        expect(requests).toEqual([])
        expect(local[0]).toMatch(stagedPackage)
        expect(await storedPackage()).toBe(payload(arch))
        expect(await fs.readFile(explicit, "utf8")).toBe(payload(arch))
        await run("ARM64", explicit, explicit)
        expect(requests).toEqual([])
        expect(await storedPackage()).toBe(payload(arch))
        expect(await fs.readFile(explicit, "utf8")).toBe("replaced package")
      }
      // A foreign explicit package aborts the installation without a fallback download, unless unverified packages are allowed.
      await fs.writeFile(explicit, "user supplied package")
      if (allowUnverified) {
        const local = await run("ARM64", explicit)
        expect(local[0]).toMatch(stagedPackage)
        expect(await storedPackage()).toBe("user supplied package")
      } else {
        await expectRefused(run("ARM64", explicit))
      }
      expect(requests).toEqual([])

      // An explicit package that cannot be copied (a directory) aborts the installation, even if unverified packages are allowed.
      await fs.rm(explicit)
      await fs.mkdir(explicit)
      await expectRefused(run("ARM64", explicit))
      expect(requests).toEqual([])

      // A missing explicit file aborts the installation without a download, even if unverified packages are allowed.
      await fs.rmdir(explicit)
      await expectRefused(run("ARM64", explicit))
      expect(requests).toEqual([])

      // An update (--updated) without --package-file aborts the installation without downloading the package.
      requests.length = 0
      await fs.writeFile(installed, "installed version")
      await expectRefused(exec(installer, ["/S", "--arch=ARM64", "--updated"], { timeout: 60_000 }))
      expect(requests).toEqual([])

      // A versioned download must match the selected package; a complete URL (explicit appPackageUrl) isn't verified.
      mismatched = true
      if (completeUrl || allowUnverified) {
        const downloaded = await run("ARM64")
        expect(downloaded[2]).toBe(`${url}/app-${expected[2]}.7z`)
      } else {
        await expectRefused(run("ARM64"))
      }
      expect(requests).toEqual([`/app-${expected[2]}.7z`])

      // A download that fails ends a silent run with exit code 2 instead of waiting on the retry prompt, and before the installed
      // version is uninstalled. The package is requested with and without proxy, and not again.
      failedStatus = 404
      await expectRefused(run("ARM64"))
      expect(requests.length).toBeGreaterThan(0)
      expect(requests.length).toBeLessThanOrEqual(2)
      expect(new Set(requests)).toEqual(new Set([`/app-${expected[2]}.7z`]))

      // A connection that is closed without a response (not an HTTP status) ends a silent run the same way: without /RESUME, inetc
      // returns the error instead of asking to reconnect.
      failedStatus = undefined
      dropConnection = true
      await expectRefused(run("ARM64"))
      expect(requests.length).toBeGreaterThan(0)
      expect(new Set(requests)).toEqual(new Set([`/app-${expected[2]}.7z`]))
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())))
    }
  })
}

// A download whose connection is refused (nothing listens on the port) ends a silent run with exit code 2 as well, before the
// installed version is uninstalled.
test.ifWindows("NSIS web package download: a refused connection ends a silent run", async ({ expect, tmpDir }) => {
  const dir = await tmpDir.createTempDir()
  const closed = createServer()
  await new Promise<void>(resolve => closed.listen(0, "127.0.0.1", resolve))
  const address = closed.address()
  if (address == null || typeof address === "string") {
    throw new Error("Expected a TCP server address")
  }
  await new Promise<void>((resolve, reject) => closed.close(error => (error ? reject(error) : resolve())))
  const { installer } = await compile(dir, ["64"], [`!define APP_PACKAGE_URL "http://127.0.0.1:${address.port}"`, "!define APP_PACKAGE_URL_IS_INCOMPLETE"])
  const installed = path.join(dir, "installed.txt")
  await fs.writeFile(installed, "installed version")
  await expect(exec(installer, ["/S", "--arch=64"], { timeout: 60_000 })).rejects.toMatchObject({ exitCode: 2 })
  expect(await fs.readFile(installed, "utf8")).toBe("installed version")
  await expect(fs.access(path.join(dir, "result.txt"))).rejects.toThrow()
})
