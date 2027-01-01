import { exec, Executables, InvalidConfigurationError, loadCscLink, spawn, stripSensitiveEnvVars } from "builder-util"
import { Nullish, SnapStoreOptions } from "builder-util-runtime"
import * as path from "path"
import { PublishContext, UploadTask } from "./index.js"
import { Publisher } from "./publisher.js"

export class SnapStorePublisher extends Publisher {
  readonly providerName = "snapStore"

  constructor(
    readonly context: PublishContext,
    private readonly options: SnapStoreOptions,
    private readonly credentials: {
      cscLink: string | undefined
      resourcesDir: string
      allowedCredentials: ReadonlyArray<SnapStoreCredentialType> | Nullish
    }
  ) {
    super(context)
  }

  async upload(task: UploadTask): Promise<any> {
    this.createProgressBar(path.basename(task.file), -1)

    // by absolute path (toolsets.executables.snapcraft or its default install locations), never looked up on PATH
    const snapcraft = Executables.resolve("snapcraft")
    await checkSnapcraft(snapcraft)

    // Credentials are injected via SNAPCRAFT_STORE_CREDENTIALS, only from the sources snapcraft.allowedCredentials lists; with
    // "snapcraftLogin" listed and no listed credential set, snapcraft uses the login session of the machine.
    // Generate credentials with: snapcraft export-login -
    // https://documentation.ubuntu.com/snapcraft/stable/how-to/publishing/authenticate/
    const { env: credEnv } = await resolveSnapStoreAuthentication({
      cscLink: this.credentials.cscLink,
      resourcesDir: this.credentials.resourcesDir,
      allowedCredentials: this.credentials.allowedCredentials,
      action: "Publishing to the Snap Store",
    })

    // Channel format: [<track>/]<risk>[/<branch>]  e.g. "stable", "edge", "lts/stable"
    // Multiple channels are comma-separated: "beta,edge"
    let channels = this.options.channels ?? ["edge"]
    if (typeof channels === "string") {
      channels = channels.split(",")
    }
    channels = channels.map(channel => channel.trim()).filter(channel => channel.length > 0)

    // `snapcraft upload <snap-file> --release <channels>` uploads the snap and
    // immediately releases it to the specified channels upon store review.
    // https://documentation.ubuntu.com/snapcraft/stable/reference/commands/upload/
    const args = ["upload", task.file]
    if (channels.length > 0) {
      args.push("--release", channels.join(","))
    }

    // the store credentials of a listed source and their format (SNAPCRAFT_STORE_AUTH, e.g. "candid", which the credential filter would
    // remove for its name), but no other secret of the publish environment
    return spawn(snapcraft, args, {
      stdio: ["ignore", "inherit", "inherit"],
      env: { ...stripSensitiveEnvVars(process.env), ...snapStoreEnv(), ...credEnv },
    })
  }

  toString(): string {
    return "Snap Store"
  }
}

// the credentials themselves (SNAPCRAFT_STORE_CREDENTIALS) come from resolveSnapStoreAuthentication only
const SNAP_STORE_ENV_NAMES = ["SNAPCRAFT_STORE_AUTH"]

// The store settings of the publish environment that snapcraft upload reads
function snapStoreEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of SNAP_STORE_ENV_NAMES) {
    const value = process.env[name]
    if (value != null) {
      env[name] = value
    }
  }
  return env
}

/**
 * A source of Snap Store credentials, as `snapcraft.allowedCredentials` lists it:
 * - `cscLink`: the `snapcraft.cscLink` configuration field
 * - `SNAP_CSC_LINK`: the `SNAP_CSC_LINK` environment variable
 * - `SNAPCRAFT_STORE_CREDENTIALS`: the `SNAPCRAFT_STORE_CREDENTIALS` environment variable, passed to snapcraft as is
 * - `snapcraftLogin`: the `snapcraft login` session of the build machine
 */
export type SnapStoreCredentialType = "cscLink" | "SNAP_CSC_LINK" | "SNAPCRAFT_STORE_CREDENTIALS" | "snapcraftLogin"

/** Every {@link SnapStoreCredentialType}, in the order a credential that is set is preferred. */
export const snapStoreCredentialTypes: ReadonlyArray<SnapStoreCredentialType> = ["cscLink", "SNAP_CSC_LINK", "SNAPCRAFT_STORE_CREDENTIALS", "snapcraftLogin"]

const snapStoreCredentialsDocs = "https://www.electron.build/docs/migration/v27-build-changes#snap-store-credentials"

/**
 * `allowedCredentials` when it lists one or more known {@link SnapStoreCredentialType}s. Throws `InvalidConfigurationError` when it is not set
 * (`action` starts that message), empty or lists an unknown source.
 */
export function validateSnapStoreAllowedCredentials(allowedCredentials: ReadonlyArray<SnapStoreCredentialType> | Nullish, action: string): ReadonlyArray<SnapStoreCredentialType> {
  if (allowedCredentials == null) {
    throw new InvalidConfigurationError(
      `${action} needs snapcraft.allowedCredentials listing the Snap Store credential sources to authenticate with, e.g. ["SNAP_CSC_LINK"] for the SNAP_CSC_LINK ` +
        `environment variable, out of ${snapStoreCredentialTypes.join(", ")}. See ${snapStoreCredentialsDocs}`
    )
  }
  if (!Array.isArray(allowedCredentials) || allowedCredentials.length === 0 || allowedCredentials.some(it => !snapStoreCredentialTypes.includes(it))) {
    throw new InvalidConfigurationError(
      `snapcraft.allowedCredentials must list one or more of ${snapStoreCredentialTypes.join(", ")}, got ${JSON.stringify(allowedCredentials)}. See ${snapStoreCredentialsDocs}`
    )
  }
  return allowedCredentials
}

/** The credential sources that are set (non-empty after trimming), in the order {@link snapStoreCredentialTypes} prefers them, with their values. */
function setSnapStoreCredentials(cscLink: string | Nullish): Array<{ source: Exclude<SnapStoreCredentialType, "snapcraftLogin">; value: string }> {
  const candidates: Array<{ source: Exclude<SnapStoreCredentialType, "snapcraftLogin">; value: string | undefined }> = [
    { source: "cscLink", value: cscLink?.trim() },
    { source: "SNAP_CSC_LINK", value: process.env.SNAP_CSC_LINK?.trim() },
    { source: "SNAPCRAFT_STORE_CREDENTIALS", value: process.env.SNAPCRAFT_STORE_CREDENTIALS?.trim() },
  ]
  const result: Array<{ source: Exclude<SnapStoreCredentialType, "snapcraftLogin">; value: string }> = []
  for (const { source, value } of candidates) {
    if (value) {
      result.push({ source, value })
    }
  }
  return result
}

function setSourceName(source: Exclude<SnapStoreCredentialType, "snapcraftLogin">): string {
  return source === "cscLink" ? "snapcraft.cscLink" : source
}

/** `{ SNAPCRAFT_STORE_CREDENTIALS }` of a credential: a link (base64 or file path, read by loadCscLink) for `cscLink` / `SNAP_CSC_LINK`, the value as is otherwise. */
async function loadSnapStoreCredentials(
  source: Exclude<SnapStoreCredentialType, "snapcraftLogin">,
  value: string,
  resourcesDir: string | undefined
): Promise<{ SNAPCRAFT_STORE_CREDENTIALS: string }> {
  if (source === "SNAPCRAFT_STORE_CREDENTIALS") {
    return { SNAPCRAFT_STORE_CREDENTIALS: value }
  }
  const credentials = (await loadCscLink(value, resourcesDir)).trim()
  if (!credentials) {
    throw new Error("Resolved snap store credentials are empty")
  }
  return { SNAPCRAFT_STORE_CREDENTIALS: credentials }
}

/**
 * The Snap Store credentials of a local snap build, which needs none: the first of `snapcraft.cscLink` and `SNAP_CSC_LINK` that is set and that
 * `allowedCredentials` lists, as `{ SNAPCRAFT_STORE_CREDENTIALS }` to inject into the snapcraft subprocess. Without `allowedCredentials` nothing is
 * passed, and a credential whose source is not listed is not read.
 * https://documentation.ubuntu.com/snapcraft/stable/how-to/publishing/authenticate/
 */
export async function resolveSnapCredentials(
  cscLink: string | undefined,
  resourcesDir: string | undefined,
  allowedCredentials: ReadonlyArray<SnapStoreCredentialType> | Nullish
): Promise<Record<string, string>> {
  if (allowedCredentials == null) {
    return {}
  }
  const allowed = validateSnapStoreAllowedCredentials(allowedCredentials, "A snap build")
  const credential = setSnapStoreCredentials(cscLink).find(it => it.source !== "SNAPCRAFT_STORE_CREDENTIALS" && allowed.includes(it.source))
  return credential == null ? {} : await loadSnapStoreCredentials(credential.source, credential.value, resourcesDir)
}

/** How snapcraft authenticates to the Snap Store, see {@link resolveSnapStoreAuthentication}. */
export interface SnapStoreAuthentication {
  /** The listed source snapcraft authenticates with. */
  readonly source: SnapStoreCredentialType
  /** `{ SNAPCRAFT_STORE_CREDENTIALS }` to inject into the snapcraft subprocess; empty for `snapcraftLogin`, where snapcraft uses its login session. */
  readonly env: Record<string, string>
}

/**
 * The Snap Store authentication of `snapcraft upload` and `snapcraft remote-build`, from the sources `allowedCredentials` (`snapcraft.allowedCredentials`)
 * lists only: the first credential that is set, in the order of {@link snapStoreCredentialTypes}, else the `snapcraft login` session when
 * `snapcraftLogin` is listed. Throws `InvalidConfigurationError` (`action` starts the message) when the list is not set or not valid, when a credential
 * is set whose source is not listed, and when no listed source is available.
 */
export async function resolveSnapStoreAuthentication(options: {
  cscLink: string | undefined
  resourcesDir: string | undefined
  allowedCredentials: ReadonlyArray<SnapStoreCredentialType> | Nullish
  action: string
}): Promise<SnapStoreAuthentication> {
  const { cscLink, resourcesDir, action } = options
  const allowed = validateSnapStoreAllowedCredentials(options.allowedCredentials, action)
  const set = setSnapStoreCredentials(cscLink)
  const unlisted = set.filter(it => !allowed.includes(it.source))
  if (unlisted.length > 0) {
    const names = unlisted.map(it => setSourceName(it.source)).join(" and ")
    throw new InvalidConfigurationError(
      `${action}: ${names} ${unlisted.length === 1 ? "is" : "are"} set, but snapcraft.allowedCredentials (${JSON.stringify(allowed)}) does not list ` +
        `${unlisted.map(it => JSON.stringify(it.source)).join(" and ")}: list the source to authenticate with it, or unset it. See ${snapStoreCredentialsDocs}`
    )
  }
  const credential = set[0]
  if (credential != null) {
    return { source: credential.source, env: await loadSnapStoreCredentials(credential.source, credential.value, resourcesDir) }
  }
  if (allowed.includes("snapcraftLogin")) {
    return { source: "snapcraftLogin", env: {} }
  }
  throw new InvalidConfigurationError(
    `${action} requires Snap Store credentials, but none of the sources snapcraft.allowedCredentials lists (${JSON.stringify(allowed)}) is set: set snapcraft.cscLink ` +
      "or SNAP_CSC_LINK (the output of `snapcraft export-login -`, base64-encoded or as a file path), or SNAPCRAFT_STORE_CREDENTIALS (that output as is), " +
      `or list "snapcraftLogin" to use the snapcraft login session of the build machine. See ${snapStoreCredentialsDocs}`
  )
}

// Snapcraft 7 introduced SNAPCRAFT_STORE_CREDENTIALS as the standard
// non-interactive credential mechanism. Earlier versions used a different
// auth format that is no longer compatible with this publisher.
// https://documentation.ubuntu.com/snapcraft/stable/how-to/publishing/authenticate/
const REQUIRED_SNAPCRAFT_MAJOR = 7

async function checkSnapcraft(snapcraft: string): Promise<void> {
  const installMessage = process.platform === "darwin" ? "brew install snapcraft" : "sudo snap install snapcraft --classic"

  let versionOutput: string
  try {
    versionOutput = await exec(snapcraft, ["--version"])
  } catch {
    throw new Error(`snapcraft is not installed, please: ${installMessage}`)
  }

  const trimmed = versionOutput.trim()
  // Edge-channel installs report "snapcraft, version edge" with no semver — skip the check.
  if (trimmed === "snapcraft, version edge") {
    return
  }

  // Handles both output formats:
  //   "snapcraft, version X.Y.Z"  (snapcraft ≤ 6)
  //   "snapcraft X.Y.Z"           (snapcraft 7+)
  let s = trimmed.replace(/^snapcraft/, "").trim()
  s = s.replace(/^,/, "").trim()
  s = s.replace(/^version/, "").trim()
  s = s.replace(/^'|'$/g, "")

  const major = parseInt(s.split(".")[0], 10)
  if (!Number.isFinite(major) || major < REQUIRED_SNAPCRAFT_MAJOR) {
    throw new Error(`at least snapcraft ${REQUIRED_SNAPCRAFT_MAJOR}.0.0 is required, but ${trimmed} installed, please: ${installMessage}`)
  }
}
