#! /usr/bin/env node

import { fileURLToPath } from "node:url"
import { AppInfo, CancellationToken, Configuration, Packager, PackagerOptions, PublishManager, PublishOptions, UploadTask, checkBuildRequestOptions } from "app-builder-lib"
import { Publish, checkUpdateManifestBeforeUpload, computeSafeArtifactNameIfNeeded, warnAboutUpdateFilesBeforeUpload } from "app-builder-lib/internal"
import { Executables, InvalidConfigurationError, archFromString, log, printErrorAndExit } from "builder-util"
import type { PublishPolicy } from "electron-publish"
import chalk from "chalk"
import * as path from "path"
import { Argv } from "yargs"
import { BuildOptions, createYargs, normalizeOptions } from "./builder.js"

/** @internal */
export function configurePublishCommand(yargs: Argv): Argv {
  // https://github.com/yargs/yargs/issues/760
  // demandOption is required to be set
  return yargs
    .version(false)
    .parserConfiguration({
      "camel-case-expansion": false,
    })
    .option("files", {
      alias: "f",
      string: true,
      type: "array",
      requiresArg: true,
      description: "The file(s) to upload to your publisher",
    })
    .option("version", {
      alias: ["v"],
      type: "string",
      description: "The app/build version used when searching for an upload release (used by some Publishers)",
    })
    .option("config", {
      alias: ["c", "configurationFilePath"],
      type: "string",
      description:
        "The path to an electron-builder config. Defaults to `electron-builder.yml` (or `json`, or `json5`, or `js`, or `ts`), see " + chalk.underline("https://goo.gl/YFRJOM"),
    })
    .option("policy", {
      alias: ["p"],
      type: "string",
      description: `Publish trigger policy, see ${chalk.underline("https://www.electron.build/publish")}`,
      choices: ["onTag", "onTagOrDraft", "always", "never", undefined as any],
    })
    .demandOption("files")
}

export async function publish(args: { files: string[]; version: string | undefined; configurationFilePath: string | undefined; policy: PublishPolicy }) {
  const uploadTasks = args.files.map(f => {
    return {
      file: path.resolve(f),
      arch: null,
    }
  })
  return publishArtifactsWithOptions(uploadTasks, args.version, args.configurationFilePath, undefined, { publish: args.policy })
}

/**
 * The `publish` command: exits with code 1 when publishing fails. publish() resolves `null` then, so that a library call leaves the
 * exit code of its host process alone.
 * @internal
 */
export async function publishCommand(args: Parameters<typeof publish>[0]): Promise<void> {
  if ((await publish(args)) != null) {
    return
  }
  process.exitCode = 1
  // https://github.com/electron-userland/electron-builder/issues/2940
  process.on("exit", () => (process.exitCode = 1))
  log
    .once("publish-command-exit-code")
    .warn(
      "Since electron-builder v27, `electron-builder publish` exits with code 1 when publishing fails (v26 logged the error and exited with code 0). " +
        "If a pipeline relied on exit code 0, fix the failure logged above, or let that step fail without stopping the pipeline (e.g. `|| true`). " +
        "See https://www.electron.build/docs/migration/v27-build-changes#publish-command-exits-with-code-1"
    )
}

export async function publishArtifactsWithOptions(
  uploadOptions: { file: string; arch: string | null }[],
  buildVersion?: string,
  configurationFilePath?: string,
  publishConfiguration?: Publish,
  publishOptions?: PublishOptions
) {
  // the overrides only, a config file path in `extends`: the Packager loads the configuration itself. Given the configuration getConfig
  // had loaded, it merged the file into itself, so a `publish` list failed validation (JSON, YAML) or contained itself (a JS config, the
  // same required object both times). The path is absolute so that the Packager reads it as the config file even without a dot
  // (`-c ci/ebconfig`), instead of a parent of the default configuration
  const config: Configuration = { detectUpdateChannel: false }
  if (publishConfiguration !== undefined) {
    config.publish = publishConfiguration
  }
  if (configurationFilePath) {
    config.extends = path.resolve(configurationFilePath)
  }

  const buildOptions: BuildOptions = normalizeOptions({ config, publish: publishOptions?.publish })
  checkBuildRequestOptions(buildOptions)

  const tasks = createUploadTasks(uploadOptions)

  return publishPackageWithTasks(buildOptions, tasks, buildVersion)
}

/** @internal */
export function createUploadTasks(uploadOptions: { file: string; arch: string | null }[]): UploadTask[] {
  const seen = new Set<string>()
  return uploadOptions
    .filter(({ file, arch }) => {
      const key = `${file}\0${arch ?? ""}`
      if (seen.has(key)) {
        return false
      }
      seen.add(key)
      return true
    })
    .map(({ file, arch }) => {
      const filename = path.basename(file)
      return { file, arch: arch ? archFromString(arch) : null, safeArtifactName: computeSafeArtifactNameIfNeeded(filename, () => filename) }
    })
}

/** @internal */
export async function publishPackageWithTasks(
  options: PackagerOptions & PublishOptions,
  uploadTasks: UploadTask[],
  buildVersion?: string,
  cancellationToken: CancellationToken = new CancellationToken(),
  packager: Packager = new Packager(options, cancellationToken)
) {
  await packager.validateConfig()
  // only warns, before the checks that can fail the command, so that its warnings are shown either way
  await warnAboutUpdateFilesBeforeUpload(uploadTasks)
  // every update manifest is checked before anything is uploaded, as a build checks it before writing it; outside the upload's
  // error handling, so that a manifest that fails the check fails the command
  for (const { file } of uploadTasks) {
    await checkUpdateManifestBeforeUpload(file, packager.config)
  }
  // a Packager that does not build has no AppInfo of its own; custom publishers read it as `context.packager.appInfo`
  const appInfo = new AppInfo(packager, buildVersion)
  packager._appInfo = appInfo
  const publishManager = new PublishManager(packager, options, cancellationToken)

  const sigIntHandler = () => {
    log.warn("cancelled by SIGINT")
    packager.cancellationToken.cancel()
    publishManager.cancelTasks()
  }

  // the uploads (snapcraft) get the toolsets.executables of the loaded configuration
  return withPublishSigIntHandler(sigIntHandler, () =>
    Executables.run(packager.config.toolsets?.executables, async () => {
      try {
        const publishConfigurations = await publishManager.getGlobalPublishConfigurations()
        if (publishConfigurations == null || publishConfigurations.length === 0) {
          throw new InvalidConfigurationError("unable to find any publish configuration")
        }

        for (const newArtifact of uploadTasks) {
          for (const publishConfiguration of publishConfigurations) {
            await publishManager.scheduleUpload(publishConfiguration, newArtifact, appInfo)
          }
        }

        await publishManager.awaitTasks()
        return uploadTasks
      } catch (error: any) {
        packager.cancellationToken.cancel()
        publishManager.cancelTasks()
        log.error({ message: (error.stack || error.message || error).toString() }, "error publishing")
        return null
      }
    })
  )
}

/** @internal */
export async function withPublishSigIntHandler<T>(handler: () => void, task: () => Promise<T>): Promise<T> {
  process.once("SIGINT", handler)
  try {
    return await task()
  } finally {
    process.removeListener("SIGINT", handler)
  }
}

function main() {
  return publishCommand(configurePublishCommand(createYargs()).argv as any)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  log.warn("please use as subcommand: electron-builder publish")
  main().catch(printErrorAndExit)
}
