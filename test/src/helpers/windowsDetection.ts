import { runPowerShell } from "./msiexec"

/**
 * What a detection rule of a device management tool (an Intune Win32 app, for example) reads to decide whether an app is installed:
 * the version of a file and a registry value under HKLM, as {@link queryDetectionState} finds them. `null`: the file or the value is
 * not there.
 */
export interface DetectionState {
  /** The numeric file version of the version resource (`FileMajorPart.FileMinorPart.FileBuildPart.FilePrivatePart`), which a file rule compares. */
  readonly fileVersion: string | null
  /** The registry value in the 64-bit view of HKLM: a rule whose app is not "associated with a 32-bit app on 64-bit clients". */
  readonly registryValue64: string | null
  /** The same value in the 32-bit view (WOW6432Node): a rule of a "32-bit app on 64-bit clients". */
  readonly registryValue32: string | null
}

export interface DetectionQuery {
  /** Absolute path of the file whose version a rule reads. */
  readonly file: string
  /** The key below HKLM, e.g. `SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\<key>`. */
  readonly registryKey: string
  /** The value of `registryKey` a rule reads, e.g. `DisplayVersion`. */
  readonly registryValue: string
}

/** Parses what the script of {@link queryDetectionState} prints. */
export function parseDetectionState(json: string): DetectionState {
  // trim: also removes a byte order mark, which JSON.parse does not accept
  const parsed: unknown = JSON.parse(json.trim())
  if (parsed == null || typeof parsed !== "object") {
    throw new Error(`Unexpected detection state: ${json.trim()}`)
  }
  const { fileVersion, registryValue64, registryValue32 } = parsed as Record<string, unknown>
  const stringOrNull = (value: unknown) => value === null || typeof value === "string"
  if (!stringOrNull(fileVersion) || !stringOrNull(registryValue64) || !stringOrNull(registryValue32)) {
    throw new Error(`Unexpected detection state: ${json.trim()}`)
  }
  return { fileVersion: fileVersion as string | null, registryValue64: registryValue64 as string | null, registryValue32: registryValue32 as string | null }
}

/**
 * Parses a version of up to four dot-separated integers, as a version comparison of a detection rule reads it; missing fields are 0.
 * `null` for anything else (`1.2.0-beta.1`, an empty string): such a rule does not detect the app.
 */
export function parseDetectionVersion(version: string): Array<number> | null {
  if (!/^\d+(\.\d+){0,3}$/.test(version.trim())) {
    return null
  }
  const fields = version
    .trim()
    .split(".")
    .map(it => parseInt(it, 10))
  while (fields.length < 4) {
    fields.push(0)
  }
  return fields
}

/** Whether a rule "version greater than or equal to `minimum`" detects `actual`: false when `actual` is missing or not a version. */
export function isVersionAtLeast(actual: string | null, minimum: string): boolean {
  const required = parseDetectionVersion(minimum)
  if (required == null) {
    throw new Error(`Not a version a detection rule can compare: ${minimum}`)
  }
  const found = actual == null ? null : parseDetectionVersion(actual)
  if (found == null) {
    return false
  }
  for (let i = 0; i < 4; i++) {
    if (found[i] !== required[i]) {
      return found[i] > required[i]
    }
  }
  return true
}

/** The rules of {@link detectInstalled}, each "version greater than or equal to `minimum`". */
export interface DetectionResult {
  /** File rule on {@link DetectionQuery.file}. */
  readonly file: boolean
  /** Registry rule on the 64-bit view. */
  readonly registry: boolean
  /** The same registry rule with "associated with a 32-bit app on 64-bit clients" set: it reads WOW6432Node. */
  readonly registry32BitApp: boolean
}

export function detectInstalled(state: DetectionState, minimum: string): DetectionResult {
  return {
    file: isVersionAtLeast(state.fileVersion, minimum),
    registry: isVersionAtLeast(state.registryValue64, minimum),
    registry32BitApp: isVersionAtLeast(state.registryValue32, minimum),
  }
}

const QUERY_DETECTION_STATE_SCRIPT = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "$fileVersion = $null",
  "if (Test-Path -LiteralPath $env:EB_DETECT_FILE -PathType Leaf) {",
  "  $info = (Get-Item -LiteralPath $env:EB_DETECT_FILE).VersionInfo",
  "  $fileVersion = '{0}.{1}.{2}.{3}' -f $info.FileMajorPart, $info.FileMinorPart, $info.FileBuildPart, $info.FilePrivatePart",
  "}",
  "function Read-HklmValue([Microsoft.Win32.RegistryView] $view) {",
  "  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, $view)",
  "  try {",
  "    $key = $base.OpenSubKey($env:EB_DETECT_KEY)",
  "    if ($null -eq $key) { return $null }",
  "    try {",
  "      $value = $key.GetValue($env:EB_DETECT_VALUE)",
  "      if ($null -eq $value) { return $null }",
  "      return [string]$value",
  "    } finally { $key.Dispose() }",
  "  } finally { $base.Dispose() }",
  "}",
  "$state = [pscustomobject]@{",
  "  fileVersion = $fileVersion",
  "  registryValue64 = Read-HklmValue ([Microsoft.Win32.RegistryView]::Registry64)",
  "  registryValue32 = Read-HklmValue ([Microsoft.Win32.RegistryView]::Registry32)",
  "}",
  "ConvertTo-Json -InputObject $state -Compress",
].join("\n")

/** Reads what the file and registry rules of {@link DetectionQuery} see. Windows only. */
export function queryDetectionState(query: DetectionQuery): DetectionState {
  return parseDetectionState(
    runPowerShell(QUERY_DETECTION_STATE_SCRIPT, {
      ...process.env,
      EB_DETECT_FILE: query.file,
      EB_DETECT_KEY: query.registryKey,
      EB_DETECT_VALUE: query.registryValue,
    })
  )
}
