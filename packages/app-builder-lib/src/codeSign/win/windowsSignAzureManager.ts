import { Arch, InvalidConfigurationError, isEmptyOrSpaces, log, sanitizeDirPath } from "builder-util"
import { asArray, MemoLazy } from "builder-util-runtime"
import _fsExtra from "fs-extra"
import { Lazy } from "lazy-val"
import * as path from "path"
import { Target } from "../../core.js"
import { resolveWindowsSigningConfiguration, WindowsAzureCredentialType, WindowsAzureSigningConfig, WindowsConfiguration } from "../../options/winOptions.js"
import { getAtsBundleDir, getDotnetRuntimeDir, getWindowsKitsBundle, WIN_CODESIGN_LATEST } from "../../toolsets/winCodeSign.js"
import { resolveToolsetVersion } from "../../toolsets/version.js"
import { VmManager } from "../../vm/vm.js"
import { WineVmManager } from "../../vm/WineVm.js"
import { WinPackager } from "../../winPackager.js"
import { validatePublisherNameFormat } from "./publisherName.js"
import { SignManager } from "./signManager.js"
import { WindowsSignOptions } from "./windowsCodeSign.js"
import { SignFileResult } from "../signResult.js"
import { CertificateFromStoreInfo, FileCodeSigningInfo } from "./windowsSignToolManager.js"
import semver from "semver"
import { BUILD_CHANGES_URL } from "../../util/config/legacyOptions.js"

const minimumWinCodeSignVersionForDlib = "1.3.0"

// The credential types of DefaultAzureCredential that Azure Trusted Signing can exclude (DLib `ExcludeCredentials`, PowerShell `-Exclude<Type>`)
const azureCredentialTypes: ReadonlyArray<WindowsAzureCredentialType> = [
  "EnvironmentCredential",
  "WorkloadIdentityCredential",
  "ManagedIdentityCredential",
  "SharedTokenCacheCredential",
  "VisualStudioCredential",
  "VisualStudioCodeCredential",
  "AzureCliCredential",
  "AzurePowerShellCredential",
  "AzureDeveloperCliCredential",
  "InteractiveBrowserCredential",
]
const defaultAzureCredentials: ReadonlyArray<WindowsAzureCredentialType> = ["EnvironmentCredential", "WorkloadIdentityCredential"]
const azureCredentialsDocs = `${BUILD_CHANGES_URL}#azure-trusted-signing-allowed-credentials`

export class WindowsSignAzureManager implements SignManager {
  private readonly signing: WindowsAzureSigningConfig

  // signtool.exe is a Windows PE binary; use Wine on non-Windows (same pattern as MsiTarget).
  private readonly vm: VmManager = process.platform === "win32" ? new VmManager() : new WineVmManager(this.packager.config.toolsets?.wine, this.packager.buildResourcesDir)

  readonly computedPublisherName = new Lazy<Array<string> | null>(() => {
    return Promise.resolve(asArray(this.resolvePublisherName()))
  })

  // Throws synchronously for a missing publisherName, or one that is not a distinguished name (electron-updater 7 never matches one).
  private resolvePublisherName(): string {
    const result = this.signing.publisherName
    if (isEmptyOrSpaces(result)) {
      throw new Error("Azure Trusted Signing requires 'publisherName' in win.sign config (no local certificate to derive it from)")
    }
    validatePublisherNameFormat(result)
    return result
  }

  constructor(private readonly packager: WinPackager) {
    const signing = resolveWindowsSigningConfiguration(packager.platformOptions)
    if (signing?.type !== "azure") {
      throw new Error(`WindowsSignAzureManager requires signing.type = "azure", got: ${signing?.type}`)
    }
    this.signing = signing
  }

  private isLegacyMode(): boolean {
    const wcs = this.packager.config.toolsets?.winCodeSign
    // ToolsetCustom object = user-managed bundle (provides its own dlib alongside signtool) → not legacy.
    if (typeof wcs === "object" && wcs != null) {
      return false
    }
    // Unset / null / "latest" resolve to the newest bundle, which ships the ATS dlib + .NET payload.
    // An explicit version below 1.3.0 (e.g. "0.0.0", "1.2.1") has no dlib → legacy PowerShell.
    const resolved = resolveToolsetVersion(wcs, WIN_CODESIGN_LATEST)
    return semver.lt(resolved, minimumWinCodeSignVersionForDlib)
  }

  async initialize(): Promise<void> {
    if (!this.isLegacyMode()) {
      return
    }

    const wcs = this.packager.config.toolsets?.winCodeSign
    log.info(
      {
        // oxlint-disable-next-line typescript/no-base-to-string -- pre-existing log text; a custom toolset object prints as "[object Object]", changing it is out of scope for the lint migration
        reason: `toolsets.winCodeSign "${String(wcs)}" is below the minimum "${minimumWinCodeSignVersionForDlib}"`,
        guidance: `leave toolsets.winCodeSign unset (or set it to "${minimumWinCodeSignVersionForDlib}" / "latest") to use the faster signtool /dlib integration`,
        docs: `${BUILD_CHANGES_URL}#azure-trusted-signing-signtool-dlib-is-the-default`,
      },
      `Azure Trusted Signing: falling back to legacy PowerShell (Invoke-TrustedSigning)`
    )

    const vm = await this.packager.vm.value
    const ps = await vm.powershellCommand.value
    log.info(null, "installing required module (TrustedSigning) with scope CurrentUser")
    try {
      await vm.exec(ps, ["-NoProfile", "-NonInteractive", "-Command", "Install-PackageProvider -Name NuGet -MinimumVersion 2.8.5.201 -Force -Scope CurrentUser"])
    } catch (error: any) {
      log.debug({ message: error.message || error.stack }, "unable to install PackageProvider NuGet — may already be present")
    }
    await vm.exec(ps, ["-NoProfile", "-NonInteractive", "-Command", "Install-Module -Name TrustedSigning -MinimumVersion 0.5.0 -Force -Repository PSGallery -Scope CurrentUser"])
  }

  computePublisherName(_target: Target, publisherName: string | null): Promise<string> {
    return Promise.resolve(this.resolvePublisherName() ?? publisherName)
  }

  readonly cscInfo = new MemoLazy<WindowsConfiguration, FileCodeSigningInfo | CertificateFromStoreInfo | null>(
    () => this.packager.platformOptions,
    _selected => Promise.resolve(null)
  )

  async signFile(options: WindowsSignOptions): Promise<SignFileResult> {
    // validate publisherName before the first file is signed, like the signtool-family managers do, even when no publish config exists
    this.resolvePublisherName()

    // Credential types of the DefaultAzureCredential chain to exclude: every type not in allowedCredentials.
    // null when additionalMetadata sets ExcludeCredentials itself.
    let excludedCredentials: Array<WindowsAzureCredentialType> | null = null
    const { allowedCredentials, additionalMetadata } = this.signing
    if (additionalMetadata?.ExcludeCredentials != null) {
      if (allowedCredentials != null) {
        throw new InvalidConfigurationError(
          `win.sign.allowedCredentials and win.sign.additionalMetadata.ExcludeCredentials both select the Azure credentials to use: set only allowedCredentials. See ${azureCredentialsDocs}`
        )
      }
      // once per process, like the default notice below: a build signs many files and can invoke the packager more than once
      log
        .once("azure-exclude-credentials")
        .warn(
          "Azure Trusted Signing: win.sign.additionalMetadata.ExcludeCredentials is set without win.sign.allowedCredentials, so every DefaultAzureCredential type it does not exclude " +
            "stays enabled, including a managed identity or an Azure CLI login of the build machine. List the credential types to sign with in win.sign.allowedCredentials " +
            `instead. ${azureCredentialsDocs}`
        )
    } else if (allowedCredentials != null && (allowedCredentials.length === 0 || allowedCredentials.some(it => !azureCredentialTypes.includes(it)))) {
      throw new InvalidConfigurationError(
        `win.sign.allowedCredentials must list one or more of ${azureCredentialTypes.join(", ")}, got ${JSON.stringify(allowedCredentials)}. See ${azureCredentialsDocs}`
      )
    } else {
      if (allowedCredentials == null) {
        log
          .once("azure-default-allowed-credentials")
          .warn(
            `Azure Trusted Signing tries only the credential types in win.sign.allowedCredentials, by default ${defaultAzureCredentials.join(" and ")}. ` +
              "To sign with a managed identity, an Azure CLI or Azure PowerShell login or another DefaultAzureCredential type, list it in win.sign.allowedCredentials. " +
              azureCredentialsDocs
          )
      }
      const allowed = allowedCredentials ?? defaultAzureCredentials
      excludedCredentials = azureCredentialTypes.filter(it => !allowed.includes(it))
    }

    return this.isLegacyMode() ? this.signFileLegacy(options, excludedCredentials) : this.signFileWithDlib(options, excludedCredentials)
  }

  private async signFileLegacy(options: WindowsSignOptions, excludedCredentials: Array<WindowsAzureCredentialType> | null): Promise<SignFileResult> {
    const { signing } = this
    const vm = await this.packager.vm.value
    const ps = await vm.powershellCommand.value

    // Validate additionalMetadata keys before embedding as PS parameter names.
    // Keys flow directly into `-${field} '...'` in the command string; a key
    // containing semicolons or quotes would be PowerShell injection.
    const PS_PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
    for (const key of Object.keys(signing.additionalMetadata ?? {})) {
      if (!PS_PARAM_NAME.test(key)) {
        throw new Error(
          `additionalMetadata key "${key}" is not a valid PowerShell parameter name. Keys must match /^[A-Za-z_][A-Za-z0-9_]*$/ (e.g. "ExcludeCredentials", "CorrelationId").`
        )
      }
    }

    const params: Record<string, string | undefined> = {
      Endpoint: signing.endpoint,
      CertificateProfileName: signing.certificateProfileName,
      CodeSigningAccountName: signing.codeSigningAccountName,
      TimestampRfc3161: signing.timestampRfc3161 ?? "http://timestamp.acs.microsoft.com",
      TimestampDigest: signing.timestampDigest ?? "SHA256",
      FileDigest: signing.fileDigest ?? "SHA256",
      ...signing.additionalMetadata,
      Files: vm.toVmFile(options.path),
    }

    // Invoke-TrustedSigning takes a switch per excluded credential type; one already in additionalMetadata is left to it
    const excludeSwitches = (excludedCredentials ?? []).map(it => `Exclude${it}`).filter(it => signing.additionalMetadata?.[it] == null)
    const paramsString = [
      ...Object.entries(params)
        .filter(([, value]) => value != null)
        .map(([field, value]) => `-${field} '${String(value).replace(/'/g, "''")}'`),
      ...excludeSwitches.map(it => `-${it}:$true`),
    ].join(" ")

    // Use -EncodedCommand (Base64 UTF-16LE) so the command string is opaque to any
    // intermediate shell or argument parser — no cmd.exe / ConHost escaping needed.
    // PowerShell still parses the decoded string, so PS-level single-quote escaping above is retained.
    const psCommand = `Invoke-TrustedSigning ${paramsString}`
    const encodedCommand = Buffer.from(psCommand, "utf16le").toString("base64")
    await vm.exec(ps, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedCommand], { env: azureCredentialEnv() })
    return "signed"
  }

  private async signFileWithDlib(options: WindowsSignOptions, excludedCredentials: Array<WindowsAzureCredentialType> | null): Promise<SignFileResult> {
    const { signing } = this
    const winCodeSign = this.packager.config.toolsets?.winCodeSign
    const isCustom = typeof winCodeSign === "object" && winCodeSign != null

    // The ATS payload (dlib + its dependency closure) ships x64/x86 only; the bundle's arm64
    // dir has no dlib. On arm64 hosts use the x64 signtool + dlib — x64 signtool runs under
    // Windows-on-ARM emulation natively, and under x64 Wine on macOS/Linux.
    const arch = process.arch === "ia32" ? Arch.ia32 : Arch.x64
    const { kit: kitDir } = await getWindowsKitsBundle({ winCodeSign, resourcesDir: this.packager.buildResourcesDir })
    // For custom toolsets the kit lives within buildResourcesDir; enforce that constraint.
    // For versioned/cached bundles no base constraint is needed (paths are in the tool cache).
    const safeKitDir = sanitizeDirPath(kitDir, isCustom ? this.packager.buildResourcesDir : undefined)
    const signtoolPath = path.join(safeKitDir, "signtool.exe")

    let dlibPath: string
    let dotnetRootPath: string | null = null

    if (typeof winCodeSign === "object" && winCodeSign != null) {
      // Custom toolset: user provides the dlib alongside signtool in the kit dir.
      dlibPath = path.join(safeKitDir, "Azure.CodeSigning.Dlib.dll")
    } else {
      // Built-in bundle. Unset / null / "latest" resolve to the newest version (>= 1.3.0); an
      // explicit >= 1.3.0 version is used as-is. The dlib ships in a separate ats-bundle with its
      // full native dependency closure (Ijwhost.dll, VC++ runtime, etc.). The .NET 8 framework is
      // in a separate dotnet-runtime bundle; DOTNET_ROOT tells Ijwhost where to find hostfxr.dll →
      // shared framework.
      const version = resolveToolsetVersion(winCodeSign, WIN_CODESIGN_LATEST)
      const safeAtsDir = sanitizeDirPath(await getAtsBundleDir(version))
      dlibPath = path.join(safeAtsDir, arch === Arch.ia32 ? "x86" : "x64", "Azure.CodeSigning.Dlib.dll")
      dotnetRootPath = sanitizeDirPath(await getDotnetRuntimeDir(version))
    }

    const metadataPath = await this.packager.getTempFile(".json")
    await _fsExtra.writeJson(metadataPath, {
      Endpoint: signing.endpoint,
      CodeSigningAccountName: signing.codeSigningAccountName,
      CertificateProfileName: signing.certificateProfileName,
      ExcludeCredentials: excludedCredentials ?? undefined,
      ...signing.additionalMetadata,
    })

    const args = [
      "sign",
      "/fd",
      (signing.fileDigest ?? "SHA256").toUpperCase(),
      "/tr",
      signing.timestampRfc3161 ?? "http://timestamp.acs.microsoft.com",
      "/td",
      (signing.timestampDigest ?? "SHA256").toUpperCase(),
      "/dlib",
      this.vm.toVmFile(dlibPath),
      "/dmdf",
      this.vm.toVmFile(metadataPath),
      this.vm.toVmFile(options.path),
    ]

    log.info(
      {
        file: log.filePath(options.path),
        endpoint: signing.endpoint,
        account: signing.codeSigningAccountName,
        profile: signing.certificateProfileName,
      },
      "signing with Azure Trusted Signing (signtool /dlib)"
    )

    // DOTNET_ROOT: Ijwhost.dll (shipped in the ats-bundle) reads this env var to locate
    // hostfxr.dll. On Wine, toVmFile converts the host path to a Z:\ path that Wine resolves
    // back to the same location on the host filesystem.
    const env = dotnetRootPath != null ? { ...azureCredentialEnv(), DOTNET_ROOT: this.vm.toVmFile(dotnetRootPath) } : azureCredentialEnv()
    await this.vm.exec(signtoolPath, args, { env })
    return "signed"
  }
}

// The Azure.Identity credential (EnvironmentCredential and the others of DefaultAzureCredential) reads its settings and secrets from
// AZURE_* variables, which a child process without an explicit environment does not get: builder-util removes credentials from it
function azureCredentialEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value != null && name.toUpperCase().startsWith("AZURE_")) {
      env[name] = value
    }
  }
  return env
}
