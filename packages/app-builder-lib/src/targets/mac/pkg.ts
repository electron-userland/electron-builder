import { Arch, debug, escapeForXml, exec, Executables, isEmptyOrSpaces, log, statOrNull, use } from "builder-util"
import { deepAssign, Nullish } from "builder-util-runtime"
import { readdirSync } from "fs"
import { readFile, unlink, writeFile } from "fs/promises"
import * as path from "path"
import { filterCFBundleIdentifier } from "../../appInfo.js"
import { findIdentity } from "../../codeSign/mac/macCodeSign.js"
import type { Identity } from "../../codeSign/mac/macCodeSign.js"
import { Target } from "../../core.js"
import { MacPackager } from "../../macPackager.js"
import { PkgOptions } from "../../options/pkgOptions.js"
import { MacTargetHelper } from "./MacTargetHelper.js"
import { savePlistFile, parsePlistFile, PlistObject } from "../../util/mac/plist.js"
import { getNotLocalizedLicenseFile } from "../../util/license.js"

const certType = "Developer ID Installer"

// Maps electron-builder Arch to Apple's architecture names for productbuild requirements plist
function archToAppleArchitectures(arch: Arch): string[] {
  switch (arch) {
    case Arch.arm64:
      return ["arm64"]
    case Arch.x64:
      return ["x86_64"]
    case Arch.universal:
      return ["arm64", "x86_64"]
    case Arch.ia32:
      return ["i386"]
    default:
      return ["arm64", "x86_64"]
  }
}

type ExtraPackages = {
  packagePath: string
  packages: string[]
}

// http://www.shanekirk.com/2013/10/creating-flat-packages-in-osx/
// to use --scripts, we must build .app bundle separately using pkgbuild
// productbuild --scripts doesn't work (because scripts in this case not added to our package)
// https://github.com/electron-userland/@electron/osx-sign/issues/96#issuecomment-274986942
export class PkgTarget extends Target {
  readonly options: PkgOptions

  constructor(
    private readonly packager: MacPackager,
    readonly outDir: string
  ) {
    super("pkg")
    this.options = deepAssign(
      {
        allowAnywhere: true,
        allowCurrentUserHome: true,
        allowRootDirectory: true,
      },
      packager.getOptionsForTarget<PkgOptions>("pkg")
    )
  }

  async build(appPath: string, arch: Arch): Promise<any> {
    const packager = this.packager
    const options = this.options
    const appInfo = packager.appInfo

    // pkg doesn't like not ASCII symbols (Could not open package to list files: /Volumes/test/t-gIjdGK/test-project-0/dist/Test App ßW-1.1.0.pkg)
    const artifactName = packager.expandArtifactNamePattern(options, "pkg", arch)
    const artifactPath = path.join(this.outDir, artifactName)

    await packager.emitArtifactBuildStarted({
      targetPresentableName: "pkg",
      file: artifactPath,
      arch,
    })

    // the keychain and the identity sources of mac.sign.allowedCredentials, which the installer identity is looked up in
    const { keychainFile, allowedCredentials } = await packager.getSigningSources("mac", options.identity, packager.forceCodeSigning ? "forceCodeSigning is set" : null)

    const appOutDir = this.outDir
    // https://developer.apple.com/library/content/documentation/DeveloperTools/Reference/DistributionDefinitionRef/Chapters/Distribution_XML_Ref.html
    const distInfoFile = path.join(appOutDir, "distribution.xml")

    const extraPackages = this.getExtraPackages()

    const innerPackageFile = path.join(appOutDir, `${filterCFBundleIdentifier(appInfo.id)}.pkg`)
    const componentPropertyListFile = path.join(appOutDir, `${filterCFBundleIdentifier(appInfo.id)}.plist`)
    // the installer identity comes from pkg.identity, CSC_NAME or the lookup of findIdentity, never from mac.sign; in the temporary keychain of
    // CSC_LINK the lookup finds only the identities imported from CSC_LINK and CSC_INSTALLER_LINK (a CSC_KEYCHAIN can hold more), and the ad hoc
    // identity "-" names no installer identity
    const macSign = packager.platformOptions.sign
    const macSignIdentity = macSign != null && typeof macSign === "object" ? macSign.identity : null
    if (
      isEmptyOrSpaces(options.identity) &&
      !isEmptyOrSpaces(macSignIdentity) &&
      macSignIdentity.trim() !== "-" &&
      macSignIdentity.trim() !== process.env.CSC_NAME?.trim() &&
      (keychainFile == null || keychainFile === process.env.CSC_KEYCHAIN)
    ) {
      log
        .once("pkg-installer-identity")
        .warn(
          null,
          "electron-builder v27 signs the .pkg installer with pkg.identity, CSC_NAME or the installer identity it finds, not with the identity of mac.sign " +
            "(electron-builder 26 used mac.identity for it). Set pkg.identity to sign the .pkg with that identity. " +
            "See https://www.electron.build/docs/migration/v27-build-changes#pkg-installer-identity"
        )
    }
    const identity = (
      await Promise.all([
        findIdentity(certType, options.identity, keychainFile, allowedCredentials),
        this.customizeDistributionConfiguration(distInfoFile, appPath, extraPackages, arch),
        this.buildComponentPackage(appPath, componentPropertyListFile, innerPackageFile),
      ])
    )[0]

    if (identity == null && packager.forceCodeSigning) {
      throw new Error(`Cannot find valid "${certType}" to sign standalone installer, please see https://electron.build/docs/features/code-signing`)
    }

    const args = prepareProductBuildArgs(identity, keychainFile)
    args.push("--distribution", distInfoFile)
    if (extraPackages) {
      args.push("--package-path", extraPackages.packagePath)
    }
    args.push(artifactPath)
    use(options.productbuild, it => args.push(...(it as any)))
    await exec(Executables.resolve("productbuild"), args, {
      cwd: appOutDir,
    })
    await Promise.all([unlink(innerPackageFile), unlink(distInfoFile)])

    // notarytool rejects an unsigned package, and its error does not point back at the missing identity.
    // Checked after the intermediate files are removed: getNotarizeOptions throws on partially set credentials.
    if (identity == null && packager.platformOptions.notarize !== false && MacTargetHelper.getNotarizeOptions(artifactPath) != null) {
      log
        .once("pkg-unsigned-notarize", packager)
        .warn(
          { certificateType: certType, artifact: log.filePath(artifactPath) },
          `no "${certType}" identity was found, so the pkg is built unsigned and notarization, which is configured, will be rejected. ` +
            "Set pkg.identity or CSC_NAME, or import the certificate with mac.cscInstallerLink / CSC_INSTALLER_LINK (and CSC_INSTALLER_KEY_PASSWORD), " +
            "or set mac.notarize: false to skip notarization. See https://www.electron.build/docs/features/code-signing"
        )
    }

    // under forceCodeSigning, identity is never null here (see above)
    await packager.helper.verifyInstallerPackage(artifactPath)
    await packager.helper.notarizeIfProvided(artifactPath)
    await packager.emitArtifactBuildCompleted({
      file: artifactPath,
      target: this,
      arch,
      safeArtifactName: packager.computeSafeArtifactName(artifactName, "pkg", arch),
      packager,
    })
  }

  private getExtraPackages(): ExtraPackages | null {
    const extraPkgsDir = this.options.extraPkgsDir
    if (extraPkgsDir == null) {
      return null
    }
    const packagePath = path.join(this.packager.buildResourcesDir, extraPkgsDir)
    let files: Array<string>
    try {
      files = readdirSync(packagePath)
    } catch (e: any) {
      if (e.code === "ENOENT") {
        return null
      } else {
        throw e
      }
    }
    const packages = files.filter(file => file.endsWith(".pkg"))
    if (packages.length === 0) {
      return null
    }
    return { packagePath, packages }
  }

  private async customizeDistributionConfiguration(distInfoFile: string, appPath: string, extraPackages: ExtraPackages | null, arch: Arch) {
    const options = this.options

    // Build requirements plist for productbuild to generate correct hostArchitectures and allowed-os-versions
    // This is the Apple-recommended way to specify architecture and OS requirements
    // See: man productbuild, section "PRE-INSTALL REQUIREMENTS PROPERTY LIST"
    const requirements: Record<string, any> = {}

    // Set architecture based on build target - productbuild will generate correct hostArchitectures in distribution XML
    // On macOS Big Sur+, productbuild defaults to both arm64 and x86_64 unless we specify otherwise
    requirements.arch = archToAppleArchitectures(arch)

    // Set minimum OS version - productbuild will generate allowed-os-versions in distribution XML
    const minimumSystemVersion = this.packager.platformOptions.minimumSystemVersion
    if (minimumSystemVersion != null) {
      requirements.os = [minimumSystemVersion]
    }

    const requirementsPlistFile = await this.packager.tempDirManager.getTempFile({ suffix: ".plist", prefix: "productbuild-requirements" })
    await savePlistFile(requirementsPlistFile, requirements)

    const args = ["--synthesize", "--product", requirementsPlistFile, "--component", appPath]
    if (extraPackages) {
      extraPackages.packages.forEach(pkg => {
        args.push("--package", path.join(extraPackages.packagePath, pkg))
      })
    }
    args.push(distInfoFile)
    await exec(Executables.resolve("productbuild"), args, {
      cwd: this.outDir,
    })

    let distInfo = await readFile(distInfoFile, "utf-8")

    if (options.mustClose != null && options.mustClose.length !== 0) {
      // productbuild names the component's pkg-ref after the app's CFBundleIdentifier (the filtered app id), so must-close
      // has to attach to that id; the raw app id matches no package when filtering changes it (e.g. `_`, spaces, `&`)
      const startContent = `    <pkg-ref id="${escapeForXml(this.packager.appInfo.macBundleIdentifier)}">\n        <must-close>\n`
      const endContent = "        </must-close>\n    </pkg-ref>\n</installer-gui-script>"
      let mustCloseContent = ""
      options.mustClose.forEach(appId => {
        mustCloseContent += `            <app id="${escapeForXml(appId)}"/>\n`
      })
      // a function replacer, so `$` patterns in the inserted text are not expanded
      distInfo = distInfo.replace("</installer-gui-script>", () => `${startContent}${mustCloseContent}${endContent}`)
    }

    // Must run before the insertion index is computed below: rewriting <options> changes the string length, and every
    // later insertion (background/welcome/license/conclusion) reuses that index.
    distInfo = applyRootVolumeOnly(distInfo, options)

    const insertIndex = distInfo.lastIndexOf("</installer-gui-script>")
    distInfo =
      distInfo.substring(0, insertIndex) +
      `    <domains enable_anywhere="${options.allowAnywhere}" enable_currentUserHome="${options.allowCurrentUserHome}" enable_localSystem="${options.allowRootDirectory}" />\n` +
      distInfo.substring(insertIndex)

    if (options.background != null) {
      const background = await this.packager.getResource(options.background.file)
      if (background != null) {
        const file = escapeForXml(background)
        const alignment = options.background.alignment || "center"
        // noinspection SpellCheckingInspection
        const scaling = options.background.scaling || "tofit"
        distInfo = distInfo.substring(0, insertIndex) + `    <background file="${file}" alignment="${alignment}" scaling="${scaling}"/>\n` + distInfo.substring(insertIndex)
        distInfo =
          distInfo.substring(0, insertIndex) + `    <background-darkAqua file="${file}" alignment="${alignment}" scaling="${scaling}"/>\n` + distInfo.substring(insertIndex)
      }
    }

    const welcome = await this.packager.getResource(options.welcome)
    if (welcome != null) {
      distInfo = distInfo.substring(0, insertIndex) + `    <welcome file="${escapeForXml(welcome)}"/>\n` + distInfo.substring(insertIndex)
    }

    const license = await getNotLocalizedLicenseFile(options.license, this.packager)
    if (license != null) {
      distInfo = distInfo.substring(0, insertIndex) + `    <license file="${escapeForXml(license)}"/>\n` + distInfo.substring(insertIndex)
    }

    const conclusion = await this.packager.getResource(options.conclusion)
    if (conclusion != null) {
      distInfo = distInfo.substring(0, insertIndex) + `    <conclusion file="${escapeForXml(conclusion)}"/>\n` + distInfo.substring(insertIndex)
    }

    debug(distInfo)
    await writeFile(distInfoFile, distInfo)
    await this.packager.emitPkgDistributionCreated(distInfoFile)
  }

  private async buildComponentPackage(appPath: string, propertyListOutputFile: string, packageOutputFile: string) {
    const options = this.options
    const rootPath = path.dirname(appPath)

    // first produce a component plist template
    await exec(Executables.resolve("pkgbuild"), ["--analyze", "--root", rootPath, propertyListOutputFile])

    // process the template plist
    const plistInfo = (await parsePlistFile<PlistObject[]>(propertyListOutputFile)).filter((it: PlistObject) => it.RootRelativeBundlePath !== "Electron.dSYM")
    let packageInfo: any = {}
    if (plistInfo.length > 0) {
      packageInfo = plistInfo[0]

      // ChildBundles lists all of electron binaries within the .app.
      // There is no particular reason for removing that key, except to be as close as possible to
      // the PackageInfo generated by previous versions of electron-builder.
      delete packageInfo.ChildBundles

      if (options.isRelocatable != null) {
        packageInfo.BundleIsRelocatable = options.isRelocatable
      }

      if (options.isVersionChecked != null) {
        packageInfo.BundleIsVersionChecked = options.isVersionChecked
      }

      if (options.hasStrictIdentifier != null) {
        packageInfo.BundleHasStrictIdentifier = options.hasStrictIdentifier
      }

      if (options.overwriteAction != null) {
        packageInfo.BundleOverwriteAction = options.overwriteAction
      }
    }

    // now build the package
    const args = ["--root", rootPath, "--identifier", this.packager.appInfo.id, "--component-plist", propertyListOutputFile]

    use(this.options.installLocation || "/Applications", it => args.push("--install-location", it))

    // Pass the version explicitly — macOS 15+ pkgbuild no longer infers it from the bundle
    const pkgVersion = await resolvePkgBuildVersion(appPath, this.packager.appInfo.version)
    args.push("--version", pkgVersion)

    const scriptsDir = resolveScriptsDir(this.packager.buildResourcesDir, options.scripts)
    if (scriptsDir && (await statOrNull(scriptsDir))?.isDirectory()) {
      this.registerBundleScripts(packageInfo, readdirSync(scriptsDir))
      args.push("--scripts", scriptsDir)
    }
    if (plistInfo.length > 0) {
      await savePlistFile(propertyListOutputFile, plistInfo)
    }

    args.push(packageOutputFile)

    await exec(Executables.resolve("pkgbuild"), args)
  }

  /**
   * `pkgbuild --scripts` runs files named exactly `preinstall` / `postinstall` as the package scripts. A bundle script
   * (`BundlePreInstallScriptPath` / `BundlePostInstallScriptPath` in the component plist) runs in addition to them, so
   * registering the same file there would run it twice. Only `preinstall.<ext>` / `postinstall.<ext>` are registered as
   * bundle scripts; every other file in the scripts directory is copied for the scripts to call.
   */
  private registerBundleScripts(packageInfo: any, names: Array<string>) {
    // sorted so that the registered file does not depend on the directory listing order
    const sorted = [...names].sort()
    const packageScripts: Array<string> = []
    const unregistered: Array<string> = []
    for (const phase of ["preinstall", "postinstall"] as const) {
      const bundleScriptName = new RegExp(`^${phase}\\.[^.]+$`)
      const bundleScripts = sorted.filter(name => bundleScriptName.test(name))
      // the last one, as v26 registered the last matching name
      const registered = bundleScripts.length > 0 ? bundleScripts[bundleScripts.length - 1] : undefined
      if (registered != null) {
        packageInfo[phase === "preinstall" ? "BundlePreInstallScriptPath" : "BundlePostInstallScriptPath"] = registered
      }
      if (bundleScripts.length > 1) {
        log.warn(
          { phase, files: bundleScripts, registered },
          `the pkg scripts directory has more than one ${phase} bundle script; only the last in sorted order is registered, keep one`
        )
      }

      // v26 registered the last name containing the word (a name containing both words counted as preinstall)
      const v26Matches = sorted.filter(name => name.includes(phase) && (phase === "preinstall" || !name.includes("preinstall")))
      const v26Registered = v26Matches.length > 0 ? v26Matches[v26Matches.length - 1] : undefined
      if (v26Registered != null && v26Registered !== registered) {
        if (v26Registered === phase) {
          packageScripts.push(v26Registered)
        } else {
          unregistered.push(v26Registered)
        }
      }
    }
    if ((packageScripts.length > 0 || unregistered.length > 0) && !warnedPkgScriptsChange) {
      warnedPkgScriptsChange = true
      const parts: Array<string> = []
      if (packageScripts.length > 0) {
        parts.push(
          `scripts named exactly preinstall or postinstall (${packageScripts.join(", ")}) now run once, as the package scripts pkgbuild runs, and are no longer also registered as the app bundle's scripts; no action is needed unless a script relied on running twice.`
        )
      }
      if (unregistered.length > 0) {
        parts.push(
          `these files are no longer registered as the app bundle's preinstall/postinstall script (${unregistered.join(", ")}), because only preinstall.<ext> or postinstall.<ext> (for example postinstall.sh) is; rename the file to that, or call it from your preinstall/postinstall script.`
        )
      }
      log.warn(null, `electron-builder v27: pkg scripts: ${parts.join(" ")} See ${PKG_SCRIPTS_MIGRATION_URL}`)
    }
  }
}

const PKG_SCRIPTS_MIGRATION_URL = "https://www.electron.build/docs/migration/v27-build-changes#pkg-bundle-scripts"

/** Emitted once per process; a build can build several pkg targets. */
let warnedPkgScriptsChange = false

export function prepareProductBuildArgs(identity: Identity | null, keychain: string | Nullish): Array<string> {
  const args: Array<string> = []
  if (identity != null) {
    args.push("--sign", identity.hash!)
    if (keychain != null) {
      args.push("--keychain", keychain)
    }
  }
  return args
}

/**
 * Resolves the version string to pass as `--version` to pkgbuild.
 * Reads CFBundleShortVersionString from the app bundle's Info.plist (what pkgbuild
 * previously inferred automatically), falling back to the appInfo version.
 */
export async function resolvePkgBuildVersion(appPath: string, fallback: string): Promise<string> {
  const infoPlistPath = path.join(appPath, "Contents", "Info.plist")
  try {
    const plist = await parsePlistFile<PlistObject>(infoPlistPath)
    const version = plist.CFBundleShortVersionString
    return typeof version === "string" && version.length > 0 ? version : fallback
  } catch {
    return fallback
  }
}

/**
 * Resolves the scripts directory path for pkgbuild.
 * Returns null when scripts is explicitly set to null (disabled).
 * Returns a custom path when scripts is a non-empty string.
 * Falls back to the default "pkg-scripts" directory otherwise.
 */
export function resolveScriptsDir(buildResourcesDir: string, scripts: string | null | undefined): string | null {
  if (scripts === null) {
    return null
  }
  return scripts != null ? path.resolve(buildResourcesDir, scripts) : path.join(buildResourcesDir, "pkg-scripts")
}

/**
 * Adds `rootVolumeOnly="true"` to the `<options>` element of a synthesized `distribution.xml`.
 *
 * `<domains>` is a deprecated Distribution element. On macOS 26 the Installer probes the current-user-home domain while
 * parsing it — even with `enable_currentUserHome="false"` — which trips `kTCCServiceSystemPolicyAppData` and makes
 * Installer.app ask for "data from other apps" before any file is written. `rootVolumeOnly` is the current spelling of
 * the same restriction and leaves the install-domain decision unchanged.
 *
 * Only applied when both user-home install domains are disabled, which is exactly when `<domains>` and
 * `rootVolumeOnly` express the same thing. The `<domains>` element is left byte-for-byte as generated, so
 * distributions that rely on it keep working as before.
 *
 * Assumes the document contains the `<options …>` element emitted by `productbuild --synthesize`, which is always the
 * case for a component-based distribution.
 */
export function applyRootVolumeOnly(distInfo: string, options: Pick<PkgOptions, "allowAnywhere" | "allowCurrentUserHome">): string {
  if (options.allowAnywhere !== false || options.allowCurrentUserHome !== false) {
    return distInfo
  }
  // `String.replace` with a string pattern substitutes the first occurrence only, which is the installer-gui-script's
  // own <options> element.
  return distInfo.replace("<options ", '<options rootVolumeOnly="true" ')
}
