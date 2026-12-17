import { Executables, isPathWithin } from "builder-util"
import { parseXml, POWERSHELL_ASCII_ESCAPE_FUNCTION, preparePowerShellExec, XElement } from "builder-util-runtime"
import { execFile } from "child_process"
import { open, readFile, realpath, stat } from "fs/promises"
import * as path from "path"
import { inflateSync } from "zlib"
import { checkCodeSignatureTimestamp, checkInstallerPackageTimestamp, validateStapledTicket } from "../codeSign/mac/macSignatureVerifier.js"
import { AuthenticodeTimestampReader, readAuthenticodeTimestampWithPowerShell, withoutInheritedCredentials } from "../codeSign/win/authenticodeSignature.js"
import type { Configuration } from "../configuration.js"
import type { VerificationResult, VerificationStatus } from "./buildOutputVerifier.js"

/**
 * What the MDM checks read from an `.msi`:
 * - `read` — the database was read: the properties of its Property table the checks use (absent when the table has no such row), and
 *   whether it is an msiWrapped installer (`wrapsInstaller`: it has the `RunInstaller` custom action of the msiWrapped template, which
 *   runs the embedded `WrappedExe` NSIS installer)
 * - `unreadable` — the database could not be opened or queried (`reason` says why)
 */
export type MsiPropertyInfo =
  | { readonly type: "read"; readonly properties: Readonly<Record<string, string>>; readonly wrapsInstaller: boolean }
  | { readonly type: "unreadable"; readonly reason: string }

export type MsiPropertyReader = (file: string) => Promise<MsiPropertyInfo>

export interface MdmVerificationOptions {
  /** The output directory of the build, absolute. */
  readonly outDir: string
  /** The `.app` bundles of the mac targets, without the Mac App Store ones: those are deployed through the App Store, not as a pkg. */
  readonly macApps: ReadonlyArray<string>
  /** The files of the output (see `verifyBuildOutput`): the installers directly in `outDir` are the ones an MDM deploys. */
  readonly files: ReadonlyArray<string>
  readonly config: Configuration
  /** Reads the timestamp of a Windows signature; defaults to `Get-AuthenticodeSignature` on Windows, and to none (the check is skipped) elsewhere. */
  readonly readTimestamp?: AuthenticodeTimestampReader
  /** Reads the Property table of an `.msi`; defaults to Windows Installer on Windows, and to none (the checks are skipped) elsewhere. */
  readonly readMsiProperties?: MsiPropertyReader
}

export const MDM_CHECKS = {
  timestamp: "MDM signature timestamp",
  notarization: "MDM notarization",
  infoPlist: "MDM Info.plist",
  installScope: "MDM install scope",
  upgradeCode: "MDM upgrade code",
} as const

/**
 * The static checks of `electron-builder verify --mdm`: what an MDM relies on when it deploys the installers
 * of the output, without installing them.
 * - macOS: each `.app` and `.pkg` is signed with a trusted timestamp and has a notarization ticket stapled (macOS only); each `.app`
 *   has a bundle ID and dot-separated integer versions in its Info.plist; each `.pkg` is not relocatable (any host);
 * - Windows: each `.msi` and `.exe` installer is signed with a timestamp; each `.msi` installs per machine and has an UpgradeCode
 *   (Windows only).
 *
 * A check that needs a tool this host does not have is `skipped`. These checks do not honor the opt-outs of the configuration
 * (`mac.notarize: false`, `win.sign: false`): they report what the MDM gets.
 */
export async function verifyMdmReadiness(options: MdmVerificationOptions): Promise<Array<VerificationResult>> {
  const { outDir, config } = options
  const installers = options.files.filter(it => path.dirname(it) === outDir)
  const byExtension = (extension: string) => installers.filter(it => path.extname(it).toLowerCase() === extension)
  const results: Array<VerificationResult> = []

  const notarizeHint = config.mac?.notarize === false ? " (mac.notarize is false in the configuration)" : ""
  for (const app of options.macApps) {
    results.push(await macToolCheck(MDM_CHECKS.timestamp, app, "signed with a trusted timestamp", () => checkCodeSignatureTimestamp(app)))
    results.push(await macToolCheck(MDM_CHECKS.notarization, app, "a notarization ticket is stapled", () => validateStapledTicket(app), notarizeHint))
    results.push(await checkInfoPlist(app))
  }
  for (const pkg of byExtension(".pkg")) {
    results.push(await macToolCheck(MDM_CHECKS.timestamp, pkg, "signed with a trusted timestamp", () => checkInstallerPackageTimestamp(pkg)))
    results.push(await macToolCheck(MDM_CHECKS.notarization, pkg, "a notarization ticket is stapled", () => validateStapledTicket(pkg), notarizeHint))
    results.push(await checkPkgInstallScope(pkg))
  }

  const readTimestamp = options.readTimestamp ?? (process.platform === "win32" ? readAuthenticodeTimestampWithPowerShell : null)
  const signHint = config.win?.sign === false || config.win?.sign === null ? " (win.sign is false in the configuration)" : ""
  for (const installer of [...byExtension(".msi"), ...byExtension(".exe")]) {
    results.push(await checkWindowsTimestamp(installer, readTimestamp, signHint))
  }
  const readMsiProperties = options.readMsiProperties ?? (process.platform === "win32" ? readMsiPropertiesWithWindowsInstaller : null)
  for (const msi of byExtension(".msi")) {
    results.push(...(await checkMsiProperties(msi, readMsiProperties)))
  }
  return results
}

// ─── macOS ────────────────────────────────────────────────────────────────────

async function macToolCheck(check: string, file: string, passed: string, task: () => Promise<string | null>, failureHint = ""): Promise<VerificationResult> {
  if (process.platform !== "darwin") {
    return { status: "skipped", check, file, message: `needs the macOS tools (codesign, stapler, pkgutil), which run on macOS only (this host is ${process.platform})` }
  }
  const problem = await task()
  return problem == null ? { status: "verified", check, file, message: passed } : { status: "failed", check, file, message: `${problem}${failureHint}` }
}

// CFBundleShortVersionString and CFBundleVersion: one to three period-separated integers, as the macOS bundle documentation defines them
const BUNDLE_VERSION = /^\d+(\.\d+){0,2}$/
// letters, digits, hyphens and periods (the characters a CFBundleIdentifier allows), with no empty component
const BUNDLE_IDENTIFIER = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$/
const MAX_INFO_PLIST_SIZE = 1024 * 1024

/** A value read from the (untrusted) output, quoted and shortened for a message: JSON escapes its control characters, so no terminal escape sequence reaches the log. */
function quote(value: string): string {
  return JSON.stringify(value.length > 64 ? `${value.substring(0, 64)}...` : value)
}

/** At most five items of a list for a message, and how many more there are. */
function shortList(items: ReadonlyArray<string>): string {
  const shown = items.slice(0, 5).join(", ")
  return items.length > 5 ? `${shown} and ${items.length - 5} more` : shown
}

/** A value of the (untrusted) Info.plist, quoted and shortened for a message. */
function describeValue(value: PlistValue): string {
  if (value === undefined) {
    return "(missing)"
  }
  return typeof value === "string" ? `(${quote(value)})` : `(a <${value.element}>, not a <string>)`
}

/** A value of the top-level dictionary of a property list: the text of a `<string>`, the element name of any other value, or undefined. */
type PlistValue = string | { readonly element: string } | undefined

/**
 * Reads the top-level dictionary of an XML property list: the strict XML parser of builder-util-runtime, not the lenient `plist`
 * package, which accepts broken XML and prints its warnings to the console. Returns null when it is not a property list with a
 * dictionary.
 */
function readPlistDictionary(content: string): Map<string, PlistValue> | null {
  let root: XElement
  try {
    root = parseXml(content)
  } catch {
    return null
  }
  const dict = root.name === "plist" && root.elements?.length === 1 ? root.elements[0] : null
  if (dict == null || dict.name !== "dict") {
    return null
  }
  const values = new Map<string, PlistValue>()
  const children = dict.elements ?? []
  for (let i = 0; i + 1 < children.length; i += 2) {
    const [key, value] = [children[i], children[i + 1]]
    if (key.name !== "key") {
      return null
    }
    values.set(key.value, value.name === "string" ? value.value : { element: value.name })
  }
  return children.length % 2 === 0 ? values : null
}

async function checkInfoPlist(app: string): Promise<VerificationResult> {
  const file = path.join(app, "Contents", "Info.plist")
  const result = (status: VerificationStatus, message: string): VerificationResult => ({ status, check: MDM_CHECKS.infoPlist, file, message })
  let content: Buffer
  try {
    // the output is not trusted: Info.plist is read only as a regular file inside the app, never through a symlink out of it
    const [appRealPath, realPath] = await Promise.all([realpath(app), realpath(file)])
    if (!isPathWithin(appRealPath, realPath)) {
      return result("failed", "Info.plist is a symlink that leads out of the app")
    }
    const info = await stat(realPath)
    if (!info.isFile() || info.size > MAX_INFO_PLIST_SIZE) {
      return result("failed", info.isFile() ? `Info.plist is larger than ${MAX_INFO_PLIST_SIZE} bytes` : "Info.plist is not a file")
    }
    content = await readFile(realPath)
  } catch (e: any) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") {
      return result("failed", "the app has no Contents/Info.plist")
    }
    throw e
  }
  if (content.subarray(0, 6).toString("latin1") === "bplist") {
    return result("unverifiable", "Info.plist is a binary property list, which verify does not read (electron-builder writes it as XML)")
  }
  // not the parser's message: it can quote the content
  const info = readPlistDictionary(content.toString("utf8"))
  if (info == null) {
    return result("failed", "Info.plist is not an XML property list with a dictionary")
  }
  const problems: Array<string> = []
  const valid = (key: string, format: RegExp, problem: (value: string) => string): string | null => {
    const value = info.get(key)
    if (typeof value === "string" && format.test(value)) {
      return value
    }
    problems.push(problem(`${key} ${describeValue(value)}`))
    return null
  }
  const id = valid(
    "CFBundleIdentifier",
    BUNDLE_IDENTIFIER,
    it => `${it} is not a bundle ID (letters, digits, hyphens and periods, e.g. com.example.app): MDM tools identify the app by it. Set appId`
  )
  const shortVersion = valid(
    "CFBundleShortVersionString",
    BUNDLE_VERSION,
    it => `${it} is not one to three dot-separated integers (e.g. 1.2.0), which MDM version detection compares. Set mac.bundleShortVersion`
  )
  const bundleVersion = valid("CFBundleVersion", BUNDLE_VERSION, it => `${it} is not one to three dot-separated integers. Set mac.bundleVersion or buildVersion`)
  if (id == null || shortVersion == null || bundleVersion == null) {
    return result("failed", problems.join("; "))
  }
  return result("verified", `bundle ID ${id}, version ${shortVersion} (build ${bundleVersion})`)
}

async function checkPkgInstallScope(pkg: string): Promise<VerificationResult> {
  const result = (status: VerificationStatus, message: string): VerificationResult => ({ status, check: MDM_CHECKS.installScope, file: pkg, message })
  const read = await readPackageInfos(pkg)
  if (read.type !== "read") {
    return result(read.type === "unsupported" ? "unverifiable" : "failed", read.reason)
  }
  if (read.packageInfos.length === 0) {
    return result("failed", "the package holds no component package (no PackageInfo)")
  }
  const relocatable: Array<string> = []
  const locations = new Set<string>()
  for (const content of read.packageInfos) {
    let info: XElement
    try {
      info = parseXml(content)
    } catch {
      // not the parser's message: it can quote the content
      return result("failed", "a PackageInfo of the package is not valid XML")
    }
    locations.add(info.attributes?.["install-location"] ?? "/")
    for (const bundle of info.elementOrNull("relocate")?.getElements("bundle") ?? []) {
      const id = bundle.attributes?.id
      relocatable.push(id == null ? "(no id)" : quote(id))
    }
  }
  // the install location and bundle IDs come from the package: quoted, shortened and counted, never as they are
  const location = shortList([...locations].map(quote))
  if (relocatable.length > 0) {
    return result(
      "failed",
      `relocatable (${shortList(relocatable)}): Installer updates a copy of the app with the same bundle ID wherever it finds one on the Mac, e.g. a stray copy in a user's Downloads, instead of installing to ${location}. Set pkg.isRelocatable to false`
    )
  }
  return result("verified", `not relocatable: installs to ${location}`)
}

// ─── flat installer packages (xar) ────────────────────────────────────────────

const XAR_MAGIC = 0x78617221 // "xar!"
const XAR_HEADER_SIZE = 28
const MAX_XAR_TOC_SIZE = 16 * 1024 * 1024
const MAX_PACKAGE_INFO_SIZE = 4 * 1024 * 1024
// many entries of the table of contents can point at one small compressed block: the number of PackageInfo entries and the bytes all
// of them inflate to are bounded too, not only each one (productbuild writes one component package per pkg-ref, a few at most)
const MAX_PACKAGE_INFO_COUNT = 64
const MAX_PACKAGE_INFOS_TOTAL_SIZE = 16 * 1024 * 1024

type PackageInfoRead =
  | { readonly type: "read"; readonly packageInfos: Array<string> }
  | { readonly type: "invalid"; readonly reason: string }
  | { readonly type: "unsupported"; readonly reason: string }

/**
 * Reads the `PackageInfo` of each component of a flat installer package (a xar archive): the one at its root (a component package,
 * as pkgbuild writes it), and the one of each `<name>.pkg` folder in it (a product archive, as productbuild writes it). Reads only the
 * header, the table of contents and those files, with every size bounded: the package is not trusted. Works on any host.
 */
export async function readPackageInfos(pkg: string): Promise<PackageInfoRead> {
  const invalid = (reason: string): PackageInfoRead => ({ type: "invalid", reason: `not a flat installer package: ${reason}` })
  const handle = await open(pkg, "r")
  try {
    const { size: fileSize } = await handle.stat()
    const read = async (position: number, length: number): Promise<Buffer | null> => {
      if (position + length > fileSize) {
        return null
      }
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, position)
      return bytesRead === length ? buffer : null
    }

    const header = await read(0, XAR_HEADER_SIZE)
    if (header == null || header.readUInt32BE(0) !== XAR_MAGIC) {
      return invalid("no xar header")
    }
    const headerSize = header.readUInt16BE(4)
    const tocSize = header.readBigUInt64BE(8)
    if (headerSize < XAR_HEADER_SIZE) {
      return invalid(`a xar header of ${headerSize} bytes`)
    }
    if (tocSize === BigInt(0) || tocSize > BigInt(MAX_XAR_TOC_SIZE)) {
      return invalid(`a xar header with a table of contents of ${tocSize} bytes`)
    }
    const compressedToc = await read(headerSize, Number(tocSize))
    if (compressedToc == null) {
      return invalid("the xar table of contents is truncated")
    }
    let root: XElement
    try {
      root = parseXml(inflateSync(compressedToc, { maxOutputLength: MAX_XAR_TOC_SIZE }).toString("utf8"))
    } catch {
      return invalid("the xar table of contents cannot be read")
    }
    const heapStart = headerSize + Number(tocSize)

    const packageInfoEntries: Array<XElement> = []
    const files = root.elementOrNull("toc")?.getElements("file") ?? []
    for (const file of files) {
      const name = file.elementValueOrEmpty("name")
      const type = file.elementValueOrEmpty("type")
      if (type === "file" && name === "PackageInfo") {
        packageInfoEntries.push(file)
      } else if (type === "directory" && name.endsWith(".pkg")) {
        packageInfoEntries.push(...file.getElements("file").filter(it => it.elementValueOrEmpty("type") === "file" && it.elementValueOrEmpty("name") === "PackageInfo"))
      }
    }

    if (packageInfoEntries.length > MAX_PACKAGE_INFO_COUNT) {
      return { type: "unsupported", reason: `the package has ${packageInfoEntries.length} PackageInfo entries, more than the ${MAX_PACKAGE_INFO_COUNT} verify reads` }
    }
    const packageInfos: Array<string> = []
    let totalSize = 0
    for (const entry of packageInfoEntries) {
      const data = entry.elementOrNull("data")
      // digits only: an empty or missing <offset> / <length> is not 0, and a sign is not a location
      const offsetText = data?.elementValueOrEmpty("offset").trim() ?? ""
      const lengthText = data?.elementValueOrEmpty("length").trim() ?? ""
      const offset = Number(offsetText)
      const length = Number(lengthText)
      if (
        data == null ||
        !/^\d+$/.test(offsetText) ||
        !/^\d+$/.test(lengthText) ||
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(length) ||
        length > MAX_PACKAGE_INFO_SIZE
      ) {
        return invalid("a PackageInfo entry without a valid location")
      }
      const stored = await read(heapStart + offset, length)
      if (stored == null) {
        return invalid("a PackageInfo entry points past the end of the file")
      }
      const encoding = data.elementOrNull("encoding")?.attributes?.style ?? "application/octet-stream"
      let content: Buffer
      if (encoding === "application/octet-stream") {
        content = stored
      } else if (encoding === "application/x-gzip") {
        // xar's "gzip" is zlib (deflate with a zlib header)
        try {
          content = inflateSync(stored, { maxOutputLength: MAX_PACKAGE_INFO_SIZE })
        } catch {
          return invalid("a PackageInfo entry cannot be decompressed")
        }
      } else {
        return { type: "unsupported", reason: `a PackageInfo is stored with the ${JSON.stringify(encoding.substring(0, 64))} encoding, which verify does not read` }
      }
      totalSize += content.length
      if (totalSize > MAX_PACKAGE_INFOS_TOTAL_SIZE) {
        return { type: "unsupported", reason: `the PackageInfo entries of the package hold more than the ${MAX_PACKAGE_INFOS_TOTAL_SIZE} bytes verify reads` }
      }
      packageInfos.push(content.toString("utf8"))
    }
    return { type: "read", packageInfos }
  } finally {
    await handle.close()
  }
}

// ─── Windows ──────────────────────────────────────────────────────────────────

async function checkWindowsTimestamp(file: string, readTimestamp: AuthenticodeTimestampReader | null, signHint: string): Promise<VerificationResult> {
  const result = (status: VerificationStatus, message: string): VerificationResult => ({ status, check: MDM_CHECKS.timestamp, file, message })
  if (readTimestamp == null) {
    return result("skipped", `needs Get-AuthenticodeSignature, which runs on Windows only (this host is ${process.platform})`)
  }
  const timestamp = await readTimestamp(file)
  switch (timestamp.type) {
    case "timestamped":
      return result("verified", `signed with a timestamp by ${timestamp.timestamper}`)
    case "not timestamped":
      return result(
        "failed",
        "signed without a timestamp, so the signature stops being valid when the signing certificate expires. Sign with a timestamp server (win.signtoolOptions.rfc3161TimeStampServer), without ELECTRON_BUILDER_OFFLINE"
      )
    case "invalid":
      return result("failed", `${timestamp.reason}${signHint}`)
    case "unreadable":
      return result("unverifiable", timestamp.reason)
  }
}

const MSI_GUID = /^\{[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\}$/i

async function checkMsiProperties(msi: string, readMsiProperties: MsiPropertyReader | null): Promise<Array<VerificationResult>> {
  const result = (check: string, status: VerificationStatus, message: string): VerificationResult => ({ status, check, file: msi, message })
  if (readMsiProperties == null) {
    const message = `needs Windows Installer, which runs on Windows only (this host is ${process.platform})`
    return [result(MDM_CHECKS.installScope, "skipped", message), result(MDM_CHECKS.upgradeCode, "skipped", message)]
  }
  const read = await readMsiProperties(msi)
  if (read.type === "unreadable") {
    return [result(MDM_CHECKS.installScope, "unverifiable", read.reason), result(MDM_CHECKS.upgradeCode, "unverifiable", read.reason)]
  }
  const { ALLUSERS: allUsers, MSIINSTALLPERUSER: installPerUser, UpgradeCode: upgradeCode } = read.properties
  const asSystem = "run as SYSTEM, as an MDM runs a device-context install, it installs into the profile of SYSTEM, where no user sees it"
  let scope: VerificationResult
  if (read.wrapsInstaller) {
    // the wrapper only runs the NSIS installer, as a deferred custom action, and that installer decides where the app goes
    scope = result(
      MDM_CHECKS.installScope,
      "skipped",
      "an msiWrapped installer: the NSIS installer it runs decides the install scope, not its Property table, so msi.perMachine does not apply. Set nsis.perMachine to true for a device-context install"
    )
  } else if (allUsers === "1") {
    scope = result(MDM_CHECKS.installScope, "verified", "per-machine (ALLUSERS=1)")
  } else if (allUsers === "2" && installPerUser === "1") {
    scope = result(
      MDM_CHECKS.installScope,
      "failed",
      `per-user unless the command line says otherwise (ALLUSERS=2 with MSIINSTALLPERUSER=1): ${asSystem}. Set msi.perMachine to true, or deploy it in user context`
    )
  } else if (allUsers === "2") {
    scope = result(MDM_CHECKS.installScope, "verified", "per-machine when run elevated, as SYSTEM is (ALLUSERS=2 without MSIINSTALLPERUSER=1)")
  } else if (allUsers == null || allUsers === "") {
    scope = result(MDM_CHECKS.installScope, "failed", `per-user (no ALLUSERS): ${asSystem}. Set msi.perMachine to true, or deploy it in user context`)
  } else {
    scope = result(MDM_CHECKS.installScope, "failed", `ALLUSERS is ${JSON.stringify(allUsers.substring(0, 64))}, which is not 1 or 2, so the install scope is not defined`)
  }

  let upgrade: VerificationResult
  if (upgradeCode == null || upgradeCode === "") {
    upgrade = result(
      MDM_CHECKS.upgradeCode,
      "failed",
      "no UpgradeCode: Windows Installer cannot find the installed version, so a new version installs next to it instead of upgrading it, and MDM supersedence cannot follow it. Set msi.upgradeCode"
    )
  } else if (!MSI_GUID.test(upgradeCode)) {
    upgrade = result(MDM_CHECKS.upgradeCode, "failed", `the UpgradeCode ${JSON.stringify(upgradeCode.substring(0, 64))} is not a GUID ({XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX})`)
  } else {
    upgrade = result(MDM_CHECKS.upgradeCode, "verified", `UpgradeCode ${upgradeCode}`)
  }
  return [scope, upgrade]
}

// The file is passed in an environment variable, so no character of its path is ever parsed as PowerShell code
const MSI_FILE_ENV = "ELECTRON_BUILDER_MSI_FILE"
const MSI_PROPERTIES = ["ALLUSERS", "MSIINSTALLPERUSER", "UpgradeCode", "ProductCode"]

// Opens the database read-only (0, msiOpenDatabaseModeReadOnly) through the WindowsInstaller.Installer COM object, which has no type
// library for PowerShell, hence InvokeMember; prints the properties as escaped JSON, an error to stderr with exit code 1
const MSI_PROPERTIES_COMMAND =
  `${POWERSHELL_ASCII_ESCAPE_FUNCTION}; ` +
  "try { " +
  "$installer = New-Object -ComObject WindowsInstaller.Installer; " +
  `$database = $installer.GetType().InvokeMember('OpenDatabase', 'InvokeMethod', $null, $installer, @($env:${MSI_FILE_ENV}, 0)); ` +
  "$view = $database.GetType().InvokeMember('OpenView', 'InvokeMethod', $null, $database, @('SELECT `Property`, `Value` FROM `Property`')); " +
  "[void]$view.GetType().InvokeMember('Execute', 'InvokeMethod', $null, $view, $null); " +
  "$properties = @{}; " +
  "while ($null -ne ($record = $view.GetType().InvokeMember('Fetch', 'InvokeMethod', $null, $view, $null))) { " +
  "$name = $record.GetType().InvokeMember('StringData', 'GetProperty', $null, $record, 1); " +
  `if (@(${MSI_PROPERTIES.map(it => `'${it}'`).join(", ")}) -ccontains $name) { $properties[$name] = $record.GetType().InvokeMember('StringData', 'GetProperty', $null, $record, 2) } ` +
  "}; " +
  "[void]$view.GetType().InvokeMember('Close', 'InvokeMethod', $null, $view, $null); " +
  // the RunInstaller custom action of the msiWrapped template, when the database has a CustomAction table (_Tables lists its tables)
  "$wrapsInstaller = $false; " +
  "$tables = $database.GetType().InvokeMember('OpenView', 'InvokeMethod', $null, $database, @('SELECT `Name` FROM `_Tables` WHERE `Name` = ''CustomAction''')); " +
  "[void]$tables.GetType().InvokeMember('Execute', 'InvokeMethod', $null, $tables, $null); " +
  "if ($null -ne $tables.GetType().InvokeMember('Fetch', 'InvokeMethod', $null, $tables, $null)) { " +
  "$actions = $database.GetType().InvokeMember('OpenView', 'InvokeMethod', $null, $database, @('SELECT `Action` FROM `CustomAction` WHERE `Action` = ''RunInstaller'' AND `Source` = ''WrappedExe''')); " +
  "[void]$actions.GetType().InvokeMember('Execute', 'InvokeMethod', $null, $actions, $null); " +
  "$wrapsInstaller = $null -ne $actions.GetType().InvokeMember('Fetch', 'InvokeMethod', $null, $actions, $null); " +
  "[void]$actions.GetType().InvokeMember('Close', 'InvokeMethod', $null, $actions, $null) " +
  "}; " +
  "[void]$tables.GetType().InvokeMember('Close', 'InvokeMethod', $null, $tables, $null); " +
  "$json = @{ properties = $properties; wrapsInstaller = $wrapsInstaller } | ConvertTo-Json -Compress " +
  "} catch { Write-Error -Message (ConvertTo-AsciiEscaped ($_ | Out-String)); exit 1 }; " +
  "ConvertTo-AsciiEscaped $json"

/**
 * Reads the install scope and upgrade identity properties of an `.msi` from its Property table, and whether it is an msiWrapped
 * installer, with Windows Installer: Windows only.
 * Windows PowerShell is started from `toolsets.executables.powershell` or its default location, without the credential variables of
 * the environment.
 */
export function readMsiPropertiesWithWindowsInstaller(file: string): Promise<MsiPropertyInfo> {
  return new Promise<MsiPropertyInfo>(resolve => {
    try {
      const [powershell, args, options] = preparePowerShellExec(MSI_PROPERTIES_COMMAND, 60 * 1000, { [MSI_FILE_ENV]: file }, Executables.resolve("powershell"))
      execFile(powershell, args, { ...options, env: withoutInheritedCredentials(options.env ?? {}) }, (error, stdout, stderr) => {
        if (error != null) {
          const stderrText = String(stderr ?? "").trim()
          const failure = error.killed ? "did not finish within 60s" : typeof error.code === "number" ? `exited with code ${error.code}` : error.message
          resolve({ type: "unreadable", reason: `reading the Property table failed: ${failure}${stderrText.length > 0 ? `\n${stderrText}` : ""}` })
          return
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(String(stdout).trim())
        } catch (e: any) {
          resolve({ type: "unreadable", reason: `cannot parse the Property table output (${e.message})` })
          return
        }
        const table: unknown = parsed != null && typeof parsed === "object" ? Reflect.get(parsed, "properties") : null
        if (parsed == null || typeof parsed !== "object" || table == null || typeof table !== "object") {
          resolve({ type: "unreadable", reason: "the Property table output has no properties object" })
          return
        }
        const properties: Record<string, string> = {}
        for (const name of MSI_PROPERTIES) {
          const value: unknown = Reflect.get(table, name)
          if (typeof value === "string") {
            properties[name] = value
          }
        }
        resolve({ type: "read", properties, wrapsInstaller: Reflect.get(parsed, "wrapsInstaller") === true })
      })
    } catch (e: any) {
      // PowerShell cannot be located or started
      resolve({ type: "unreadable", reason: `reading the Property table failed: ${e.message}` })
    }
  })
}
