import { deepAssign, hashSensitiveValue, isSensitiveFieldName, isValidKey, Nullish, retry, safeStringifyJson } from "builder-util-runtime"
import chalk from "chalk"
import { ChildProcess, execFile, ExecFileException, ExecFileOptions, SpawnOptions } from "child_process"
import { spawn as _spawn } from "cross-spawn"
import _debug from "debug"
import { dump } from "js-yaml"
import path from "path"
import { install as installSourceMap } from "source-map-support"
import { debug, log } from "./log.js"
import { isEmptyOrSpaces } from "./stringUtil.js"

// Vitest install their own source-map-aware stack-trace handling. Letting
// source-map-support also override Error.prepareStackTrace clobbers the test runner's
// remapping and yields wrong file:line frames (it resolves transpiled positions instead of
// the runner's in-memory source maps). Only install in the shipped runtime, not under tests.
if (process.env.VITEST == null) {
  installSourceMap()
}

export { retry, safeStringifyJson } from "builder-util-runtime"
export { TmpDir } from "temp-file"
export * from "./arch.js"
export { Arch, archFromString, ArchType, defaultArchFromString, getArchCliNames, getArchSuffix, toLinuxArchString } from "./arch.js"
export { AsyncTaskManager } from "./asyncTaskManager.js"
export { DebugLogger } from "./DebugLogger.js"
export * from "./envUtil.js"
export { Executables, ExecutableLocation, ExecutableName, ExecutablesConfig } from "./executables.js"
export { parseValidEnvVarUrl } from "./envUtil.js"
export * from "./log.js"
export { buildGotProxyAgent, httpExecutor, NodeHttpExecutor } from "./nodeHttpExecutor.js"
export * from "./promise.js"
export { escapeForXml, isEmptyOrSpaces } from "./stringUtil.js"

export { asArray, deepAssign, isValidKey } from "builder-util-runtime"
export * from "./fs.js"
export * from "./pathContainment.js"

export { generateKsuid } from "./ksuid.js"
export { loadCscLink, decodeCscLinkBase64, decodeStrictBase64, resolveCscLinkPath } from "./cscLink.js"
export {
  signUpdateManifest,
  createUpdateManifestSignatures,
  parsePrivateKey,
  derivePublicKeyPem,
  loadUpdateSigningKey,
  loadUpdateSigningKeys,
  UpdateSigningKeySources,
  generateUpdateSigningKeypair,
  parseUpdateManifestYaml,
  resignUpdateManifest,
} from "./updateManifestSigner.js"

export const debug7z = _debug("electron-builder:7z")

export function serializeToYaml(object: any, skipInvalid = false, noRefs = false) {
  return dump(object, {
    lineWidth: 8000,
    skipInvalid,
    noRefs,
  })
}

// Sensitive parameter stems — any of `-`, `--`, or `/` prefix is accepted for all stems.
// `pass:` is intentionally absent; the dedicated pass: handler in removePassword covers it without double-processing.
// `key`/`k` cover osslsigncode `-key <pkcs11-uri>` (a URI may embed `pin-value=<PIN>`) and `security … -k <password>`.
const SENSITIVE_FLAG_STEMS = ["accessKey", "secretKey", "privateToken", "apiKey", "passphrase", "password", "secret", "token", "String", "key", "pass", "p", "k"]
const SENSITIVE_STEM_ALT = SENSITIVE_FLAG_STEMS.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")
// Matches a standalone flag argument (e.g. `-P`, `-k`, `--password`, `/p`) whose secret *value* is the next argv element.
const SENSITIVE_FLAG_ONLY_RE = new RegExp(`^(?:--?|/)(?:${SENSITIVE_STEM_ALT})$`, "i")

/**
 * Redacts secrets from a spawn/exec argv for logging. Redacts **per-argument**, so a secret value that
 * contains whitespace is hashed in full instead of leaking every token after the first — which is what
 * happens when the argv is joined into one string first (the argument boundary is lost, and the flag
 * pattern can only capture up to the next space). Inline forms (`pass:value`, `/b … /c`) still go
 * through {@link removePassword}.
 */
export function removePasswordFromArgs(args: Array<string>): string {
  const joined = args
    .map((arg, index) => {
      const prev = index > 0 ? args[index - 1] : null
      if (prev != null && SENSITIVE_FLAG_ONLY_RE.test(prev)) {
        // `/p \\Mac\Host\...` is a Parallels UNC path passed to signtool, not a secret
        if (prev.toLowerCase() === "/p" && arg.startsWith("\\\\Mac\\Host\\")) {
          return arg
        }
        return hashSensitiveValue(arg)
      }
      return removePassword(arg)
    })
    .join(" ")
  // `/b <cert> /c` spans separate argv elements, so redact the block on the joined string.
  // The value is a single token (a cert thumbprint), so `\S+` — not `.*?` between two `\s+` — keeps
  // this linear and ReDoS-safe (CodeQL: polynomial regexp on `/b ` + many spaces).
  return joined.replace(/(\/b\s+)(\S+)(\s+\/c)/g, (_match, p1, p2, p3) => `${p1}${hashSensitiveValue(p2)}${p3}`)
}

export function removePassword(input: string): string {
  // (?:--?|/) matches -, --, or / prefix. Longest stems listed first to minimise backtracking.
  // (?<!\S) / (?=[\s"']|$) word-boundary guards prevent matching -path, -StringLength, etc.
  const flagPattern = new RegExp(`(?<!\\S)((?:--?|/)(?:${SENSITIVE_STEM_ALT}))(?=[\\s"']|$)\\s*(?:(["'])(.*?)\\2|([^\\s]+))`, "gi")

  input = input.replace(flagPattern, (_match, prefix, quote, quotedVal, unquotedVal) => {
    const value = quotedVal ?? unquotedVal

    if (prefix.trim().toLowerCase() === "/p" && value.startsWith("\\\\Mac\\Host\\")) {
      return `${prefix} ${quote ?? ""}${value}${quote ?? ""}`
    }

    return `${prefix} ${quote ?? ""}${hashSensitiveValue(value)}${quote ?? ""}`
  })

  // pass:value — colon acts as separator; handles both pass:secret (no space) and pass: secret (space)
  // Quoted phrases (pass:'a b c' or pass:"a b c") are captured in full so the whole phrase is hashed.
  input = input.replace(/(?<!\S)pass:\s*(?:(["'])(.*?)\1|([^\s]+))/gi, (_match, quote, quotedVal, unquotedVal) => {
    const value = quotedVal ?? unquotedVal
    return quote ? `pass:${quote}${hashSensitiveValue(value)}${quote}` : `pass:${hashSensitiveValue(value)}`
  })

  // /b … /c block format. `\S+` (single-token value) not `.*?` between two `\s+` — ReDoS-safe.
  return input.replace(/(\/b\s+)(\S+)(\s+\/c)/g, (_match, p1, p2, p3) => {
    return `${p1}${hashSensitiveValue(p2)}${p3}`
  })
}

const SENSITIVE_ENV_KEY_RE = /KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL|CSC/i

/**
 * Returns a copy of the environment with sensitive keys removed.
 * Use this when building the environment for child processes that do not
 * need signing credentials, tokens, or passwords (e.g. package managers).
 */
export function stripSensitiveEnvVars(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(env)) {
    if (isValidKey(k) && !isSensitiveFieldName(k) && !SENSITIVE_ENV_KEY_RE.test(k)) {
      out[k] = v
    }
  }
  return out
}

export function filterSensitiveEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(env)) {
    out[k] = (isSensitiveFieldName(k) || SENSITIVE_ENV_KEY_RE.test(k)) && v != null ? hashSensitiveValue(v) : v
  }
  return out
}

const CHILD_PROCESS_CREDENTIAL_ENV_DOCS = "https://www.electron.build/docs/migration/v27-developer-changes#child-processes-get-no-credential-variables"

function getProcessEnv(env: Record<string, string | undefined> | Nullish): NodeJS.ProcessEnv | undefined {
  // When no explicit env is provided, strip credential env vars so child processes
  // (package managers, signing tools, etc.) don't inherit secrets they don't need. A caller that
  // starts a tool which needs a credential passes the environment explicitly.
  if (process.platform === "win32") {
    // Only credentials are removed: the system variables that Windows tools need (PATH, SystemRoot, TEMP, …) are kept.
    // The locale variables below are a POSIX convention and are not set on Windows.
    if (env != null) {
      return env
    }
    const stripped = stripSensitiveEnvVars(process.env)
    // the names of the variables left out, never their values
    const leftOut = Object.keys(process.env).filter(name => !Object.hasOwn(stripped, name))
    if (leftOut.length > 0) {
      log
        .once("child-process-credential-env")
        .info(
          { variables: leftOut.join(", ") },
          `programs started without an environment of their own get the build's environment without credential variables. See ${CHILD_PROCESS_CREDENTIAL_ENV_DOCS}`
        )
    }
    return stripped
  }

  const finalEnv = {
    ...(env == null ? stripSensitiveEnvVars(process.env) : env),
  }

  // without LC_CTYPE dpkg can returns encoded unicode symbols
  // set LC_CTYPE to avoid crash https://github.com/electron-userland/electron-builder/issues/503 Even "en_DE.UTF-8" leads to error.
  const locale = process.platform === "linux" ? process.env.LANG || "C.UTF-8" : "en_US.UTF-8"
  finalEnv.LANG = locale
  finalEnv.LC_CTYPE = locale
  finalEnv.LC_ALL = locale
  return finalEnv
}

// Spurious process-launch failures seen under heavy concurrent builds on Windows: the OS fails to
// start a freshly-extracted/copied executable (e.g. makeappx.exe from the win-codesign kit) while it
// is still locked by AV or a peer build. These are launch failures — the process never ran — so
// retrying is side-effect-free. A non-zero *exit* code is not a spawn failure and is never retried.
const TRANSIENT_SPAWN_CODES = new Set(["UNKNOWN", "ETXTBSY", "EBUSY", "EAGAIN"])

function isTransientSpawnError(error: any): boolean {
  const cause = error?.cause ?? error
  return typeof cause?.syscall === "string" && cause.syscall.startsWith("spawn") && TRANSIENT_SPAWN_CODES.has(cause.code)
}

// Node joins the argv into one string for the `execFile` error message and `cmd`. Replace that command line with the
// per-argument redaction, which hashes a secret that contains a space in full, and redact the rest (stderr echoing
// its arguments) as a string. Each piece is redacted once, so a fingerprint matches the one in the debug log.
function redactCommandLine(text: string, file: string, args: Array<string> | Nullish): string {
  if (args == null) {
    return removePassword(text)
  }
  return text
    .split(`${file} ${args.join(" ")}`)
    .map(removePassword)
    .join(`${file} ${removePasswordFromArgs(args)}`)
}

// The `execFile` error holds the raw arguments in its message, stack, `cmd` and `spawnargs`, and an API caller that
// logs or inspects the ExecError prints its `cause` too. Keep only the fields callers read (`isTransientSpawnError`
// reads `code` and `syscall`), with every text redacted.
function redactedExecCause(error: ExecFileException, file: string, args: Array<string> | Nullish): Error {
  const redact = (text: string) => redactCommandLine(text, file, args)
  const cause = new Error(redact(error.message))
  if (error.stack != null) {
    cause.stack = redact(error.stack)
  }
  const kept = {
    code: error.code,
    errno: error.errno,
    syscall: error.syscall,
    path: error.path,
    signal: error.signal,
    killed: error.killed,
    cmd: error.cmd == null ? undefined : redact(error.cmd),
  }
  // deepAssign, not Object.assign: it never assigns `__proto__`, `constructor` or `prototype`
  return deepAssign(cause, Object.fromEntries(Object.entries(kept).filter(([, value]) => value != null)))
}

export function exec(file: string, args?: Array<string> | null, options?: ExecFileOptions, isLogOutIfDebug = true): Promise<string> {
  if (log.isDebugEnabled) {
    const logFields: any = {
      file,
      args: args == null ? "" : removePasswordFromArgs(args),
    }
    if (options != null) {
      if (options.cwd != null) {
        logFields.cwd = options.cwd
      }

      if (options.env != null) {
        const diffEnv = { ...options.env }
        for (const name of Object.keys(process.env)) {
          if (process.env[name] === options.env[name]) {
            delete diffEnv[name]
          }
        }
        logFields.env = safeStringifyJson(filterSensitiveEnv(diffEnv))
      }
    }

    log.debug(logFields, "executing")
  }

  const attempt = () =>
    new Promise<string>((resolve, reject) => {
      // codeql[js/shell-command-injection-from-environment] - `file` is an absolute path from toolsets.executables (trusted config) or a default location built from SystemRoot/ProgramFiles (see Executables); execFile array args (no shell); env filtered via getProcessEnv/stripSensitiveEnvVars
      execFile(
        file,
        args,
        {
          ...options,
          maxBuffer: 1000 * 1024 * 1024,
          env: getProcessEnv(options == null ? null : options.env),
        },
        (error, stdout, stderr) => {
          if (error == null) {
            if (isLogOutIfDebug && log.isDebugEnabled) {
              const logFields: any = {
                file,
              }
              if (stdout.length > 0) {
                logFields.stdout = stdout
              }
              if (stderr.length > 0) {
                logFields.stderr = stderr
              }

              log.debug(logFields, "executed")
            }
            resolve(stdout.toString())
          } else {
            let message = chalk.red(`Exit code: ${error.code}. ${redactCommandLine(error.message, file, args)}`)
            if (stdout.length !== 0) {
              if (file.endsWith("wine")) {
                stdout = stdout.toString()
              }
              message += `\n${chalk.yellow(removePassword(stdout.toString()))}`
            }
            if (stderr.length !== 0) {
              if (file.endsWith("wine")) {
                stderr = stderr.toString()
              }
              message += `\n${chalk.red(removePassword(stderr.toString()))}`
            }

            reject(new ExecError(file, (error as any).code, message, "", `${error.code || ExecError.code}`, { cause: redactedExecCause(error, file, args) }))
          }
        }
      )
    })

  return retry(attempt, {
    retries: 2,
    interval: 1000,
    backoff: 1000,
    shouldRetry: (error: any) => {
      if (isTransientSpawnError(error)) {
        log.warn({ file, code: (error?.cause ?? error)?.code }, "process failed to spawn (transient OS/AV lock), retrying")
        return true
      }
      return false
    },
  })
}

export interface ExtraSpawnOptions {
  isPipeInput?: boolean
}

function logSpawn(command: string, args: Array<string>, options: SpawnOptions) {
  // use general debug.enabled to log spawn, because it doesn't produce a lot of output (the only line), but important in any case
  if (!log.isDebugEnabled) {
    return
  }

  const argsString = removePasswordFromArgs(args)
  const logFields: any = {
    command: command + " " + argsString,
  }
  if (options != null && options.cwd != null) {
    logFields.cwd = options.cwd
  }
  log.debug(logFields, "spawning")
}

export function doSpawn(command: string, args: Array<string>, options?: SpawnOptions, extraOptions?: ExtraSpawnOptions): ChildProcess {
  if (options == null) {
    options = {}
  }

  options.env = getProcessEnv(options.env)

  if (options.stdio == null) {
    const isDebugEnabled = debug.enabled
    // do not ignore stdout/stderr if not debug, because in this case we will read into buffer and print on error
    options.stdio = [extraOptions != null && extraOptions.isPipeInput ? "pipe" : "ignore", isDebugEnabled ? "inherit" : "pipe", isDebugEnabled ? "inherit" : "pipe"] as any
  }

  logSpawn(command, args, options)
  try {
    return _spawn(command, args, options)
  } catch (e: any) {
    throw new Error(`Cannot spawn ${command}: ${e.stack || e}`)
  }
}

export function spawnAndWrite(command: string, args: Array<string>, data: string, options?: SpawnOptions) {
  const childProcess = doSpawn(command, args, options, { isPipeInput: true })
  const timeout = setTimeout(() => childProcess.kill(), 4 * 60 * 1000)
  return new Promise<any>((resolve, reject) => {
    const rejectAndClearTimeout = (error: Error) => {
      try {
        clearTimeout(timeout)
      } finally {
        reject(error)
      }
    }

    handleProcess(
      "close",
      childProcess,
      command,
      () => {
        try {
          clearTimeout(timeout)
        } finally {
          resolve(undefined)
        }
      },
      rejectAndClearTimeout
    )

    endStdin(childProcess, data, rejectAndClearTimeout)
  })
}

export function spawnAndWriteWithOutput(command: string, args: Array<string>, data: string, options?: SpawnOptions): Promise<{ stdout: string; stderr: string }> {
  const childProcess = doSpawn(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] as any })
  const isDebugEnabled = debug.enabled

  return new Promise((resolve, reject) => {
    let stdout = ""
    let stderr = ""
    let timedOut = false

    const timeout = setTimeout(
      () => {
        timedOut = true
        childProcess.kill()
      },
      4 * 60 * 1000
    )

    childProcess.on("error", (err: Error) => {
      clearTimeout(timeout)
      reject(err)
    })

    childProcess.stdout!.setEncoding("utf8")
    childProcess.stdout!.on("data", (chunk: string) => {
      stdout += chunk
      if (isDebugEnabled) {
        process.stdout.write(chunk)
      }
    })

    childProcess.stderr!.setEncoding("utf8")
    childProcess.stderr!.on("data", (chunk: string) => {
      stderr += chunk
      if (isDebugEnabled) {
        process.stderr.write(chunk)
      }
    })

    endStdin(childProcess, data, (err: Error) => {
      clearTimeout(timeout)
      reject(err)
    })

    childProcess.once("close", (code: number) => {
      clearTimeout(timeout)
      if (timedOut) {
        reject(new Error(`${command} timed out after 4 minutes`))
      } else if (code === 0) {
        resolve({ stdout, stderr })
      } else {
        reject(new ExecError(command, code ?? -1, stdout, stderr))
      }
    })
  })
}

// The child may exit (closing its stdin) before all data is written. The resulting "reader went away" write error is
// expected and must not surface as an unhandled 'error' event: the exit code reported on "close" decides success or failure.
// POSIX reports EPIPE (or ECONNRESET); on Windows libuv maps ERROR_BROKEN_PIPE to UV_EOF, surfaced as code "EOF".
const STDIN_CLOSED_ERROR_CODES = new Set(["EPIPE", "ECONNRESET", "EOF"])

function endStdin(childProcess: ChildProcess, data: string, reject: (error: Error) => void) {
  childProcess.stdin!.on("error", (error: NodeJS.ErrnoException) => {
    if (!STDIN_CLOSED_ERROR_CODES.has(error.code ?? "")) {
      reject(error)
    }
  })
  childProcess.stdin!.end(data)
}

export function spawn(command: string, args?: Array<string> | null, options?: SpawnOptions, extraOptions?: ExtraSpawnOptions): Promise<any> {
  return new Promise<any>((resolve, reject) => {
    handleProcess("close", doSpawn(command, args || [], options, extraOptions), command, resolve, reject)
  })
}

function handleProcess(event: string, childProcess: ChildProcess, command: string, resolve: ((value?: any) => void) | null, reject: (reason?: any) => void) {
  childProcess.on("error", reject)

  let out = ""
  if (childProcess.stdout != null) {
    childProcess.stdout.setEncoding("utf8")
    childProcess.stdout.on("data", (data: string) => {
      out += data
    })
  }

  let errorOut = ""
  if (childProcess.stderr != null) {
    childProcess.stderr.setEncoding("utf8")
    childProcess.stderr.on("data", (data: string) => {
      errorOut += data
    })
  }

  childProcess.once(event, (code: number) => {
    if (log.isDebugEnabled) {
      const fields: any = {
        command: path.basename(command),
        code,
        pid: childProcess.pid,
      }
      if (out.length > 0) {
        fields.out = out
      }
      log.debug(fields, "exited")
    }

    if (code === 0) {
      if (resolve != null) {
        resolve(out)
      }
    } else {
      reject(new ExecError(command, code, out, errorOut))
    }
  })
}

function formatOut(text: string, title: string) {
  return text.length === 0 ? "" : `\n${title}:\n${text}`
}

export class ExecError extends Error {
  alreadyLogged = false

  static code = "ERR_ELECTRON_BUILDER_CANNOT_EXECUTE"

  constructor(
    command: string,
    readonly exitCode: number,
    out: string,
    errorOut: string,
    code = ExecError.code,
    options?: { cause?: unknown }
  ) {
    super(`${command} process failed ${code}${formatOut(String(exitCode), "Exit code")}${formatOut(out, "Output")}${formatOut(errorOut, "Error output")}`, options)
    ;(this as NodeJS.ErrnoException).code = code
  }
}

export function use<T, R>(value: T | Nullish, task: (value: T) => R): R | null {
  return value == null ? null : task(value)
}

export function isTokenCharValid(token: string) {
  return /^[.\w/=+-]+$/.test(token)
}

export function addValue<K, T>(map: Map<K, Array<T>>, key: K, value: T) {
  const list = map.get(key)
  if (list == null) {
    map.set(key, [value])
  } else if (!list.includes(value)) {
    list.push(value)
  }
}

export function isArrayEqualRegardlessOfSort(a: Array<string>, b: Array<string>) {
  a = a.slice()
  b = b.slice()
  a.sort()
  b.sort()
  return a.length === b.length && a.every((value, index) => value === b[index])
}

/**
 * Recursively removes all undefined and null values from an object
 */
export function removeNullish<T>(obj: T): T {
  if (obj === null || typeof obj !== "object") {
    return obj
  }

  if (Array.isArray(obj)) {
    return obj.map(removeNullish) as T
  }

  const result: Record<string, any> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value != null) {
      result[key] = removeNullish(value)
    }
  }
  return result as T
}

export function replaceDefault(inList: Array<string> | Nullish, defaultList: Array<string>): Array<string> {
  if (inList == null || (inList.length === 1 && inList[0] === "default")) {
    return defaultList
  }

  const index = inList.indexOf("default")
  if (index >= 0) {
    const list = inList.slice(0, index)
    list.push(...defaultList)
    if (index !== inList.length - 1) {
      list.push(...inList.slice(index + 1))
    }
    inList = list
  }
  return inList
}

export function getPlatformIconFileName(value: string | Nullish, isMac: boolean) {
  if (value === undefined) {
    return undefined
  }
  if (value === null) {
    return null
  }

  const targetExtension = isMac ? ".icns" : ".ico"
  const sourceExtension = isMac ? ".ico" : ".icns"
  const extension = path.extname(value)
  if (extension === "") {
    return value + targetExtension
  }

  return extension.toLowerCase() === sourceExtension ? value.slice(0, -extension.length) + targetExtension : value
}

export function isPullRequest() {
  // TRAVIS_PULL_REQUEST is set to the pull request number if the current job is a pull request build, or false if it’s not.
  function isSet(value: string | undefined) {
    // value can be or null, or empty string
    return value && value !== "false"
  }

  return (
    isSet(process.env.TRAVIS_PULL_REQUEST) ||
    isSet(process.env.CIRCLE_PULL_REQUEST) ||
    isSet(process.env.BITRISE_PULL_REQUEST) ||
    isSet(process.env.APPVEYOR_PULL_REQUEST_NUMBER) ||
    isSet(process.env.GITHUB_BASE_REF)
  )
}

export function isEnvTrue(value: string | Nullish) {
  if (value != null) {
    value = value.trim()
  }
  return value === "true" || value === "" || value === "1"
}

export class InvalidConfigurationError extends Error {
  constructor(message: string, code = "ERR_ELECTRON_BUILDER_INVALID_CONFIGURATION") {
    super(message)
    ;(this as NodeJS.ErrnoException).code = code
  }
}

export function assertVersionHasNoVPrefix(version: string): void {
  if (version.startsWith("v")) {
    throw new InvalidConfigurationError(`Version must not start with "v": ${version}`)
  }
}

/**
 * Resolves a user-supplied path to an absolute form and validates it.
 *
 * Always rejects paths containing null bytes or newlines (C-level argument
 * injection risk even with array-form execFile).
 *
 * When `base` is provided, also enforces containment: the resolved path must
 * start with the resolved `base` directory.  This `startsWith`-based check is
 * the pattern that CodeQL's path-injection analysis recognises as a sanitizer,
 * clearing the taint on the returned value for interprocedural analysis.
 */
export function sanitizeDirPath(p: string, base?: string): string {
  if (isEmptyOrSpaces(p)) {
    throw new InvalidConfigurationError("Directory path must be a non-empty string")
  }
  if (p.includes("\0") || p.includes("\n") || p.includes("\r")) {
    throw new InvalidConfigurationError(`Directory path contains illegal characters: "${p}"`)
  }

  const resolved = path.resolve(p)

  if (base != null) {
    const resolvedBase = path.resolve(base)
    if (resolved !== resolvedBase && !resolved.startsWith(resolvedBase + path.sep)) {
      throw new InvalidConfigurationError(`Path "${p}" must be within "${base}"`)
    }
  }
  return resolved
}

/**
 * Validates a path and returns the complete 7-Zip `-o<dir>` switch token.
 *
 * Input is first normalized via `sanitizeDirPath` (absolute resolution + null/newline
 * rejection), then validated for 7za switch-token safety.
 *
 * Allowlist rejects:
 *   - empty string (7za would receive bare `-o`, which fails)
 *   - leading `-`  (7za would misparse the token as a new switch)
 *   - control chars 0x00–0x1F and DEL 0x7F (C-level truncation/control risk)
 */
export function to7zaOutputSwitch(p: string): string {
  const safePath = sanitizeDirPath(p)
  // eslint-disable-next-line no-control-regex
  if (!/^[^\x00-\x1F\x7F-][^\x00-\x1F\x7F]*$/.test(safePath)) {
    throw new InvalidConfigurationError(`7za output path is empty, starts with "-", or contains control characters: "${p}"`)
  }
  return "-o" + safePath
}
