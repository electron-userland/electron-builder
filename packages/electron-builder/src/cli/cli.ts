#! /usr/bin/env node

import { getElectronVersion, nodeGypRebuild } from "app-builder-lib/internal"
import chalk from "chalk"
import { build, configureBuildCommand, createYargs } from "../builder.js"
import { configurePublishCommand, publishCommand } from "../publish.js"
import { clearCache } from "./clear-cache.js"
import { wrap } from "./cli-util.js"
import { createSelfSignedCert } from "./create-self-signed-cert.js"
import { createUpdateKey } from "./create-update-key.js"
import { configureInstallAppDepsCommand, installAppDeps } from "./install-app-deps.js"
import { configureMigrateSchemaCommand, migrateSchema } from "./migrate-schema.js"
import { configureSignUpdateManifestCommand, SIGN_UPDATE_MANIFEST_COMMAND, signUpdateManifest, signUpdateManifestOptionsFromArgs } from "./sign-update-manifest.js"
import { start } from "./start.js"
import { configureVerifyCommand, verify } from "./verify.js"

// tslint:disable:no-unused-expression
void createYargs()
  .command(["build", "*"], "Build", configureBuildCommand, wrap(build))
  .command("install-app-deps", "Install app deps", configureInstallAppDepsCommand, wrap(installAppDeps))
  .command("node-gyp-rebuild", "Rebuild own native code", configureInstallAppDepsCommand /* yes, args the same as for install app deps */, wrap(rebuildAppNativeCode))
  .command("publish", "Publish a list of artifacts", configurePublishCommand, wrap(publishCommand))
  .command(
    "create-self-signed-cert",
    "Create self-signed code signing cert for Windows apps",
    yargs =>
      yargs
        .option("publisher", {
          alias: ["p"],
          type: "string",
          requiresArg: true,
          description: "The publisher name",
        })
        .demandOption("publisher"),
    wrap(argv => createSelfSignedCert(argv.publisher))
  )
  .command(
    "start",
    "Run application in a development mode using electron-webpack",
    yargs => yargs,
    wrap(() => start())
  )
  .command(
    "clear-cache",
    "Clear the electron-builder default cache directory",
    yargs => yargs,
    wrap(() => clearCache())
  )
  .command(
    "create-update-key",
    "Generate an Ed25519 keypair for signing auto-update manifests",
    yargs =>
      yargs.option("out", {
        alias: ["o"],
        type: "string",
        requiresArg: true,
        description: "Path to write the private key PEM (default: ./update-private-key.pem)",
      }),
    wrap(argv => createUpdateKey(argv.out))
  )
  .command(
    SIGN_UPDATE_MANIFEST_COMMAND,
    "Re-sign edited auto-update manifests (latest*.yml) in place, or verify them",
    configureSignUpdateManifestCommand,
    wrap(argv => signUpdateManifest(signUpdateManifestOptionsFromArgs(argv)))
  )
  .command("migrate-schema", "Migrate build config from v26 to v27 format", configureMigrateSchemaCommand, wrap(migrateSchema))
  .command("verify [dir]", "Verify code signatures, notarization and update-manifest signatures of built artifacts", configureVerifyCommand, wrap(verify))
  .help()
  .epilog(`See ${chalk.underline("https://electron.build")} for more documentation.`)
  .strict()
  .recommendCommands().argv

async function rebuildAppNativeCode(args: any) {
  const projectDir = process.cwd()
  // this script must be used only for electron
  return nodeGypRebuild(args.platform, args.arch, { version: await getElectronVersion(projectDir), useCustomDist: true })
}
