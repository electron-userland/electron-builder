import { Executables, InvalidConfigurationError, executeFinally, log } from "builder-util"
import { asArray } from "builder-util-runtime"
import { PublishOptions } from "electron-publish"
import { Packager } from "./packager.js"
import { PackagerOptions } from "./packagerApi.js"
import { PublishManager } from "./publish/PublishManager.js"
import { BUILD_CHANGES_URL } from "./util/config/legacyOptions.js"
import { resolveFunction } from "./util/resolve.js"

export { Arch, archFromString, getArchSuffix } from "builder-util"
export { AppInfo } from "./appInfo.js"
export {
  AfterExtractContext,
  AfterPackContext,
  BeforePackContext,
  CommonConfiguration,
  Configuration,
  ExecutableLocation,
  ExecutableName,
  ExecutablesConfig,
  Hook,
  Hooks,
  MetadataDirectories,
  PackContext,
  ToolsetConfig,
  ToolsetCustom,
} from "./configuration.js"
export {
  BeforeBuildContext,
  CompressionLevel,
  DEFAULT_TARGET,
  DIR_TARGET,
  Platform,
  SourceRepositoryInfo,
  Target,
  TargetConfigType,
  TargetConfiguration,
  TargetSpecificOptions,
} from "./core.js"
export { ElectronBrandingOptions, ElectronPlatformName } from "./electron/ElectronFramework.js"
export { AppXOptions } from "./options/AppXOptions.js"
export { CommonWindowsInstallerConfiguration } from "./options/CommonWindowsInstallerConfiguration.js"
export { FileAssociation } from "./options/FileAssociation.js"
export {
  AppImageOptions,
  CommonLinuxOptions,
  DebOptions,
  FlatpakAdditionalArgs,
  FlatpakOptions,
  LinuxAppStreamOptions,
  LinuxConfiguration,
  LinuxDesktopFile,
  LinuxMetainfoConfiguration,
  LinuxTargetSpecificOptions,
  PacmanOptions,
  RpmOptions,
} from "./options/linuxOptions.js"
export type { DmgContent, DmgOptions, DmgWindow, ElectronSignOptions, ElectronUniversalOptions, MacConfiguration, MacOsTargetName, MasConfiguration } from "./options/macOptions.js"
export { AuthorMetadata, Metadata, RepositoryInfo } from "./options/metadata.js"
export { MsiOptions } from "./options/MsiOptions.js"
export { MsiWrappedOptions } from "./options/MsiWrappedOptions.js"
export { MsixOptions, MsixWindowsService } from "./options/MsixOptions.js"
export { BackgroundAlignment, BackgroundScaling, PkgBackgroundOptions, PkgOptions } from "./options/pkgOptions.js"
export { AsarOptions, AsarStableLayoutOptions, FileSet, FilesBuildOptions, PlatformSpecificBuildOptions, Protocol, ReleaseInfo } from "./options/PlatformSpecificBuildOptions.js"
export { PlugDescriptor, RemoteBuildOptions, SlotDescriptor, SnapcraftOptions, SnapOptions24, SnapOptionsCustom, SnapOptionsLegacy } from "./options/SnapOptions.js"
export { SquirrelWindowsOptions } from "./options/SquirrelWindowsOptions.js"
export {
  WindowsAzureCredentialType,
  WindowsAzureSigningConfig,
  WindowsConfiguration,
  WindowsHsmSigningConfig,
  WindowsPkcs11SigningConfig,
  WindowsSigningConfiguration,
  WindowsSigntoolFamilyConfig,
  WindowsSigntoolSigningConfig,
} from "./options/winOptions.js"
export { BuildResult, Packager } from "./packager.js"
export { ElectronGetOptions } from "./util/electronGet.js"
export { ArtifactBuildStarted, ArtifactCreated, PackagerOptions } from "./packagerApi.js"
export { CommonNsisOptions, NsisOptions, NsisWebOptions, PortableOptions } from "./targets/win/nsis/nsisOptions.js"
export { FuseOptionsV1 } from "./options/FuseOptionsV1.js"
export { CancellationToken, ProgressInfo } from "builder-util-runtime"
export { PublishOptions, UploadTask } from "electron-publish"
export { combineSignResults, isSignResultSigned, SignFileResult, SigningResult } from "./codeSign/signResult.js"
export { WindowsSignOptions } from "./codeSign/win/windowsCodeSign.js"
export {
  CertificateFromStoreInfo,
  CustomWindowsSign,
  CustomWindowsSignTaskConfiguration,
  FileCodeSigningInfo,
  WindowsSignTaskConfiguration,
  WindowsSignToolManager,
} from "./codeSign/win/windowsSignToolManager.js"
export { HsmSignManager } from "./codeSign/win/hsmSignManager.js"
export { Pkcs11SignManager } from "./codeSign/win/pkcs11SignManager.js"
export { SigntoolSignManager } from "./codeSign/win/signtoolBaseSignManager.js"
export { ToolInfo } from "./util/bundledTool.js"
export { ElectronBuilderForgeMaker, ForgeMakerConfig, ForgeMakerOptions, ForgeMakerTarget, ForgeOptions, ForgePlatform, buildForge, withLegacyForgeCall } from "./forge-maker.js"
export { Framework, PrepareApplicationStageDirectoryOptions } from "./Framework.js"
export { LinuxPackager } from "./linuxPackager.js"
export { CustomMacSign, CustomMacSignOptions, MacPackager } from "./macPackager.js"
export { PlatformPackager } from "./platformPackager.js"
export { PublishManager } from "./publish/PublishManager.js"
export { WinPackager } from "./winPackager.js"

const expectedOptions = new Set([
  "publish",
  "targets",
  "mac",
  "win",
  "linux",
  "projectDir",
  "platformPackagerFactory",
  "config",
  "effectiveOptionComputed",
  "afterPackTestHook",
  "prepackaged",
])

export function checkBuildRequestOptions(options: PackagerOptions & PublishOptions) {
  for (const optionName of Object.keys(options)) {
    if (!expectedOptions.has(optionName) && (options as any)[optionName] !== undefined) {
      if (optionName === "em") {
        // an `em` option passed to the build API (what a literal `--em.*` flag parses to). The electron-builder CLI never gets here:
        // its yargs strict mode rejects that flag as an unknown argument first
        throw new InvalidConfigurationError(
          "The `--em.*` flags (`--em.build`, `--em.directories`) are not supported.\n" +
            "  Pass build configuration with `-c` (e.g. `-c.directories.output=dist`), and package.json properties with `-c.extraMetadata.<name>`.\n" +
            `  ${BUILD_CHANGES_URL}#removed-flags-embuild-emdirectories`
        )
      }
      throw new InvalidConfigurationError(`Unknown option "${optionName}"`)
    }
  }
}

export function build(options: PackagerOptions & PublishOptions, packager: Packager = new Packager(options)): Promise<Array<string>> {
  checkBuildRequestOptions(options)

  const publishManager = new PublishManager(packager, options)
  const sigIntHandler = () => {
    log.warn("cancelled by SIGINT")
    packager.cancellationToken.cancel()
    publishManager.cancelTasks()
  }
  process.once("SIGINT", sigIntHandler)

  // what runs after the build (afterAllArtifactBuild, its uploads) gets the build's toolsets.executables too
  const promise = packager.build().then(buildResult =>
    Executables.run(buildResult.configuration.toolsets?.executables, async () => {
      const afterAllArtifactBuild = await resolveFunction(
        packager.appInfo.type,
        buildResult.configuration.afterAllArtifactBuild,
        "afterAllArtifactBuild",
        await packager.getWorkspaceRoot()
      )
      if (afterAllArtifactBuild != null) {
        const newArtifacts = asArray(await Promise.resolve(afterAllArtifactBuild(buildResult)))
        if (newArtifacts.length === 0 || !publishManager.isPublish) {
          return buildResult.artifactPaths
        }

        const publishConfigurations = await publishManager.getGlobalPublishConfigurations()
        if (publishConfigurations == null || publishConfigurations.length === 0) {
          return buildResult.artifactPaths
        }

        for (const newArtifact of newArtifacts) {
          if (buildResult.artifactPaths.includes(newArtifact)) {
            log.warn({ newArtifact }, "skipping publish of artifact, already published")
            continue
          }
          buildResult.artifactPaths.push(newArtifact)
          for (const publishConfiguration of publishConfigurations) {
            await publishManager.scheduleUpload(
              publishConfiguration,
              {
                file: newArtifact,
                arch: null,
              },
              packager.appInfo
            )
          }
        }
      }
      return buildResult.artifactPaths
    })
  )

  return executeFinally(promise, isErrorOccurred => {
    let promise: Promise<any>
    if (isErrorOccurred) {
      publishManager.cancelTasks()
      promise = Promise.resolve(null)
    } else {
      promise = publishManager.awaitTasks()
    }

    return promise.then(() => {
      packager.clearPackagerEventListeners()
      process.removeListener("SIGINT", sigIntHandler)
    })
  })
}
