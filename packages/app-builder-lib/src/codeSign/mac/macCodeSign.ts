import type { SignOptions } from "@electron/osx-sign"
import { sign as _sign } from "@electron/osx-sign"
import { copyFile, exec, Executables, Fields, InvalidConfigurationError, isEmptyOrSpaces, isEnvTrue, isPullRequest, log, Logger, retry, TmpDir, unlinkIfExists } from "builder-util"
import { Nullish } from "builder-util-runtime"
import { createHash, randomBytes } from "crypto"
import { rename } from "fs/promises"
import { Lazy } from "lazy-val"
import { tmpdir } from "os"
import * as path from "path"
import { getTempName } from "temp-file"
import { isCscForPullRequest, isTravis } from "../../util/flags.js"
import { importCertificate } from "../codesign.js"
import { forceCodeSigningError } from "../forceCodeSigning.js"
import { cacheDirectoryOverrideAllowed } from "../../util/electronGet.js"
import { BUILD_CHANGES_URL } from "../../util/config/legacyOptions.js"

export const appleCertificatePrefixes = ["Developer ID Application:", "Developer ID Installer:", "3rd Party Mac Developer Application:", "3rd Party Mac Developer Installer:"]

export type CertType =
  | "Developer ID Application"
  | "Developer ID Installer"
  | "3rd Party Mac Developer Application"
  | "3rd Party Mac Developer Installer"
  | "Mac Developer"
  | "Apple Development"
  | "Apple Distribution"

export interface CodeSigningInfo {
  keychainFile?: string | null
}

const cscForPullRequestRule = `Only CSC_FOR_PULL_REQUEST=true signs a pull-request build: any other value, an empty one included, does not (${BUILD_CHANGES_URL}#csc-for-pull-request-true).`

export function isSignAllowed(isPrintWarn = true): boolean {
  if (process.platform !== "darwin") {
    if (isPrintWarn) {
      log.warn({ reason: "supported only on macOS" }, "skipped macOS application code signing")
    }
    return false
  }

  if (isPullRequest()) {
    const buildForPrWarning =
      "CSC_FOR_PULL_REQUEST=true gives pull-request builds your signing credentials: set it only if untrusted forks cannot open pull requests against the repository " +
      "(https://circleci.com/docs/guides/integration/oss/#pass-secrets-to-builds-from-forked-pull-requests)"

    if (isCscForPullRequest()) {
      if (isPrintWarn) {
        log.warn(buildForPrWarning)
      }
    } else {
      // a value isEnvTrue counts as on ("" or "1") is ignored here; "false" is a deliberate off and needs no notice.
      // Also for silent callers (a prepackaged app's DMG is signed only through signDmg), and once per process: a build can sign more than one app
      if (isEnvTrue(process.env.CSC_FOR_PULL_REQUEST)) {
        log.once("ignored-csc-for-pull-request").warn(cscForPullRequestRule)
      }
      if (isPrintWarn) {
        // https://github.com/electron-userland/electron-builder/issues/1524
        log.warn(
          "Current build is a part of pull request, code signing will be skipped." + "\nSet CSC_FOR_PULL_REQUEST=true to sign pull-request builds." + `\n${buildForPrWarning}`
        )
      }
      return false
    }
  }

  return true
}

/**
 * The error for a `forceCodeSigning` build that cannot sign `subject` here — the two cases {@link isSignAllowed} skips
 * signing for: a host other than macOS, and a pull-request build without `CSC_FOR_PULL_REQUEST`. `null` when signing
 * is possible. `overrideHint` is the `-c` option that turns `forceCodeSigning` off (see `forceCodeSigningOverrideHint`).
 */
export function macSigningUnavailableError(subject: string, overrideHint: string): InvalidConfigurationError | null {
  if (process.platform !== "darwin") {
    return forceCodeSigningError(
      `forceCodeSigning is enabled, but ${subject} cannot be code signed or notarized on ${process.platform}: macOS code signing needs a macOS host. ` +
        `Build the macOS targets on macOS, or pass ${overrideHint} to build them unsigned.`
    )
  }
  if (isPullRequest() && !isCscForPullRequest()) {
    return forceCodeSigningError(
      `forceCodeSigning is enabled, but this is a pull-request build (GITHUB_BASE_REF, TRAVIS_PULL_REQUEST, CIRCLE_PULL_REQUEST, BITRISE_PULL_REQUEST or APPVEYOR_PULL_REQUEST_NUMBER is set), ` +
        `where electron-builder does not sign ${subject}. Set CSC_FOR_PULL_REQUEST=true to sign pull-request builds (only if untrusted forks cannot open pull requests, since the build gets your signing credentials), ` +
        `or pass ${overrideHint} for pull-request builds. ${cscForPullRequestRule}`
    )
  }
  return null
}

/**
 * How {@link findIdentity} looks up the signing identity, from the configuration only:
 * - `named`: the identity that the qualifier (`mac.sign.identity`, `pkg.identity`, …) or `CSC_NAME` names, in the keychain of `CSC_LINK` or
 *   `CSC_KEYCHAIN` if set, else across the keychain search list
 * - `keychain`: the first valid identity of the required type in the keychain of `CSC_LINK` or `CSC_KEYCHAIN`
 * - `searchList`: the first valid identity of the required type across the keychain search list, with `CSC_IDENTITY_AUTO_DISCOVERY=true`
 * - `off`: no lookup, with `CSC_IDENTITY_AUTO_DISCOVERY=false`
 * - `notConfigured`: no lookup, because the configuration names no identity or keychain and does not set `CSC_IDENTITY_AUTO_DISCOVERY=true`
 */
export type IdentityLookup = "named" | "keychain" | "searchList" | "off" | "notConfigured"

export function resolveIdentityLookup(
  identity: string | Nullish,
  keychain: string | Nullish,
  autoDiscovery: string | undefined = process.env.CSC_IDENTITY_AUTO_DISCOVERY
): IdentityLookup {
  if (!isEmptyOrSpaces(identity)) {
    return "named"
  }
  const discovery = autoDiscovery?.trim()
  if (discovery === "false") {
    return "off"
  }
  if (!isEmptyOrSpaces(keychain)) {
    return "keychain"
  }
  return discovery === "true" ? "searchList" : "notConfigured"
}

export const IDENTITY_NOT_CONFIGURED_REASON =
  "no signing identity is configured: name one in mac.sign.identity or CSC_NAME, provide the certificate in CSC_LINK or a keychain in CSC_KEYCHAIN, " +
  "or set CSC_IDENTITY_AUTO_DISCOVERY=true to sign with the first valid identity across your keychain search list. " +
  "See https://www.electron.build/docs/migration/v27-build-changes#csc-identity-auto-discovery"

/** Key of the once-per-process warning that the configuration selects no signing identity (see {@link warnIdentityNotConfigured}). */
export const IDENTITY_NOT_CONFIGURED_WARNING = "mac-identity-not-configured"

/**
 * Warns, once per process, that no signing identity is looked up because the configuration selects none. Called from every
 * `notConfigured` lookup of {@link findIdentity}, so it fires for whichever caller gets there first: the app (also with a
 * custom `mac.sign` signer, which is then called without an identity), the DMG, the `pkg` and MAS installers and prepackaged
 * builds. Returns whether this call logged it.
 */
export function warnIdentityNotConfigured(): boolean {
  return log
    .once(IDENTITY_NOT_CONFIGURED_WARNING)
    .warn({ reason: IDENTITY_NOT_CONFIGURED_REASON }, "skipped macOS code signing identity lookup: nothing is signed with a keychain identity")
}

/** Key of the once-per-process warning that an unnamed lookup skipped an `Apple Development` identity (see {@link findSkippedDevelopmentIdentity}). */
export const APPLE_DEVELOPMENT_SKIPPED_WARNING = "mac-apple-development-identity-skipped"

/** Why an unnamed lookup for a Developer ID build did not use the `Apple Development` identity `name`. */
export function appleDevelopmentSkippedReason(name: string): string {
  return (
    `the "${name}" identity was skipped: a development identity signs a Developer ID build only when the configuration names it. ` +
    `Name it in mac.sign.identity or CSC_NAME to sign with it. See ${BUILD_CHANGES_URL}#csc-identity-auto-discovery`
  )
}

/**
 * The name of the first `Apple Development` identity in `lines` (as {@link getValidIdentities} returns them) that an unnamed
 * lookup for a Developer ID build skips, or `null`.
 */
export function findSkippedDevelopmentIdentity(lines: Array<string>): string | null {
  const line = lines.find(it => it.includes("Apple Development:"))
  return line == null ? null : parseIdentity(line).name
}

export async function reportError(isMas: boolean, certificateTypes: CertType[], qualifier: string | Nullish, keychainFile: string | Nullish, isForceCodeSigning: boolean) {
  const logFields: Fields = {}
  const identity = qualifier || process.env.CSC_NAME
  const lookup = resolveIdentityLookup(identity, keychainFile)
  if (lookup === "named") {
    logFields.reason = "Identity name is specified, but no valid identity with this name in the keychain"
    logFields.identity = identity
  } else if (lookup === "keychain" || lookup === "searchList") {
    logFields.reason = `cannot find valid "${certificateTypes.join(", ")}" identity${
      isMas ? "" : ` or custom non-Apple code signing certificate, it could cause some undefined behaviour, e.g. macOS localized description not visible`
    }, see https://electron.build/docs/features/code-signing`
  } else if (lookup === "off") {
    logFields.reason = "no identity is named, see https://electron.build/docs/features/code-signing"
    logFields.CSC_IDENTITY_AUTO_DISCOVERY = false
  } else {
    logFields.reason = IDENTITY_NOT_CONFIGURED_REASON
  }

  const args = ["find-identity"]
  if (keychainFile != null) {
    args.push(keychainFile)
  }

  // only the keychains the configuration selects are listed
  if (lookup === "named" || lookup === "keychain" || lookup === "searchList") {
    logFields.allIdentities = (await exec("/usr/bin/security", args))
      .trim()
      .split("\n")
      .filter(it => !(it.includes("Policy: X.509 Basic") || it.includes("Matching identities")))
      .join("\n")
  }

  const skipMessage = "skipped macOS application code signing"
  if (isMas || isForceCodeSigning) {
    if (lookup === "notConfigured" || lookup === "off") {
      // the configuration selects no identity
      throw new InvalidConfigurationError(Logger.createMessage(skipMessage, logFields, "error", it => it))
    }
    // the Developer ID lookup of findIdentity skips an Apple Development identity it is not given by name
    if (!isMas && (lookup === "keychain" || lookup === "searchList") && certificateTypes.includes("Developer ID Application")) {
      const skipped = findSkippedDevelopmentIdentity(await getValidIdentities(keychainFile))
      if (skipped != null) {
        logFields.reason = `${logFields.reason}; ${appleDevelopmentSkippedReason(skipped)}`
      }
    }
    throw new Error(Logger.createMessage(skipMessage, logFields, "error", it => it))
  } else if (lookup === "notConfigured") {
    // once per process, and not again if findIdentity already warned
    warnIdentityNotConfigured()
  } else {
    log.warn(logFields, skipMessage)
  }
}

// "Note that filename will not be searched to resolve the signing identity's certificate chain unless it is also on the user's keychain search list."
// but "security list-keychains" doesn't support add - we should 1) get current list 2) set new list - it is very bad http://stackoverflow.com/questions/10538942/add-a-keychain-to-search-list
// "overly complicated and introduces a race condition."
// https://github.com/electron-userland/electron-builder/issues/398
const bundledCertKeychainAdded = new Lazy<void>(async () => {
  // copy to temp and then atomic rename to final path
  const cacheDir = await cacheDirectoryOverrideAllowed.value
  const tmpKeychainPath = path.join(cacheDir, getTempName("electron-builder-root-certs"))
  const keychainPath = path.join(cacheDir, "electron-builder-root-certs.keychain")
  const results = await Promise.all<any>([
    listUserKeychains(),
    copyFile(path.join(import.meta.dirname, "..", "..", "..", "certs", "root_certs.keychain"), tmpKeychainPath).then(() => rename(tmpKeychainPath, keychainPath)),
  ])
  const list = results[0]
  if (!list.includes(keychainPath)) {
    await exec("/usr/bin/security", ["list-keychains", "-d", "user", "-s", keychainPath].concat(list))
  }
})

function listUserKeychains(): Promise<Array<string>> {
  return exec("/usr/bin/security", ["list-keychains", "-d", "user"]).then(it =>
    it
      .split("\n")
      .map(it => {
        const r = it.trim()
        return r.substring(1, r.length - 1)
      })
      .filter(it => it.length > 0)
  )
}

export interface CreateKeychainOptions {
  tmpDir: TmpDir
  cscLink: string
  cscKeyPassword: string
  cscILink?: string | null
  cscIKeyPassword?: string | null
  currentDir: string
}

export function removeKeychain(keychainFile: string, printWarn = true): Promise<any> {
  return exec("/usr/bin/security", ["delete-keychain", keychainFile]).catch((e: any) => {
    if (printWarn) {
      log.warn({ file: keychainFile, error: e.stack || e }, "cannot delete keychain")
    }
    return unlinkIfExists(keychainFile)
  })
}

export async function createKeychain({ tmpDir, cscLink, cscKeyPassword, cscILink, cscIKeyPassword, currentDir }: CreateKeychainOptions): Promise<CodeSigningInfo> {
  // travis has correct AppleWWDRCA cert
  if (!isTravis()) {
    await bundledCertKeychainAdded.value
  }

  // https://github.com/electron-userland/electron-builder/issues/3685
  // use constant file
  const keychainFile = path.join(process.env.APP_BUILDER_TMP_DIR || tmpdir(), `${createHash("sha256").update(currentDir).update("app-builder").digest("hex")}.keychain`)
  // noinspection JSUnusedLocalSymbols

  await removeKeychain(keychainFile, false).catch(_ => {
    /* ignore*/
  })

  const certLinks = [cscLink]
  if (cscILink != null) {
    certLinks.push(cscILink)
  }

  const certPaths = new Array(certLinks.length)
  const keychainPassword = randomBytes(32).toString("base64")
  const securityCommands = [
    ["create-keychain", "-p", keychainPassword, keychainFile],
    ["unlock-keychain", "-p", keychainPassword, keychainFile],
    ["set-keychain-settings", keychainFile],
  ]

  // https://stackoverflow.com/questions/42484678/codesign-keychain-gets-ignored
  // https://github.com/electron-userland/electron-builder/issues/1457
  const list = await listUserKeychains()
  if (!list.includes(keychainFile)) {
    securityCommands.push(["list-keychains", "-d", "user", "-s", keychainFile].concat(list))
  }

  // Import all certs in parallel, then run security commands sequentially.
  await Promise.all(certLinks.map((link, i) => importCertificate(link, tmpDir, currentDir).then(it => (certPaths[i] = it))))
  for (const cmd of securityCommands) {
    await exec("/usr/bin/security", cmd)
  }
  const cscPasswords: Array<string> = [cscKeyPassword]
  if (cscIKeyPassword != null) {
    cscPasswords.push(cscIKeyPassword)
  }
  return await importCerts(keychainFile, certPaths, cscPasswords, keychainPassword)
}

/**
 * The programs the imported signing keys may be used by without a prompt (`security import -T`): the codesign and productbuild
 * that electron-builder starts (from `toolsets.executables` or their default locations), and /usr/bin/codesign, which
 * @electron/osx-sign starts by name.
 */
export function keychainTrustedApplications(): Array<string> {
  return Array.from(new Set(["/usr/bin/codesign", Executables.resolve("codesign"), Executables.resolve("productbuild")]))
}

async function importCerts(keychainFile: string, paths: Array<string>, keyPasswords: Array<string>, keychainPassword: string): Promise<CodeSigningInfo> {
  const trustedApplications = keychainTrustedApplications().flatMap(it => ["-T", it])
  for (let i = 0; i < paths.length; i++) {
    const password = keyPasswords[i] ?? ""
    await exec("/usr/bin/security", ["import", paths[i], "-k", keychainFile, ...trustedApplications, "-P", password])

    // https://stackoverflow.com/questions/39868578/security-codesign-in-sierra-keychain-ignores-access-control-settings-and-ui-p
    // https://github.com/electron-userland/electron-packager/issues/701#issuecomment-322315996
    // `-k` expects the keychain's own unlock password (as used by create-keychain/unlock-keychain above),
    // not the imported item's password used by `security import -P`.
    await exec("/usr/bin/security", ["set-key-partition-list", "-S", "apple-tool:,apple:", "-s", "-k", keychainPassword, keychainFile])
  }

  return {
    keychainFile,
  }
}

export async function sign(opts: SignOptions): Promise<void> {
  return retry(() => _sign(opts), {
    retries: 3,
    interval: 5000,
    backoff: 5000,
  })
}

export let findIdentityRawResult: Promise<Array<string>> | null = null

// Discovery of untrusted self-signed identities is OFF in production, and there is intentionally NO env var
// or build-config option to enable it: an untrusted identity must never be silently accepted in a real
// build. This in-process flag exists solely as a seam for electron-builder's own signing tests, which
// provision an ephemeral self-signed cert and flip it via setAllowUntrustedSelfSignedIdentityForTesting().
let allowUntrustedSelfSignedIdentity = false

/** @internal Test-only. Enables discovery of untrusted self-signed code-signing identities. Never use in production. */
export function setAllowUntrustedSelfSignedIdentityForTesting(value: boolean): void {
  allowUntrustedSelfSignedIdentity = value
}

async function getValidIdentities(keychain?: string | null): Promise<Array<string>> {
  function addKeychain(args: Array<string>) {
    if (keychain != null) {
      args.push(keychain)
    }
    return args
  }

  let result = findIdentityRawResult
  if (result == null || keychain != null) {
    // https://github.com/electron-userland/electron-builder/issues/481
    // https://github.com/electron-userland/electron-builder/issues/535
    const commands = [
      exec("/usr/bin/security", addKeychain(["find-identity", "-v"])).then(it =>
        it
          .trim()
          .split("\n")
          .filter(it => {
            for (const prefix of appleCertificatePrefixes) {
              if (it.includes(prefix)) {
                return true
              }
            }
            return false
          })
      ),
      exec("/usr/bin/security", addKeychain(["find-identity", "-v", "-p", "codesigning"])).then(it => it.trim().split("\n")),
    ]

    // Test-only seam: also accept untrusted self-signed identities. `find-identity` without `-v` lists them;
    // trusted identities discovered above still take precedence (they appear first and dupes are de-duped).
    if (allowUntrustedSelfSignedIdentity) {
      commands.push(exec("/usr/bin/security", addKeychain(["find-identity"])).then(it => it.trim().split("\n")))
    }

    result = Promise.all<Array<string>>(commands).then(it => {
      const array = it
        .flat()
        .filter(
          it =>
            !it.includes("(Missing required extension)") &&
            !it.includes("identities found") &&
            !it.includes("Policy: X.509 Basic") &&
            !it.includes("Matching identities") &&
            !it.includes("Valid identities only") &&
            !it.includes("iPhone ") &&
            !it.includes("com.apple.idms.appleid.prd.")
        )
        // remove 1)
        .map(it => it.substring(it.indexOf(")") + 1).trim())
      return Array.from(new Set(array))
    })

    if (keychain == null) {
      findIdentityRawResult = result
    }
  }
  return result
}

async function _findIdentity(type: CertType, qualifier?: string | null, keychain?: string | null): Promise<Identity | null> {
  // https://github.com/electron-userland/electron-builder/issues/484
  //noinspection SpellCheckingInspection
  const lines = await getValidIdentities(keychain)
  const namePrefix = `${type}:`
  for (const line of lines) {
    if (qualifier != null && !line.includes(qualifier)) {
      continue
    }

    if (line.includes(namePrefix)) {
      return parseIdentity(line)
    }
  }

  if (type === "Developer ID Application") {
    // find non-Apple certificate
    // https://github.com/electron-userland/electron-builder/issues/458
    l: for (const line of lines) {
      if (qualifier != null && !line.includes(qualifier)) {
        continue
      }

      // a development identity (named "Apple Development" since Xcode 11) is never a Developer ID substitute, unless the configuration names it
      if (line.includes("Mac Developer:")) {
        continue
      }
      if (qualifier == null && line.includes("Apple Development:")) {
        const name = parseIdentity(line).name
        log.once(APPLE_DEVELOPMENT_SKIPPED_WARNING).warn({ reason: appleDevelopmentSkippedReason(name) }, "skipped an Apple Development identity")
        continue
      }

      for (const prefix of appleCertificatePrefixes) {
        if (line.includes(prefix)) {
          continue l
        }
      }

      return parseIdentity(line)
    }
  }
  return null
}

// @electron/osx-sign v2 no longer exposes its `Identity` class via the package's public exports, so we own this lightweight equivalent.
export class Identity {
  constructor(
    readonly name: string,
    readonly hash?: string
  ) {}
}

function parseIdentity(line: string): Identity {
  const firstQuoteIndex = line.indexOf('"')
  const name = line.substring(firstQuoteIndex + 1, line.lastIndexOf('"'))
  const hash = line.substring(0, firstQuoteIndex - 1)
  return new Identity(name, hash)
}

/**
 * Finds the signing identity of `certType` the configuration selects (see {@link resolveIdentityLookup}), or `null` when it selects none:
 * the keychain search list is searched only for a named identity or with `CSC_IDENTITY_AUTO_DISCOVERY=true`.
 */
export function findIdentity(certType: CertType, qualifier?: string | null, keychain?: string | null): Promise<Identity | null> {
  const identity = qualifier || process.env.CSC_NAME
  const lookup = resolveIdentityLookup(identity, keychain)
  if (lookup === "named" && identity != null) {
    const name = identity.trim()
    for (const prefix of appleCertificatePrefixes) {
      checkPrefix(name, prefix)
    }
    return _findIdentity(certType, name, keychain)
  }
  if (lookup === "keychain" || lookup === "searchList") {
    return _findIdentity(certType, null, keychain)
  }
  if (lookup === "notConfigured") {
    warnIdentityNotConfigured()
  }
  return Promise.resolve(null)
}

function checkPrefix(name: string, prefix: string) {
  if (name.startsWith(prefix)) {
    throw new InvalidConfigurationError(`Please remove prefix "${prefix}" from the specified name — appropriate certificate will be chosen automatically`)
  }
}
